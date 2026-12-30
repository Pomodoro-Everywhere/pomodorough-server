package store

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

const (
	defaultSyncV2Limit = 500
	maxSyncV2Limit     = 2000
	maxSyncV2Push      = 500
	syncV2MaxSkewMs    = int64(5 * 60 * 1000)
)

var (
	ErrInvalidSyncV2Request = errors.New("invalid sync v2 request")
	ErrSyncV2EpochMismatch  = errors.New("sync v2 log epoch mismatch")
)

type SyncV2Event struct {
	Seq       int64           `json:"seq,omitempty"`
	ID        string          `json:"id"`
	DeviceID  string          `json:"deviceId"`
	OriginSeq int64           `json:"originSeq"`
	AtMs      int64           `json:"atMs"`
	Action    json.RawMessage `json:"action"`
}

type SyncV2Ack struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Seq    int64  `json:"seq,omitempty"`
	Code   string `json:"code,omitempty"`
	Reason string `json:"reason,omitempty"`
}

type SyncV2Request struct {
	CancelCutover      bool          `json:"cancelCutover,omitempty"`
	KeepEventLog       bool          `json:"keepEventLog,omitempty"`
	CutoverRevision    *int64        `json:"cutoverRevision,omitempty"`
	DeviceID           string        `json:"deviceId"`
	AfterSeq           int64         `json:"afterSeq"`
	ExpectedLogEpoch   int64         `json:"expectedLogEpoch,omitempty"`
	Limit              int           `json:"limit,omitempty"`
	IncludeFingerprint bool          `json:"includeFingerprint,omitempty"`
	Push               []SyncV2Event `json:"push"`
}

type SyncV2ResetRequest struct {
	DeviceID         string        `json:"deviceId"`
	ExpectedLogEpoch int64         `json:"expectedLogEpoch,omitempty"`
	Push             []SyncV2Event `json:"push"`
}

type SyncV2Result struct {
	OriginHead      int64           `json:"originHead"`
	ServerTimeMs    int64           `json:"serverTimeMs"`
	LogEpoch        int64           `json:"logEpoch"`
	Reset           bool            `json:"reset"`
	HeadSeq         int64           `json:"headSeq"`
	BaseSeq         int64           `json:"baseSeq"`
	CompactedSeq    int64           `json:"compactedSeq,omitempty"`
	HasMore         bool            `json:"hasMore"`
	Snapshot        json.RawMessage `json:"snapshot"`
	Acks            []SyncV2Ack     `json:"acks"`
	Events          []SyncV2Event   `json:"events"`
	Fingerprint     string          `json:"fingerprint,omitempty"`
	Changed         bool            `json:"-"`
	NeedsCompaction bool            `json:"-"`
	HasTimerChange  bool            `json:"-"`
}

type syncLogStateRow struct {
	logEpoch      int64
	compactedSeq  int64
	compactedAtMs int64
	snapshotJSON  sql.NullString
}

func (s *Store) SyncV2ForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	request SyncV2Request,
	now time.Time,
) (SyncV2Result, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncV2Result, error) {
		return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncV2Result, error) {
			return s.syncV2Locked(sessionCtx, db, request, now, defaultCompactionPolicy())
		})
	})
}

func (s *Store) ResetSyncV2ForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	request SyncV2ResetRequest,
	now time.Time,
) (SyncV2Result, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncV2Result, error) {
		return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncV2Result, error) {
			return s.resetSyncV2Locked(sessionCtx, db, request, now)
		})
	})
}

func (s *Store) syncV2Locked(
	ctx context.Context,
	db *sql.DB,
	request SyncV2Request,
	now time.Time,
	policy CompactionPolicy,
) (SyncV2Result, error) {
	if err := validateSyncV2Request(request); err != nil {
		return SyncV2Result{}, err
	}
	nowMs := max(now.UTC().UnixMilli(), int64(1))
	// Validate the entire push batch in one Core call BEFORE opening the SQLite write lock.
	prepared, err := prevalidateSyncV2Batch(ctx, request.DeviceID, request.Push, nowMs)
	if err != nil {
		return SyncV2Result{}, err
	}
	result, err := executeSyncV2Tx(ctx, db, request, prepared, nowMs, policy)
	if err != nil {
		return SyncV2Result{}, err
	}
	if request.IncludeFingerprint && !result.HasMore {
		// Fingerprint is optional telemetry after commit; never fail a committed sync or drop side effects.
		if fp, fpErr := computeSyncV2Fingerprint(ctx, db, nowMs); fpErr == nil {
			result.Fingerprint = fp
		}
	}
	return result, nil
}

func executeSyncV2Tx(
	ctx context.Context,
	db *sql.DB,
	request SyncV2Request,
	prepared []prevalidatedSyncV2Event,
	nowMs int64,
	policy CompactionPolicy,
) (SyncV2Result, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return SyncV2Result{}, fmt.Errorf("begin sync v2: %w", err)
	}
	defer tx.Rollback()
	if err := prepareEventLog(ctx, tx, request); err != nil {
		return SyncV2Result{}, err
	}
	if err := upsertSyncV2Device(ctx, tx, request.DeviceID, nowMs); err != nil {
		return SyncV2Result{}, err
	}
	state, err := readSyncLogState(ctx, tx)
	if err != nil {
		return SyncV2Result{}, err
	}
	acks, changed, timerChanged, needsCompact, err := ingestSyncV2InTx(ctx, tx, state, request, prepared, nowMs, policy)
	if err != nil {
		return SyncV2Result{}, err
	}
	result, err := buildSyncV2Result(ctx, tx, state, request, acks, changed, nowMs)
	if err != nil {
		return SyncV2Result{}, err
	}
	result.NeedsCompaction = needsCompact
	result.HasTimerChange = timerChanged
	if err := tx.Commit(); err != nil {
		return SyncV2Result{}, fmt.Errorf("commit sync v2: %w", err)
	}
	return result, nil
}

func ingestSyncV2InTx(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	request SyncV2Request,
	prepared []prevalidatedSyncV2Event,
	nowMs int64,
	policy CompactionPolicy,
) ([]SyncV2Ack, bool, bool, bool, error) {
	if request.ExpectedLogEpoch > 0 && request.ExpectedLogEpoch != state.logEpoch {
		return rejectPushedForEpochMismatch(request.Push), false, false, false, nil
	}
	acks, changed, timerChanged, err := appendSyncV2Events(ctx, tx, state, request.Push, prepared)
	if err != nil {
		return nil, false, false, false, err
	}
	needsCompact, err := syncNeedsCompactionTx(ctx, tx, state, nowMs, policy)
	if err != nil {
		return nil, false, false, false, err
	}
	return acks, changed, timerChanged, needsCompact, nil
}

func (s *Store) resetSyncV2Locked(
	ctx context.Context,
	db *sql.DB,
	request SyncV2ResetRequest,
	now time.Time,
) (SyncV2Result, error) {
	if err := validateSyncV2ResetRequest(request); err != nil {
		return SyncV2Result{}, err
	}
	nowMs := max(now.UTC().UnixMilli(), int64(1))
	prepared, err := prevalidateSyncV2Batch(ctx, request.DeviceID, request.Push, nowMs)
	if err != nil {
		return SyncV2Result{}, err
	}
	for _, item := range prepared {
		if item.rejectReason != "" {
			return SyncV2Result{}, fmt.Errorf("%w: %s", ErrInvalidSyncV2Request, item.rejectReason)
		}
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return SyncV2Result{}, fmt.Errorf("begin sync v2 reset: %w", err)
	}
	defer tx.Rollback()
	if err := enterEventLog(ctx, tx, nil, true); err != nil {
		return SyncV2Result{}, err
	}
	result, err := executeSyncV2ResetTx(ctx, tx, request, prepared, nowMs)
	if err != nil {
		return SyncV2Result{}, err
	}
	if err := tx.Commit(); err != nil {
		return SyncV2Result{}, fmt.Errorf("commit sync v2 reset: %w", err)
	}
	return result, nil
}

func executeSyncV2ResetTx(
	ctx context.Context,
	tx *sql.Tx,
	request SyncV2ResetRequest,
	prepared []prevalidatedSyncV2Event,
	nowMs int64,
) (SyncV2Result, error) {
	state, err := readSyncLogState(ctx, tx)
	if err != nil {
		return SyncV2Result{}, err
	}
	if request.ExpectedLogEpoch > 0 && request.ExpectedLogEpoch != state.logEpoch {
		return SyncV2Result{}, ErrSyncV2EpochMismatch
	}
	nextEpoch := state.logEpoch + 1
	if err := clearSyncLogForReset(ctx, tx, nextEpoch); err != nil {
		return SyncV2Result{}, err
	}
	acks, _, timerChanged, err := appendSyncV2Events(ctx, tx, syncLogStateRow{logEpoch: nextEpoch}, request.Push, prepared)
	if err != nil {
		return SyncV2Result{}, err
	}
	if hasRejectedSyncV2Ack(acks) {
		return SyncV2Result{}, fmt.Errorf("%w: reset replacement event rejected", ErrInvalidSyncV2Request)
	}
	headSeq, err := readSyncHeadSeq(ctx, tx, 0)
	if err != nil {
		return SyncV2Result{}, err
	}
	originHead, err := readDeviceOriginHead(ctx, tx, request.DeviceID, nil)
	if err != nil {
		return SyncV2Result{}, err
	}
	if err := updateDeviceCursor(ctx, tx, request.DeviceID, headSeq, nowMs); err != nil {
		return SyncV2Result{}, err
	}
	return SyncV2Result{
		OriginHead: originHead, ServerTimeMs: nowMs, LogEpoch: nextEpoch, Reset: true, HeadSeq: headSeq,
		BaseSeq: 0, Acks: acks, Events: []SyncV2Event{}, Changed: true, HasTimerChange: timerChanged || true,
	}, nil
}

func clearSyncLogForReset(ctx context.Context, tx *sql.Tx, nextEpoch int64) error {
	for _, stmt := range []string{
		`DELETE FROM sync_events`,
		`DELETE FROM sync_device_cursors`,
		`DELETE FROM sync_compacted_receipts`,
		`DELETE FROM sync_history_segments`,
	} {
		if _, err := tx.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("clear sync log: %w", err)
		}
	}
	_, err := tx.ExecContext(
		ctx,
		`UPDATE sync_log_state SET log_epoch = ?, compacted_seq = 0, compacted_at_ms = 0, snapshot_json = NULL WHERE singleton = 1`,
		nextEpoch,
	)
	return err
}

func validateSyncV2Request(request SyncV2Request) error {
	if strings.HasPrefix(request.DeviceID, migrationPrefix) {
		return fmt.Errorf("%w: reserved deviceId", ErrInvalidSyncV2Request)
	}
	if len(request.DeviceID) < 1 || len(request.DeviceID) > 128 || strings.TrimSpace(request.DeviceID) != request.DeviceID {
		return fmt.Errorf("%w: invalid deviceId", ErrInvalidSyncV2Request)
	}
	if request.AfterSeq < 0 || request.AfterSeq > MaxSafeRevision {
		return fmt.Errorf("%w: invalid afterSeq", ErrInvalidSyncV2Request)
	}
	if request.ExpectedLogEpoch < 0 || request.ExpectedLogEpoch > MaxSafeRevision {
		return fmt.Errorf("%w: invalid expectedLogEpoch", ErrInvalidSyncV2Request)
	}
	if len(request.Push) > maxSyncV2Push {
		return fmt.Errorf("%w: push batch exceeds limit", ErrInvalidSyncV2Request)
	}
	return nil
}

func validateSyncV2ResetRequest(request SyncV2ResetRequest) error {
	if strings.HasPrefix(request.DeviceID, migrationPrefix) {
		return fmt.Errorf("%w: reserved deviceId", ErrInvalidSyncV2Request)
	}
	if len(request.DeviceID) < 1 || len(request.DeviceID) > 128 || strings.TrimSpace(request.DeviceID) != request.DeviceID {
		return fmt.Errorf("%w: invalid deviceId", ErrInvalidSyncV2Request)
	}
	if request.ExpectedLogEpoch < 0 || request.ExpectedLogEpoch > MaxSafeRevision {
		return fmt.Errorf("%w: invalid expectedLogEpoch", ErrInvalidSyncV2Request)
	}
	if len(request.Push) > maxSyncV2Push {
		return fmt.Errorf("%w: push batch exceeds limit", ErrInvalidSyncV2Request)
	}
	return nil
}

func rejectPushedForEpochMismatch(events []SyncV2Event) []SyncV2Ack {
	acks := make([]SyncV2Ack, 0, len(events))
	for _, ev := range events {
		acks = append(acks, SyncV2Ack{
			ID: ev.ID, Status: "rejected", Code: "epoch_mismatch", Reason: "log epoch mismatch",
		})
	}
	return acks
}

func hasRejectedSyncV2Ack(acks []SyncV2Ack) bool {
	for _, ack := range acks {
		if ack.Status == "rejected" || ack.Status == "unverified_compacted" {
			return true
		}
	}
	return false
}

func upsertSyncV2Device(ctx context.Context, tx *sql.Tx, deviceID string, nowMs int64) error {
	_, err := tx.ExecContext(
		ctx,
		`INSERT INTO devices(id, platform, created_at_ms, last_seen_at_ms, revoked_at_ms)
		 VALUES (?, 'sync_v2', ?, ?, NULL)
		 ON CONFLICT(id) DO UPDATE SET last_seen_at_ms = excluded.last_seen_at_ms`,
		deviceID, nowMs, nowMs,
	)
	return err
}

func readSyncLogState(ctx context.Context, tx *sql.Tx) (syncLogStateRow, error) {
	var row syncLogStateRow
	err := tx.QueryRowContext(
		ctx,
		`SELECT log_epoch, compacted_seq, compacted_at_ms, snapshot_json FROM sync_log_state WHERE singleton = 1`,
	).Scan(&row.logEpoch, &row.compactedSeq, &row.compactedAtMs, &row.snapshotJSON)
	return row, err
}

func appendSyncV2Events(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	events []SyncV2Event,
	prepared []prevalidatedSyncV2Event,
) ([]SyncV2Ack, bool, bool, error) {
	compactedClock := compactedVectorClock(state.snapshotJSON)
	acks := make([]SyncV2Ack, 0, len(events))
	changed, timerChanged := false, false
	for i, ev := range events {
		ack, inserted, err := appendSingleSyncV2Event(ctx, tx, compactedClock, ev, prepared[i])
		if err != nil {
			return nil, false, false, err
		}
		acks = append(acks, ack)
		if inserted {
			changed = true
			if isTimerActionType(prepared[i].actionType) {
				timerChanged = true
			}
		}
	}
	return acks, changed, timerChanged, nil
}

func appendSingleSyncV2Event(
	ctx context.Context,
	tx *sql.Tx,
	compactedClock map[string]int64,
	ev SyncV2Event,
	item prevalidatedSyncV2Event,
) (SyncV2Ack, bool, error) {
	if item.rejectReason != "" {
		return SyncV2Ack{ID: ev.ID, Status: "rejected", Code: item.rejectCode, Reason: item.rejectReason}, false, nil
	}
	if compactedSeq, ok := compactedClock[ev.DeviceID]; ok && ev.OriginSeq <= compactedSeq {
		ack, err := checkCompactedReceipt(ctx, tx, ev, item.canonicalAction)
		return ack, false, err
	}
	if existing, found, err := findSyncEventByID(ctx, tx, ev.ID); err != nil {
		return SyncV2Ack{}, false, err
	} else if found {
		if sameSyncV2Event(existing, ev, item.canonicalAction) {
			return SyncV2Ack{ID: ev.ID, Status: "duplicate", Seq: existing.Seq}, false, nil
		}
		return SyncV2Ack{
			ID: ev.ID, Status: "rejected", Code: "duplicate_id_conflict", Reason: "conflicting duplicate event id",
		}, false, nil
	}
	if conflict, err := hasOriginSeqConflict(ctx, tx, ev.DeviceID, ev.OriginSeq); err != nil {
		return SyncV2Ack{}, false, err
	} else if conflict {
		return SyncV2Ack{
			ID: ev.ID, Status: "rejected", Code: "origin_conflict", Reason: "conflicting device origin sequence",
		}, false, nil
	}
	res, err := tx.ExecContext(
		ctx,
		`INSERT INTO sync_events(id, device_id, origin_seq, at_ms, action_json) VALUES (?, ?, ?, ?, ?)`,
		ev.ID, ev.DeviceID, ev.OriginSeq, ev.AtMs, item.canonicalAction,
	)
	if err != nil {
		return SyncV2Ack{}, false, fmt.Errorf("insert sync event: %w", err)
	}
	seq, err := res.LastInsertId()
	if err != nil {
		return SyncV2Ack{}, false, err
	}
	return SyncV2Ack{ID: ev.ID, Status: "accepted", Seq: seq}, true, nil
}

func findSyncEventByID(ctx context.Context, tx *sql.Tx, id string) (SyncV2Event, bool, error) {
	var ev SyncV2Event
	var actionStr string
	err := tx.QueryRowContext(
		ctx,
		`SELECT seq, id, device_id, origin_seq, at_ms, action_json FROM sync_events WHERE id = ?`,
		id,
	).Scan(&ev.Seq, &ev.ID, &ev.DeviceID, &ev.OriginSeq, &ev.AtMs, &actionStr)
	if errors.Is(err, sql.ErrNoRows) {
		return SyncV2Event{}, false, nil
	}
	if err != nil {
		return SyncV2Event{}, false, err
	}
	ev.Action = json.RawMessage(actionStr)
	return ev, true, nil
}

func sameSyncV2Event(existing, incoming SyncV2Event, canonicalAction string) bool {
	return existing.ID == incoming.ID &&
		existing.DeviceID == incoming.DeviceID &&
		existing.OriginSeq == incoming.OriginSeq &&
		existing.AtMs == incoming.AtMs &&
		bytes.Equal(existing.Action, []byte(canonicalAction))
}

func hasOriginSeqConflict(ctx context.Context, tx *sql.Tx, deviceID string, originSeq int64) (bool, error) {
	var exists int
	err := tx.QueryRowContext(
		ctx,
		`SELECT 1 FROM sync_events WHERE device_id = ? AND origin_seq = ?`,
		deviceID, originSeq,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

func readDeviceOriginHead(ctx context.Context, tx *sql.Tx, deviceID string, compactedClock map[string]int64) (int64, error) {
	var originHead int64
	err := tx.QueryRowContext(
		ctx,
		`SELECT COALESCE(MAX(origin_seq), 0) FROM sync_events WHERE device_id = ?`,
		deviceID,
	).Scan(&originHead)
	if err != nil {
		return 0, err
	}
	return max(originHead, compactedClock[deviceID]), nil
}

func buildSyncV2Result(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	request SyncV2Request,
	acks []SyncV2Ack,
	changed bool,
	nowMs int64,
) (SyncV2Result, error) {
	headSeq, err := readSyncHeadSeq(ctx, tx, state.compactedSeq)
	if err != nil {
		return SyncV2Result{}, err
	}
	limit := normalizeSyncV2Limit(request.Limit)
	reset := request.ExpectedLogEpoch > 0 && request.ExpectedLogEpoch != state.logEpoch
	originHead, err := readDeviceOriginHead(ctx, tx, request.DeviceID, compactedVectorClock(state.snapshotJSON))
	if err != nil {
		return SyncV2Result{}, err
	}
	needsSnapshot := reset || (state.compactedSeq > 0 && request.AfterSeq < state.compactedSeq)
	baseSeq, snapshot, events, deliveredSeq, hasMore, err := loadSyncV2Delta(
		ctx, tx, state, request.AfterSeq, limit, needsSnapshot,
	)
	if err != nil {
		return SyncV2Result{}, err
	}
	if err := updateDeviceCursor(ctx, tx, request.DeviceID, deliveredSeq, nowMs); err != nil {
		return SyncV2Result{}, err
	}
	return SyncV2Result{
		ServerTimeMs: nowMs, LogEpoch: state.logEpoch, Reset: reset, HeadSeq: headSeq,
		OriginHead:   originHead,
		BaseSeq:      baseSeq,
		CompactedSeq: state.compactedSeq,
		HasMore:      hasMore, Snapshot: snapshot, Acks: acks, Events: events, Changed: changed,
	}, nil
}

func computeSyncV2Fingerprint(ctx context.Context, db *sql.DB, nowMs int64) (string, error) {
	var snapshotJSON sql.NullString
	err := db.QueryRowContext(ctx, `SELECT snapshot_json FROM sync_log_state WHERE singleton = 1`).Scan(&snapshotJSON)
	if err != nil {
		return "", err
	}
	rows, err := db.QueryContext(
		ctx,
		`SELECT seq, id, device_id, origin_seq, at_ms, action_json FROM sync_events ORDER BY seq ASC`,
	)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	events := make([]SyncV2Event, 0)
	for rows.Next() {
		var ev SyncV2Event
		var actionStr string
		if err := rows.Scan(&ev.Seq, &ev.ID, &ev.DeviceID, &ev.OriginSeq, &ev.AtMs, &actionStr); err != nil {
			return "", err
		}
		ev.Action = json.RawMessage(actionStr)
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return "", err
	}
	payload := map[string]any{"includeFingerprint": true, "events": events, "nowMs": nowMs}
	if snapshotJSON.Valid && snapshotJSON.String != "" {
		payload["snapshot"] = json.RawMessage(snapshotJSON.String)
	}
	var out map[string]any
	if err := callAccountSharedCore(ctx, "eventLog.reduce.v1", payload, &out); err != nil {
		return "", err
	}
	fp, _ := out["fingerprint"].(string)
	return fp, nil
}

func normalizeSyncV2Limit(limit int) int {
	if limit <= 0 || limit > maxSyncV2Limit {
		return defaultSyncV2Limit
	}
	return limit
}

func loadSyncV2Delta(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	afterSeq int64,
	limit int,
	needsSnapshot bool,
) (int64, json.RawMessage, []SyncV2Event, int64, bool, error) {
	baseSeq := afterSeq
	var snapshot json.RawMessage
	var retained []SyncV2Event
	var err error
	if needsSnapshot {
		baseSeq = state.compactedSeq
		if state.snapshotJSON.Valid {
			snapshot = json.RawMessage(state.snapshotJSON.String)
		}
		retained, err = querySyncEventsUpTo(ctx, tx, baseSeq)
		if err != nil {
			return 0, nil, nil, 0, false, err
		}
	}
	tailEvents, hasMore, err := querySyncEventsAfter(ctx, tx, baseSeq, limit)
	if err != nil {
		return 0, nil, nil, 0, false, err
	}
	events := tailEvents
	if len(retained) > 0 {
		events = append(retained, tailEvents...)
	}
	deliveredSeq := baseSeq
	if len(tailEvents) > 0 {
		deliveredSeq = tailEvents[len(tailEvents)-1].Seq
	}
	return baseSeq, snapshot, events, deliveredSeq, hasMore, nil
}

func readSyncHeadSeq(ctx context.Context, tx *sql.Tx, compactedSeq int64) (int64, error) {
	var maxSeq sql.NullInt64
	if err := tx.QueryRowContext(ctx, `SELECT MAX(seq) FROM sync_events`).Scan(&maxSeq); err != nil {
		return 0, err
	}
	if maxSeq.Valid && maxSeq.Int64 > compactedSeq {
		return maxSeq.Int64, nil
	}
	return compactedSeq, nil
}

func querySyncEventsAfter(ctx context.Context, tx *sql.Tx, afterSeq int64, limit int) ([]SyncV2Event, bool, error) {
	rows, err := tx.QueryContext(
		ctx,
		`SELECT seq, id, device_id, origin_seq, at_ms, action_json
		 FROM sync_events WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
		afterSeq, limit+1,
	)
	if err != nil {
		return nil, false, err
	}
	defer rows.Close()
	events := make([]SyncV2Event, 0, min(limit, 64))
	for rows.Next() {
		var ev SyncV2Event
		var actionStr string
		if err := rows.Scan(&ev.Seq, &ev.ID, &ev.DeviceID, &ev.OriginSeq, &ev.AtMs, &actionStr); err != nil {
			return nil, false, err
		}
		ev.Action = json.RawMessage(actionStr)
		events = append(events, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, false, err
	}
	hasMore := len(events) > limit
	if hasMore {
		events = events[:limit]
	}
	return events, hasMore, nil
}

func updateDeviceCursor(ctx context.Context, tx *sql.Tx, deviceID string, syncedSeq, nowMs int64) error {
	_, err := tx.ExecContext(
		ctx,
		`INSERT INTO sync_device_cursors(device_id, last_synced_seq, last_seen_at_ms)
		 VALUES (?, ?, ?)
		 ON CONFLICT(device_id) DO UPDATE SET
		   last_synced_seq = MAX(last_synced_seq, excluded.last_synced_seq),
		   last_seen_at_ms = excluded.last_seen_at_ms`,
		deviceID, syncedSeq, nowMs,
	)
	return err
}

func compactedVectorClock(snapshotJSON sql.NullString) map[string]int64 {
	if !snapshotJSON.Valid || snapshotJSON.String == "" {
		return nil
	}
	var envelope struct {
		VectorClock map[string]int64 `json:"vectorClock"`
	}
	if err := json.Unmarshal([]byte(snapshotJSON.String), &envelope); err != nil {
		return nil
	}
	return envelope.VectorClock
}
