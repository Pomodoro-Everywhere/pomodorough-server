package store

import (
	"context"
	"database/sql"
	"errors"
)

var (
	ErrUpgradeRequired = errors.New("sync v2 required")
	ErrCutoverRequired = errors.New("drain legacy changes and supply cutoverRevision")
	ErrSplitHistory    = errors.New("conflicting sync histories require recovery")
)

func beginLegacySync(ctx context.Context, db *sql.DB) (*sql.Tx, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	if err := requireLegacy(ctx, tx); err != nil {
		tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func requireLegacy(ctx context.Context, db schemaVersionReader) error {
	var protocol int
	if err := db.QueryRowContext(ctx, `SELECT protocol FROM sync_log_state WHERE singleton=1`).Scan(&protocol); err != nil {
		return err
	}
	switch protocol {
	case 1:
		return nil
	case 2:
		return ErrUpgradeRequired
	default:
		return ErrSplitHistory
	}
}

// Only a committed revision change can fence a delayed cutover at the same revision.
func cancelCutover(ctx context.Context, tx *sql.Tx, request SyncV2Request) error {
	if request.CutoverRevision == nil || *request.CutoverRevision < 0 || request.KeepEventLog || len(request.Push) != 0 {
		return ErrInvalidSyncV2Request
	}
	if err := requireLegacy(ctx, tx); err != nil {
		return err
	}
	var revision int64
	if err := tx.QueryRowContext(ctx, `SELECT revision FROM account_state WHERE singleton=1`).Scan(&revision); err != nil {
		return err
	}
	if revision != *request.CutoverRevision {
		return ErrRevisionConflict
	}
	next, err := nextSyncRevision(revision, true)
	if err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_state SET revision=? WHERE singleton=1`, next); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	return ErrRevisionConflict
}

// A split account requires an explicit choice. Keep both histories on disk;
// only the event log may advance after the operator verifies both versions.
func prepareEventLog(ctx context.Context, tx *sql.Tx, request SyncV2Request) error {
	if request.CancelCutover {
		return cancelCutover(ctx, tx, request)
	}
	if !request.KeepEventLog {
		return enterEventLog(ctx, tx, request.CutoverRevision, false)
	}
	if request.CutoverRevision == nil || request.ExpectedLogEpoch <= 0 ||
		request.AfterSeq != 0 || len(request.Push) != 0 {
		return ErrInvalidSyncV2Request
	}
	result, err := tx.ExecContext(ctx, `UPDATE sync_log_state SET protocol=2
		WHERE singleton=1 AND protocol IN (0,2) AND log_epoch=?
		AND (SELECT revision FROM account_state WHERE singleton=1)=?`,
		request.ExpectedLogEpoch, *request.CutoverRevision)
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil {
		return err
	}
	if count != 1 {
		return ErrRevisionConflict
	}
	return nil
}

// The first v2 transaction owns the transition. A retry after a lost response
// must never regenerate origin sequences or replace an already published log.
func enterEventLog(ctx context.Context, tx *sql.Tx, drained *int64, reset bool) error {
	var protocol int
	var revision int64
	if err := tx.QueryRowContext(ctx, `SELECT protocol, revision FROM sync_log_state CROSS JOIN account_state
		WHERE sync_log_state.singleton=1 AND account_state.singleton=1`).Scan(&protocol, &revision); err != nil {
		return err
	}
	switch protocol {
	case 0:
		return ErrSplitHistory
	case 2:
		return nil
	}
	if revision > 0 && (drained == nil || reset) {
		return ErrCutoverRequired
	}
	if drained != nil && *drained != revision {
		return ErrRevisionConflict
	}
	// Only unpublished migration rows exist in protocol 1. Rebuild inside
	// the write transaction to capture edits and replacements since upgrade.
	if _, err := tx.ExecContext(ctx, `DELETE FROM sync_events`); err != nil {
		return err
	}
	if err := backfillSyncEvents(ctx, tx); err != nil {
		return err
	}
	_, err := tx.ExecContext(ctx, `UPDATE sync_log_state SET protocol=2 WHERE singleton=1`)
	return err
}
