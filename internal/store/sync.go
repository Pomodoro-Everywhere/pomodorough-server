package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"time"

	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

type SyncRequest struct {
	DeviceID               string
	LastRevision           int64
	Commands               []timer.Command
	TaskOperations         []task.Operation
	DurationOperations     []DurationOperation
	AutoStartOperations    []AutoStartOperation
	SelectedTaskOperations []SelectedTaskOperation
}

type Acknowledgement struct {
	CommandID string `json:"commandId"`
	Outcome   string `json:"outcome"`
	Reason    string `json:"reason"`
}

type TaskAcknowledgement struct {
	OperationID string `json:"operationId"`
	Outcome     string `json:"outcome"`
	Reason      string `json:"reason"`
}

type DurationOperation struct {
	ID         string
	DeviceID   string
	Phase      string
	DurationMs int64
	OccurredAt time.Time
	HLCWallMs  int64
	HLCCounter int64
}

type DurationAcknowledgement struct {
	OperationID string `json:"operationId"`
	Outcome     string `json:"outcome"`
	Reason      string `json:"reason"`
}

type AutoStartOperation struct {
	ID         string
	DeviceID   string
	Enabled    bool
	OccurredAt time.Time
	HLCWallMs  int64
	HLCCounter int64
}

type AutoStartAcknowledgement struct {
	OperationID string `json:"operationId"`
	Outcome     string `json:"outcome"`
	Reason      string `json:"reason"`
}

type SelectedTaskOperation struct {
	ID         string
	DeviceID   string
	TaskID     *string
	OccurredAt time.Time
	HLCWallMs  int64
	HLCCounter int64
}

type SelectedTaskAcknowledgement struct {
	OperationID string `json:"operationId"`
	Outcome     string `json:"outcome"`
	Reason      string `json:"reason"`
}

type DurationsMs struct {
	Focus      int64 `json:"focus"`
	ShortBreak int64 `json:"short_break"`
	LongBreak  int64 `json:"long_break"`
}

type SyncResult struct {
	Acknowledgements             []Acknowledgement             `json:"acknowledgements"`
	TaskAcknowledgements         []TaskAcknowledgement         `json:"taskAcknowledgements"`
	DurationAcknowledgements     []DurationAcknowledgement     `json:"durationAcknowledgements"`
	AutoStartAcknowledgements    []AutoStartAcknowledgement    `json:"autoStartAcknowledgements"`
	SelectedTaskAcknowledgements []SelectedTaskAcknowledgement `json:"selectedTaskAcknowledgements"`
	Revision                     int64                         `json:"revision"`
	CanonicalTimer               *timer.CanonicalTimer         `json:"canonicalTimer"`
	History                      []timer.HistoryItem           `json:"history"`
	Tasks                        []task.Task                   `json:"tasks"`
	DurationsMs                  DurationsMs                   `json:"durationsMs"`
	AutoStartBreaks              bool                          `json:"autoStartBreaks"`
	SelectedTaskID               *string                       `json:"selectedTaskId"`
	ServerTime                   string                        `json:"serverTime"`
	ServerHLCWallMs              int64                         `json:"serverHlcWallMs"`
	ServerHLCCounter             int64                         `json:"serverHlcCounter"`
	CanonicalHLCWallMs           int64                         `json:"canonicalHlcWallMs"`
	CanonicalHLCCounter          int64                         `json:"canonicalHlcCounter"`
	Changed                      bool                          `json:"-"`
}

func normalizeSyncResult(result SyncResult) SyncResult {
	if result.Acknowledgements == nil {
		result.Acknowledgements = []Acknowledgement{}
	}
	if result.TaskAcknowledgements == nil {
		result.TaskAcknowledgements = []TaskAcknowledgement{}
	}
	if result.DurationAcknowledgements == nil {
		result.DurationAcknowledgements = []DurationAcknowledgement{}
	}
	if result.AutoStartAcknowledgements == nil {
		result.AutoStartAcknowledgements = []AutoStartAcknowledgement{}
	}
	if result.SelectedTaskAcknowledgements == nil {
		result.SelectedTaskAcknowledgements = []SelectedTaskAcknowledgement{}
	}
	if result.History == nil {
		result.History = []timer.HistoryItem{}
	}
	if result.Tasks == nil {
		result.Tasks = []task.Task{}
	}
	return result
}

func normalizeStoredSyncResult(result SyncResult) (SyncResult, error) {
	result = normalizeSyncResult(result)
	if result.ServerHLCWallMs != 0 {
		return result, nil
	}
	serverTime, err := time.Parse(time.RFC3339Nano, result.ServerTime)
	if err != nil {
		return SyncResult{}, fmt.Errorf("decode stored bootstrap server time: %w", err)
	}
	serverWallMs := serverTime.UnixMilli()
	if serverWallMs < 1 || serverWallMs > MaxSafeRevision {
		return SyncResult{}, errors.New("stored bootstrap server time is outside supported range")
	}
	result.ServerHLCWallMs = serverWallMs
	result.ServerHLCCounter = 0
	return result, nil
}

func (s *Store) Sync(ctx context.Context, db *sql.DB, userID string, request SyncRequest, now time.Time) (SyncResult, error) {
	if err := validateUniqueOperationIDs(request); err != nil {
		return SyncResult{}, err
	}
	unlock := s.LockUser(userID)
	defer unlock()
	return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncResult, error) {
		return s.syncLocked(sessionCtx, db, userID, request, now)
	})
}

func (s *Store) SyncForGeneration(ctx context.Context, userID string, generation int64, request SyncRequest, now time.Time) (SyncResult, error) {
	if err := validateUniqueOperationIDs(request); err != nil {
		return SyncResult{}, err
	}
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncResult, error) {
		return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncResult, error) {
			return s.syncLocked(sessionCtx, db, userID, request, now)
		})
	})
}

func (s *Store) syncLocked(ctx context.Context, db *sql.DB, userID string, request SyncRequest, now time.Time) (SyncResult, error) {
	tx, err := beginLegacySync(ctx, db)
	if err != nil {
		return SyncResult{}, fmt.Errorf("begin sync: %w", err)
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO devices(id, platform, created_at_ms, last_seen_at_ms, revoked_at_ms)
		VALUES (?, 'web', ?, ?, NULL)
		ON CONFLICT(id) DO UPDATE SET last_seen_at_ms = excluded.last_seen_at_ms`, request.DeviceID, now.UnixMilli(), now.UnixMilli()); err != nil {
		return SyncResult{}, fmt.Errorf("record sync device: %w", err)
	}
	applied, err := applyOperations(ctx, tx, request)
	if err != nil {
		return SyncResult{}, err
	}
	reduced, err := s.reduceAccountWithCache(ctx, tx, userID, now)
	if err != nil {
		return SyncResult{}, err
	}
	if applied.changed && len(request.TaskOperations) > 0 {
		if _, err := pruneTaskEdits(ctx, tx, reduced.reduction.tasks); err != nil {
			return SyncResult{}, err
		}
	}
	projectionChanged, persistedSessions, err := detectTimerProjectionChange(ctx, tx, reduced)
	if err != nil {
		return SyncResult{}, err
	}
	revision, err := nextSyncRevision(reduced.reduction.revision, applied.changed || projectionChanged)
	if err != nil {
		return SyncResult{}, err
	}
	if err := persistSyncReduction(ctx, tx, reduced, revision, applied.changed, projectionChanged, persistedSessions); err != nil {
		return SyncResult{}, err
	}
	result, canonicalHLC, err := buildSyncResultFromCached(ctx, tx, &reduced, revision, now, &request)
	if err != nil {
		return SyncResult{}, err
	}
	if err := persistCanonicalHead(ctx, tx, reduced.reduction, result); err != nil {
		return SyncResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return SyncResult{}, fmt.Errorf("commit sync: %w", err)
	}
	s.storeCachedProjection(userID, reduced, revision, canonicalHLC)
	addAcknowledgements(&result, request, applied, reduced.reduction)
	result.Changed = applied.changed || projectionChanged
	return result, nil
}

func nextSyncRevision(revision int64, changed bool) (int64, error) {
	if !changed {
		return revision, nil
	}
	return safeRevisionIncrement(revision)
}

func (s *Store) materializeProjection(ctx context.Context, db *sql.DB, userID string, now time.Time) (SyncResult, error) {
	unlock := s.LockUser(userID)
	defer unlock()
	return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncResult, error) {
		return s.materializeProjectionLocked(sessionCtx, db, userID, now)
	})
}

func (s *Store) materializeProjectionForGeneration(ctx context.Context, userID string, generation int64, now time.Time) (SyncResult, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncResult, error) {
		return withAccountSharedCoreSession(ctx, func(sessionCtx context.Context) (SyncResult, error) {
			return s.materializeProjectionLocked(sessionCtx, db, userID, now)
		})
	})
}

func (s *Store) materializeProjectionLocked(ctx context.Context, db *sql.DB, userID string, now time.Time) (SyncResult, error) {
	tx, err := beginLegacySync(ctx, db)
	if err != nil {
		return SyncResult{}, fmt.Errorf("begin projection materialization: %w", err)
	}
	defer tx.Rollback()
	reduced, err := s.reduceAccountWithCache(ctx, tx, userID, now)
	if err != nil {
		return SyncResult{}, err
	}
	changed, persistedSessions, err := detectTimerProjectionChange(ctx, tx, reduced)
	if err != nil {
		return SyncResult{}, err
	}
	revision, err := nextSyncRevision(reduced.reduction.revision, changed)
	if err != nil {
		return SyncResult{}, err
	}
	if changed {
		if err := persistReductionDiff(ctx, tx, reduced, revision, true, persistedSessions); err != nil {
			return SyncResult{}, err
		}
	}
	result, canonicalHLC, err := buildSyncResultFromCached(ctx, tx, &reduced, revision, now, nil)
	if err != nil {
		return SyncResult{}, err
	}
	if err := persistCanonicalHead(ctx, tx, reduced.reduction, result); err != nil {
		return SyncResult{}, err
	}
	if err := tx.Commit(); err != nil {
		return SyncResult{}, fmt.Errorf("commit projection materialization: %w", err)
	}
	s.storeCachedProjection(userID, reduced, revision, canonicalHLC)
	result.Changed = changed
	return result, nil
}

type operationApplication struct {
	commandRejections      map[string]timer.Outcome
	taskRejections         map[string]TaskAcknowledgement
	durationRejections     map[string]DurationAcknowledgement
	autoStartRejections    map[string]AutoStartAcknowledgement
	selectedTaskRejections map[string]SelectedTaskAcknowledgement
	changed                bool
}

type accountReduction struct {
	revision                     int64
	commands                     []timer.Command
	timer                        timer.Result
	returned                     returnedTimer
	taskOperations               []task.Operation
	tasks                        []task.Task
	winningTaskOperations        map[string]string
	durationOperations           []DurationOperation
	durations                    DurationsMs
	winningDurationOperations    map[string]struct{}
	autoStartOperations          []AutoStartOperation
	autoStartBreaks              bool
	winningAutoStartOperation    string
	selectedTaskOperations       []SelectedTaskOperation
	selectedTaskID               *string
	winningSelectedTaskOperation string
	canonicalFloor               coreHLC
}

func validateUniqueOperationIDs(request SyncRequest) error {
	commandIDs := make(map[string]struct{}, len(request.Commands))
	for _, command := range request.Commands {
		if _, duplicate := commandIDs[command.ID]; duplicate {
			return fmt.Errorf("duplicate timer command id %q", command.ID)
		}
		commandIDs[command.ID] = struct{}{}
	}
	taskOperationIDs := make(map[string]struct{}, len(request.TaskOperations))
	for _, operation := range request.TaskOperations {
		if _, duplicate := taskOperationIDs[operation.ID]; duplicate {
			return fmt.Errorf("duplicate task operation id %q", operation.ID)
		}
		taskOperationIDs[operation.ID] = struct{}{}
	}
	durationOperationIDs := make(map[string]struct{}, len(request.DurationOperations))
	for _, operation := range request.DurationOperations {
		if _, duplicate := durationOperationIDs[operation.ID]; duplicate {
			return fmt.Errorf("duplicate duration operation id %q", operation.ID)
		}
		durationOperationIDs[operation.ID] = struct{}{}
	}
	autoStartOperationIDs := make(map[string]struct{}, len(request.AutoStartOperations))
	for _, operation := range request.AutoStartOperations {
		if _, duplicate := autoStartOperationIDs[operation.ID]; duplicate {
			return fmt.Errorf("duplicate auto-start operation id %q", operation.ID)
		}
		autoStartOperationIDs[operation.ID] = struct{}{}
	}
	selectedTaskOperationIDs := make(map[string]struct{}, len(request.SelectedTaskOperations))
	for _, operation := range request.SelectedTaskOperations {
		if _, duplicate := selectedTaskOperationIDs[operation.ID]; duplicate {
			return fmt.Errorf("duplicate selected-task operation id %q", operation.ID)
		}
		selectedTaskOperationIDs[operation.ID] = struct{}{}
	}
	return nil
}

func applyOperations(ctx context.Context, tx *sql.Tx, request SyncRequest) (operationApplication, error) {
	application := operationApplication{
		commandRejections:      make(map[string]timer.Outcome),
		taskRejections:         make(map[string]TaskAcknowledgement),
		durationRejections:     make(map[string]DurationAcknowledgement),
		autoStartRejections:    make(map[string]AutoStartAcknowledgement),
		selectedTaskRejections: make(map[string]SelectedTaskAcknowledgement),
	}
	if err := applyTimerOperations(ctx, tx, request.DeviceID, request.Commands, &application); err != nil {
		return operationApplication{}, err
	}
	if err := applyTaskOperations(ctx, tx, request.DeviceID, request.TaskOperations, &application); err != nil {
		return operationApplication{}, err
	}
	if err := applyDurationOperations(ctx, tx, request.DeviceID, request.DurationOperations, &application); err != nil {
		return operationApplication{}, err
	}
	if err := applyAutoStartOperations(ctx, tx, request.DeviceID, request.AutoStartOperations, &application); err != nil {
		return operationApplication{}, err
	}
	if err := applySelectedTaskOperations(ctx, tx, request.DeviceID, request.SelectedTaskOperations, &application); err != nil {
		return operationApplication{}, err
	}
	return application, nil
}

type timerOperationStatements struct {
	selectByID       *sql.Stmt
	selectBySequence *sql.Stmt
	insert           *sql.Stmt
}

func prepareTimerOperationStatements(ctx context.Context, tx *sql.Tx) (*timerOperationStatements, error) {
	selectByID, err := tx.PrepareContext(ctx, `SELECT id, device_id, device_sequence, timer_id, task_id, command_type, phase,
		planned_duration_ms, occurred_at, hlc_wall_ms, hlc_counter, observed_elapsed_ms, open_ended
		FROM timer_commands WHERE id = ?`)
	if err != nil {
		return nil, fmt.Errorf("prepare command id lookup: %w", err)
	}
	selectBySequence, err := tx.PrepareContext(ctx, `SELECT id FROM timer_commands WHERE device_id = ? AND device_sequence = ?`)
	if err != nil {
		_ = selectByID.Close()
		return nil, fmt.Errorf("prepare device sequence lookup: %w", err)
	}
	insert, err := tx.PrepareContext(ctx, `INSERT INTO timer_commands(
		id, device_id, device_sequence, timer_id, task_id, command_type, phase, planned_duration_ms,
		occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter, observed_elapsed_ms, open_ended
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		_ = selectBySequence.Close()
		_ = selectByID.Close()
		return nil, fmt.Errorf("prepare timer command insert: %w", err)
	}
	return &timerOperationStatements{
		selectByID: selectByID, selectBySequence: selectBySequence, insert: insert,
	}, nil
}

func (stmts *timerOperationStatements) close() {
	_ = stmts.insert.Close()
	_ = stmts.selectBySequence.Close()
	_ = stmts.selectByID.Close()
}

func applyTimerOperations(ctx context.Context, tx *sql.Tx, deviceID string, commands []timer.Command, application *operationApplication) error {
	if len(commands) == 0 {
		return nil
	}
	stmts, err := prepareTimerOperationStatements(ctx, tx)
	if err != nil {
		return err
	}
	defer stmts.close()
	for _, command := range commands {
		existing, err := loadCommand(ctx, stmts.selectByID, command.ID)
		if err == nil {
			if !sameCommand(existing, command, deviceID) {
				application.commandRejections[command.ID] = timer.Outcome{Outcome: "rejected", Reason: "command ID already used with different payload"}
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check command id: %w", err)
		}
		var existingID string
		err = stmts.selectBySequence.QueryRowContext(ctx, deviceID, command.DeviceSequence).Scan(&existingID)
		if err == nil {
			application.commandRejections[command.ID] = timer.Outcome{Outcome: "rejected", Reason: "device sequence already used"}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check device sequence: %w", err)
		}
		if _, err := stmts.insert.ExecContext(ctx,
			command.ID, deviceID, command.DeviceSequence, command.TimerID, nullString(command.TaskID), command.Type, command.Phase,
			command.PlannedDurationMs, command.OccurredAt.UTC().Format(time.RFC3339Nano), command.OccurredAt.UnixMilli(),
			command.HLCWallMs, command.HLCCounter, command.ObservedElapsedMs, command.OpenEnded,
		); err != nil {
			return fmt.Errorf("insert timer command: %w", err)
		}
		application.changed = true
	}
	return nil
}

func applyTaskOperations(ctx context.Context, tx *sql.Tx, deviceID string, operations []task.Operation, application *operationApplication) error {
	if len(operations) == 0 {
		return nil
	}
	selectStmt, err := tx.PrepareContext(ctx, `SELECT id, device_id, task_id, operation_type, title, occurred_at, hlc_wall_ms, hlc_counter
		FROM task_operations WHERE id = ?`)
	if err != nil {
		return fmt.Errorf("prepare task operation lookup: %w", err)
	}
	defer selectStmt.Close()
	insertStmt, err := tx.PrepareContext(ctx, `INSERT INTO task_operations(
		id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return fmt.Errorf("prepare task operation insert: %w", err)
	}
	defer insertStmt.Close()
	for _, operation := range operations {
		existing, err := loadTaskOperation(ctx, selectStmt, operation.ID)
		if err == nil {
			if !sameTaskOperation(existing, operation, deviceID) {
				application.taskRejections[operation.ID] = TaskAcknowledgement{
					OperationID: operation.ID, Outcome: "rejected", Reason: "operation ID already used with different payload",
				}
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check task operation id: %w", err)
		}
		if _, err := insertStmt.ExecContext(ctx, operation.ID, deviceID, operation.TaskID, operation.Type,
			operation.Title, operation.OccurredAt.UTC().Format(time.RFC3339Nano), operation.OccurredAt.UnixMilli(), operation.HLCWallMs, operation.HLCCounter); err != nil {
			return fmt.Errorf("insert task operation: %w", err)
		}
		application.changed = true
	}
	return nil
}

func applyDurationOperations(ctx context.Context, tx *sql.Tx, deviceID string, operations []DurationOperation, application *operationApplication) error {
	if len(operations) == 0 {
		return nil
	}
	selectStmt, err := tx.PrepareContext(ctx, `SELECT id, device_id, phase, duration_ms, occurred_at, hlc_wall_ms, hlc_counter
		FROM duration_operations WHERE id = ?`)
	if err != nil {
		return fmt.Errorf("prepare duration operation lookup: %w", err)
	}
	defer selectStmt.Close()
	insertStmt, err := tx.PrepareContext(ctx, `INSERT INTO duration_operations(
		id, device_id, phase, duration_ms, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return fmt.Errorf("prepare duration operation insert: %w", err)
	}
	defer insertStmt.Close()
	for _, operation := range operations {
		existing, err := loadDurationOperation(ctx, selectStmt, operation.ID)
		if err == nil {
			if !sameDurationOperation(existing, operation, deviceID) {
				application.durationRejections[operation.ID] = DurationAcknowledgement{
					OperationID: operation.ID, Outcome: "rejected", Reason: "operation ID already used with different payload",
				}
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check duration operation id: %w", err)
		}
		if _, err := insertStmt.ExecContext(ctx, operation.ID, deviceID, operation.Phase, operation.DurationMs,
			operation.OccurredAt.UTC().Format(time.RFC3339Nano), operation.OccurredAt.UnixMilli(), operation.HLCWallMs, operation.HLCCounter); err != nil {
			return fmt.Errorf("insert duration operation: %w", err)
		}
		application.changed = true
	}
	return nil
}

func applyAutoStartOperations(ctx context.Context, tx *sql.Tx, deviceID string, operations []AutoStartOperation, application *operationApplication) error {
	if len(operations) == 0 {
		return nil
	}
	selectStmt, err := tx.PrepareContext(ctx, `SELECT id, device_id, enabled, occurred_at, hlc_wall_ms, hlc_counter
		FROM auto_start_operations WHERE id = ?`)
	if err != nil {
		return fmt.Errorf("prepare auto-start operation lookup: %w", err)
	}
	defer selectStmt.Close()
	insertStmt, err := tx.PrepareContext(ctx, `INSERT INTO auto_start_operations(
		id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return fmt.Errorf("prepare auto-start operation insert: %w", err)
	}
	defer insertStmt.Close()
	for _, operation := range operations {
		existing, err := loadAutoStartOperation(ctx, selectStmt, operation.ID)
		if err == nil {
			if !sameAutoStartOperation(existing, operation, deviceID) {
				application.autoStartRejections[operation.ID] = AutoStartAcknowledgement{
					OperationID: operation.ID, Outcome: "rejected", Reason: "operation ID already used with different payload",
				}
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check auto-start operation id: %w", err)
		}
		if _, err := insertStmt.ExecContext(ctx, operation.ID, deviceID, operation.Enabled,
			operation.OccurredAt.UTC().Format(time.RFC3339Nano), operation.OccurredAt.UnixMilli(), operation.HLCWallMs, operation.HLCCounter); err != nil {
			return fmt.Errorf("insert auto-start operation: %w", err)
		}
		application.changed = true
	}
	return nil
}

func applySelectedTaskOperations(ctx context.Context, tx *sql.Tx, deviceID string, operations []SelectedTaskOperation, application *operationApplication) error {
	if len(operations) == 0 {
		return nil
	}
	selectStmt, err := tx.PrepareContext(ctx, `SELECT id, device_id, task_id, occurred_at, hlc_wall_ms, hlc_counter
		FROM selected_task_operations WHERE id = ?`)
	if err != nil {
		return fmt.Errorf("prepare selected-task operation lookup: %w", err)
	}
	defer selectStmt.Close()
	insertStmt, err := tx.PrepareContext(ctx, `INSERT INTO selected_task_operations(
		id, device_id, task_id, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter
	) VALUES (?, ?, ?, ?, ?, ?, ?)`)
	if err != nil {
		return fmt.Errorf("prepare selected-task operation insert: %w", err)
	}
	defer insertStmt.Close()
	for _, operation := range operations {
		existing, err := loadSelectedTaskOperation(ctx, selectStmt, operation.ID)
		if err == nil {
			if !sameSelectedTaskOperation(existing, operation, deviceID) {
				application.selectedTaskRejections[operation.ID] = SelectedTaskAcknowledgement{
					OperationID: operation.ID, Outcome: "rejected", Reason: "operation ID already used with different payload",
				}
			}
			continue
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("check selected-task operation id: %w", err)
		}
		if _, err := insertStmt.ExecContext(ctx, operation.ID, deviceID, nullableString(operation.TaskID),
			operation.OccurredAt.UTC().Format(time.RFC3339Nano), operation.OccurredAt.UnixMilli(), operation.HLCWallMs, operation.HLCCounter); err != nil {
			return fmt.Errorf("insert selected-task operation: %w", err)
		}
		application.changed = true
	}
	return nil
}

func reduceAccount(ctx context.Context, source databaseQueryer, now time.Time) (accountReduction, error) {
	var reduction accountReduction
	if err := source.QueryRowContext(ctx, `SELECT revision, canonical_hlc_wall_ms, canonical_hlc_counter
		FROM account_state WHERE singleton = 1`).Scan(&reduction.revision, &reduction.canonicalFloor.WallMs,
		&reduction.canonicalFloor.Counter); err != nil {
		return accountReduction{}, fmt.Errorf("read account revision: %w", err)
	}
	if err := validateCanonicalRevision(reduction.revision); err != nil {
		return accountReduction{}, err
	}
	if err := reduceTimerProjection(ctx, source, now, &reduction); err != nil {
		return accountReduction{}, err
	}
	if err := reduceTaskProjection(ctx, source, &reduction); err != nil {
		return accountReduction{}, err
	}
	if err := carryReturnedHistory(ctx, callAccountSharedCore, &reduction); err != nil {
		return accountReduction{}, err
	}
	if err := reduceDurationProjection(ctx, source, &reduction); err != nil {
		return accountReduction{}, err
	}
	if err := reduceAutoStartProjection(ctx, source, &reduction); err != nil {
		return accountReduction{}, err
	}
	if err := reduceSelectedTaskProjection(ctx, source, &reduction); err != nil {
		return accountReduction{}, err
	}
	return reduction, nil
}

func reduceTimerProjection(ctx context.Context, source databaseQueryer, now time.Time, reduction *accountReduction) error {
	var err error
	reduction.commands, err = loadCommands(ctx, source)
	if err != nil {
		return err
	}
	reduction.timer, err = reduceTimerWithSharedCore(ctx, reduction.commands, now)
	if err != nil {
		return fmt.Errorf("reduce timer with shared core: %w", err)
	}
	return nil
}

func reduceTaskProjection(ctx context.Context, source databaseQueryer, reduction *accountReduction) error {
	var err error
	reduction.taskOperations, err = loadTaskOperations(ctx, source)
	if err != nil {
		return err
	}
	reduction.tasks, reduction.winningTaskOperations, err = reduceTasksWithSharedCore(ctx, reduction.taskOperations)
	if err != nil {
		return fmt.Errorf("reduce tasks with shared core: %w", err)
	}
	return nil
}

func reduceDurationProjection(ctx context.Context, source databaseQueryer, reduction *accountReduction) error {
	var err error
	reduction.durationOperations, err = loadDurationOperations(ctx, source)
	if err != nil {
		return err
	}
	reduction.durations, reduction.winningDurationOperations, err = reduceDurationsWithSharedCore(ctx, reduction.durationOperations)
	if err != nil {
		return fmt.Errorf("reduce durations with shared core: %w", err)
	}
	return nil
}

func reduceAutoStartProjection(ctx context.Context, source databaseQueryer, reduction *accountReduction) error {
	var err error
	reduction.autoStartOperations, err = loadAutoStartOperations(ctx, source)
	if err != nil {
		return err
	}
	reduction.autoStartBreaks, reduction.winningAutoStartOperation, err = reduceAutoStartWithSharedCore(ctx, reduction.autoStartOperations)
	if err != nil {
		return fmt.Errorf("reduce auto-start with shared core: %w", err)
	}
	return nil
}

func reduceSelectedTaskProjection(ctx context.Context, source databaseQueryer, reduction *accountReduction) error {
	var err error
	reduction.selectedTaskOperations, err = loadSelectedTaskOperations(ctx, source)
	if err != nil {
		return err
	}
	reduction.selectedTaskID, reduction.winningSelectedTaskOperation, err = reduceSelectedTaskWithSharedCore(ctx, reduction.selectedTaskOperations, reduction.tasks)
	if err != nil {
		return fmt.Errorf("reduce selected task with shared core: %w", err)
	}
	return nil
}

func persistReduction(ctx context.Context, tx *sql.Tx, reduction accountReduction, revision int64) error {
	if err := validateCanonicalRevision(revision); err != nil {
		return err
	}
	if err := persistCommandOutcomes(ctx, tx, reduction.timer.Outcomes); err != nil {
		return err
	}
	if err := persistTimerSessions(ctx, tx, reduction.timer.Sessions); err != nil {
		return err
	}
	var currentTimerID any
	if reduction.timer.Canonical != nil {
		currentTimerID = reduction.timer.Canonical.ID
	}
	if _, err := tx.ExecContext(ctx, `UPDATE account_state SET revision = ?, current_timer_id = ? WHERE singleton = 1`, revision, currentTimerID); err != nil {
		return fmt.Errorf("save account state: %w", err)
	}
	return nil
}

func persistCommandOutcomes(ctx context.Context, tx *sql.Tx, outcomes map[string]timer.Outcome) error {
	if len(outcomes) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO command_outcomes(command_id, outcome, reason) VALUES (?, ?, ?)
		ON CONFLICT(command_id) DO UPDATE SET outcome = excluded.outcome, reason = excluded.reason`)
	if err != nil {
		return fmt.Errorf("prepare command outcome save: %w", err)
	}
	defer stmt.Close()
	for commandID, outcome := range outcomes {
		if _, err := stmt.ExecContext(ctx, commandID, outcome.Outcome, outcome.Reason); err != nil {
			return fmt.Errorf("save command outcome: %w", err)
		}
	}
	return nil
}

func persistTimerSessions(ctx context.Context, tx *sql.Tx, sessions []timer.Session) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM timer_sessions`); err != nil {
		return fmt.Errorf("clear timer projection: %w", err)
	}
	if len(sessions) == 0 {
		return nil
	}
	stmt, err := tx.PrepareContext(ctx, `INSERT INTO timer_sessions(
		timer_id, task_id, phase, status, planned_duration_ms, elapsed_at_anchor_ms, anchor_at_ms, started_at_ms,
		ended_at_ms, last_command_id, terminal_command_id, superseded_by_timer_id, open_ended
	) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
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

func timerProjectionChanged(ctx context.Context, source databaseQueryer, result timer.Result) (bool, error) {
	persistedCurrentID, err := loadCurrentTimerProjectionID(ctx, source)
	if err != nil {
		return false, err
	}
	currentID := ""
	if result.Canonical != nil {
		currentID = result.Canonical.ID
	}
	if persistedCurrentID != currentID {
		return true, nil
	}
	persistedSessions, err := loadTimerSessionProjection(ctx, source, len(result.Sessions))
	if err != nil {
		return false, err
	}
	return !sameTimerSessionProjection(persistedSessions, result.Sessions), nil
}

func loadCurrentTimerProjectionID(ctx context.Context, source databaseQueryer) (string, error) {
	var currentID sql.NullString
	if err := source.QueryRowContext(ctx, `SELECT current_timer_id FROM account_state WHERE singleton = 1`).Scan(&currentID); err != nil {
		return "", fmt.Errorf("read current timer projection: %w", err)
	}
	return currentID.String, nil
}

func loadTimerSessionProjection(ctx context.Context, source databaseQueryer, capacity int) ([]timer.Session, error) {
	rows, err := source.QueryContext(ctx, `SELECT timer_id, task_id, phase, status, planned_duration_ms, elapsed_at_anchor_ms,
		anchor_at_ms, started_at_ms, ended_at_ms, last_command_id, terminal_command_id, superseded_by_timer_id,
		open_ended
	FROM timer_sessions ORDER BY timer_id`)
	if err != nil {
		return nil, fmt.Errorf("read timer projection: %w", err)
	}
	defer rows.Close()
	persisted := make([]timer.Session, 0, capacity)
	for rows.Next() {
		var session timer.Session
		var taskID, terminalCommandID, supersededByTimerID sql.NullString
		var anchorAtMs, startedAtMs int64
		var endedAtMs sql.NullInt64
		if err := rows.Scan(&session.TimerID, &taskID, &session.Phase, &session.Status, &session.PlannedDurationMs,
			&session.ElapsedAtAnchorMs, &anchorAtMs, &startedAtMs, &endedAtMs, &session.LastCommandID,
			&terminalCommandID, &supersededByTimerID, &session.OpenEnded); err != nil {
			return nil, fmt.Errorf("scan timer projection: %w", err)
		}
		session.TaskID = taskID.String
		session.AnchorAt = time.UnixMilli(anchorAtMs).UTC()
		session.StartedAt = time.UnixMilli(startedAtMs).UTC()
		if endedAtMs.Valid {
			session.EndedAt = time.UnixMilli(endedAtMs.Int64).UTC()
		}
		session.TerminalCommandID = terminalCommandID.String
		session.SupersededByTimerID = supersededByTimerID.String
		persisted = append(persisted, session)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate timer projection: %w", err)
	}
	return persisted, nil
}

func sameTimerSessionProjection(persisted, reduced []timer.Session) bool {
	if len(persisted) != len(reduced) {
		return false
	}
	for index, session := range reduced {
		stored := persisted[index]
		if stored.TimerID != session.TimerID || stored.TaskID != session.TaskID || stored.Phase != session.Phase ||
			stored.Status != session.Status || stored.PlannedDurationMs != session.PlannedDurationMs ||
			stored.ElapsedAtAnchorMs != session.ElapsedAtAnchorMs || !sameProjectedTime(stored.AnchorAt, session.AnchorAt) ||
			!sameProjectedTime(stored.StartedAt, session.StartedAt) || !sameProjectedTime(stored.EndedAt, session.EndedAt) ||
			stored.LastCommandID != session.LastCommandID || stored.TerminalCommandID != session.TerminalCommandID ||
			stored.SupersededByTimerID != session.SupersededByTimerID || stored.OpenEnded != session.OpenEnded {
			return false
		}
	}
	return true
}

func sameProjectedTime(left, right time.Time) bool {
	if left.IsZero() || right.IsZero() {
		return left.IsZero() && right.IsZero()
	}
	return left.UnixMilli() == right.UnixMilli()
}

func yieldReductionClocks(source accountReduction, yield func(coreHLC) bool) bool {
	for _, command := range source.commands {
		if !yield(coreHLC{WallMs: command.HLCWallMs, Counter: command.HLCCounter}) {
			return false
		}
	}
	for _, operation := range source.taskOperations {
		if !yield(coreHLC{WallMs: operation.HLCWallMs, Counter: operation.HLCCounter}) {
			return false
		}
	}
	for _, operation := range source.durationOperations {
		if !yield(coreHLC{WallMs: operation.HLCWallMs, Counter: operation.HLCCounter}) {
			return false
		}
	}
	for _, operation := range source.autoStartOperations {
		if !yield(coreHLC{WallMs: operation.HLCWallMs, Counter: operation.HLCCounter}) {
			return false
		}
	}
	for _, operation := range source.selectedTaskOperations {
		if !yield(coreHLC{WallMs: operation.HLCWallMs, Counter: operation.HLCCounter}) {
			return false
		}
	}
	return true
}

func resultFromReduction(ctx context.Context, reduction accountReduction, revision int64, now time.Time, request *SyncRequest) (SyncResult, error) {
	return resultFromReductionWithCore(ctx, callAccountSharedCore, reduction, revision, now, request)
}

func resultFromReductionWithCore(ctx context.Context, call coreJSONCall, reduction accountReduction, revision int64, now time.Time, request *SyncRequest) (SyncResult, error) {
	heads, err := responseHLCHeadsWithCore(ctx, call, reduction, now, request)
	if err != nil {
		return SyncResult{}, err
	}
	return normalizeSyncResult(SyncResult{
		Acknowledgements:             []Acknowledgement{},
		TaskAcknowledgements:         []TaskAcknowledgement{},
		DurationAcknowledgements:     []DurationAcknowledgement{},
		AutoStartAcknowledgements:    []AutoStartAcknowledgement{},
		SelectedTaskAcknowledgements: []SelectedTaskAcknowledgement{},
		Revision:                     revision,
		CanonicalTimer:               reduction.returned.Canonical,
		History:                      nonNilHistory(reduction.returned.History),
		Tasks:                        reduction.tasks,
		DurationsMs:                  reduction.durations,
		AutoStartBreaks:              reduction.autoStartBreaks,
		SelectedTaskID:               reduction.selectedTaskID,
		ServerTime:                   now.UTC().Format(time.RFC3339Nano),
		ServerHLCWallMs:              heads.server.WallMs,
		ServerHLCCounter:             heads.server.Counter,
		CanonicalHLCWallMs:           heads.canonical.WallMs,
		CanonicalHLCCounter:          heads.canonical.Counter,
	}), nil
}

func addAcknowledgements(result *SyncResult, request SyncRequest, application operationApplication, reduction accountReduction) {
	result.Acknowledgements = timerAcknowledgements(request.Commands, application, reduction)
	result.TaskAcknowledgements = taskAcknowledgements(request.TaskOperations, application, reduction)
	result.DurationAcknowledgements = durationAcknowledgements(request.DurationOperations, application, reduction)
	result.AutoStartAcknowledgements = autoStartAcknowledgements(request.AutoStartOperations, application, reduction)
	result.SelectedTaskAcknowledgements = selectedTaskAcknowledgements(request.SelectedTaskOperations, application, reduction)
}

func timerAcknowledgements(commands []timer.Command, application operationApplication, reduction accountReduction) []Acknowledgement {
	acknowledgements := make([]Acknowledgement, 0, len(commands))
	for _, command := range commands {
		outcome, rejected := application.commandRejections[command.ID]
		if !rejected {
			outcome = reduction.timer.Outcomes[command.ID]
		}
		acknowledgements = append(acknowledgements, Acknowledgement{CommandID: command.ID, Outcome: outcome.Outcome, Reason: outcome.Reason})
	}
	return acknowledgements
}

func taskAcknowledgements(operations []task.Operation, application operationApplication, reduction accountReduction) []TaskAcknowledgement {
	acknowledgements := make([]TaskAcknowledgement, 0, len(operations))
	for _, operation := range operations {
		if acknowledgement, rejected := application.taskRejections[operation.ID]; rejected {
			acknowledgements = append(acknowledgements, acknowledgement)
			continue
		}
		acknowledgement := TaskAcknowledgement{OperationID: operation.ID, Outcome: "ignored", Reason: "superseded by newer task operation"}
		if reduction.winningTaskOperations[operation.TaskID] == operation.ID {
			acknowledgement.Outcome = "applied"
			acknowledgement.Reason = ""
		}
		acknowledgements = append(acknowledgements, acknowledgement)
	}
	return acknowledgements
}

func durationAcknowledgements(operations []DurationOperation, application operationApplication, reduction accountReduction) []DurationAcknowledgement {
	acknowledgements := make([]DurationAcknowledgement, 0, len(operations))
	for _, operation := range operations {
		if acknowledgement, rejected := application.durationRejections[operation.ID]; rejected {
			acknowledgements = append(acknowledgements, acknowledgement)
			continue
		}
		acknowledgement := DurationAcknowledgement{OperationID: operation.ID, Outcome: "ignored", Reason: "superseded by newer duration operation"}
		if _, winning := reduction.winningDurationOperations[operation.ID]; winning {
			acknowledgement.Outcome = "applied"
			acknowledgement.Reason = ""
		}
		acknowledgements = append(acknowledgements, acknowledgement)
	}
	return acknowledgements
}

func autoStartAcknowledgements(operations []AutoStartOperation, application operationApplication, reduction accountReduction) []AutoStartAcknowledgement {
	acknowledgements := make([]AutoStartAcknowledgement, 0, len(operations))
	for _, operation := range operations {
		if acknowledgement, rejected := application.autoStartRejections[operation.ID]; rejected {
			acknowledgements = append(acknowledgements, acknowledgement)
			continue
		}
		acknowledgement := AutoStartAcknowledgement{OperationID: operation.ID, Outcome: "ignored", Reason: "superseded by newer auto-start operation"}
		if reduction.winningAutoStartOperation == operation.ID {
			acknowledgement.Outcome = "applied"
			acknowledgement.Reason = ""
		}
		acknowledgements = append(acknowledgements, acknowledgement)
	}
	return acknowledgements
}

func selectedTaskAcknowledgements(operations []SelectedTaskOperation, application operationApplication, reduction accountReduction) []SelectedTaskAcknowledgement {
	acknowledgements := make([]SelectedTaskAcknowledgement, 0, len(operations))
	for _, operation := range operations {
		if acknowledgement, rejected := application.selectedTaskRejections[operation.ID]; rejected {
			acknowledgements = append(acknowledgements, acknowledgement)
			continue
		}
		acknowledgement := SelectedTaskAcknowledgement{OperationID: operation.ID, Outcome: "ignored", Reason: "superseded by newer selected-task operation"}
		if reduction.winningSelectedTaskOperation == operation.ID {
			acknowledgement.Outcome = "applied"
			acknowledgement.Reason = ""
		}
		acknowledgements = append(acknowledgements, acknowledgement)
	}
	return acknowledgements
}

func loadCommand(ctx context.Context, stmt *sql.Stmt, id string) (timer.Command, error) {
	var command timer.Command
	var occurredAt string
	var taskID sql.NullString
	err := stmt.QueryRowContext(ctx, id).Scan(
		&command.ID, &command.DeviceID, &command.DeviceSequence, &command.TimerID, &taskID, &command.Type, &command.Phase,
		&command.PlannedDurationMs, &occurredAt, &command.HLCWallMs, &command.HLCCounter, &command.ObservedElapsedMs,
		&command.OpenEnded,
	)
	if err != nil {
		return timer.Command{}, err
	}
	command.TaskID = taskID.String
	command.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
	if err != nil {
		return timer.Command{}, fmt.Errorf("parse stored command timestamp: %w", err)
	}
	return command, nil
}

func loadTaskOperation(ctx context.Context, stmt *sql.Stmt, id string) (task.Operation, error) {
	var operation task.Operation
	var occurredAt string
	err := stmt.QueryRowContext(ctx, id).Scan(&operation.ID, &operation.DeviceID, &operation.TaskID, &operation.Type,
		&operation.Title, &occurredAt, &operation.HLCWallMs, &operation.HLCCounter)
	if err != nil {
		return task.Operation{}, err
	}
	operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
	if err != nil {
		return task.Operation{}, fmt.Errorf("parse stored task operation timestamp: %w", err)
	}
	return operation, nil
}

func loadDurationOperation(ctx context.Context, stmt *sql.Stmt, id string) (DurationOperation, error) {
	var operation DurationOperation
	var occurredAt string
	err := stmt.QueryRowContext(ctx, id).Scan(&operation.ID, &operation.DeviceID, &operation.Phase, &operation.DurationMs,
		&occurredAt, &operation.HLCWallMs, &operation.HLCCounter)
	if err != nil {
		return DurationOperation{}, err
	}
	operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
	if err != nil {
		return DurationOperation{}, fmt.Errorf("parse stored duration operation timestamp: %w", err)
	}
	return operation, nil
}

func loadAutoStartOperation(ctx context.Context, stmt *sql.Stmt, id string) (AutoStartOperation, error) {
	var operation AutoStartOperation
	var occurredAt string
	err := stmt.QueryRowContext(ctx, id).Scan(&operation.ID, &operation.DeviceID, &operation.Enabled,
		&occurredAt, &operation.HLCWallMs, &operation.HLCCounter)
	if err != nil {
		return AutoStartOperation{}, err
	}
	operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
	if err != nil {
		return AutoStartOperation{}, fmt.Errorf("parse stored auto-start operation timestamp: %w", err)
	}
	return operation, nil
}

func loadSelectedTaskOperation(ctx context.Context, stmt *sql.Stmt, id string) (SelectedTaskOperation, error) {
	var operation SelectedTaskOperation
	var occurredAt string
	var taskID sql.NullString
	err := stmt.QueryRowContext(ctx, id).Scan(&operation.ID, &operation.DeviceID, &taskID,
		&occurredAt, &operation.HLCWallMs, &operation.HLCCounter)
	if err != nil {
		return SelectedTaskOperation{}, err
	}
	operation.TaskID = stringPointer(taskID)
	operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
	if err != nil {
		return SelectedTaskOperation{}, fmt.Errorf("parse stored selected-task operation timestamp: %w", err)
	}
	return operation, nil
}

func sameCommand(stored, submitted timer.Command, deviceID string) bool {
	return stored.DeviceID == deviceID && stored.DeviceSequence == submitted.DeviceSequence && stored.TimerID == submitted.TimerID &&
		stored.TaskID == submitted.TaskID && stored.Type == submitted.Type && stored.Phase == submitted.Phase &&
		stored.PlannedDurationMs == submitted.PlannedDurationMs && stored.OccurredAt.Equal(submitted.OccurredAt) &&
		stored.HLCWallMs == submitted.HLCWallMs && stored.HLCCounter == submitted.HLCCounter && stored.ObservedElapsedMs == submitted.ObservedElapsedMs &&
		stored.OpenEnded == submitted.OpenEnded
}

func sameTaskOperation(stored, submitted task.Operation, deviceID string) bool {
	return stored.DeviceID == deviceID && stored.TaskID == submitted.TaskID && stored.Type == submitted.Type && stored.Title == submitted.Title &&
		stored.OccurredAt.Equal(submitted.OccurredAt) && stored.HLCWallMs == submitted.HLCWallMs && stored.HLCCounter == submitted.HLCCounter
}

func sameDurationOperation(stored, submitted DurationOperation, deviceID string) bool {
	return stored.DeviceID == deviceID && stored.Phase == submitted.Phase && stored.DurationMs == submitted.DurationMs &&
		stored.OccurredAt.Equal(submitted.OccurredAt) && stored.HLCWallMs == submitted.HLCWallMs && stored.HLCCounter == submitted.HLCCounter
}

func sameAutoStartOperation(stored, submitted AutoStartOperation, deviceID string) bool {
	return stored.DeviceID == deviceID && stored.Enabled == submitted.Enabled && stored.OccurredAt.Equal(submitted.OccurredAt) &&
		stored.HLCWallMs == submitted.HLCWallMs && stored.HLCCounter == submitted.HLCCounter
}

func sameSelectedTaskOperation(stored, submitted SelectedTaskOperation, deviceID string) bool {
	return stored.DeviceID == deviceID && equalStringPointers(stored.TaskID, submitted.TaskID) && stored.OccurredAt.Equal(submitted.OccurredAt) &&
		stored.HLCWallMs == submitted.HLCWallMs && stored.HLCCounter == submitted.HLCCounter
}

func (s *Store) History(ctx context.Context, db *sql.DB, userID string, now time.Time) ([]timer.HistoryItem, int64, bool, error) {
	result, err := s.materializeProjection(ctx, db, userID, now)
	if err != nil {
		return nil, 0, false, err
	}
	return result.History, result.Revision, result.Changed, nil
}

func (s *Store) HistoryForGeneration(ctx context.Context, userID string, generation int64, now time.Time) ([]timer.HistoryItem, int64, bool, error) {
	if history, revision, ok, err := s.historyReadOnlyFast(ctx, userID, generation, now); err != nil || ok {
		return history, revision, false, err
	}
	result, err := s.materializeProjectionForGeneration(ctx, userID, generation, now)
	if err != nil {
		return nil, 0, false, err
	}
	return result.History, result.Revision, result.Changed, nil
}

type queryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}

type databaseQueryer interface {
	queryer
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func loadCommands(ctx context.Context, source queryer) ([]timer.Command, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, device_sequence, timer_id, task_id, command_type, phase,
		planned_duration_ms, occurred_at, hlc_wall_ms, hlc_counter, observed_elapsed_ms, open_ended
	FROM timer_commands ORDER BY hlc_wall_ms, hlc_counter, device_id, id`)
	if err != nil {
		return nil, fmt.Errorf("read timer commands: %w", err)
	}
	defer rows.Close()
	return scanTimerCommands(rows)
}

func scanTimerCommands(rows *sql.Rows) ([]timer.Command, error) {
	var commands []timer.Command
	for rows.Next() {
		var command timer.Command
		var occurredAt string
		var taskID sql.NullString
		if err := rows.Scan(&command.ID, &command.DeviceID, &command.DeviceSequence, &command.TimerID, &taskID,
			&command.Type, &command.Phase, &command.PlannedDurationMs, &occurredAt, &command.HLCWallMs, &command.HLCCounter,
			&command.ObservedElapsedMs, &command.OpenEnded); err != nil {
			return nil, fmt.Errorf("scan timer command: %w", err)
		}
		command.TaskID = taskID.String
		var err error
		command.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("parse stored command timestamp: %w", err)
		}
		commands = append(commands, command)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate timer commands: %w", err)
	}
	return commands, nil
}

func loadTaskOperations(ctx context.Context, source queryer) ([]task.Operation, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, task_id, operation_type, title, occurred_at, hlc_wall_ms, hlc_counter
		FROM task_operations ORDER BY hlc_wall_ms, hlc_counter, device_id, id`)
	if err != nil {
		return nil, fmt.Errorf("read task operations: %w", err)
	}
	defer rows.Close()
	var operations []task.Operation
	for rows.Next() {
		var operation task.Operation
		var occurredAt string
		if err := rows.Scan(&operation.ID, &operation.DeviceID, &operation.TaskID, &operation.Type, &operation.Title,
			&occurredAt, &operation.HLCWallMs, &operation.HLCCounter); err != nil {
			return nil, fmt.Errorf("scan task operation: %w", err)
		}
		operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("parse stored task operation timestamp: %w", err)
		}
		operations = append(operations, operation)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate task operations: %w", err)
	}
	return operations, nil
}

func loadDurationOperations(ctx context.Context, source queryer) ([]DurationOperation, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, phase, duration_ms, occurred_at, hlc_wall_ms, hlc_counter
		FROM duration_operations ORDER BY phase, hlc_wall_ms, hlc_counter, device_id, id`)
	if err != nil {
		return nil, fmt.Errorf("read duration operations: %w", err)
	}
	defer rows.Close()
	var operations []DurationOperation
	for rows.Next() {
		var operation DurationOperation
		var occurredAt string
		if err := rows.Scan(&operation.ID, &operation.DeviceID, &operation.Phase, &operation.DurationMs,
			&occurredAt, &operation.HLCWallMs, &operation.HLCCounter); err != nil {
			return nil, fmt.Errorf("scan duration operation: %w", err)
		}
		operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("parse stored duration operation timestamp: %w", err)
		}
		operations = append(operations, operation)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate duration operations: %w", err)
	}
	return operations, nil
}

func loadAutoStartOperations(ctx context.Context, source queryer) ([]AutoStartOperation, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, enabled, occurred_at, hlc_wall_ms, hlc_counter
		FROM auto_start_operations ORDER BY hlc_wall_ms, hlc_counter, device_id, id`)
	if err != nil {
		return nil, fmt.Errorf("read auto-start operations: %w", err)
	}
	defer rows.Close()
	var operations []AutoStartOperation
	for rows.Next() {
		var operation AutoStartOperation
		var occurredAt string
		if err := rows.Scan(&operation.ID, &operation.DeviceID, &operation.Enabled, &occurredAt, &operation.HLCWallMs, &operation.HLCCounter); err != nil {
			return nil, fmt.Errorf("scan auto-start operation: %w", err)
		}
		operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("parse stored auto-start operation timestamp: %w", err)
		}
		operations = append(operations, operation)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate auto-start operations: %w", err)
	}
	return operations, nil
}

func loadSelectedTaskOperations(ctx context.Context, source queryer) ([]SelectedTaskOperation, error) {
	rows, err := source.QueryContext(ctx, `SELECT id, device_id, task_id, occurred_at, hlc_wall_ms, hlc_counter
		FROM selected_task_operations ORDER BY hlc_wall_ms, hlc_counter, device_id, id`)
	if err != nil {
		return nil, fmt.Errorf("read selected-task operations: %w", err)
	}
	defer rows.Close()
	var operations []SelectedTaskOperation
	for rows.Next() {
		var operation SelectedTaskOperation
		var occurredAt string
		var taskID sql.NullString
		if err := rows.Scan(&operation.ID, &operation.DeviceID, &taskID, &occurredAt, &operation.HLCWallMs, &operation.HLCCounter); err != nil {
			return nil, fmt.Errorf("scan selected-task operation: %w", err)
		}
		operation.TaskID = stringPointer(taskID)
		operation.OccurredAt, err = time.Parse(time.RFC3339Nano, occurredAt)
		if err != nil {
			return nil, fmt.Errorf("parse stored selected-task operation timestamp: %w", err)
		}
		operations = append(operations, operation)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("iterate selected-task operations: %w", err)
	}
	return operations, nil
}

func nullString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

func nullableString(value *string) any {
	if value == nil {
		return nil
	}
	return *value
}

func stringPointer(value sql.NullString) *string {
	if !value.Valid {
		return nil
	}
	result := value.String
	return &result
}

func equalStringPointers(left, right *string) bool {
	if left == nil || right == nil {
		return left == nil && right == nil
	}
	return *left == *right
}

func nonNilHistory(history []timer.HistoryItem) []timer.HistoryItem {
	if history == nil {
		return []timer.HistoryItem{}
	}
	return history
}
