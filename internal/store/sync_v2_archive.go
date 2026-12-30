package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"
)

const (
	syncArchiveRetention = 30 * 24 * time.Hour
	// A device stuck in a reset loop must not push the one useful archive out,
	// so a full account refuses further resets instead of dropping the oldest.
	maxSyncArchives = 5
)

var (
	ErrSyncV2ArchiveLimit    = errors.New("too many recent sync resets; wait for the oldest archive to expire")
	ErrSyncV2ArchiveNotFound = errors.New("sync archive not found")
)

// SyncV2Archive describes a log that a reset or a restore replaced.
type SyncV2Archive struct {
	LogEpoch     int64 `json:"logEpoch"`
	ArchivedAtMs int64 `json:"archivedAtMs"`
	ExpiresAtMs  int64 `json:"expiresAtMs"`
	HeadSeq      int64 `json:"headSeq"`
	EventCount   int64 `json:"eventCount"`
	HasSnapshot  bool  `json:"hasSnapshot"`
}

type SyncV2RestoreRequest struct {
	DeviceID         string `json:"deviceId"`
	ArchivedLogEpoch int64  `json:"archivedLogEpoch"`
	ExpectedLogEpoch int64  `json:"expectedLogEpoch"`
}

func (s *Store) SyncV2ArchivesForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	now time.Time,
) ([]SyncV2Archive, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) ([]SyncV2Archive, error) {
		rows, err := db.QueryContext(ctx, `SELECT log_epoch, archived_at_ms, head_seq, snapshot_json IS NOT NULL,
				(SELECT COUNT(*) FROM sync_archived_events e WHERE e.log_epoch = a.log_epoch)
			FROM sync_log_archives a WHERE archived_at_ms > ? ORDER BY log_epoch DESC`, syncArchiveCutoff(now.UnixMilli()))
		if err != nil {
			return nil, fmt.Errorf("list sync archives: %w", err)
		}
		defer rows.Close()
		archives := make([]SyncV2Archive, 0)
		for rows.Next() {
			var archive SyncV2Archive
			if err := rows.Scan(&archive.LogEpoch, &archive.ArchivedAtMs, &archive.HeadSeq,
				&archive.HasSnapshot, &archive.EventCount); err != nil {
				return nil, err
			}
			archive.ExpiresAtMs = archive.ArchivedAtMs + syncArchiveRetention.Milliseconds()
			archives = append(archives, archive)
		}
		return archives, rows.Err()
	})
}

// RestoreSyncV2ForGeneration swaps the current log with an archived one. The
// epoch still moves forward, so devices take the same path as after a reset.
func (s *Store) RestoreSyncV2ForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	request SyncV2RestoreRequest,
	now time.Time,
) (SyncV2Result, error) {
	if err := validateSyncV2RestoreRequest(request); err != nil {
		return SyncV2Result{}, err
	}
	nowMs := max(now.UTC().UnixMilli(), int64(1))
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncV2Result, error) {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return SyncV2Result{}, fmt.Errorf("begin sync v2 restore: %w", err)
		}
		defer tx.Rollback()
		if err := enterEventLog(ctx, tx, nil, true); err != nil {
			return SyncV2Result{}, err
		}
		result, err := executeSyncV2RestoreTx(ctx, tx, request, nowMs)
		if err != nil {
			return SyncV2Result{}, err
		}
		if err := tx.Commit(); err != nil {
			return SyncV2Result{}, fmt.Errorf("commit sync v2 restore: %w", err)
		}
		return result, nil
	})
}

func validateSyncV2RestoreRequest(request SyncV2RestoreRequest) error {
	if err := validateSyncV2ResetRequest(SyncV2ResetRequest{
		DeviceID: request.DeviceID, ExpectedLogEpoch: request.ExpectedLogEpoch,
	}); err != nil {
		return err
	}
	if request.ExpectedLogEpoch == 0 {
		return fmt.Errorf("%w: expectedLogEpoch is required", ErrInvalidSyncV2Request)
	}
	if request.ArchivedLogEpoch < 1 || request.ArchivedLogEpoch > MaxSafeRevision {
		return fmt.Errorf("%w: invalid archivedLogEpoch", ErrInvalidSyncV2Request)
	}
	return nil
}

func executeSyncV2RestoreTx(
	ctx context.Context,
	tx *sql.Tx,
	request SyncV2RestoreRequest,
	nowMs int64,
) (SyncV2Result, error) {
	state, err := readSyncLogState(ctx, tx)
	if err != nil {
		return SyncV2Result{}, err
	}
	if request.ExpectedLogEpoch != state.logEpoch {
		return SyncV2Result{}, ErrSyncV2EpochMismatch
	}
	// The copy below adds the current epoch, which is not an archive yet.
	if request.ArchivedLogEpoch >= state.logEpoch {
		return SyncV2Result{}, ErrSyncV2ArchiveNotFound
	}
	if err := purgeExpiredSyncArchives(ctx, tx, nowMs); err != nil {
		return SyncV2Result{}, err
	}
	if err := ensureSyncArchiveExists(ctx, tx, request.ArchivedLogEpoch); err != nil {
		return SyncV2Result{}, err
	}
	if err := copySyncLogToArchive(ctx, tx, state, nowMs); err != nil {
		return SyncV2Result{}, err
	}
	if err := clearSyncLogForReset(ctx, tx, state.logEpoch+1); err != nil {
		return SyncV2Result{}, err
	}
	if err := takeSyncLogFromArchive(ctx, tx, request.ArchivedLogEpoch); err != nil {
		return SyncV2Result{}, err
	}
	restored, err := readSyncLogState(ctx, tx)
	if err != nil {
		return SyncV2Result{}, err
	}
	// Read directly: this transaction changed the prefix, so it must not fill the cache.
	snapshot, err := readSyncSnapshot(ctx, tx)
	if err != nil {
		return SyncV2Result{}, err
	}
	result, err := buildSyncV2Result(ctx, tx, restored, compactedVectorClock(snapshot), SyncV2Request{
		DeviceID: request.DeviceID, ExpectedLogEpoch: state.logEpoch,
	}, []SyncV2Ack{}, true, nowMs)
	result.HasTimerChange = true
	return result, err
}

func ensureSyncArchiveExists(ctx context.Context, tx *sql.Tx, archivedEpoch int64) error {
	var exists int
	err := tx.QueryRowContext(
		ctx,
		`SELECT 1 FROM sync_log_archives WHERE log_epoch = ?`,
		archivedEpoch,
	).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return ErrSyncV2ArchiveNotFound
	}
	if err != nil {
		return fmt.Errorf("check sync archive: %w", err)
	}
	return nil
}

// archiveSyncLogForReset keeps the log a reset is about to clear.
func archiveSyncLogForReset(ctx context.Context, tx *sql.Tx, state syncLogStateRow, nowMs int64) error {
	if err := purgeExpiredSyncArchives(ctx, tx, nowMs); err != nil {
		return err
	}
	headSeq, err := readSyncHeadSeq(ctx, tx, state.compactedSeq)
	if err != nil || headSeq == 0 {
		return err
	}
	var archives int
	if err := tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM sync_log_archives`).Scan(&archives); err != nil {
		return err
	}
	if archives >= maxSyncArchives {
		return ErrSyncV2ArchiveLimit
	}
	return copySyncLogToArchive(ctx, tx, state, nowMs)
}

// copySyncLogToArchive skips an empty log, which has nothing to restore.
func copySyncLogToArchive(ctx context.Context, tx *sql.Tx, state syncLogStateRow, nowMs int64) error {
	headSeq, err := readSyncHeadSeq(ctx, tx, state.compactedSeq)
	if err != nil || headSeq == 0 {
		return err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO sync_log_archives(
			log_epoch, archived_at_ms, head_seq, compacted_seq, compacted_at_ms, snapshot_json)
		SELECT log_epoch, ?, ?, compacted_seq, compacted_at_ms, snapshot_json
			FROM sync_log_state WHERE singleton = 1`, nowMs, headSeq); err != nil {
		return fmt.Errorf("archive sync log: %w", err)
	}
	return execSyncArchiveCopies(ctx, tx, state.logEpoch,
		`INSERT INTO sync_archived_events(log_epoch, seq, id, device_id, origin_seq, at_ms, action_json)
			SELECT ?, seq, id, device_id, origin_seq, at_ms, action_json FROM sync_events`,
		`INSERT INTO sync_archived_receipts(log_epoch, seq, device_id, origin_seq, event_id, payload_hash)
			SELECT ?, seq, device_id, origin_seq, event_id, payload_hash FROM sync_compacted_receipts`,
		`INSERT INTO sync_archived_history_segments(log_epoch, segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json)
			SELECT ?, segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json FROM sync_history_segments`,
	)
}

// takeSyncLogFromArchive moves an archive into the cleared log. Events keep
// their server sequence: AUTOINCREMENT never reissues one, so later events
// still sort after them and the compaction boundary stays valid.
func takeSyncLogFromArchive(ctx context.Context, tx *sql.Tx, archivedEpoch int64) error {
	updated, err := tx.ExecContext(ctx, `UPDATE sync_log_state
		SET (compacted_seq, compacted_at_ms, snapshot_json) = (
			SELECT compacted_seq, compacted_at_ms, snapshot_json FROM sync_log_archives WHERE log_epoch = ?1)
		WHERE singleton = 1 AND EXISTS (SELECT 1 FROM sync_log_archives WHERE log_epoch = ?1)`, archivedEpoch)
	if err != nil {
		return fmt.Errorf("restore sync log state: %w", err)
	}
	count, err := updated.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return ErrSyncV2ArchiveNotFound
	}
	return execSyncArchiveCopies(ctx, tx, archivedEpoch,
		`INSERT INTO sync_events(seq, id, device_id, origin_seq, at_ms, action_json)
			SELECT seq, id, device_id, origin_seq, at_ms, action_json FROM sync_archived_events
			WHERE log_epoch = ? ORDER BY seq`,
		`INSERT INTO sync_compacted_receipts(seq, device_id, origin_seq, event_id, payload_hash)
			SELECT seq, device_id, origin_seq, event_id, payload_hash FROM sync_archived_receipts WHERE log_epoch = ?`,
		`INSERT INTO sync_history_segments(segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json)
			SELECT segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json FROM sync_archived_history_segments WHERE log_epoch = ?`,
		`DELETE FROM sync_log_archives WHERE log_epoch = ?`,
	)
}

func execSyncArchiveCopies(ctx context.Context, tx *sql.Tx, logEpoch int64, statements ...string) error {
	for _, statement := range statements {
		if _, err := tx.ExecContext(ctx, statement, logEpoch); err != nil {
			return fmt.Errorf("copy sync archive: %w", err)
		}
	}
	return nil
}

// purgeExpiredSyncArchives relies on ON DELETE CASCADE for the archived rows.
func purgeExpiredSyncArchives(ctx context.Context, tx *sql.Tx, nowMs int64) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM sync_log_archives WHERE archived_at_ms <= ?`,
		syncArchiveCutoff(nowMs)); err != nil {
		return fmt.Errorf("purge expired sync archives: %w", err)
	}
	return nil
}

func syncArchiveCutoff(nowMs int64) int64 {
	return nowMs - syncArchiveRetention.Milliseconds()
}
