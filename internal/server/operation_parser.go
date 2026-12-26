package server

import (
	"context"
	"fmt"
	"time"

	"pomodorough/internal/store"
	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

// defaultRetargetPlannedDurationMs is the echo-only default for omitted
// retarget plannedDurationMs. Core ignores retarget lifecycle fields; the
// value only satisfies the shared 1min-4h wire bounds.
const defaultRetargetPlannedDurationMs = int64(1_500_000)

type operationBatch struct {
	deviceID               string
	commands               []syncCommandJSON
	taskOperations         []syncTaskOperationJSON
	durationOperations     []syncDurationOperationJSON
	autoStartOperations    []syncAutoStartOperationJSON
	selectedTaskOperations []syncSelectedTaskOperationJSON
	maximum                int
}

func (batch operationBatch) operationCount() int {
	return len(batch.commands) + len(batch.taskOperations) + len(batch.durationOperations) +
		len(batch.autoStartOperations) + len(batch.selectedTaskOperations)
}

func (batch operationBatch) validCount() bool {
	// S67: per-domain caps alone admit 5*maximum ops per envelope.
	// Bound the cross-domain total to twice the per-domain maximum.
	return operationCountsValid(len(batch.commands), len(batch.taskOperations), len(batch.durationOperations),
		len(batch.autoStartOperations), len(batch.selectedTaskOperations), batch.maximum) &&
		batch.operationCount() <= 2*batch.maximum
}

func operationCountsValid(commands, tasks, durations, autoStarts, selectedTasks, maximum int) bool {
	return commands <= maximum && tasks <= maximum && durations <= maximum &&
		autoStarts <= maximum && selectedTasks <= maximum
}

func parseOperationBatch(ctx context.Context, batch operationBatch, now time.Time) (store.SyncRequest, error) {
	if !batch.validCount() {
		return store.SyncRequest{}, fmt.Errorf("too many operations")
	}
	commands, err := parseCommands(batch.deviceID, batch.commands, now)
	if err != nil {
		return store.SyncRequest{}, err
	}
	tasks, err := parseTaskOperations(ctx, batch.deviceID, batch.taskOperations, now)
	if err != nil {
		return store.SyncRequest{}, err
	}
	durations, err := parseDurationOperations(batch.deviceID, batch.durationOperations, now)
	if err != nil {
		return store.SyncRequest{}, err
	}
	autoStarts, err := parseAutoStartOperations(batch.deviceID, batch.autoStartOperations, now)
	if err != nil {
		return store.SyncRequest{}, err
	}
	selectedTasks, err := parseSelectedTaskOperations(batch.deviceID, batch.selectedTaskOperations, now)
	if err != nil {
		return store.SyncRequest{}, err
	}
	return store.SyncRequest{
		DeviceID: batch.deviceID, Commands: commands, TaskOperations: tasks, DurationOperations: durations,
		AutoStartOperations: autoStarts, SelectedTaskOperations: selectedTasks,
	}, nil
}

func parseCommands(deviceID string, inputs []syncCommandJSON, now time.Time) ([]timer.Command, error) {
	commands := make([]timer.Command, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if !validID(input.ID) || !validID(input.TimerID) || input.DeviceSequence == nil ||
			*input.DeviceSequence <= 0 || *input.DeviceSequence > maxSafeInteger {
			return nil, fmt.Errorf("invalid command identity")
		}
		if _, duplicate := seen[input.ID]; duplicate {
			return nil, fmt.Errorf("duplicate command identity")
		}
		seen[input.ID] = struct{}{}
		command, err := parseCommand(deviceID, input, now)
		if err != nil {
			return nil, err
		}
		commands = append(commands, command)
	}
	return commands, nil
}

func parseCommand(deviceID string, input syncCommandJSON, now time.Time) (timer.Command, error) {
	if _, valid := validTypes[input.Type]; !valid {
		return timer.Command{}, fmt.Errorf("invalid command type")
	}
	if err := validateCommandTaskAssociation(input); err != nil {
		return timer.Command{}, err
	}
	if _, valid := validPhases[input.Phase]; !valid {
		return timer.Command{}, fmt.Errorf("invalid command phase")
	}
	if err := validateOpenEnded(input); err != nil {
		return timer.Command{}, err
	}
	// S59: retarget lifecycle fields are echo-only; Core ignores them.
	// Accept omission with deterministic defaults so clients never fabricate
	// values. Present values still validate like other commands.
	plannedDurationMs := input.PlannedDurationMs
	observedElapsedMs := input.ObservedElapsedMs
	if input.Type == "retarget" {
		if plannedDurationMs == nil {
			defaultPlanned := defaultRetargetPlannedDurationMs
			plannedDurationMs = &defaultPlanned
		}
		if observedElapsedMs == nil {
			defaultObserved := int64(0)
			observedElapsedMs = &defaultObserved
		}
	}
	if plannedDurationMs == nil || *plannedDurationMs < int64(time.Minute/time.Millisecond) ||
		*plannedDurationMs > int64(4*time.Hour/time.Millisecond) {
		return timer.Command{}, fmt.Errorf("invalid timer duration")
	}
	occurredAt, err := parseOperationClock(input.OccurredAt, input.HLCWallMs, input.HLCCounter, false, now)
	if err != nil {
		return timer.Command{}, fmt.Errorf("invalid hybrid clock: %w", err)
	}
	if observedElapsedMs == nil {
		return timer.Command{}, fmt.Errorf("missing observed elapsed")
	}
	if *observedElapsedMs < -maxSafeInteger || *observedElapsedMs > maxSafeInteger {
		return timer.Command{}, fmt.Errorf("observed elapsed is outside the safe integer range")
	}
	return timer.Command{
		ID: input.ID, DeviceID: deviceID, DeviceSequence: *input.DeviceSequence, TimerID: input.TimerID,
		TaskID: input.TaskID, Type: input.Type, Phase: input.Phase, PlannedDurationMs: *plannedDurationMs,
		OccurredAt: occurredAt, HLCWallMs: *input.HLCWallMs, HLCCounter: *input.HLCCounter,
		ObservedElapsedMs: *observedElapsedMs, OpenEnded: input.OpenEnded != nil,
	}, nil
}

// validateOpenEnded pins the wire form of a focus that keeps counting past its
// plan: the field is written only as true, and only on a focus start.
func validateOpenEnded(input syncCommandJSON) error {
	if input.OpenEnded == nil {
		return nil
	}
	if string(input.OpenEnded) != "true" || input.Type != "start" || input.Phase != "focus" {
		return fmt.Errorf("invalid open-ended timer")
	}
	return nil
}

// validateCommandTaskAssociation pins the wire task contract: task IDs only
// on focus start/retarget, explicit null only for retarget unassign, and
// retarget always carries an explicit task or null.
func validateCommandTaskAssociation(input syncCommandJSON) error {
	// S66: present-but-empty taskId is neither omission nor null.
	// Reject for every type so "" never passes as omission.
	if input.TaskIDPresent && input.TaskID == "" && !input.TaskIDExplicitNull {
		return fmt.Errorf("invalid task association")
	}
	if input.TaskID != "" && (!validID(input.TaskID) || (input.Type != "start" && input.Type != "retarget") || input.Phase != "focus") {
		return fmt.Errorf("invalid task association")
	}
	// S61: explicit null is significant only for retarget unassign.
	// Other types must omit taskId (openapi TimerCommand.taskId).
	if input.TaskIDExplicitNull && input.Type != "retarget" {
		return fmt.Errorf("invalid task association")
	}
	if input.Type == "retarget" && (input.Phase != "focus" || (input.TaskID == "" && !input.TaskIDExplicitNull)) {
		return fmt.Errorf("retarget requires explicit taskId or null and focus phase")
	}
	return nil
}

func parseTaskOperations(ctx context.Context, deviceID string, inputs []syncTaskOperationJSON, now time.Time) ([]task.Operation, error) {
	titles, err := validateTaskOperationInputs(deviceID, inputs)
	if err != nil {
		return nil, err
	}
	identities, err := task.SharedIdentities(ctx, titles)
	if task.IsSharedIdentityRuntimeError(err) {
		return nil, &requestRuntimeError{cause: err}
	}
	if err != nil {
		return nil, fmt.Errorf("invalid task title")
	}
	operations := make([]task.Operation, 0, len(inputs))
	identityIndex := 0
	for _, input := range inputs {
		title := ""
		if input.Type == "upsert" {
			identity := identities[identityIndex]
			identityIndex++
			if identity.ID != input.TaskID {
				return nil, fmt.Errorf("invalid task title")
			}
			title = identity.Title
		}
		if input.Type == "rename" {
			title = input.Title
		}
		operation, err := parseTaskOperation(deviceID, input, title, now)
		if err != nil {
			return nil, err
		}
		operations = append(operations, operation)
	}
	if err := checkTaskRenames(ctx, operations); err != nil {
		return nil, err
	}
	return operations, nil
}

// checkTaskRenames lets Core judge each rename alone: the parser checks only
// that a rename carries a title, and Core decides whether that title is
// normalized and moves the task to a different identity.
func checkTaskRenames(ctx context.Context, operations []task.Operation) error {
	renames := make([]task.Operation, 0)
	for _, operation := range operations {
		if operation.Type == "rename" {
			renames = append(renames, operation)
		}
	}
	err := task.CheckSharedRenames(ctx, renames)
	if task.IsSharedIdentityRuntimeError(err) {
		return &requestRuntimeError{cause: err}
	}
	if err != nil {
		return fmt.Errorf("invalid task rename")
	}
	return nil
}

func validateTaskOperationInputs(deviceID string, inputs []syncTaskOperationJSON) ([]string, error) {
	titles := make([]string, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if input.DeviceID != nil && *input.DeviceID != deviceID {
			return nil, fmt.Errorf("invalid task operation device")
		}
		if !validID(input.ID) || !validID(input.TaskID) {
			return nil, fmt.Errorf("invalid task operation identity")
		}
		if _, duplicate := seen[input.ID]; duplicate {
			return nil, fmt.Errorf("duplicate task operation identity")
		}
		seen[input.ID] = struct{}{}
		if _, valid := validTaskOperationTypes[input.Type]; !valid {
			return nil, fmt.Errorf("invalid task operation type")
		}
		switch {
		case input.Type == "upsert":
			titles = append(titles, input.Title)
		case input.Type == "rename" && input.Title == "":
			// The request type cannot tell a missing title from an empty
			// one; both are shape errors before Core sees the rename.
			return nil, fmt.Errorf("rename task operation has no title")
		case input.Type == "delete" && input.Title != "":
			return nil, fmt.Errorf("delete task operation has title")
		}
	}
	return titles, nil
}

func parseTaskOperation(deviceID string, input syncTaskOperationJSON, title string, now time.Time) (task.Operation, error) {
	occurredAt, err := parseOperationClock(input.OccurredAt, input.HLCWallMs, input.HLCCounter, false, now)
	if err != nil {
		return task.Operation{}, fmt.Errorf("invalid task operation clock: %w", err)
	}
	return task.Operation{
		ID: input.ID, DeviceID: deviceID, TaskID: input.TaskID, Type: input.Type, Title: title,
		OccurredAt: occurredAt, HLCWallMs: *input.HLCWallMs, HLCCounter: *input.HLCCounter,
	}, nil
}

func parseDurationOperations(deviceID string, inputs []syncDurationOperationJSON, now time.Time) ([]store.DurationOperation, error) {
	operations := make([]store.DurationOperation, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if !validID(input.ID) {
			return nil, fmt.Errorf("invalid duration operation identity")
		}
		if _, duplicate := seen[input.ID]; duplicate {
			return nil, fmt.Errorf("duplicate duration operation identity")
		}
		seen[input.ID] = struct{}{}
		if _, valid := validPhases[input.Phase]; !valid {
			return nil, fmt.Errorf("invalid duration phase")
		}
		if input.DurationMs == nil || *input.DurationMs < 60_000 || *input.DurationMs > 10_800_000 || *input.DurationMs%60_000 != 0 {
			return nil, fmt.Errorf("invalid duration value")
		}
		occurredAt, err := parseOperationClock(input.OccurredAt, input.HLCWallMs, input.HLCCounter, true, now)
		if err != nil {
			return nil, fmt.Errorf("invalid duration operation clock: %w", err)
		}
		operations = append(operations, store.DurationOperation{
			ID: input.ID, DeviceID: deviceID, Phase: input.Phase, DurationMs: *input.DurationMs,
			OccurredAt: occurredAt, HLCWallMs: *input.HLCWallMs, HLCCounter: *input.HLCCounter,
		})
	}
	return operations, nil
}

func parseAutoStartOperations(deviceID string, inputs []syncAutoStartOperationJSON, now time.Time) ([]store.AutoStartOperation, error) {
	operations := make([]store.AutoStartOperation, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if !validID(input.ID) {
			return nil, fmt.Errorf("invalid auto-start operation identity")
		}
		if _, duplicate := seen[input.ID]; duplicate {
			return nil, fmt.Errorf("duplicate auto-start operation identity")
		}
		seen[input.ID] = struct{}{}
		if input.Enabled == nil {
			return nil, fmt.Errorf("missing auto-start value")
		}
		occurredAt, err := parseOperationClock(input.OccurredAt, input.HLCWallMs, input.HLCCounter, true, now)
		if err != nil {
			return nil, fmt.Errorf("invalid auto-start operation clock: %w", err)
		}
		operations = append(operations, store.AutoStartOperation{
			ID: input.ID, DeviceID: deviceID, Enabled: *input.Enabled, OccurredAt: occurredAt,
			HLCWallMs: *input.HLCWallMs, HLCCounter: *input.HLCCounter,
		})
	}
	return operations, nil
}

func parseSelectedTaskOperations(deviceID string, inputs []syncSelectedTaskOperationJSON, now time.Time) ([]store.SelectedTaskOperation, error) {
	operations := make([]store.SelectedTaskOperation, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if !validID(input.ID) {
			return nil, fmt.Errorf("invalid selected-task operation identity")
		}
		if _, duplicate := seen[input.ID]; duplicate {
			return nil, fmt.Errorf("duplicate selected-task operation identity")
		}
		seen[input.ID] = struct{}{}
		taskID, err := parseNullableTaskID(input.TaskID)
		if err != nil {
			return nil, err
		}
		occurredAt, err := parseOperationClock(input.OccurredAt, input.HLCWallMs, input.HLCCounter, true, now)
		if err != nil {
			return nil, fmt.Errorf("invalid selected-task operation clock: %w", err)
		}
		operations = append(operations, store.SelectedTaskOperation{
			ID: input.ID, DeviceID: deviceID, TaskID: taskID, OccurredAt: occurredAt,
			HLCWallMs: *input.HLCWallMs, HLCCounter: *input.HLCCounter,
		})
	}
	return operations, nil
}
