package store

import (
	"context"
	"database/sql"
	"fmt"
	"maps"
	"slices"
	"time"

	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

type cachedReductionResult struct {
	reduction       accountReduction
	fingerprint     accountFingerprint
	checkpoint      *timerReplayCheckpoint
	timerExactHit   bool
	deltaCommandIDs []string
	baseCanonical   coreHLC
	hasBaseCanon    bool
	newClocks       []coreHLC
}

func (s *Store) reduceAccountWithCache(
	ctx context.Context,
	source databaseQueryer,
	userID string,
	now time.Time,
) (cachedReductionResult, error) {
	fp, err := readAccountFingerprint(ctx, source, s.replaceEpoch.Load())
	if err != nil {
		return cachedReductionResult{}, err
	}
	if err := validateCanonicalRevision(fp.revision); err != nil {
		return cachedReductionResult{}, err
	}
	var cached *cachedAccountProjection
	if entry := s.cache.get(userID); entry != nil && fp.sameAccount(entry.fingerprint) {
		cached = entry
	}
	res := cachedReductionResult{
		fingerprint: fp,
		reduction: accountReduction{
			revision:       fp.revision,
			canonicalFloor: coreHLC{WallMs: fp.canonicalWallMs, Counter: fp.canonicalCounter},
		},
	}
	if cached != nil && cached.hasCanonicalHLC {
		res.baseCanonical = cached.canonicalHLC
		res.hasBaseCanon = true
	}
	changedTimers, timerReused, err := resolveTimerDomain(ctx, source, fp, cached, now, &res)
	if err != nil {
		return cachedReductionResult{}, err
	}
	tasksReused, err := resolveTaskAndCarryDomains(ctx, source, fp, cached, timerReused, changedTimers, &res)
	if err != nil {
		return cachedReductionResult{}, err
	}
	if err := resolveSettingsDomains(ctx, source, fp, cached, tasksReused, &res); err != nil {
		return cachedReductionResult{}, err
	}
	return res, nil
}

func resolveTimerDomain(
	ctx context.Context,
	source databaseQueryer,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	now time.Time,
	res *cachedReductionResult,
) ([]string, bool, error) {
	if cached != nil && fp.timerCommands == cached.fingerprint.timerCommands {
		return resolveUnchangedTimerCommands(ctx, source, fp, cached, now, res)
	}
	if canReplayTimerDelta(fp, cached, now) {
		if changedIDs, ok, err := tryTimerDeltaReplay(ctx, source, fp, cached, now, res); err != nil || ok {
			return changedIDs, false, err
		}
	}
	return fullReduceTimerDomain(ctx, source, now, res)
}

func resolveUnchangedTimerCommands(
	ctx context.Context,
	source databaseQueryer,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	now time.Time,
	res *cachedReductionResult,
) ([]string, bool, error) {
	if timerResultValidAt(cached.timer, cached.timerCheckpoint, now) {
		res.reduction.timer = cloneTimerResult(cached.timer)
		res.checkpoint = cloneTimerCheckpoint(cached.timerCheckpoint)
		res.timerExactHit = isTimerProjectionExactHit(fp, cached)
		return nil, true, nil
	}
	if canAutoCompleteDelta(cached) {
		return runTimerAutoCompleteDelta(ctx, fp, cached, now, res)
	}
	return fullReduceTimerDomain(ctx, source, now, res)
}

func isTimerProjectionExactHit(fp accountFingerprint, cached *cachedAccountProjection) bool {
	return fp.commandOutcomes == int64(len(cached.timer.Outcomes)) &&
		fp.timerSessions == int64(len(cached.timer.Sessions)) &&
		fp.currentTimerID == cached.fingerprint.currentTimerID
}

func canAutoCompleteDelta(cached *cachedAccountProjection) bool {
	return cached.timerCheckpoint != nil &&
		cached.timer.Canonical != nil &&
		cached.timer.Canonical.Status == "running"
}

func canReplayTimerDelta(fp accountFingerprint, cached *cachedAccountProjection, now time.Time) bool {
	if cached == nil || cached.timerCheckpoint == nil {
		return false
	}
	if fp.timerCommands.count <= cached.fingerprint.timerCommands.count || cached.fingerprint.timerCommands.count == 0 {
		return false
	}
	return cached.timerCheckpoint.autoCompletedAt.IsZero() || !now.Before(cached.timerCheckpoint.autoCompletedAt)
}

func fullReduceTimerDomain(
	ctx context.Context,
	source databaseQueryer,
	now time.Time,
	res *cachedReductionResult,
) ([]string, bool, error) {
	commands, err := loadCommands(ctx, source)
	if err != nil {
		return nil, false, err
	}
	res.reduction.commands = commands
	res.hasBaseCanon = false
	reduced, checkpoint, err := reduceTimerWithCheckpoint(ctx, commands, now)
	if err != nil {
		return nil, false, fmt.Errorf("reduce timer with shared core: %w", err)
	}
	res.reduction.timer = reduced
	res.checkpoint = checkpoint
	return nil, false, nil
}

func runTimerAutoCompleteDelta(
	ctx context.Context,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	now time.Time,
	res *cachedReductionResult,
) ([]string, bool, error) {
	reduced, checkpoint, changedIDs, err := replayTimerDelta(ctx, cached.timerCheckpoint, nil, now)
	if err != nil {
		return nil, false, fmt.Errorf("reduce timer with shared core: %w", err)
	}
	res.reduction.timer = reduced
	res.checkpoint = checkpoint
	if fp.commandOutcomes == int64(len(cached.timer.Outcomes)) {
		res.deltaCommandIDs = []string{}
	}
	return changedIDs, false, nil
}

func tryTimerDeltaReplay(
	ctx context.Context,
	source databaseQueryer,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	now time.Time,
	res *cachedReductionResult,
) ([]string, bool, error) {
	expected := fp.timerCommands.count - cached.fingerprint.timerCommands.count
	newCommands, err := loadCommandsAfterRowID(ctx, source, cached.fingerprint.timerCommands.maxRowID)
	if err != nil || int64(len(newCommands)) != expected || len(newCommands) == 0 {
		return nil, false, err
	}
	if !commandsExtendCheckpoint(newCommands, cached.timerCheckpoint) {
		return nil, false, nil
	}
	reduced, checkpoint, changedIDs, err := replayTimerDelta(ctx, cached.timerCheckpoint, newCommands, now)
	if err != nil {
		return nil, false, fmt.Errorf("reduce timer with shared core: %w", err)
	}
	res.reduction.timer = reduced
	res.checkpoint = checkpoint
	if fp.commandOutcomes == int64(len(cached.timer.Outcomes)) {
		res.deltaCommandIDs = make([]string, len(newCommands))
		for i, cmd := range newCommands {
			res.deltaCommandIDs[i] = cmd.ID
		}
	}
	for _, cmd := range newCommands {
		res.newClocks = append(res.newClocks, coreHLC{WallMs: cmd.HLCWallMs, Counter: cmd.HLCCounter})
	}
	return changedIDs, true, nil
}

func commandsExtendCheckpoint(commands []timer.Command, checkpoint *timerReplayCheckpoint) bool {
	for _, cmd := range commands {
		if checkpoint.hasAfter && compareTimerOrder(commandOrderKey(cmd), checkpoint.after) <= 0 {
			return false
		}
		if !checkpoint.autoCompletedAt.IsZero() && cmd.OccurredAt.Before(checkpoint.autoCompletedAt) {
			return false
		}
	}
	return true
}

func resolveTaskAndCarryDomains(
	ctx context.Context,
	source databaseQueryer,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	timerReused bool,
	changedTimers []string,
	res *cachedReductionResult,
) (bool, error) {
	tasksReused := false
	if cached != nil && fp.taskOperations == cached.fingerprint.taskOperations {
		res.reduction.tasks = slices.Clone(cached.tasks)
		res.reduction.winningTaskOperations = maps.Clone(cached.winningTasks)
		res.reduction.taskOperations = slices.Clone(cached.taskOperations)
		tasksReused = true
	} else {
		if err := reduceTaskProjection(ctx, source, &res.reduction); err != nil {
			return false, err
		}
		res.hasBaseCanon = false
	}
	if tasksReused && timerReused && cached != nil && fp.taskOperations == cached.carriedTaskOps {
		res.reduction.returned = cloneReturnedTimer(cached.returned)
		return true, nil
	}
	if tasksReused && len(changedTimers) > 0 && len(changedTimers) <= 32 &&
		cached != nil && fp.taskOperations == cached.carriedTaskOps {
		carried, ok, err := carryDeltaReturnedHistory(
			ctx, callAccountSharedCore, cached.returned, res.reduction.timer, changedTimers, res.reduction.taskOperations,
		)
		if err != nil {
			return false, err
		}
		if ok {
			res.reduction.returned = carried
			return true, nil
		}
	}
	if err := carryReturnedHistory(ctx, callAccountSharedCore, &res.reduction); err != nil {
		return false, err
	}
	return tasksReused, nil
}

func resolveSettingsDomains(
	ctx context.Context,
	source databaseQueryer,
	fp accountFingerprint,
	cached *cachedAccountProjection,
	tasksReused bool,
	res *cachedReductionResult,
) error {
	if cached != nil && fp.durationOperations == cached.fingerprint.durationOperations {
		res.reduction.durations = cached.durations
		res.reduction.winningDurationOperations = maps.Clone(cached.winningDurations)
	} else {
		if err := reduceDurationProjection(ctx, source, &res.reduction); err != nil {
			return err
		}
		res.hasBaseCanon = false
	}
	if cached != nil && fp.autoStartOperations == cached.fingerprint.autoStartOperations {
		res.reduction.autoStartBreaks = cached.autoStartBreaks
		res.reduction.winningAutoStartOperation = cached.winningAutoStart
	} else {
		if err := reduceAutoStartProjection(ctx, source, &res.reduction); err != nil {
			return err
		}
		res.hasBaseCanon = false
	}
	if cached != nil && tasksReused && fp.selectedTaskOps == cached.fingerprint.selectedTaskOps {
		res.reduction.selectedTaskID = cloneStringPointer(cached.selectedTaskID)
		res.reduction.winningSelectedTaskOperation = cached.winningSelected
		return nil
	}
	if err := reduceSelectedTaskProjection(ctx, source, &res.reduction); err != nil {
		return err
	}
	res.hasBaseCanon = false
	return nil
}

func loadCommandsAfterRowID(ctx context.Context, source queryer, afterRowID int64) ([]timer.Command, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, device_sequence, timer_id, task_id, command_type, phase,
		planned_duration_ms, occurred_at, hlc_wall_ms, hlc_counter, observed_elapsed_ms, open_ended
	FROM timer_commands WHERE rowid > ? ORDER BY hlc_wall_ms, hlc_counter, device_id, id`, afterRowID)
	if err != nil {
		return nil, fmt.Errorf("read incremental timer commands: %w", err)
	}
	defer rows.Close()
	return scanTimerCommands(rows)
}

func buildSyncResultFromCached(
	ctx context.Context,
	source databaseQueryer,
	reduced *cachedReductionResult,
	revision int64,
	now time.Time,
	request *SyncRequest,
) (SyncResult, coreHLC, error) {
	canonical, err := computeCanonicalHLC(ctx, source, reduced)
	if err != nil {
		return SyncResult{}, coreHLC{}, err
	}
	server, err := hlcHeadSequenceWithCore(ctx, callAccountSharedCore, now.UnixMilli(), serverHLCObservations(canonical, request))
	if err != nil {
		return SyncResult{}, coreHLC{}, err
	}
	result := normalizeSyncResult(SyncResult{
		Acknowledgements:             []Acknowledgement{},
		TaskAcknowledgements:         []TaskAcknowledgement{},
		DurationAcknowledgements:     []DurationAcknowledgement{},
		AutoStartAcknowledgements:    []AutoStartAcknowledgement{},
		SelectedTaskAcknowledgements: []SelectedTaskAcknowledgement{},
		Revision:                     revision,
		CanonicalTimer:               reduced.reduction.returned.Canonical,
		History:                      nonNilHistory(reduced.reduction.returned.History),
		Tasks:                        reduced.reduction.tasks,
		DurationsMs:                  reduced.reduction.durations,
		AutoStartBreaks:              reduced.reduction.autoStartBreaks,
		SelectedTaskID:               reduced.reduction.selectedTaskID,
		ServerTime:                   now.UTC().Format(time.RFC3339Nano),
		ServerHLCWallMs:              server.WallMs,
		ServerHLCCounter:             server.Counter,
		CanonicalHLCWallMs:           canonical.WallMs,
		CanonicalHLCCounter:          canonical.Counter,
	})
	return result, canonical, nil
}

func computeCanonicalHLC(ctx context.Context, source databaseQueryer, reduced *cachedReductionResult) (coreHLC, error) {
	if reduced.hasBaseCanon {
		floor := reduced.reduction.canonicalFloor
		if len(reduced.newClocks) == 0 && !hlcAfter(floor, reduced.baseCanonical) {
			return reduced.baseCanonical, nil
		}
		seq := func(yield func(coreHLC) bool) {
			if !yield(reduced.baseCanonical) || !yield(floor) {
				return
			}
			for _, clock := range reduced.newClocks {
				if !yield(clock) {
					return
				}
			}
		}
		return hlcHeadSequenceWithCore(ctx, callAccountSharedCore, 0, seq)
	}
	if err := ensureAllReductionClocksLoaded(ctx, source, &reduced.reduction, reduced.fingerprint); err != nil {
		return coreHLC{}, err
	}
	return hlcHeadSequenceWithCore(ctx, callAccountSharedCore, 0, canonicalHLCObservations(reduced.reduction))
}

func loadSliceIfMissing[T any](count int64, dst *[]T, load func() ([]T, error)) error {
	if count == 0 || len(*dst) > 0 {
		return nil
	}
	loaded, err := load()
	if err != nil {
		return err
	}
	*dst = loaded
	return nil
}

func ensureAllReductionClocksLoaded(ctx context.Context, source databaseQueryer, reduction *accountReduction, fp accountFingerprint) error {
	if err := loadSliceIfMissing(fp.timerCommands.count, &reduction.commands, func() ([]timer.Command, error) {
		return loadCommands(ctx, source)
	}); err != nil {
		return err
	}
	if err := loadSliceIfMissing(fp.taskOperations.count, &reduction.taskOperations, func() ([]task.Operation, error) {
		return loadTaskOperations(ctx, source)
	}); err != nil {
		return err
	}
	if err := loadSliceIfMissing(fp.durationOperations.count, &reduction.durationOperations, func() ([]DurationOperation, error) {
		return loadDurationOperations(ctx, source)
	}); err != nil {
		return err
	}
	if err := loadSliceIfMissing(fp.autoStartOperations.count, &reduction.autoStartOperations, func() ([]AutoStartOperation, error) {
		return loadAutoStartOperations(ctx, source)
	}); err != nil {
		return err
	}
	return loadSliceIfMissing(fp.selectedTaskOps.count, &reduction.selectedTaskOperations, func() ([]SelectedTaskOperation, error) {
		return loadSelectedTaskOperations(ctx, source)
	})
}

func (s *Store) storeCachedProjection(userID string, reduced cachedReductionResult, revision int64, canonicalHLC coreHLC) {
	if s.cache == nil {
		return
	}
	fp := reduced.fingerprint
	fp.revision = revision
	if hlcAfter(canonicalHLC, coreHLC{WallMs: fp.canonicalWallMs, Counter: fp.canonicalCounter}) {
		fp.canonicalWallMs = canonicalHLC.WallMs
		fp.canonicalCounter = canonicalHLC.Counter
	}
	fp.currentTimerID = ""
	if reduced.reduction.timer.Canonical != nil {
		fp.currentTimerID = reduced.reduction.timer.Canonical.ID
	}
	fp.commandOutcomes = int64(len(reduced.reduction.timer.Outcomes))
	fp.timerSessions = int64(len(reduced.reduction.timer.Sessions))
	s.cache.put(&cachedAccountProjection{
		userID:           userID,
		fingerprint:      fp,
		timer:            cloneTimerResult(reduced.reduction.timer),
		timerCheckpoint:  cloneTimerCheckpoint(reduced.checkpoint),
		returned:         cloneReturnedTimer(reduced.reduction.returned),
		carriedTaskOps:   fp.taskOperations,
		tasks:            slices.Clone(reduced.reduction.tasks),
		winningTasks:     maps.Clone(reduced.reduction.winningTaskOperations),
		taskOperations:   slices.Clone(reduced.reduction.taskOperations),
		durations:        reduced.reduction.durations,
		winningDurations: maps.Clone(reduced.reduction.winningDurationOperations),
		autoStartBreaks:  reduced.reduction.autoStartBreaks,
		winningAutoStart: reduced.reduction.winningAutoStartOperation,
		selectedTaskID:   cloneStringPointer(reduced.reduction.selectedTaskID),
		winningSelected:  reduced.reduction.winningSelectedTaskOperation,
		canonicalHLC:     canonicalHLC,
		hasCanonicalHLC:  true,
	})
}

func (s *Store) bootstrapReadOnlyFast(ctx context.Context, userID string, generation int64, now time.Time) (SyncResult, bool, error) {
	cached := s.cache.get(userID)
	if cached == nil || !cached.hasCanonicalHLC {
		return SyncResult{}, false, nil
	}
	var matched bool
	var fp accountFingerprint
	_, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		if err := requireLegacy(ctx, db); err != nil {
			return struct{}{}, err
		}
		var readErr error
		fp, readErr = readAccountFingerprint(ctx, db, s.replaceEpoch.Load())
		if readErr != nil {
			return struct{}{}, readErr
		}
		matched = fp.matchesAll(cached.fingerprint) && timerResultValidAt(cached.timer, cached.timerCheckpoint, now)
		return struct{}{}, nil
	})
	if err != nil || !matched {
		return SyncResult{}, false, err
	}
	if err := validateCanonicalRevision(fp.revision); err != nil {
		return SyncResult{}, false, err
	}
	server, err := withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (coreHLC, error) {
		return hlcHeadSequenceWithCore(sessionCtx, callAccountSharedCore, now.UnixMilli(), serverHLCObservations(cached.canonicalHLC, nil))
	})
	if err != nil {
		return SyncResult{}, false, err
	}
	return buildBootstrapFastResult(cached, fp.revision, now, server), true, nil
}

func buildBootstrapFastResult(cached *cachedAccountProjection, revision int64, now time.Time, server coreHLC) SyncResult {
	returned := cloneReturnedTimer(cached.returned)
	return normalizeSyncResult(SyncResult{
		Acknowledgements:             []Acknowledgement{},
		TaskAcknowledgements:         []TaskAcknowledgement{},
		DurationAcknowledgements:     []DurationAcknowledgement{},
		AutoStartAcknowledgements:    []AutoStartAcknowledgement{},
		SelectedTaskAcknowledgements: []SelectedTaskAcknowledgement{},
		Revision:                     revision,
		CanonicalTimer:               returned.Canonical,
		History:                      nonNilHistory(returned.History),
		Tasks:                        slices.Clone(cached.tasks),
		DurationsMs:                  cached.durations,
		AutoStartBreaks:              cached.autoStartBreaks,
		SelectedTaskID:               cloneStringPointer(cached.selectedTaskID),
		ServerTime:                   now.UTC().Format(time.RFC3339Nano),
		ServerHLCWallMs:              server.WallMs,
		ServerHLCCounter:             server.Counter,
		CanonicalHLCWallMs:           cached.canonicalHLC.WallMs,
		CanonicalHLCCounter:          cached.canonicalHLC.Counter,
	})
}

func (s *Store) historyReadOnlyFast(ctx context.Context, userID string, generation int64, now time.Time) ([]timer.HistoryItem, int64, bool, error) {
	cached := s.cache.get(userID)
	if cached == nil {
		return nil, 0, false, nil
	}
	var matched bool
	var revision int64
	_, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		if err := requireLegacy(ctx, db); err != nil {
			return struct{}{}, err
		}
		fp, readErr := readAccountFingerprint(ctx, db, s.replaceEpoch.Load())
		if readErr != nil {
			return struct{}{}, readErr
		}
		revision = fp.revision
		matched = fp.matchesAll(cached.fingerprint) && timerResultValidAt(cached.timer, cached.timerCheckpoint, now)
		return struct{}{}, nil
	})
	if err != nil || !matched {
		return nil, 0, false, err
	}
	if err := validateCanonicalRevision(revision); err != nil {
		return nil, 0, false, err
	}
	return nonNilHistory(cloneHistoryItems(cached.returned.History)), revision, true, nil
}

// StreamRevisionForGeneration returns the account's current revision, falling
// back to full projection materialization only when a running timer may have
// completed or unmaterialized commands exist.
func (s *Store) StreamRevisionForGeneration(ctx context.Context, userID string, generation int64, now time.Time) (int64, bool, error) {
	revision, ok, err := s.streamRevisionReadOnlyFast(ctx, userID, generation, now)
	if err != nil {
		return 0, false, err
	}
	if ok {
		return revision, false, nil
	}
	_, revision, changed, err := s.HistoryForGeneration(ctx, userID, generation, now)
	return revision, changed, err
}

func (s *Store) streamRevisionReadOnlyFast(ctx context.Context, userID string, generation int64, now time.Time) (int64, bool, error) {
	var revision int64
	var ready bool
	_, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		if err := requireLegacy(ctx, db); err != nil {
			return struct{}{}, err
		}
		var readErr error
		revision, ready, readErr = checkStreamRevisionStable(ctx, db, now)
		return struct{}{}, readErr
	})
	if err != nil {
		return 0, false, err
	}
	return revision, ready, nil
}

func checkStreamRevisionStable(ctx context.Context, db *sql.DB, now time.Time) (int64, bool, error) {
	var revision, commandCount, outcomeCount int64
	var currentStatus sql.NullString
	var plannedMs, elapsedMs, anchorMs sql.NullInt64
	var openEnded sql.NullBool
	err := db.QueryRowContext(ctx, `SELECT
		a.revision,
		(SELECT COUNT(*) FROM timer_commands),
		(SELECT COUNT(*) FROM command_outcomes),
		s.status, s.planned_duration_ms, s.elapsed_at_anchor_ms, s.anchor_at_ms, s.open_ended
	FROM account_state a
	LEFT JOIN timer_sessions s ON s.timer_id = a.current_timer_id
	WHERE a.singleton = 1`).Scan(
		&revision, &commandCount, &outcomeCount,
		&currentStatus, &plannedMs, &elapsedMs, &anchorMs, &openEnded,
	)
	if err != nil {
		return 0, false, fmt.Errorf("read stream revision state: %w", err)
	}
	if err := validateCanonicalRevision(revision); err != nil {
		return 0, false, err
	}
	if commandCount != outcomeCount {
		return 0, false, nil
	}
	if currentStatus.Valid && currentStatus.String == "running" {
		remainingMs := elapsedLimitMs(plannedMs.Int64, openEnded.Bool) - elapsedMs.Int64
		if remainingMs <= 0 || now.UnixMilli()+1 >= anchorMs.Int64+remainingMs {
			return 0, false, nil
		}
	}
	return revision, true, nil
}
