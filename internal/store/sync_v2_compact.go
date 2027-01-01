package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"
)

type CompactionPolicy struct {
	TriggerRowCount     int
	MinTailEvents       int
	MaxUncompactedRows  int
	ActiveDeviceWindow  time.Duration
	SealHistoryBeforeMs int64
	// KeepRecent holds back the events of this last stretch of time and all that
	// follow them. Zero holds back none.
	KeepRecent time.Duration
}

func defaultCompactionPolicy() CompactionPolicy {
	return CompactionPolicy{
		TriggerRowCount:    1000,
		MinTailEvents:      200,
		MaxUncompactedRows: 5000,
		ActiveDeviceWindow: 30 * 24 * time.Hour,
		KeepRecent:         PhaseEndLookback,
	}
}

// historySealCutoffMs is the start of the UTC month that lies sealAfterDays back.
// A whole-month cutoff seals each month once instead of rewriting its segment at
// every compaction. Zero days turns sealing off.
func historySealCutoffMs(now time.Time, sealAfterDays int) int64 {
	if sealAfterDays <= 0 {
		return 0
	}
	oldest := now.UTC().AddDate(0, 0, -sealAfterDays)
	return max(time.Date(oldest.Year(), oldest.Month(), 1, 0, 0, 0, 0, time.UTC).UnixMilli(), 0)
}

// CompactSyncV2DefaultForGeneration runs log compaction with the default policy.
// History older than sealAfterDays moves into segments; zero keeps it in the snapshot.
func (s *Store) CompactSyncV2DefaultForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	now time.Time,
	sealAfterDays int,
) (int64, error) {
	policy := defaultCompactionPolicy()
	policy.SealHistoryBeforeMs = historySealCutoffMs(now, sealAfterDays)
	return s.CompactSyncV2ForGeneration(ctx, userID, generation, now, policy)
}

// CompactSyncV2ForGeneration runs log compaction explicitly under a given policy.
func (s *Store) CompactSyncV2ForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	now time.Time,
	policy CompactionPolicy,
) (int64, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (int64, error) {
		return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (int64, error) {
			tx, err := db.BeginTx(sessionCtx, nil)
			if err != nil {
				return 0, err
			}
			defer tx.Rollback()
			if err := requireLegacy(sessionCtx, tx); err != ErrUpgradeRequired {
				return 0, err
			}
			state, err := readSyncLogState(sessionCtx, tx)
			if err != nil {
				return 0, err
			}
			updated, err := maybeCompactSyncEventsTx(sessionCtx, tx, state, max(now.UTC().UnixMilli(), int64(1)), policy)
			if err != nil {
				return 0, err
			}
			if err := tx.Commit(); err != nil {
				return 0, err
			}
			return updated.compactedSeq, nil
		})
	})
}

func syncNeedsCompactionTx(ctx context.Context, tx *sql.Tx, state syncLogStateRow, nowMs int64, policy CompactionPolicy) (bool, error) {
	if policy.TriggerRowCount <= 0 {
		return false, nil
	}
	var rowCount int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM sync_events`).Scan(&rowCount); err != nil {
		return false, err
	}
	if rowCount < policy.TriggerRowCount {
		return false, nil
	}
	cutoff, err := computeCompactionCutoff(ctx, tx, state.compactedSeq, rowCount, nowMs, policy)
	if err != nil {
		return false, err
	}
	return cutoff > state.compactedSeq, nil
}

func maybeCompactSyncEventsTx(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	nowMs int64,
	policy CompactionPolicy,
) (syncLogStateRow, error) {
	var rowCount int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM sync_events`).Scan(&rowCount); err != nil {
		return state, err
	}
	if policy.TriggerRowCount <= 0 || rowCount < policy.TriggerRowCount {
		return state, nil
	}
	cutoffSeq, err := computeCompactionCutoff(ctx, tx, state.compactedSeq, rowCount, nowMs, policy)
	if err != nil || cutoffSeq <= state.compactedSeq {
		return state, err
	}
	return executeCompactionTx(ctx, tx, state, cutoffSeq, nowMs, policy.SealHistoryBeforeMs)
}

func computeCompactionCutoff(
	ctx context.Context,
	tx *sql.Tx,
	compactedSeq int64,
	rowCount int,
	nowMs int64,
	policy CompactionPolicy,
) (int64, error) {
	tailCutoff, err := tailSafeCutoffSeq(ctx, tx, policy.MinTailEvents)
	if err != nil || tailCutoff <= compactedSeq {
		return compactedSeq, err
	}
	// Hard cap: if uncompacted rows exceed MaxUncompactedRows, compact up to
	// tailCutoff even if a long-offline device hasn't synced yet or the events
	// are recent.
	if policy.MaxUncompactedRows > 0 && rowCount >= policy.MaxUncompactedRows {
		return tailCutoff, nil
	}
	tailCutoff, err = cutoffBeforeRecentEvents(ctx, tx, tailCutoff, nowMs, policy.KeepRecent)
	if err != nil {
		return compactedSeq, err
	}
	activeSinceMs := nowMs - policy.ActiveDeviceWindow.Milliseconds()
	var minActive sql.NullInt64
	err = tx.QueryRowContext(
		ctx,
		`SELECT MIN(c.last_synced_seq)
		 FROM sync_device_cursors c
		 LEFT JOIN devices d ON d.id = c.device_id
		 WHERE c.last_seen_at_ms >= ? AND (d.revoked_at_ms IS NULL)`,
		activeSinceMs,
	).Scan(&minActive)
	if err != nil {
		return compactedSeq, err
	}
	if !minActive.Valid {
		return tailCutoff, nil
	}
	return min(tailCutoff, minActive.Int64), nil
}

func cutoffBeforeRecentEvents(ctx context.Context, tx *sql.Tx, cutoffSeq, nowMs int64, keep time.Duration) (int64, error) {
	if keep <= 0 {
		return cutoffSeq, nil
	}
	var firstRecent sql.NullInt64
	err := tx.QueryRowContext(
		ctx,
		`SELECT MIN(seq) FROM sync_events WHERE seq <= ? AND at_ms >= ?`,
		cutoffSeq, nowMs-keep.Milliseconds(),
	).Scan(&firstRecent)
	if err != nil || !firstRecent.Valid {
		return cutoffSeq, err
	}
	return firstRecent.Int64 - 1, nil
}

func tailSafeCutoffSeq(ctx context.Context, tx *sql.Tx, minTail int) (int64, error) {
	var cutoff sql.NullInt64
	offset := max(minTail, 0)
	err := tx.QueryRowContext(
		ctx,
		`SELECT seq FROM sync_events ORDER BY seq DESC LIMIT 1 OFFSET ?`,
		offset,
	).Scan(&cutoff)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	return cutoff.Int64, nil
}

func executeCompactionTx(
	ctx context.Context,
	tx *sql.Tx,
	state syncLogStateRow,
	cutoffSeq int64,
	nowMs int64,
	sealHistoryBeforeMs int64,
) (syncLogStateRow, error) {
	events, err := querySyncEventsUpTo(ctx, tx, cutoffSeq)
	if err != nil || len(events) == 0 {
		return state, err
	}
	payload, err := syncReplayPayload(ctx, tx, events, nowMs)
	if err != nil {
		return state, err
	}
	if sealHistoryBeforeMs > 0 {
		payload["sealHistoryBeforeMs"] = sealHistoryBeforeMs
	}
	payload["compactedUpToSeq"] = cutoffSeq
	out, err := compactWithSealedHistoryTx(ctx, tx, payload)
	if err != nil {
		return state, err
	}
	compactedEvents, compactedSeqs, nextCompactedSeq := selectCompactedEvents(events, out.UncompactedEventIDs, state.compactedSeq)
	if len(compactedSeqs) == 0 {
		return state, nil
	}
	if err := recordCompactedReceiptsTx(ctx, tx, compactedEvents); err != nil {
		return state, err
	}
	if err := persistSyncV2SegmentsTx(ctx, tx, out.EmittedSegments); err != nil {
		return state, err
	}
	if _, err := tx.ExecContext(
		ctx,
		`UPDATE sync_log_state SET compacted_seq = ?, compacted_at_ms = ?, snapshot_json = ? WHERE singleton = 1`,
		nextCompactedSeq, nowMs, string(out.Snapshot),
	); err != nil {
		return state, fmt.Errorf("persist compacted snapshot: %w", err)
	}
	if err := deleteSyncEventsBySeq(ctx, tx, compactedSeqs); err != nil {
		return state, err
	}
	state.compactedSeq = nextCompactedSeq
	state.compactedAtMs = nowMs
	return state, nil
}

// compactionSaveReserve is the part of a compaction's time budget kept for writing
// its result.
const compactionSaveReserve = 15 * time.Second

type syncV2CompactionResult struct {
	Snapshot            json.RawMessage        `json:"snapshot"`
	UncompactedEventIDs []string               `json:"uncompactedEventIds"`
	EmittedSegments     []SyncV2EmittedSegment `json:"emittedSegments"`
	// Every segment to pass to the next call, so that Core can fold in the events
	// that it holds back. Absent when no segment would help.
	RequiredSegmentIDs []string `json:"historyRequiredSegmentIds"`
}

func compactSyncV2(ctx context.Context, payload map[string]any) (syncV2CompactionResult, error) {
	var out syncV2CompactionResult
	if err := callAccountSharedCore(ctx, "eventLog.compact.v1", payload, &out); err != nil {
		return out, fmt.Errorf("compact sync events via core: %w", err)
	}
	return out, nil
}

// compactWithSealedHistoryTx passes only the sealed segments that Core asks for, because
// all of them together can be larger than Core accepts. A restored segment can show that
// one more is needed, so the list grows until Core asks for nothing.
func compactWithSealedHistoryTx(ctx context.Context, tx *sql.Tx, payload map[string]any) (syncV2CompactionResult, error) {
	out, err := compactSyncV2(ctx, payload)
	if err != nil {
		return out, err
	}
	restoreCtx, cancel := withoutCompactionSaveReserve(ctx)
	defer cancel()
	supplied := 0
	for len(out.RequiredSegmentIDs) > 0 {
		next, err := compactWithSegmentsTx(restoreCtx, tx, payload, out.RequiredSegmentIDs, supplied)
		if err != nil {
			// The last result is valid and keeps the held events in the log. Failing here
			// would stop compaction for this account for good.
			slog.WarnContext(ctx, "compaction without sealed history; late events stay in the log",
				"held_events", len(out.UncompactedEventIDs), "segments", len(out.RequiredSegmentIDs), "error", err)
			return out, nil
		}
		supplied = len(out.RequiredSegmentIDs)
		out = next
	}
	return out, nil
}

func compactWithSegmentsTx(
	ctx context.Context,
	tx *sql.Tx,
	payload map[string]any,
	segmentIDs []string,
	supplied int,
) (syncV2CompactionResult, error) {
	if len(segmentIDs) <= supplied {
		return syncV2CompactionResult{}, errors.New("core asks for the same history segments again")
	}
	segments, err := loadSyncV2SegmentBodiesTx(ctx, tx, segmentIDs)
	if err != nil {
		return syncV2CompactionResult{}, err
	}
	payload["segments"] = segments
	return compactSyncV2(ctx, payload)
}

// withoutCompactionSaveReserve stops early enough to save the last result when a large
// account makes the next Core call too slow.
func withoutCompactionSaveReserve(ctx context.Context) (context.Context, context.CancelFunc) {
	if deadline, ok := ctx.Deadline(); ok {
		return context.WithDeadline(ctx, deadline.Add(-compactionSaveReserve))
	}
	return ctx, func() {}
}

func selectCompactedEvents(events []SyncV2Event, uncompactedIDs []string, prevCompactedSeq int64) ([]SyncV2Event, []int64, int64) {
	keep := make(map[string]struct{}, len(uncompactedIDs))
	for _, id := range uncompactedIDs {
		keep[id] = struct{}{}
	}
	compacted := make([]SyncV2Event, 0, len(events))
	seqs := make([]int64, 0, len(events))
	maxSeq := prevCompactedSeq
	for _, ev := range events {
		if _, retained := keep[ev.ID]; retained {
			continue
		}
		compacted = append(compacted, ev)
		seqs = append(seqs, ev.Seq)
		if ev.Seq > maxSeq {
			maxSeq = ev.Seq
		}
	}
	return compacted, seqs, maxSeq
}

func deleteSyncEventsBySeq(ctx context.Context, tx *sql.Tx, seqs []int64) error {
	stmt, err := tx.PrepareContext(ctx, `DELETE FROM sync_events WHERE seq = ?`)
	if err != nil {
		return fmt.Errorf("prepare prune compacted sync events: %w", err)
	}
	defer stmt.Close()
	for _, seq := range seqs {
		if _, err := stmt.ExecContext(ctx, seq); err != nil {
			return fmt.Errorf("prune compacted sync event %d: %w", seq, err)
		}
	}
	return nil
}

func querySyncEventsUpTo(ctx context.Context, tx *sql.Tx, cutoffSeq int64) ([]SyncV2Event, error) {
	rows, err := tx.QueryContext(
		ctx,
		`SELECT seq, id, device_id, origin_seq, at_ms, action_json
		 FROM sync_events WHERE seq <= ? ORDER BY seq ASC`,
		cutoffSeq,
	)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var events []SyncV2Event
	for rows.Next() {
		var ev SyncV2Event
		var actionStr string
		if err := rows.Scan(&ev.Seq, &ev.ID, &ev.DeviceID, &ev.OriginSeq, &ev.AtMs, &actionStr); err != nil {
			return nil, err
		}
		ev.Action = json.RawMessage(actionStr)
		events = append(events, ev)
	}
	return events, rows.Err()
}
