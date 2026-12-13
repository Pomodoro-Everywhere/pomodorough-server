package store

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"time"

	"pomodorough/internal/timer"
)

const timerReplayPageSize = 256

type timerReplayPage struct {
	coreTimerResult
	CurrentTimerID *string         `json:"currentTimerId"`
	After          json.RawMessage `json:"after"`
}

func replayTimerPages(ctx context.Context, commands []timer.Command, now time.Time) (timer.Result, error) {
	result, _, err := replayTimerPagesWithCheckpoint(ctx, commands, now)
	return result, err
}

func replayTimerPagesWithCheckpoint(ctx context.Context, commands []timer.Command, now time.Time) (timer.Result, *timerReplayCheckpoint, error) {
	ordered := slices.Clone(commands)
	slices.SortFunc(ordered, compareReplayCommands)
	sessions := make(map[string]coreTimerSession)
	history := make(map[string]timer.HistoryItem)
	output := coreTimerResult{Outcomes: make(map[string]coreTimerOutcome, len(ordered))}
	var current *string
	var after json.RawMessage
	for offset := 0; offset < len(ordered); offset += timerReplayPageSize {
		end := min(offset+timerReplayPageSize, len(ordered))
		page, err := callTimerReplayPage(ctx, ordered[offset:end], sessions, current, after, end == len(ordered), now)
		if err != nil {
			return timer.Result{}, nil, err
		}
		applyReplayPage(page, sessions, history, output.Outcomes)
		output.Canonical = page.Canonical
		current, after = page.CurrentTimerID, page.After
	}
	output.Sessions, output.History = orderedReplayProjection(sessions, history)
	result, err := timerResultFromCore(output, commands)
	if err != nil {
		return timer.Result{}, nil, err
	}
	checkpoint := checkpointFromReplayState(ordered, sessions, history, output.Outcomes, result, current, after)
	return result, checkpoint, nil
}

func callTimerReplayPage(
	ctx context.Context,
	batch []timer.Command,
	sessions map[string]coreTimerSession,
	current *string,
	after json.RawMessage,
	isLast bool,
	now time.Time,
) (timerReplayPage, error) {
	input := map[string]any{
		"commands": coreTimerCommands(batch), "sessions": replaySeeds(sessions, current, batch),
		"currentTimerId": current, "after": after,
	}
	if isLast {
		input["now"] = now.UTC().Format(time.RFC3339Nano)
	}
	var page timerReplayPage
	if err := callAccountSharedCore(ctx, "timer.replay.page.v1", input, &page); err != nil {
		return timerReplayPage{}, err
	}
	return page, nil
}

func applyReplayPage(
	page timerReplayPage,
	sessions map[string]coreTimerSession,
	history map[string]timer.HistoryItem,
	outcomes map[string]coreTimerOutcome,
) {
	for _, session := range page.Sessions {
		sessions[session.TimerID] = session
		delete(history, session.TimerID)
	}
	for _, item := range page.History {
		history[item.TimerID] = item
	}
	for id, outcome := range page.Outcomes {
		outcomes[id] = outcome
	}
}

func checkpointFromReplayState(
	ordered []timer.Command,
	sessions map[string]coreTimerSession,
	history map[string]timer.HistoryItem,
	outcomes map[string]coreTimerOutcome,
	result timer.Result,
	current *string,
	afterRaw json.RawMessage,
) *timerReplayCheckpoint {
	decoded := make(map[string]timer.Session, len(result.Sessions))
	for _, session := range result.Sessions {
		decoded[session.TimerID] = session
	}
	checkpoint := &timerReplayCheckpoint{
		sessions:        sessions,
		decodedSessions: decoded,
		history:         history,
		outcomes:        outcomes,
		currentTimerID:  cloneStringPointer(current),
		afterRaw:        slices.Clone(afterRaw),
		autoCompletedAt: naturalCompletionTime(result),
	}
	if len(ordered) > 0 {
		checkpoint.after = commandOrderKey(ordered[len(ordered)-1])
		checkpoint.hasAfter = true
	}
	return checkpoint
}

func buildTimerCheckpoint(commands []timer.Command, output coreTimerResult, result timer.Result) (*timerReplayCheckpoint, error) {
	sessions := make(map[string]coreTimerSession, len(output.Sessions))
	for _, session := range output.Sessions {
		sessions[session.TimerID] = session
	}
	history := make(map[string]timer.HistoryItem, len(output.History))
	for _, item := range output.History {
		history[item.TimerID] = item
	}
	var current *string
	if result.Canonical != nil {
		id := result.Canonical.ID
		current = &id
	}
	var afterKey timerOrderKey
	var afterRaw json.RawMessage
	hasAfter := len(commands) > 0
	if hasAfter {
		afterKey = maxCommandOrderKey(commands)
		var err error
		afterRaw, err = json.Marshal(afterKey)
		if err != nil {
			return nil, fmt.Errorf("encode timer replay cursor: %w", err)
		}
	}
	decoded := make(map[string]timer.Session, len(result.Sessions))
	for _, session := range result.Sessions {
		decoded[session.TimerID] = session
	}
	return &timerReplayCheckpoint{
		sessions:        sessions,
		decodedSessions: decoded,
		history:         history,
		outcomes:        maps.Clone(output.Outcomes),
		currentTimerID:  current,
		after:           afterKey,
		afterRaw:        afterRaw,
		hasAfter:        hasAfter,
		autoCompletedAt: naturalCompletionTime(result),
	}, nil
}

func maxCommandOrderKey(commands []timer.Command) timerOrderKey {
	best := commandOrderKey(commands[0])
	for _, command := range commands[1:] {
		candidate := commandOrderKey(command)
		if compareTimerOrder(candidate, best) > 0 {
			best = candidate
		}
	}
	return best
}

func replayTimerDelta(
	ctx context.Context,
	base *timerReplayCheckpoint,
	newCommands []timer.Command,
	now time.Time,
) (timer.Result, *timerReplayCheckpoint, []string, error) {
	ordered := slices.Clone(newCommands)
	slices.SortFunc(ordered, compareReplayCommands)
	state := cloneTimerCheckpoint(base)
	touched := make(map[string]struct{}, len(ordered)+1)
	if state.currentTimerID != nil {
		touched[*state.currentTimerID] = struct{}{}
	}
	deltaOutcomes := make(map[string]coreTimerOutcome, len(ordered))
	var canonical coreNullable[timer.CanonicalTimer]
	for offset := 0; offset < len(ordered) || (offset == 0 && len(ordered) == 0); offset += timerReplayPageSize {
		end := min(offset+timerReplayPageSize, len(ordered))
		batch := ordered[offset:end]
		page, err := callTimerReplayPage(ctx, batch, state.sessions, state.currentTimerID, state.afterRaw, end == len(ordered), now)
		if err != nil {
			return timer.Result{}, nil, nil, err
		}
		if !page.Canonical.present || page.History == nil || page.Sessions == nil || page.Outcomes == nil {
			return timer.Result{}, nil, nil, errors.New("missing required timer output field")
		}
		for _, session := range page.Sessions {
			touched[session.TimerID] = struct{}{}
		}
		applyReplayPage(page, state.sessions, state.history, deltaOutcomes)
		canonical = page.Canonical
		state.currentTimerID, state.afterRaw = page.CurrentTimerID, page.After
		if len(ordered) == 0 {
			break
		}
	}
	return finalizeTimerDelta(state, ordered, deltaOutcomes, canonical, touched)
}

func finalizeTimerDelta(
	state *timerReplayCheckpoint,
	ordered []timer.Command,
	deltaOutcomes map[string]coreTimerOutcome,
	canonical coreNullable[timer.CanonicalTimer],
	touched map[string]struct{},
) (timer.Result, *timerReplayCheckpoint, []string, error) {
	if err := validateTimerDeltaOutputs(state, ordered, deltaOutcomes, canonical, touched); err != nil {
		return timer.Result{}, nil, nil, fmt.Errorf("validate shared timer output: %w", err)
	}
	maps.Copy(state.outcomes, deltaOutcomes)
	changedIDs := make([]string, 0, len(touched))
	for timerID := range touched {
		changedIDs = append(changedIDs, timerID)
		decoded, err := timerSessionFromCore(state.sessions[timerID])
		if err != nil {
			return timer.Result{}, nil, nil, err
		}
		state.decodedSessions[timerID] = decoded
	}
	slices.Sort(changedIDs)
	if len(ordered) > 0 {
		state.after = commandOrderKey(ordered[len(ordered)-1])
		state.hasAfter = true
	}
	result := buildResultFromCheckpoint(state, canonical.value)
	state.autoCompletedAt = naturalCompletionTime(result)
	return result, state, changedIDs, nil
}

func validateTimerDeltaOutputs(
	state *timerReplayCheckpoint,
	ordered []timer.Command,
	deltaOutcomes map[string]coreTimerOutcome,
	canonical coreNullable[timer.CanonicalTimer],
	touched map[string]struct{},
) error {
	newByID, newTimerIDs, err := timerCommandIndex(ordered)
	if err != nil {
		return err
	}
	if err := validateTimerOutcomes(deltaOutcomes, newByID); err != nil {
		return err
	}
	commandExists := func(id string) bool {
		if _, ok := newByID[id]; ok {
			return true
		}
		_, ok := state.outcomes[id]
		return ok
	}
	for timerID := range touched {
		session, exists := state.sessions[timerID]
		if !exists {
			continue
		}
		if _, known := newTimerIDs[timerID]; !known {
			if _, prev := state.decodedSessions[timerID]; !prev {
				return fmt.Errorf("timer session references unknown timer %q", timerID)
			}
		}
		if err := validateDeltaSession(session, state.sessions, commandExists); err != nil {
			return err
		}
	}
	return validateDeltaCanonicalAndHistory(canonical.value, state.sessions, state.history, touched, commandExists)
}

func validateDeltaSession(session coreTimerSession, all map[string]coreTimerSession, commandExists func(string) bool) error {
	if !validTimerPhase(session.Phase) || !validTimerStatus(session.Status) {
		return fmt.Errorf("timer session %q has invalid phase or status", session.TimerID)
	}
	if session.PlannedDurationMs < minimumDurationMs || session.PlannedDurationMs > maximumTimerDurationMs ||
		session.ElapsedAtAnchorMs < 0 || session.ElapsedAtAnchorMs > session.PlannedDurationMs {
		return fmt.Errorf("timer session %q has invalid duration", session.TimerID)
	}
	if _, err := parseRequiredCoreTime("timer anchor", session.AnchorAt); err != nil {
		return err
	}
	if _, err := parseRequiredCoreTime("timer start", session.StartedAt); err != nil {
		return err
	}
	if err := validateSessionTerminalFields(session); err != nil {
		return err
	}
	if session.LastCommandID == "" || !commandExists(session.LastCommandID) {
		return fmt.Errorf("last timer command %q is unknown", session.LastCommandID)
	}
	if session.TerminalCommandID != "" && !commandExists(session.TerminalCommandID) {
		return fmt.Errorf("terminal timer command %q is unknown", session.TerminalCommandID)
	}
	if session.SupersededByTimerID != "" {
		if _, exists := all[session.SupersededByTimerID]; !exists {
			return fmt.Errorf("timer session %q references missing superseding timer", session.TimerID)
		}
	}
	return validateDeltaIntent(session.LastIntent, commandExists)
}

func validateDeltaIntent(intent *timer.Intent, commandExists func(string) bool) error {
	if intent == nil {
		return nil
	}
	if intent.Type == "" {
		return errors.New("timer intent type is empty")
	}
	if intent.CommandID == "" || !commandExists(intent.CommandID) {
		return fmt.Errorf("timer intent command %q is unknown", intent.CommandID)
	}
	_, err := parseRequiredCoreTime("timer intent", intent.OccurredAt)
	return err
}

func validateDeltaCanonicalAndHistory(
	canonical *timer.CanonicalTimer,
	sessions map[string]coreTimerSession,
	history map[string]timer.HistoryItem,
	touched map[string]struct{},
	commandExists func(string) bool,
) error {
	if err := validateDeltaCanonical(canonical, sessions, commandExists); err != nil {
		return err
	}
	for timerID := range touched {
		item, exists := history[timerID]
		if !exists {
			continue
		}
		if err := validateDeltaHistoryItem(item, sessions, commandExists); err != nil {
			return err
		}
	}
	return nil
}

func validateDeltaCanonical(
	canonical *timer.CanonicalTimer,
	sessions map[string]coreTimerSession,
	commandExists func(string) bool,
) error {
	if canonical == nil {
		return nil
	}
	session, exists := sessions[canonical.ID]
	if canonical.ID == "" || !exists || !canonicalMatchesSession(*canonical, session) {
		return errors.New("canonical timer is inconsistent with its session")
	}
	return validateDeltaIntent(canonical.LastIntent, commandExists)
}

func validateDeltaHistoryItem(
	item timer.HistoryItem,
	sessions map[string]coreTimerSession,
	commandExists func(string) bool,
) error {
	session, sessionExists := sessions[item.TimerID]
	if item.ID == "" || !sessionExists || !historyMatchesSession(item, session) {
		return errors.New("timer history is inconsistent with its session")
	}
	if item.CommandID != "" && !commandExists(item.CommandID) {
		return fmt.Errorf("timer history command %q is unknown", item.CommandID)
	}
	if err := validateHistoryElapsed(item); err != nil {
		return err
	}
	return validateHistoryCompletion(item)
}

func buildResultFromCheckpoint(state *timerReplayCheckpoint, canonical *timer.CanonicalTimer) timer.Result {
	sessions := make([]timer.Session, 0, len(state.decodedSessions))
	for _, session := range state.decodedSessions {
		sessions = append(sessions, session)
	}
	slices.SortFunc(sessions, func(a, b timer.Session) int { return cmp.Compare(a.TimerID, b.TimerID) })
	history := sortedHistoryMap(state.history)
	if len(history) == 0 {
		history = nil
	}
	if len(sessions) == 0 {
		sessions = nil
	}
	return timer.Result{
		Canonical: canonical,
		History:   history,
		Sessions:  sessions,
		Outcomes:  timerOutcomesFromCore(state.outcomes),
	}
}

func replaySeeds(sessions map[string]coreTimerSession, current *string, commands []timer.Command) []coreTimerSession {
	needed := make(map[string]struct{})
	if current != nil {
		needed[*current] = struct{}{}
	}
	for _, command := range commands {
		needed[command.TimerID] = struct{}{}
	}
	seeds := make([]coreTimerSession, 0, len(needed))
	for id := range needed {
		if session, exists := sessions[id]; exists {
			seeds = append(seeds, session)
		}
	}
	slices.SortFunc(seeds, func(a, b coreTimerSession) int { return cmp.Compare(a.TimerID, b.TimerID) })
	return seeds
}

// Ordering mirrors the Core log key; each page validates its continuation key.
func compareReplayCommands(a, b timer.Command) int {
	if order := cmp.Compare(a.HLCWallMs, b.HLCWallMs); order != 0 {
		return order
	}
	if order := cmp.Compare(a.HLCCounter, b.HLCCounter); order != 0 {
		return order
	}
	if order := cmp.Compare(a.DeviceID, b.DeviceID); order != 0 {
		return order
	}
	return cmp.Compare(a.ID, b.ID)
}

type parsedHistoryEntry struct {
	item    timer.HistoryItem
	endedAt time.Time
	valid   bool
}

func sortedHistoryMap(history map[string]timer.HistoryItem) []timer.HistoryItem {
	if len(history) == 0 {
		return []timer.HistoryItem{}
	}
	entries := make([]parsedHistoryEntry, 0, len(history))
	for _, item := range history {
		parsed, err := time.Parse(time.RFC3339Nano, item.EndedAt)
		entries = append(entries, parsedHistoryEntry{item: item, endedAt: parsed, valid: err == nil})
	}
	slices.SortFunc(entries, func(a, b parsedHistoryEntry) int {
		if a.valid && b.valid {
			if order := b.endedAt.Compare(a.endedAt); order != 0 {
				return order
			}
		} else if order := cmp.Compare(b.item.EndedAt, a.item.EndedAt); order != 0 {
			return order
		}
		return cmp.Compare(a.item.TimerID, b.item.TimerID)
	})
	items := make([]timer.HistoryItem, len(entries))
	for index, entry := range entries {
		items[index] = entry.item
	}
	return items
}

func orderedReplayProjection(sessions map[string]coreTimerSession, history map[string]timer.HistoryItem) ([]coreTimerSession, []timer.HistoryItem) {
	result := make([]coreTimerSession, 0, len(sessions))
	for _, session := range sessions {
		result = append(result, session)
	}
	slices.SortFunc(result, func(a, b coreTimerSession) int { return cmp.Compare(a.TimerID, b.TimerID) })
	return result, sortedHistoryMap(history)
}
