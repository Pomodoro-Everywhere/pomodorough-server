package store

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

const maxCompactedReceipts = 5000

type prevalidatedSyncV2Event struct {
	canonicalAction string
	actionType      string
	rejectCode      string
	rejectReason    string
}

type coreBatchValidateItem struct {
	ID     string `json:"id"`
	OK     bool   `json:"ok"`
	Code   string `json:"code"`
	Reason string `json:"reason"`
}

type coreBatchValidateOutput struct {
	Results []coreBatchValidateItem `json:"results"`
}

func prevalidateSyncV2Batch(
	ctx context.Context,
	requestDeviceID string,
	events []SyncV2Event,
	nowMs int64,
) ([]prevalidatedSyncV2Event, error) {
	if len(events) == 0 {
		return nil, nil
	}
	prepared := make([]prevalidatedSyncV2Event, len(events))
	coreBatch := make([]SyncV2Event, 0, len(events))
	coreIndices := make([]int, 0, len(events))
	for i, ev := range events {
		canonical, kind, code, reason := validateSyncV2EventDetailed(requestDeviceID, ev, nowMs)
		if reason != "" {
			prepared[i] = prevalidatedSyncV2Event{rejectCode: code, rejectReason: reason}
			continue
		}
		prepared[i] = prevalidatedSyncV2Event{canonicalAction: canonical, actionType: kind}
		ev.Action = json.RawMessage(canonical)
		coreBatch = append(coreBatch, ev)
		coreIndices = append(coreIndices, i)
	}
	if len(coreBatch) == 0 {
		return prepared, nil
	}
	return runCoreBatchValidation(ctx, requestDeviceID, coreBatch, coreIndices, prepared, nowMs)
}

func runCoreBatchValidation(
	ctx context.Context,
	requestDeviceID string,
	coreBatch []SyncV2Event,
	coreIndices []int,
	prepared []prevalidatedSyncV2Event,
	nowMs int64,
) ([]prevalidatedSyncV2Event, error) {
	payload := map[string]any{
		"events":          coreBatch,
		"nowMs":           nowMs,
		"maxFutureSkewMs": syncV2MaxSkewMs,
		"requestDeviceId": requestDeviceID,
	}
	var out coreBatchValidateOutput
	if err := callAccountSharedCore(ctx, "eventLog.validateBatch.v1", payload, &out); err != nil {
		return nil, err
	}
	if len(out.Results) != len(coreIndices) {
		return nil, errors.New("shared core batch validation length mismatch")
	}
	for i, item := range out.Results {
		if !item.OK {
			idx := coreIndices[i]
			prepared[idx].rejectCode = item.Code
			prepared[idx].rejectReason = item.Reason
		}
	}
	return prepared, nil
}

func validateSyncV2EventDetailed(requestDeviceID string, ev SyncV2Event, nowMs int64) (string, string, string, string) {
	if len(ev.ID) < 1 || len(ev.ID) > 128 || len(ev.DeviceID) < 1 || len(ev.DeviceID) > 128 ||
		strings.TrimSpace(ev.ID) != ev.ID || strings.TrimSpace(ev.DeviceID) != ev.DeviceID {
		return "", "", "validation_failed", "invalid event identity"
	}
	if ev.DeviceID != requestDeviceID {
		return "", "", "device_mismatch", "event deviceId does not match request deviceId"
	}
	if ev.OriginSeq < 1 || ev.OriginSeq > MaxSafeRevision {
		return "", "", "validation_failed", "invalid originSeq"
	}
	if ev.AtMs < 1 || ev.AtMs > MaxSafeRevision || ev.AtMs > nowMs+syncV2MaxSkewMs {
		return "", "", "clock_skew", "event timestamp outside allowed bounds"
	}
	var actionObj map[string]any
	if err := json.Unmarshal(ev.Action, &actionObj); err != nil || actionObj == nil {
		return "", "", "validation_failed", "invalid action json"
	}
	kind, ok := actionObj["type"].(string)
	if !ok || kind == "" {
		return "", "", "validation_failed", "missing action type"
	}
	normalized, err := json.Marshal(actionObj)
	if err != nil {
		return "", "", "validation_failed", "invalid action json"
	}
	return string(normalized), kind, "", ""
}

func syncV2EventPayloadHash(ev SyncV2Event, canonicalAction string) []byte {
	hasher := sha256.New()
	hasher.Write([]byte("sync-v2-receipt-v1\x00"))
	writeLenPrefixed(hasher, ev.ID)
	writeLenPrefixed(hasher, ev.DeviceID)
	var nums [16]byte
	binary.BigEndian.PutUint64(nums[:8], uint64(ev.OriginSeq))
	binary.BigEndian.PutUint64(nums[8:], uint64(ev.AtMs))
	hasher.Write(nums[:])
	writeLenPrefixed(hasher, canonicalAction)
	return hasher.Sum(nil)
}

func writeLenPrefixed(hasher interface{ Write([]byte) (int, error) }, value string) {
	var size [4]byte
	binary.BigEndian.PutUint32(size[:], uint32(len(value)))
	_, _ = hasher.Write(size[:])
	_, _ = hasher.Write([]byte(value))
}

func checkCompactedReceipt(
	ctx context.Context,
	tx *sql.Tx,
	ev SyncV2Event,
	canonicalAction string,
) (SyncV2Ack, error) {
	var eventID string
	var storedHash []byte
	err := tx.QueryRowContext(
		ctx,
		`SELECT event_id, payload_hash FROM sync_compacted_receipts WHERE device_id = ? AND origin_seq = ?`,
		ev.DeviceID, ev.OriginSeq,
	).Scan(&eventID, &storedHash)
	if errors.Is(err, sql.ErrNoRows) {
		return SyncV2Ack{
			ID:     ev.ID,
			Status: "unverified_compacted",
			Code:   "compacted_unverified",
			Reason: "origin sequence already compacted; cannot prove duplicate",
		}, nil
	}
	if err != nil {
		return SyncV2Ack{}, err
	}
	incomingHash := syncV2EventPayloadHash(ev, canonicalAction)
	if eventID == ev.ID && bytes.Equal(storedHash, incomingHash) {
		return SyncV2Ack{ID: ev.ID, Status: "duplicate", Reason: "already compacted"}, nil
	}
	return SyncV2Ack{
		ID:     ev.ID,
		Status: "rejected",
		Code:   "origin_conflict",
		Reason: "conflicting device origin sequence",
	}, nil
}

func recordCompactedReceiptsTx(ctx context.Context, tx *sql.Tx, events []SyncV2Event) error {
	if len(events) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(
		ctx,
		`INSERT OR REPLACE INTO sync_compacted_receipts(seq, device_id, origin_seq, event_id, payload_hash)
		 VALUES (?, ?, ?, ?, ?)`,
	)
	if err != nil {
		return fmt.Errorf("prepare compacted receipts: %w", err)
	}
	defer stmt.Close()
	for _, ev := range events {
		canonical := string(ev.Action)
		hash := syncV2EventPayloadHash(ev, canonical)
		if _, err := stmt.ExecContext(ctx, ev.Seq, ev.DeviceID, ev.OriginSeq, ev.ID, hash); err != nil {
			return fmt.Errorf("insert compacted receipt %d: %w", ev.Seq, err)
		}
	}
	_, err = tx.ExecContext(
		ctx,
		`DELETE FROM sync_compacted_receipts WHERE seq NOT IN (
			SELECT seq FROM sync_compacted_receipts ORDER BY seq DESC LIMIT ?
		)`,
		maxCompactedReceipts,
	)
	return err
}

func isTimerActionType(kind string) bool {
	return strings.HasPrefix(kind, "timer.") || kind == "task.startFocus"
}

func validateSyncV2EventViaCore(ctx context.Context, ev SyncV2Event, canonicalAction string, nowMs int64) (string, error) {
	ev.Action = json.RawMessage(canonicalAction)
	var out coreBatchValidateOutput
	err := callAccountSharedCore(ctx, "eventLog.validateBatch.v1", map[string]any{
		"events": []SyncV2Event{ev},
		"nowMs":  nowMs,
	}, &out)
	if err != nil {
		var rejection *coreRejection
		if errors.As(err, &rejection) {
			return rejection.reason, nil
		}
		return "", err
	}
	if len(out.Results) == 1 && !out.Results[0].OK {
		return out.Results[0].Reason, nil
	}
	return "", nil
}
