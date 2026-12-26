package store

import (
	"cmp"
	"container/list"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"sync"
	"time"

	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

const maxCachedAccountProjections = 128

type tableFingerprint struct {
	count    int64
	maxRowID int64
}

type accountFingerprint struct {
	generation          int64
	revision            int64
	canonicalWallMs     int64
	canonicalCounter    int64
	currentTimerID      string
	timerCommands       tableFingerprint
	taskOperations      tableFingerprint
	durationOperations  tableFingerprint
	autoStartOperations tableFingerprint
	selectedTaskOps     tableFingerprint
	commandOutcomes     int64
	timerSessions       int64
	replaceEpoch        uint64
}

type timerOrderKey struct {
	HLCWallMs  int64  `json:"hlcWallMs"`
	HLCCounter int64  `json:"hlcCounter"`
	DeviceID   string `json:"deviceId"`
	ID         string `json:"id"`
}

func commandOrderKey(command timer.Command) timerOrderKey {
	return timerOrderKey{
		HLCWallMs:  command.HLCWallMs,
		HLCCounter: command.HLCCounter,
		DeviceID:   command.DeviceID,
		ID:         command.ID,
	}
}

func compareTimerOrder(left, right timerOrderKey) int {
	if order := cmp.Compare(left.HLCWallMs, right.HLCWallMs); order != 0 {
		return order
	}
	if order := cmp.Compare(left.HLCCounter, right.HLCCounter); order != 0 {
		return order
	}
	if order := cmp.Compare(left.DeviceID, right.DeviceID); order != 0 {
		return order
	}
	return cmp.Compare(left.ID, right.ID)
}

type timerReplayCheckpoint struct {
	sessions        map[string]coreTimerSession
	decodedSessions map[string]timer.Session
	history         map[string]timer.HistoryItem
	outcomes        map[string]coreTimerOutcome
	currentTimerID  *string
	after           timerOrderKey
	afterRaw        json.RawMessage
	hasAfter        bool
	autoCompletedAt time.Time
}

type cachedAccountProjection struct {
	userID           string
	fingerprint      accountFingerprint
	timer            timer.Result
	timerCheckpoint  *timerReplayCheckpoint
	returned         returnedTimer
	carriedTaskOps   tableFingerprint
	tasks            []task.Task
	winningTasks     map[string]string
	taskOperations   []task.Operation
	durations        DurationsMs
	winningDurations map[string]struct{}
	autoStartBreaks  bool
	winningAutoStart string
	selectedTaskID   *string
	winningSelected  string
	canonicalHLC     coreHLC
	hasCanonicalHLC  bool
}

type accountProjectionCache struct {
	mu      sync.Mutex
	entries map[string]*list.Element
	order   *list.List
}

func newAccountProjectionCache() *accountProjectionCache {
	return &accountProjectionCache{
		entries: make(map[string]*list.Element),
		order:   list.New(),
	}
}

func (c *accountProjectionCache) get(userID string) *cachedAccountProjection {
	if c == nil {
		return nil
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	element, ok := c.entries[userID]
	if !ok {
		return nil
	}
	c.order.MoveToFront(element)
	return element.Value.(*cachedAccountProjection)
}

func (c *accountProjectionCache) put(entry *cachedAccountProjection) {
	if c == nil || entry == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if existing, ok := c.entries[entry.userID]; ok {
		existing.Value = entry
		c.order.MoveToFront(existing)
		return
	}
	c.entries[entry.userID] = c.order.PushFront(entry)
	for c.order.Len() > maxCachedAccountProjections {
		oldest := c.order.Back()
		if oldest == nil {
			break
		}
		evicted := oldest.Value.(*cachedAccountProjection)
		delete(c.entries, evicted.userID)
		c.order.Remove(oldest)
	}
}

func (c *accountProjectionCache) invalidate(userID string) {
	if c == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if element, ok := c.entries[userID]; ok {
		delete(c.entries, userID)
		c.order.Remove(element)
	}
}

func (s *Store) invalidateAccountCache(userID string) {
	s.replaceEpoch.Add(1)
	if s.cache != nil {
		s.cache.invalidate(userID)
	}
}

func readAccountFingerprint(ctx context.Context, source databaseQueryer, replaceEpoch uint64) (accountFingerprint, error) {
	var fp accountFingerprint
	fp.replaceEpoch = replaceEpoch
	err := source.QueryRowContext(ctx, `SELECT
		m.generation,
		a.revision,
		a.canonical_hlc_wall_ms,
		a.canonical_hlc_counter,
		COALESCE(a.current_timer_id, ''),
		(SELECT COUNT(*) FROM timer_commands),
		COALESCE((SELECT MAX(rowid) FROM timer_commands), 0),
		(SELECT COUNT(*) FROM task_operations),
		COALESCE((SELECT MAX(rowid) FROM task_operations), 0),
		(SELECT COUNT(*) FROM duration_operations),
		COALESCE((SELECT MAX(rowid) FROM duration_operations), 0),
		(SELECT COUNT(*) FROM auto_start_operations),
		COALESCE((SELECT MAX(rowid) FROM auto_start_operations), 0),
		(SELECT COUNT(*) FROM selected_task_operations),
		COALESCE((SELECT MAX(rowid) FROM selected_task_operations), 0),
		(SELECT COUNT(*) FROM command_outcomes),
		(SELECT COUNT(*) FROM timer_sessions)
	FROM account_state a
	JOIN account_metadata m ON m.singleton = 1
	WHERE a.singleton = 1`).Scan(
		&fp.generation, &fp.revision, &fp.canonicalWallMs, &fp.canonicalCounter, &fp.currentTimerID,
		&fp.timerCommands.count, &fp.timerCommands.maxRowID,
		&fp.taskOperations.count, &fp.taskOperations.maxRowID,
		&fp.durationOperations.count, &fp.durationOperations.maxRowID,
		&fp.autoStartOperations.count, &fp.autoStartOperations.maxRowID,
		&fp.selectedTaskOps.count, &fp.selectedTaskOps.maxRowID,
		&fp.commandOutcomes, &fp.timerSessions,
	)
	if err != nil {
		return accountFingerprint{}, fmt.Errorf("read account fingerprint: %w", err)
	}
	return fp, nil
}

func (fp accountFingerprint) matchesAll(other accountFingerprint) bool {
	return fp == other
}

func (fp accountFingerprint) sameAccount(other accountFingerprint) bool {
	return fp.generation == other.generation && fp.replaceEpoch == other.replaceEpoch
}

func timerResultValidAt(result timer.Result, checkpoint *timerReplayCheckpoint, now time.Time) bool {
	if checkpoint != nil && !checkpoint.autoCompletedAt.IsZero() && now.Before(checkpoint.autoCompletedAt) {
		return false
	}
	if result.Canonical == nil || result.Canonical.Status != "running" {
		return true
	}
	remainingMs := elapsedLimitMs(result.Canonical.PlannedDurationMs, result.Canonical.OpenEnded) - result.Canonical.ElapsedAtAnchorMs
	if remainingMs <= 0 {
		return false
	}
	anchorAt, err := time.Parse(time.RFC3339Nano, result.Canonical.AnchorAt)
	if err != nil {
		return false
	}
	return now.Before(anchorAt.Add(time.Duration(remainingMs) * time.Millisecond))
}

func naturalCompletionTime(result timer.Result) time.Time {
	if result.Canonical == nil || result.Canonical.Status != "completed" {
		return time.Time{}
	}
	for _, session := range result.Sessions {
		if session.TimerID == result.Canonical.ID && session.Status == "completed" && session.TerminalCommandID == "" {
			return session.EndedAt
		}
	}
	return time.Time{}
}

func cloneCanonicalTimer(source *timer.CanonicalTimer) *timer.CanonicalTimer {
	if source == nil {
		return nil
	}
	copied := *source
	if source.LastIntent != nil {
		intent := *source.LastIntent
		copied.LastIntent = &intent
	}
	return &copied
}

func cloneHistoryItems(source []timer.HistoryItem) []timer.HistoryItem {
	if source == nil {
		return nil
	}
	copied := make([]timer.HistoryItem, len(source))
	for i, item := range source {
		if item.ElapsedMs != nil {
			elapsed := *item.ElapsedMs
			item.ElapsedMs = &elapsed
		}
		copied[i] = item
	}
	return copied
}

func cloneTimerSessions(source []timer.Session) []timer.Session {
	if source == nil {
		return nil
	}
	copied := make([]timer.Session, len(source))
	for i, session := range source {
		if session.LastIntent != nil {
			intent := *session.LastIntent
			session.LastIntent = &intent
		}
		copied[i] = session
	}
	return copied
}

func cloneTimerResult(source timer.Result) timer.Result {
	return timer.Result{
		Canonical: cloneCanonicalTimer(source.Canonical),
		History:   cloneHistoryItems(source.History),
		Sessions:  cloneTimerSessions(source.Sessions),
		Outcomes:  maps.Clone(source.Outcomes),
	}
}

func cloneReturnedTimer(source returnedTimer) returnedTimer {
	return returnedTimer{
		Canonical: cloneCanonicalTimer(source.Canonical),
		History:   cloneHistoryItems(source.History),
	}
}

func cloneStringPointer(source *string) *string {
	if source == nil {
		return nil
	}
	copied := *source
	return &copied
}

func cloneCoreTimerSession(source coreTimerSession) coreTimerSession {
	if source.LastIntent != nil {
		intent := *source.LastIntent
		source.LastIntent = &intent
	}
	return source
}

func cloneTimerCheckpoint(source *timerReplayCheckpoint) *timerReplayCheckpoint {
	if source == nil {
		return nil
	}
	sessions := make(map[string]coreTimerSession, len(source.sessions))
	for id, session := range source.sessions {
		sessions[id] = cloneCoreTimerSession(session)
	}
	decoded := make(map[string]timer.Session, len(source.decodedSessions))
	for id, session := range source.decodedSessions {
		if session.LastIntent != nil {
			intent := *session.LastIntent
			session.LastIntent = &intent
		}
		decoded[id] = session
	}
	history := make(map[string]timer.HistoryItem, len(source.history))
	for id, item := range source.history {
		if item.ElapsedMs != nil {
			elapsed := *item.ElapsedMs
			item.ElapsedMs = &elapsed
		}
		history[id] = item
	}
	return &timerReplayCheckpoint{
		sessions:        sessions,
		decodedSessions: decoded,
		history:         history,
		outcomes:        maps.Clone(source.outcomes),
		currentTimerID:  cloneStringPointer(source.currentTimerID),
		after:           source.after,
		afterRaw:        slices.Clone(source.afterRaw),
		hasAfter:        source.hasAfter,
		autoCompletedAt: source.autoCompletedAt,
	}
}
