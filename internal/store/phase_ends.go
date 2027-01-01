package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"math"
	"slices"
	"time"

	"pomodorough/internal/timer"
)

// phaseEndToleranceMs accepts a finish that a client recorded just before the
// planned end, because device clocks and timers are not exact.
const phaseEndToleranceMs = 2_000

// PhaseEndLookback is how long after its end a phase may still be announced.
// Compaction keeps the events of this time, because a snapshot does not tell
// when a client recorded a finish.
const PhaseEndLookback = 2 * time.Minute

// PhaseEnd is the moment a focus or break reaches its planned length.
type PhaseEnd struct {
	TimerID  string
	Phase    string
	EndsAtMs int64
}

// PhaseEnds holds the phase ends a browser may have to be told about.
type PhaseEnds struct {
	// HasBrowser is false when no browser is registered. The rest is then empty.
	HasBrowser bool
	// Reached lists the recent sessions that ran for their full planned length.
	Reached []PhaseEnd
	// Next is nil when no timer runs, or when the running one has no planned end.
	Next *PhaseEnd
}

type AccountRef struct {
	UserID     string
	Generation int64
}

// PhaseEndsForGeneration projects the log for its phase ends. Reached covers
// the lookback before now. Core replays the log after the account lock is
// released.
func (s *Store) PhaseEndsForGeneration(ctx context.Context, userID string, generation int64, now time.Time, lookback time.Duration) (PhaseEnds, error) {
	nowMs := max(now.UTC().UnixMilli(), int64(1))
	payload, err := withReadOnlyAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (map[string]any, error) {
		return readPhaseEndInput(ctx, db, nowMs)
	})
	if err != nil || payload == nil {
		return PhaseEnds{}, err
	}
	history, current, err := projectSessions(ctx, payload)
	if err != nil {
		return PhaseEnds{}, err
	}
	reached, err := recentPhaseEnds(ctx, payload, history, nowMs-lookback.Milliseconds())
	if err != nil {
		return PhaseEnds{}, err
	}
	reached, err = withoutEndedBreaks(payload, reached)
	if err != nil {
		return PhaseEnds{}, err
	}
	next, err := nextPhaseEnd(current)
	if err != nil {
		return PhaseEnds{}, err
	}
	return PhaseEnds{HasBrowser: true, Reached: reached, Next: next}, nil
}

func projectSessions(ctx context.Context, payload map[string]any) ([]timer.HistoryItem, *timer.CanonicalTimer, error) {
	var projection map[string]json.RawMessage
	if err := callAccountSharedCore(ctx, "eventLog.reduce.v1", payload, &projection); err != nil {
		return nil, nil, err
	}
	var history []timer.HistoryItem
	if err := json.Unmarshal(projection["history"], &history); err != nil {
		return nil, nil, fmt.Errorf("decode projected history: %w", err)
	}
	var current *timer.CanonicalTimer
	if err := json.Unmarshal(projection["canonicalTimer"], &current); err != nil {
		return nil, nil, fmt.Errorf("decode projected timer: %w", err)
	}
	return history, current, nil
}

// readPhaseEndInput returns nil when no browser is registered.
func readPhaseEndInput(ctx context.Context, db *sql.DB, nowMs int64) (map[string]any, error) {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	registered, err := hasBrowserPush(ctx, tx, nowMs)
	if err != nil || !registered {
		return nil, err
	}
	events, err := querySyncEventsUpTo(ctx, tx, math.MaxInt64)
	if err != nil {
		return nil, err
	}
	return syncReplayPayload(ctx, tx, events, nowMs)
}

func hasBrowserPush(ctx context.Context, tx *sql.Tx, nowMs int64) (bool, error) {
	var registered bool
	query := `SELECT EXISTS (` + livePushRegistrationQuery + ` AND p.platform = 'webpush')`
	err := tx.QueryRowContext(ctx, query, nowMs).Scan(&registered)
	return registered, err
}

// recentPhaseEnds dates each end by the moment the timer ran out. A finish that
// a client records later moves the projected end to the time of that finish, so
// Core projects the log again without the finishes of the sessions it found.
func recentPhaseEnds(ctx context.Context, payload map[string]any, history []timer.HistoryItem, sinceMs int64) ([]PhaseEnd, error) {
	reached, err := reachedPhaseEnds(history, sinceMs)
	if err != nil || len(reached) == 0 {
		return reached, err
	}
	unfinished, removed, err := withoutFinishes(payload, reached)
	if err != nil || !removed {
		return reached, err
	}
	history, _, err = projectSessions(ctx, unfinished)
	if err != nil {
		return nil, err
	}
	ranOut, err := reachedPhaseEnds(history, math.MinInt64)
	if err != nil {
		return nil, err
	}
	ranOutAtMs := make(map[string]int64, len(ranOut))
	for _, end := range ranOut {
		ranOutAtMs[end.TimerID] = end.EndsAtMs
	}
	var recent []PhaseEnd
	for _, end := range reached {
		// A timer that was finished just before its end has not run out yet.
		if atMs, ok := ranOutAtMs[end.TimerID]; ok {
			end.EndsAtMs = min(end.EndsAtMs, atMs)
		}
		if end.EndsAtMs >= sinceMs {
			recent = append(recent, end)
		}
	}
	return recent, nil
}

// withoutEndedBreaks leaves out each automatic break that was already over when
// a client finished its focus. The client dates such a break back to the end of
// the focus, so nobody saw it run.
func withoutEndedBreaks(payload map[string]any, ends []PhaseEnd) ([]PhaseEnd, error) {
	if len(ends) == 0 {
		return ends, nil
	}
	events, ok := payload["events"].([]SyncV2Event)
	if !ok {
		return nil, errors.New("phase end replay has no events")
	}
	finishedAtMs := make(map[string]int64)
	focusOfBreak := make(map[string]string)
	for _, event := range events {
		action, err := decodePhaseEndAction(event)
		if err != nil {
			return nil, err
		}
		switch {
		case action.Type == "timer.start" && action.AfterTimerID != "":
			focusOfBreak[action.TimerID] = action.AfterTimerID
		case action.Type == "timer.finish":
			if first, ok := finishedAtMs[action.TimerID]; !ok || event.AtMs < first {
				finishedAtMs[action.TimerID] = event.AtMs
			}
		}
	}
	return slices.DeleteFunc(ends, func(end PhaseEnd) bool {
		focusID, automatic := focusOfBreak[end.TimerID]
		finishedAt, finished := finishedAtMs[focusID]
		return automatic && finished && finishedAt >= end.EndsAtMs
	}), nil
}

type phaseEndAction struct {
	Type         string `json:"type"`
	TimerID      string `json:"timerId"`
	AfterTimerID string `json:"afterTimerId"`
}

func decodePhaseEndAction(event SyncV2Event) (phaseEndAction, error) {
	var action phaseEndAction
	if err := json.Unmarshal(event.Action, &action); err != nil {
		return phaseEndAction{}, fmt.Errorf("decode timer action: %w", err)
	}
	return action, nil
}

// withoutFinishes copies the replay input and leaves out every timer.finish of
// the given sessions. Compaction keeps the events of the PhaseEndLookback, so a
// recent finish is still an event unless the log reached its hard row limit.
func withoutFinishes(payload map[string]any, ends []PhaseEnd) (map[string]any, bool, error) {
	events, ok := payload["events"].([]SyncV2Event)
	if !ok {
		return nil, false, errors.New("phase end replay has no events")
	}
	timerIDs := make(map[string]struct{}, len(ends))
	for _, end := range ends {
		timerIDs[end.TimerID] = struct{}{}
	}
	kept := make([]SyncV2Event, 0, len(events))
	for _, event := range events {
		action, err := decodePhaseEndAction(event)
		if err != nil {
			return nil, false, err
		}
		if _, ended := timerIDs[action.TimerID]; !ended || action.Type != "timer.finish" {
			kept = append(kept, event)
		}
	}
	unfinished := maps.Clone(payload)
	unfinished["events"] = kept
	return unfinished, len(kept) < len(events), nil
}

func reachedPhaseEnds(history []timer.HistoryItem, sinceMs int64) ([]PhaseEnd, error) {
	var reached []PhaseEnd
	for _, item := range history {
		if item.Status != "completed" || item.OpenEnded || item.ElapsedMs == nil ||
			*item.ElapsedMs < item.PlannedDurationMs-phaseEndToleranceMs {
			continue
		}
		endedAt, err := time.Parse(time.RFC3339Nano, item.EndedAt)
		if err != nil {
			return nil, fmt.Errorf("parse session end: %w", err)
		}
		if endedAt.UnixMilli() >= sinceMs {
			reached = append(reached, PhaseEnd{TimerID: item.TimerID, Phase: item.Phase, EndsAtMs: endedAt.UnixMilli()})
		}
	}
	return reached, nil
}

func nextPhaseEnd(current *timer.CanonicalTimer) (*PhaseEnd, error) {
	if current == nil || current.Status != "running" || current.OpenEnded {
		return nil, nil
	}
	anchor, err := time.Parse(time.RFC3339Nano, current.AnchorAt)
	if err != nil {
		return nil, fmt.Errorf("parse timer anchor: %w", err)
	}
	return &PhaseEnd{
		TimerID:  current.ID,
		Phase:    current.Phase,
		EndsAtMs: anchor.UnixMilli() + current.PlannedDurationMs - current.ElapsedAtAnchorMs,
	}, nil
}

// AccountsWithBrowserPush lists the accounts that have a registered browser.
// An account that cannot be read is reported and does not hide the others.
func (s *Store) AccountsWithBrowserPush(ctx context.Context, now time.Time) ([]AccountRef, error) {
	userIDs, err := accountStorageUserIDs(s.usersDir)
	if err != nil {
		return nil, err
	}
	var accounts []AccountRef
	var failures []error
	for _, userID := range userIDs {
		if err := ctx.Err(); err != nil {
			return accounts, err
		}
		generation, registered, err := s.browserPushGeneration(ctx, userID, now)
		if err != nil {
			failures = append(failures, err)
		} else if registered {
			accounts = append(accounts, AccountRef{UserID: userID, Generation: generation})
		}
	}
	return accounts, errors.Join(failures...)
}

func (s *Store) browserPushGeneration(ctx context.Context, userID string, now time.Time) (int64, bool, error) {
	unlock := s.LockUser(userID)
	defer unlock()
	db, generation, err := s.openExistingUserWithGeneration(ctx, userID)
	if errors.Is(err, ErrNotFound) || errors.Is(err, ErrAccountDeleted) {
		return 0, false, nil
	}
	if err != nil {
		return 0, false, err
	}
	defer db.Close()
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return 0, false, err
	}
	defer tx.Rollback()
	registered, err := hasBrowserPush(ctx, tx, now.UTC().UnixMilli())
	return generation, registered, err
}
