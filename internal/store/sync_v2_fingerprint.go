package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"math"
	"time"
)

type syncV2FingerprintInput struct {
	version syncV2HeadVersion
	payload map[string]any
}

// RefreshSyncV2FingerprintForGeneration computes the projection fingerprint of
// the current log and keeps it for later requests. Core replays the whole log
// for it, so it runs after the account lock is released.
func (s *Store) RefreshSyncV2FingerprintForGeneration(ctx context.Context, userID string, generation int64, now time.Time) error {
	input, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (syncV2FingerprintInput, error) {
		account := syncV2Account{userID: userID, generation: generation, heads: s.syncHeads}
		return readSyncV2FingerprintInput(ctx, db, account, max(now.UTC().UnixMilli(), int64(1)))
	})
	if err != nil {
		return err
	}
	if entry, known := s.syncHeads.fingerprints.get(userID, input.version); known && entry.final {
		return nil
	}
	started := time.Now()
	fingerprint, err := computeSyncV2Fingerprint(ctx, input.payload)
	if err != nil && isTransientSyncV2FingerprintError(ctx, err) {
		finished := now.Add(time.Since(started))
		s.syncHeads.fingerprints.put(userID, input.version, cachedSyncV2Fingerprint{
			retryAfter: finished.Add(syncV2FingerprintRetryBackoff),
		})
		return err
	}
	// Deterministic failures are remembered so idle requests do not repeat them.
	s.syncHeads.fingerprints.put(userID, input.version, cachedSyncV2Fingerprint{
		value: fingerprint,
		final: true,
	})
	return err
}

func isTransientSyncV2FingerprintError(ctx context.Context, err error) bool {
	return ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled)
}

func readSyncV2FingerprintInput(ctx context.Context, db *sql.DB, account syncV2Account, nowMs int64) (syncV2FingerprintInput, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return syncV2FingerprintInput{}, err
	}
	defer tx.Rollback()
	state, err := readSyncLogState(ctx, tx)
	if err != nil {
		return syncV2FingerprintInput{}, err
	}
	headSeq, err := readSyncHeadSeq(ctx, tx, state.compactedSeq)
	if err != nil {
		return syncV2FingerprintInput{}, err
	}
	events, err := querySyncEventsUpTo(ctx, tx, math.MaxInt64)
	if err != nil {
		return syncV2FingerprintInput{}, err
	}
	payload, err := syncReplayPayload(ctx, tx, events, nowMs)
	if err != nil {
		return syncV2FingerprintInput{}, err
	}
	version := syncV2HeadVersion{log: account.logVersion(state), headSeq: headSeq}
	return syncV2FingerprintInput{version: version, payload: payload}, nil
}

// syncReplayPayload is the input Core needs to replay the stored snapshot plus events.
func syncReplayPayload(ctx context.Context, tx *sql.Tx, events []SyncV2Event, nowMs int64) (map[string]any, error) {
	snapshot, err := readSyncSnapshot(ctx, tx)
	if err != nil {
		return nil, err
	}
	if events == nil {
		events = []SyncV2Event{}
	}
	payload := map[string]any{"events": events, "nowMs": nowMs}
	if len(snapshot) > 0 {
		payload["snapshot"] = snapshot
	}
	return payload, nil
}

func computeSyncV2Fingerprint(ctx context.Context, payload map[string]any) (string, error) {
	payload["includeFingerprint"] = true
	var projection map[string]json.RawMessage
	if err := callAccountSharedCore(ctx, "eventLog.reduce.v1", payload, &projection); err != nil {
		return "", err
	}
	// Core omits the value when a device's events have a gap.
	var fingerprint string
	if raw, ok := projection["fingerprint"]; ok {
		if err := json.Unmarshal(raw, &fingerprint); err != nil {
			return "", err
		}
	}
	return fingerprint, nil
}
