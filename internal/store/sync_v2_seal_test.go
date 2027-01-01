package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"maps"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"
)

const sealTestSessions = 200

// newSealTestStore holds one finished session every 12 hours from 2026-01-05 to 2026-04-14.
func newSealTestStore(t *testing.T) (*Store, time.Time) {
	t.Helper()
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	seedSyncV2Sessions(t, s, 0)
	var push []SyncV2Event
	now := costTestStart
	for i := range sealTestSessions {
		now = costTestStart.Add(time.Duration(i) * 12 * time.Hour)
		push = append(push, finishedSessionEvents(i, now)...)
	}
	now = now.Add(25 * time.Minute)
	for len(push) > 0 {
		batch := push[:min(len(push), maxSyncV2Push)]
		pushSealTestEvents(t, s, "cost-device", now, batch...)
		push = push[len(batch):]
	}
	return s, now
}

func pushSealTestEvents(t *testing.T, s *Store, deviceID string, now time.Time, events ...SyncV2Event) {
	t.Helper()
	if _, err := s.SyncV2ForGeneration(context.Background(), costTestUser, 1, SyncV2Request{DeviceID: deviceID, Push: events}, now); err != nil {
		t.Fatalf("push events: %v", err)
	}
}

func compactSealTestStore(t *testing.T, s *Store, now time.Time, sealAfterDays int) {
	t.Helper()
	compactSealTestStoreWithin(t, context.Background(), s, now, sealAfterDays)
}

func compactSealTestStoreWithin(t *testing.T, ctx context.Context, s *Store, now time.Time, sealAfterDays int) {
	t.Helper()
	policy := CompactionPolicy{
		TriggerRowCount: 1, MinTailEvents: 4, ActiveDeviceWindow: time.Nanosecond,
		SealHistoryBeforeMs: historySealCutoffMs(now, sealAfterDays),
	}
	if seq, err := s.CompactSyncV2ForGeneration(ctx, costTestUser, 1, now.Add(time.Second), policy); err != nil || seq == 0 {
		t.Fatalf("compact: seq=%d err=%v", seq, err)
	}
}

type sealTestPage struct {
	snapshot json.RawMessage
	events   []SyncV2Event
	segments []json.RawMessage
	months   []string
}

// readSealTestPage reads what a new device receives, including every referenced segment.
func readSealTestPage(t *testing.T, s *Store, now time.Time) sealTestPage {
	t.Helper()
	ctx := context.Background()
	page, err := s.SyncV2ForGeneration(ctx, costTestUser, 1, SyncV2Request{DeviceID: "fresh-device", Limit: maxSyncV2Limit}, now)
	if err != nil || page.HasMore {
		t.Fatalf("full page: hasMore=%t err=%v", page.HasMore, err)
	}
	segmentIDs, err := referencedSyncV2SegmentIDs(page.Snapshot)
	if err != nil {
		t.Fatalf("segment references: %v", err)
	}
	result := sealTestPage{snapshot: page.Snapshot, events: page.Events}
	for _, segmentID := range segmentIDs {
		record, err := s.GetSyncV2HistorySegmentForGeneration(ctx, costTestUser, 1, segmentID)
		if err != nil {
			t.Fatalf("segment %s: %v", segmentID, err)
		}
		result.segments = append(result.segments, record.Body)
		result.months = append(result.months, record.Month)
	}
	return result
}

func referencedSyncV2SegmentIDs(snapshot json.RawMessage) ([]string, error) {
	if len(snapshot) == 0 {
		return nil, nil
	}
	var sealed struct {
		HistorySegments map[string]json.RawMessage `json:"historySegments"`
	}
	if err := json.Unmarshal(snapshot, &sealed); err != nil {
		return nil, fmt.Errorf("decode snapshot segment references: %w", err)
	}
	return slices.Sorted(maps.Keys(sealed.HistorySegments)), nil
}

func (p sealTestPage) history(t *testing.T, now time.Time) any {
	t.Helper()
	payload := map[string]any{"snapshot": p.snapshot, "events": p.events, "nowMs": now.UnixMilli()}
	if len(p.segments) > 0 {
		payload["segments"] = p.segments
	}
	var reduced map[string]any
	if err := callAccountSharedCore(context.Background(), "eventLog.reduce.v1", payload, &reduced); err != nil {
		t.Fatalf("reduce: %v", err)
	}
	return reduced["history"]
}

func lateFinish(index int) SyncV2Event {
	event := finishedSessionEvents(index, costTestStart.Add(time.Duration(index)*12*time.Hour))[1]
	event.ID, event.DeviceID, event.OriginSeq = "late-finish", "late-device", 1
	event.AtMs -= (5 * time.Minute).Milliseconds()
	return event
}

func TestHistorySealCutoffIsTheStartOfAMonth(t *testing.T) {
	utc := func(year int, month time.Month, day int) time.Time {
		return time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
	}
	east := time.FixedZone("UTC+14", 14*60*60)
	for name, test := range map[string]struct {
		now  time.Time
		days int
		want int64
	}{
		"off":           {utc(2026, 4, 14), 0, 0},
		"mid month":     {utc(2026, 4, 14).Add(time.Hour), 30, utc(2026, 3, 1).UnixMilli()},
		"month start":   {utc(2026, 3, 31), 30, utc(2026, 3, 1).UnixMilli()},
		"across a year": {utc(2026, 1, 10), 30, utc(2025, 12, 1).UnixMilli()},
		"other zone":    {time.Date(2026, 5, 1, 5, 0, 0, 0, east), 30, utc(2026, 3, 1).UnixMilli()},
		"before epoch":  {utc(1970, 1, 20), 30, 0},
	} {
		if got := historySealCutoffMs(test.now, test.days); got != test.want {
			t.Errorf("%s: cutoff = %d, want %d", name, got, test.want)
		}
	}
}

func TestCompactionSealsOldHistoryWithoutChangingIt(t *testing.T) {
	plain, now := newSealTestStore(t)
	compactSealTestStore(t, plain, now, 0)
	sealed, _ := newSealTestStore(t)
	compactSealTestStore(t, sealed, now, 30)

	full, short := readSealTestPage(t, plain, now), readSealTestPage(t, sealed, now)
	if len(full.segments) != 0 {
		t.Fatalf("compaction sealed months %v with sealing off", full.months)
	}
	if want := []string{"2026-01", "2026-02"}; !reflect.DeepEqual(short.months, want) {
		t.Fatalf("sealed months = %v, want %v", short.months, want)
	}
	if len(short.snapshot) >= len(full.snapshot)*2/3 {
		t.Fatalf("sealed snapshot has %d bytes, unsealed has %d", len(short.snapshot), len(full.snapshot))
	}
	history, _ := short.history(t, now).([]any)
	if len(history) != sealTestSessions || !reflect.DeepEqual(any(history), full.history(t, now)) {
		t.Fatalf("sealed history has %d sessions and must equal the unsealed history", len(history))
	}
}

func TestCompactionFoldsALateEventIntoSealedHistory(t *testing.T) {
	plain, now := newSealTestStore(t)
	sealed, _ := newSealTestStore(t)
	compactSealTestStore(t, sealed, now, 30)
	before := readSealTestPage(t, sealed, now)
	later := now.Add(time.Hour)

	// Sealing is off for the second compaction: sealed months must stay readable.
	for _, s := range []*Store{plain, sealed} {
		pushSealTestEvents(t, s, "late-device", later, lateFinish(3))
		pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions, now)...)
		pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions+1, now.Add(30*time.Minute))...)
		compactSealTestStore(t, s, later, 0)
	}

	after := readSealTestPage(t, sealed, later)
	for _, event := range after.events {
		if event.ID == "late-finish" {
			t.Fatal("the late event was not compacted")
		}
	}
	if !reflect.DeepEqual(after.months, before.months) || reflect.DeepEqual(after.segments, before.segments) {
		t.Fatalf("months %v became %v; January must have a new body", before.months, after.months)
	}
	if !reflect.DeepEqual(after.history(t, later), readSealTestPage(t, plain, later).history(t, later)) {
		t.Fatal("history with a late event differs between the sealed and the unsealed log")
	}
}

func TestCompactionKeepsALateEventWhenASegmentBodyIsUnusable(t *testing.T) {
	for name, change := range map[string]string{
		"missing":              `DELETE FROM sync_history_segments WHERE month = '2026-01'`,
		"too large for a call": `UPDATE sync_history_segments SET body_json = '"' || hex(zeroblob(9000000)) || '"' WHERE month = '2026-01'`,
	} {
		t.Run(name, func(t *testing.T) {
			if ids := logAfterLateFinish(t, 3, change); len(ids) != 5 || !strings.HasPrefix(ids[0], "late-finish") {
				t.Fatalf("log = %v, want the late event and a tail of 4", ids)
			}
		})
	}
}

// The sealed history of a long account is larger than one Core call accepts.
func TestCompactionReadsOnlyTheSealedMonthThatALateEventNeeds(t *testing.T) {
	const february = 72
	ids := logAfterLateFinish(t, february, `DELETE FROM sync_history_segments WHERE month = '2026-01'`)
	if len(ids) != 4 || strings.HasPrefix(ids[0], "late-finish") {
		t.Fatalf("log = %v, want only a tail of 4", ids)
	}
}

// A session that ended in February started when one in January ended, so both months must come back.
func TestCompactionReadsOneMoreMonthWhenARestoredMonthNeedsIt(t *testing.T) {
	const february = 72
	midnight := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	// The log always keeps its last 4 events, so two sessions in April follow the pair.
	april := time.Date(2026, 4, 10, 16, 0, 0, 0, time.UTC)
	var peer []SyncV2Event
	for i, start := range []time.Time{midnight.Add(-40 * time.Minute), midnight.Add(-15 * time.Minute), april, april.Add(time.Hour)} {
		peer = append(peer, finishedSessionEvents(sealTestSessions+10+i, start)...)
	}
	for i := range peer {
		peer[i].DeviceID, peer[i].OriginSeq = "other-device", int64(i+1)
	}
	ids := logAfterLateFinish(t, february, `SELECT 1`, peer...)
	if len(ids) != 4 || strings.HasPrefix(ids[0], "late-finish") {
		t.Fatalf("log = %v, want only a tail of 4", ids)
	}
}

// logAfterLateFinish compacts a late event of the session at index after change ran on the sealed account.
func logAfterLateFinish(t *testing.T, index int, change string, sealedToo ...SyncV2Event) []string {
	t.Helper()
	s, now := newSealTestStore(t)
	if len(sealedToo) > 0 {
		pushSealTestEvents(t, s, sealedToo[0].DeviceID, now, sealedToo...)
	}
	compactSealTestStore(t, s, now, 30)
	db, err := s.OpenUser(context.Background(), costTestUser)
	if err != nil {
		t.Fatalf("open account: %v", err)
	}
	defer db.Close()
	if _, err := db.Exec(change); err != nil {
		t.Fatalf("change segment body: %v", err)
	}

	later := now.Add(time.Hour)
	pushSealTestEvents(t, s, "late-device", later, lateFinish(index))
	pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions, now)...)
	pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions+1, now.Add(30*time.Minute))...)
	compactSealTestStore(t, s, later, 30)
	return sealTestLogIDs(t, db)
}

// A slow account must still save the compaction that leaves the late event in the log.
func TestCompactionSavesItsFirstResultWhenTimeRunsOut(t *testing.T) {
	s, now := newSealTestStore(t)
	compactSealTestStore(t, s, now, 30)
	later := now.Add(time.Hour)
	pushSealTestEvents(t, s, "late-device", later, lateFinish(3))
	pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions, now)...)
	pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions+1, now.Add(30*time.Minute))...)

	// The budget covers the first Core call and the write, but leaves nothing for a second call.
	ctx, cancel := context.WithTimeout(context.Background(), compactionSaveReserve)
	defer cancel()
	compactSealTestStoreWithin(t, ctx, s, later, 30)
	db, err := s.OpenUser(context.Background(), costTestUser)
	if err != nil {
		t.Fatalf("open account: %v", err)
	}
	defer db.Close()
	if ids := sealTestLogIDs(t, db); len(ids) != 5 || !strings.HasPrefix(ids[0], "late-finish") {
		t.Fatalf("log = %v, want the late event and a tail of 4", ids)
	}

	// The next run with enough time folds the event in.
	pushSealTestEvents(t, s, "cost-device", later, finishedSessionEvents(sealTestSessions+2, now.Add(time.Hour))...)
	compactSealTestStore(t, s, later.Add(time.Hour), 30)
	if ids := sealTestLogIDs(t, db); len(ids) != 4 || strings.HasPrefix(ids[0], "late-finish") {
		t.Fatalf("log = %v, want only a tail of 4", ids)
	}
}

func sealTestLogIDs(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.Query(`SELECT id FROM sync_events ORDER BY seq`)
	if err != nil {
		t.Fatalf("read log: %v", err)
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			t.Fatalf("read log row: %v", err)
		}
		ids = append(ids, id)
	}
	return ids
}
