package store

import (
	"context"
	"database/sql"
	"fmt"

	"pomodorough/internal/timer"
)

func detectTimerProjectionChange(
	ctx context.Context,
	source databaseQueryer,
	reduced cachedReductionResult,
) (bool, []timer.Session, error) {
	if reduced.timerExactHit {
		return false, nil, nil
	}
	persistedCurrentID, err := loadCurrentTimerProjectionID(ctx, source)
	if err != nil {
		return false, nil, err
	}
	persistedSessions, err := loadTimerSessionProjection(ctx, source, len(reduced.reduction.timer.Sessions))
	if err != nil {
		return false, nil, err
	}
	currentID := ""
	if reduced.reduction.timer.Canonical != nil {
		currentID = reduced.reduction.timer.Canonical.ID
	}
	changed := persistedCurrentID != currentID || !sameTimerSessionProjection(persistedSessions, reduced.reduction.timer.Sessions)
	return changed, persistedSessions, nil
}

func persistSyncReduction(
	ctx context.Context,
	tx *sql.Tx,
	reduced cachedReductionResult,
	revision int64,
	appliedChanged, projectionChanged bool,
	persistedSessions []timer.Session,
) error {
	if reduced.timerExactHit && !appliedChanged && !projectionChanged {
		return nil
	}
	return persistReductionDiff(ctx, tx, reduced, revision, projectionChanged, persistedSessions)
}

func persistReductionDiff(
	ctx context.Context,
	tx *sql.Tx,
	reduced cachedReductionResult,
	revision int64,
	projectionChanged bool,
	persistedSessions []timer.Session,
) error {
	if err := validateCanonicalRevision(revision); err != nil {
		return err
	}
	if err := persistCommandOutcomesDiff(ctx, tx, reduced.reduction.timer.Outcomes, reduced.deltaCommandIDs); err != nil {
		return err
	}
	if projectionChanged {
		if err := persistTimerSessionsDiff(ctx, tx, persistedSessions, reduced.reduction.timer.Sessions); err != nil {
			return err
		}
	}
	var currentTimerID any
	currentIDStr := ""
	if reduced.reduction.timer.Canonical != nil {
		currentTimerID = reduced.reduction.timer.Canonical.ID
		currentIDStr = reduced.reduction.timer.Canonical.ID
	}
	if revision == reduced.fingerprint.revision && currentIDStr == reduced.fingerprint.currentTimerID {
		return nil
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_state SET revision = ?, current_timer_id = ? WHERE singleton = 1`, revision, currentTimerID); err != nil {
		return fmt.Errorf("save account state: %w", err)
	}
	return nil
}

func persistCommandOutcomesDiff(
	ctx context.Context,
	tx *sql.Tx,
	outcomes map[string]timer.Outcome,
	deltaCommandIDs []string,
) error {
	if len(outcomes) == 0 {
		return nil
	}
	if deltaCommandIDs != nil {
		return upsertOutcomeIDs(ctx, tx, outcomes, deltaCommandIDs)
	}
	existing, err := loadExistingCommandOutcomes(ctx, tx, len(outcomes))
	if err != nil {
		return err
	}
	changed := make([]string, 0)
	for commandID, outcome := range outcomes {
		if prev, ok := existing[commandID]; !ok || prev != outcome {
			changed = append(changed, commandID)
		}
	}
	return upsertOutcomeIDs(ctx, tx, outcomes, changed)
}

func loadExistingCommandOutcomes(ctx context.Context, source queryer, capacity int) (map[string]timer.Outcome, error) {
	rows, err := source.QueryContext(ctx, `SELECT command_id, outcome, reason FROM command_outcomes`)
	if err != nil {
		return nil, fmt.Errorf("read command outcomes: %w", err)
	}
	defer rows.Close()
	existing := make(map[string]timer.Outcome, capacity)
	for rows.Next() {
		var commandID string
		var outcome timer.Outcome
		if err := rows.Scan(&commandID, &outcome.Outcome, &outcome.Reason); err != nil {
			return nil, fmt.Errorf("scan command outcome: %w", err)
		}
		existing[commandID] = outcome
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate command outcomes: %w", err)
	}
	return existing, nil
}

func upsertOutcomeIDs(ctx context.Context, tx *sql.Tx, outcomes map[string]timer.Outcome, commandIDs []string) error {
	if len(commandIDs) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO command_outcomes(command_id, outcome, reason) VALUES (?, ?, ?)
		ON CONFLICT(command_id) DO UPDATE SET outcome = excluded.outcome, reason = excluded.reason`)
	if err != nil {
		return fmt.Errorf("prepare command outcome save: %w", err)
	}
	defer stmt.Close()
	for _, commandID := range commandIDs {
		outcome := outcomes[commandID]
		if _, err := stmt.ExecContext(ctx, commandID, outcome.Outcome, outcome.Reason); err != nil {
			return fmt.Errorf("save command outcome: %w", err)
		}
	}
	return nil
}

func persistTimerSessionsDiff(ctx context.Context, tx *sql.Tx, persisted, reduced []timer.Session) error {
	if len(reduced) == 0 {
		if len(persisted) == 0 {
			return nil
		}
		if _, err := tx.ExecContext(ctx, `DELETE FROM timer_sessions`); err != nil {
			return fmt.Errorf("clear timer projection: %w", err)
		}
		return nil
	}
	toDelete, toUpsert := diffTimerSessions(persisted, reduced)
	if err := deleteTimerSessionIDs(ctx, tx, toDelete); err != nil {
		return err
	}
	return upsertTimerSessions(ctx, tx, toUpsert)
}

func diffTimerSessions(persisted, reduced []timer.Session) ([]string, []timer.Session) {
	var toDelete []string
	var toUpsert []timer.Session
	i, j := 0, 0
	for i < len(persisted) && j < len(reduced) {
		switch {
		case persisted[i].TimerID < reduced[j].TimerID:
			toDelete = append(toDelete, persisted[i].TimerID)
			i++
		case persisted[i].TimerID > reduced[j].TimerID:
			toUpsert = append(toUpsert, reduced[j])
			j++
		default:
			if !sameTimerSession(persisted[i], reduced[j]) {
				toUpsert = append(toUpsert, reduced[j])
			}
			i++
			j++
		}
	}
	for ; i < len(persisted); i++ {
		toDelete = append(toDelete, persisted[i].TimerID)
	}
	for ; j < len(reduced); j++ {
		toUpsert = append(toUpsert, reduced[j])
	}
	return toDelete, toUpsert
}

func sameTimerSession(stored, session timer.Session) bool {
	return stored.TimerID == session.TimerID && stored.TaskID == session.TaskID && stored.Phase == session.Phase &&
		stored.Status == session.Status && stored.PlannedDurationMs == session.PlannedDurationMs &&
		stored.ElapsedAtAnchorMs == session.ElapsedAtAnchorMs && sameProjectedTime(stored.AnchorAt, session.AnchorAt) &&
		sameProjectedTime(stored.StartedAt, session.StartedAt) && sameProjectedTime(stored.EndedAt, session.EndedAt) &&
		stored.LastCommandID == session.LastCommandID && stored.TerminalCommandID == session.TerminalCommandID &&
		stored.SupersededByTimerID == session.SupersededByTimerID && stored.OpenEnded == session.OpenEnded
}

func deleteTimerSessionIDs(ctx context.Context, tx *sql.Tx, timerIDs []string) error {
	if len(timerIDs) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `DELETE FROM timer_sessions WHERE timer_id = ?`)
	if err != nil {
		return fmt.Errorf("prepare timer projection delete: %w", err)
	}
	defer stmt.Close()
	for _, id := range timerIDs {
		if _, err := stmt.ExecContext(ctx, id); err != nil {
			return fmt.Errorf("delete timer projection: %w", err)
		}
	}
	return nil
}

func upsertTimerSessions(ctx context.Context, tx *sql.Tx, sessions []timer.Session) error {
	if len(sessions) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO timer_sessions(
		timer_id, task_id, phase, status, planned_duration_ms, elapsed_at_anchor_ms, anchor_at_ms, started_at_ms,
		ended_at_ms, last_command_id, terminal_command_id, superseded_by_timer_id, open_ended
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
	ON CONFLICT(timer_id) DO UPDATE SET
		task_id = excluded.task_id, phase = excluded.phase, status = excluded.status,
		planned_duration_ms = excluded.planned_duration_ms, elapsed_at_anchor_ms = excluded.elapsed_at_anchor_ms,
		anchor_at_ms = excluded.anchor_at_ms, started_at_ms = excluded.started_at_ms,
		ended_at_ms = excluded.ended_at_ms, last_command_id = excluded.last_command_id,
		terminal_command_id = excluded.terminal_command_id, superseded_by_timer_id = excluded.superseded_by_timer_id,
		open_ended = excluded.open_ended`)
	if err != nil {
		return fmt.Errorf("prepare timer projection save: %w", err)
	}
	defer stmt.Close()
	for _, session := range sessions {
		if _, err := stmt.ExecContext(ctx,
			session.TimerID, nullString(session.TaskID), session.Phase, session.Status, session.PlannedDurationMs, session.ElapsedAtAnchorMs,
			session.AnchorAt.UnixMilli(), session.StartedAt.UnixMilli(), unixMilli(session.EndedAt), session.LastCommandID,
			nullString(session.TerminalCommandID), nullString(session.SupersededByTimerID),
			session.OpenEnded,
		); err != nil {
			return fmt.Errorf("save timer projection: %w", err)
		}
	}
	return nil
}
