package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"time"
)

type CompactionPolicy struct {
	TriggerRowCount    int
	MinTailEvents      int
	MaxUncompactedRows int
	ActiveDeviceWindow time.Duration
}

func defaultCompactionPolicy() CompactionPolicy {
	return CompactionPolicy{
		TriggerRowCount:    1000,
		MinTailEvents:      200,
		MaxUncompactedRows: 5000,
		ActiveDeviceWindow: 30 * 24 * time.Hour,
	}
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
	return executeCompactionTx(ctx, tx, state, cutoffSeq, nowMs)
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
	// tailCutoff even if a long-offline device hasn't synced yet.
	if policy.MaxUncompactedRows > 0 && rowCount >= policy.MaxUncompactedRows {
		return tailCutoff, nil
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
) (syncLogStateRow, error) {
	events, err := querySyncEventsUpTo(ctx, tx, cutoffSeq)
	if err != nil || len(events) == 0 {
		return state, err
	}
	payload := map[string]any{
		"events":           events,
		"compactedUpToSeq": cutoffSeq,
		"nowMs":            nowMs,
	}
	if state.snapshotJSON.Valid && state.snapshotJSON.String != "" {
		payload["snapshot"] = json.RawMessage(state.snapshotJSON.String)
	}
	var out struct {
		Snapshot json.RawMessage `json:"snapshot"`
	}
	if err := callAccountSharedCore(ctx, "eventLog.compact.v1", payload, &out); err != nil {
		return state, fmt.Errorf("compact sync events via core: %w", err)
	}
	if _, err := tx.ExecContext(
		ctx,
		`UPDATE sync_log_state SET compacted_seq = ?, compacted_at_ms = ?, snapshot_json = ? WHERE singleton = 1`,
		cutoffSeq, nowMs, string(out.Snapshot),
	); err != nil {
		return state, fmt.Errorf("persist compacted snapshot: %w", err)
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM sync_events WHERE seq <= ?`, cutoffSeq); err != nil {
		return state, fmt.Errorf("prune compacted sync events: %w", err)
	}
	state.compactedSeq = cutoffSeq
	state.compactedAtMs = nowMs
	state.snapshotJSON = sql.NullString{String: string(out.Snapshot), Valid: true}
	return state, nil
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
