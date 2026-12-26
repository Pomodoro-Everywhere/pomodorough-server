package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"testing"
	"time"
)

func mustTaskID(t *testing.T, ctx context.Context, title string) string {
	t.Helper()
	out, err := withAccountSharedCoreSession(ctx, func(sctx context.Context) (string, error) {
		var res struct {
			ID        string `json:"id"`
			Title     string `json:"title"`
			UTF8Bytes int    `json:"utf8Bytes"`
		}
		if err := callAccountSharedCore(sctx, "task.identity.v1", map[string]any{"title": title}, &res); err != nil {
			return "", err
		}
		return res.ID, nil
	})
	if err != nil {
		t.Fatalf("task.identity.v1(%q): %v", title, err)
	}
	return out
}

func reduceViaCore(t *testing.T, ctx context.Context, snapshot json.RawMessage, events []SyncV2Event, nowMs int64) map[string]any {
	t.Helper()
	payload := map[string]any{"events": events, "nowMs": nowMs}
	if len(snapshot) > 0 && string(snapshot) != "null" {
		payload["snapshot"] = snapshot
	}
	out, err := withAccountSharedCoreSession(ctx, func(sctx context.Context) (map[string]any, error) {
		var res map[string]any
		if err := callAccountSharedCore(sctx, "eventLog.reduce.v1", payload, &res); err != nil {
			return nil, err
		}
		return res, nil
	})
	if err != nil {
		t.Fatalf("eventLog.reduce.v1: %v", err)
	}
	return out
}

func TestSyncV2IncrementalDeltaAndPagination(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "11111111111111111111111111111111"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	base := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	baseMs := base.UnixMilli()
	taskA := mustTaskID(t, ctx, "Alpha")

	// Device A pushes 3 events.
	resA, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "ev-a-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: baseMs + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskA))},
			{ID: "ev-a-2", DeviceID: "device-a-0001", OriginSeq: 2, AtMs: baseMs + 2000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "ev-a-3", DeviceID: "device-a-0001", OriginSeq: 3, AtMs: baseMs + 3000, Action: json.RawMessage(fmt.Sprintf(`{"type":"pref.selectedTask","taskId":%q}`, taskA))},
		},
	}, base.Add(10*time.Second))
	if err != nil {
		t.Fatalf("SyncV2 device A: %v", err)
	}
	if len(resA.Acks) != 3 || resA.HeadSeq != 3 || !resA.Changed {
		t.Fatalf("unexpected resA: head=%d changed=%v acks=%+v", resA.HeadSeq, resA.Changed, resA.Acks)
	}

	// Device B pulls with limit=2 -> paginated delta!
	page1, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-b-0002", AfterSeq: 0, Limit: 2,
	}, base.Add(11*time.Second))
	if err != nil {
		t.Fatalf("SyncV2 page1: %v", err)
	}
	if !page1.HasMore || len(page1.Events) != 2 || page1.Events[1].Seq != 2 {
		t.Fatalf("unexpected page1: hasMore=%v len=%d", page1.HasMore, len(page1.Events))
	}

	page2, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-b-0002", AfterSeq: 2, Limit: 2,
	}, base.Add(12*time.Second))
	if err != nil {
		t.Fatalf("SyncV2 page2: %v", err)
	}
	if page2.HasMore || len(page2.Events) != 1 || page2.Events[0].Seq != 3 {
		t.Fatalf("unexpected page2: hasMore=%v len=%d", page2.HasMore, len(page2.Events))
	}

	// Re-pushing identical ev-a-1 returns duplicate without inserting a new seq.
	dupRes, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 3,
		Push: []SyncV2Event{
			{ID: "ev-a-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: baseMs + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskA))},
		},
	}, base.Add(13*time.Second))
	if err != nil {
		t.Fatalf("SyncV2 duplicate: %v", err)
	}
	if dupRes.Acks[0].Status != "duplicate" || dupRes.HeadSeq != 3 || len(dupRes.Events) != 0 {
		t.Fatalf("unexpected duplicate result: %+v", dupRes)
	}
}

func TestSyncV2CompactionShrinkageAndLongOfflineCatchup(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "22222222222222222222222222222222"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	base := time.Date(2026, 10, 1, 10, 0, 0, 0, time.UTC)
	baseMs := base.UnixMilli()
	taskAlpha := mustTaskID(t, ctx, "Alpha")
	taskBeta := mustTaskID(t, ctx, "Beta")

	// Device A pushes initial events; Device Offline syncs up to seq 2 then disappears for 60 days.
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "a-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: baseMs + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskAlpha))},
			{ID: "a-2", DeviceID: "device-a-0001", OriginSeq: 2, AtMs: baseMs + 2000, Action: json.RawMessage(`{"type":"pref.duration","phase":"focus","durationMs":1500000}`)},
		},
	}, base.Add(10*time.Second))
	if err != nil {
		t.Fatalf("initial push: %v", err)
	}
	offInit, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-offline-3", AfterSeq: 0,
	}, base.Add(20*time.Second))
	if err != nil || offInit.HeadSeq != 2 {
		t.Fatalf("offline initial sync: %v head=%d", err, offInit.HeadSeq)
	}

	// 60 days later, Device A deletes Alpha, changes focus duration to 30m, and runs a focus session.
	later := base.Add(60 * 24 * time.Hour)
	laterMs := later.UnixMilli()
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 2,
		Push: []SyncV2Event{
			{ID: "a-3", DeviceID: "device-a-0001", OriginSeq: 3, AtMs: laterMs - 10_000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.delete","taskId":%q}`, taskAlpha))},
			{ID: "a-4", DeviceID: "device-a-0001", OriginSeq: 4, AtMs: laterMs - 9_000, Action: json.RawMessage(`{"type":"pref.duration","phase":"focus","durationMs":1800000}`)},
			{ID: "a-5", DeviceID: "device-a-0001", OriginSeq: 5, AtMs: laterMs - 8_000, Action: json.RawMessage(`{"type":"timer.start","timerId":"tm-a","phase":"focus","plannedDurationMs":60000}`)},
			{ID: "a-6", DeviceID: "device-a-0001", OriginSeq: 6, AtMs: laterMs - 1_000, Action: json.RawMessage(`{"type":"timer.finish","timerId":"tm-a"}`)},
		},
	}, later)
	if err != nil {
		t.Fatalf("later push: %v", err)
	}

	// Compact with low threshold: device-offline-3 was last seen 60 days ago (> 30d window),
	// so server compacts up to seq 5 (keeping 1 tail event) and shrinks sync_events!
	compactedSeq, err := userStore.CompactSyncV2ForGeneration(ctx, userID, 1, later, CompactionPolicy{
		TriggerRowCount: 4, MinTailEvents: 1, MaxUncompactedRows: 100, ActiveDeviceWindow: 30 * 24 * time.Hour,
	})
	if err != nil {
		t.Fatalf("CompactSyncV2: %v", err)
	}
	if compactedSeq != 5 {
		t.Fatalf("compactedSeq = %d, want 5", compactedSeq)
	}
	var remainingRows int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sync_events`).Scan(&remainingRows); err != nil {
		t.Fatalf("count sync_events: %v", err)
	}
	if remainingRows != 1 {
		t.Fatalf("sync_events row count after shrinkage = %d, want 1", remainingRows)
	}

	// Device Offline wakes up after 60 days with:
	// - forged cross-device event a-1 (must be rejected for origin mismatch!)
	// - stale Alpha upsert from day 10 (must NOT resurrect Alpha!)
	// - new Beta task + completed offline focus session from day 10 (must be preserved!)
	day10Ms := base.Add(10 * 24 * time.Hour).UnixMilli()
	offCatchup, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-offline-3", AfterSeq: 2,
		Push: []SyncV2Event{
			{ID: "a-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: baseMs + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskAlpha))},
			{ID: "off-1", DeviceID: "device-offline-3", OriginSeq: 1, AtMs: day10Ms, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskAlpha))},
			{ID: "off-2", DeviceID: "device-offline-3", OriginSeq: 2, AtMs: day10Ms + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Beta"}`, taskBeta))},
			{ID: "off-3", DeviceID: "device-offline-3", OriginSeq: 3, AtMs: day10Ms + 2000, Action: json.RawMessage(fmt.Sprintf(`{"type":"timer.start","timerId":"tm-off","phase":"focus","plannedDurationMs":60000,"taskId":%q}`, taskBeta))},
			{ID: "off-4", DeviceID: "device-offline-3", OriginSeq: 4, AtMs: day10Ms + 50_000, Action: json.RawMessage(`{"type":"timer.finish","timerId":"tm-off"}`)},
		},
	}, later.Add(time.Minute))
	if err != nil {
		t.Fatalf("offline catchup: %v", err)
	}
	if offCatchup.Acks[0].Status != "rejected" {
		t.Fatalf("expected cross-device push to be rejected, got %+v", offCatchup.Acks[0])
	}
	if len(offCatchup.Snapshot) == 0 || offCatchup.BaseSeq != 5 {
		t.Fatalf("expected compacted snapshot at baseSeq=5, got baseSeq=%d snapLen=%d", offCatchup.BaseSeq, len(offCatchup.Snapshot))
	}

	// Device A retries its own already-compacted a-1 (must ACK duplicate) and pulls delta after seq 6!
	devADelta, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 6,
		Push: []SyncV2Event{
			{ID: "a-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: baseMs + 1000, Action: json.RawMessage(fmt.Sprintf(`{"type":"task.upsert","taskId":%q,"title":"Alpha"}`, taskAlpha))},
		},
	}, later.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("device A delta: %v", err)
	}
	if len(devADelta.Acks) != 1 || devADelta.Acks[0].Status != "duplicate" {
		t.Fatalf("expected compacted own retry to ACK duplicate, got %+v", devADelta.Acks)
	}
	if len(devADelta.Snapshot) != 0 {
		t.Fatalf("active device A should get pure delta without snapshot, got %s", string(devADelta.Snapshot))
	}
	if len(devADelta.Events) != 4 {
		t.Fatalf("expected 4 offline events in Device A delta, got %d", len(devADelta.Events))
	}

	// Both devices reduce their local (snapshot + tail) via Core -> exact convergence!
	finalNowMs := later.Add(3 * time.Minute).UnixMilli()
	reducedOff := reduceViaCore(t, ctx, offCatchup.Snapshot, offCatchup.Events, finalNowMs)
	// Device A had snapshot @ 5 + event 6 + devADelta.Events (7..10).
	aEvents := append([]SyncV2Event{offCatchup.Events[0]}, devADelta.Events...)
	reducedA := reduceViaCore(t, ctx, offCatchup.Snapshot, aEvents, finalNowMs)

	tasksOff, _ := json.Marshal(reducedOff["tasks"])
	tasksA, _ := json.Marshal(reducedA["tasks"])
	histOff, _ := json.Marshal(reducedOff["history"])
	histA, _ := json.Marshal(reducedA["history"])
	if string(tasksOff) != string(tasksA) || string(histOff) != string(histA) {
		t.Fatalf("devices diverged!\ntasksOff=%s tasksA=%s\nhistOff=%s histA=%s", tasksOff, tasksA, histOff, histA)
	}
	tasksSlice := reducedOff["tasks"].([]any)
	if len(tasksSlice) != 1 || tasksSlice[0].(map[string]any)["id"] != taskBeta {
		t.Fatalf("Alpha resurrected or Beta missing: %s", tasksOff)
	}
	if len(reducedOff["history"].([]any)) != 2 {
		t.Fatalf("expected 2 history sessions (tm-a + tm-off), got %s", histOff)
	}
}

func TestSyncV2ResetEpochPropagatesToOtherDevices(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "33333333333333333333333333333333"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "old-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("initial sync: %v", err)
	}

	resetRes, err := userStore.ResetSyncV2ForGeneration(ctx, userID, 1, SyncV2ResetRequest{
		DeviceID: "device-a-0001",
		Push: []SyncV2Event{
			{ID: "fresh-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: now.UnixMilli() + 1000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now.Add(2*time.Second))
	if err != nil || resetRes.LogEpoch != 2 || !resetRes.Reset {
		t.Fatalf("reset failed: %+v err=%v", resetRes, err)
	}

	// Device B still expects logEpoch=1 -> receives reset=true + fresh events from seq 0.
	resB, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-b-0002", AfterSeq: 1, ExpectedLogEpoch: 1,
	}, now.Add(3*time.Second))
	if err != nil {
		t.Fatalf("device B sync after reset: %v", err)
	}
	if !resB.Reset || resB.LogEpoch != 2 || len(resB.Events) != 1 || resB.Events[0].ID != "fresh-1" {
		t.Fatalf("unexpected resB after epoch reset: %+v", resB)
	}
	checkResetOrigin(t, userStore, userID, now.Add(3*time.Second))
}

func checkResetOrigin(t *testing.T, s *Store, userID string, now time.Time) {
	t.Helper()
	req := SyncV2Request{DeviceID: "device-a-0001", ExpectedLogEpoch: 2,
		Push: []SyncV2Event{{ID: "fresh-2", DeviceID: "device-a-0001", OriginSeq: 2,
			AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)}}}
	if _, err := s.SyncV2ForGeneration(context.Background(), userID, 1, req, now); err != nil {
		t.Fatal(err)
	}
	req.Push, req.ExpectedLogEpoch, req.Limit = nil, 3, 1
	page, err := s.SyncV2ForGeneration(context.Background(), userID, 1, req, now)
	raw, marshalErr := json.Marshal(page)
	var wire struct {
		OriginHead int64 `json:"originHead"`
	}
	if err != nil || marshalErr != nil || json.Unmarshal(raw, &wire) != nil ||
		!page.Reset || !page.HasMore || wire.OriginHead != 2 {
		t.Fatalf("incomplete origin on reset: %s, %v, %v", raw, err, marshalErr)
	}
}

func TestSyncV2RejectsConflictingDuplicateIDAndFutureSkew(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "44444444444444444444444444444444"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	res, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-a-0001", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "ev-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "ev-1", DeviceID: "device-a-0001", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
			{ID: "ev-future", DeviceID: "device-a-0001", OriginSeq: 2, AtMs: now.Add(10 * time.Minute).UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("SyncV2: %v", err)
	}
	if res.Acks[0].Status != "accepted" || res.Acks[1].Status != "rejected" || res.Acks[2].Status != "rejected" {
		t.Fatalf("unexpected acks: %+v", res.Acks)
	}
}

func TestSyncV2HardCapCompactionWithAbandonedDevice(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "55555555555555555555555555555555"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	// Abandoned device syncs once at seq 0, then never comes back (still inside 30d window).
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-abandoned", AfterSeq: 0,
	}, now)
	if err != nil {
		t.Fatalf("abandoned initial sync: %v", err)
	}

	// Active device pushes 12 events.
	events := make([]SyncV2Event, 0, 12)
	for i := 1; i <= 12; i++ {
		events = append(events, SyncV2Event{
			ID:        fmt.Sprintf("hc-ev-%02d", i),
			DeviceID:  "device-active-1",
			OriginSeq: int64(i),
			AtMs:      now.UnixMilli() + int64(i)*1000,
			Action:    json.RawMessage(fmt.Sprintf(`{"type":"pref.autoStart","enabled":%t}`, i%2 == 0)),
		})
	}
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "device-active-1", AfterSeq: 0, Push: events,
	}, now.Add(time.Minute))
	if err != nil {
		t.Fatalf("active push: %v", err)
	}

	// Under soft trigger (below MaxUncompactedRows=100), abandoned recent device holds watermark at 0.
	softSeq, err := userStore.CompactSyncV2ForGeneration(ctx, userID, 1, now.Add(2*time.Minute), CompactionPolicy{
		TriggerRowCount: 5, MinTailEvents: 2, MaxUncompactedRows: 100, ActiveDeviceWindow: 30 * 24 * time.Hour,
	})
	if err != nil || softSeq != 0 {
		t.Fatalf("expected soft compaction to respect recent active watermark=0, got seq=%d err=%v", softSeq, err)
	}

	// Once rowCount >= MaxUncompactedRows (10), hard cap compacts up to tail cutoff (seq 10) anyway!
	hardSeq, err := userStore.CompactSyncV2ForGeneration(ctx, userID, 1, now.Add(2*time.Minute), CompactionPolicy{
		TriggerRowCount: 5, MinTailEvents: 2, MaxUncompactedRows: 10, ActiveDeviceWindow: 30 * 24 * time.Hour,
	})
	if err != nil || hardSeq != 10 {
		t.Fatalf("expected hard-cap compaction to seq=10, got seq=%d err=%v", hardSeq, err)
	}
	var remaining int
	if err := db.QueryRowContext(ctx, `SELECT COUNT(*) FROM sync_events`).Scan(&remaining); err != nil {
		t.Fatalf("count sync_events: %v", err)
	}
	if remaining != 2 {
		t.Fatalf("expected 2 tail rows after hard-cap shrinkage, got %d", remaining)
	}
}

func TestSyncV2BackfillFromLegacyV11Database(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	userStore, err := New(dir)
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "66666666666666666666666666666666"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	// Downgrade test DB to v11 state, seed legacy tables, then re-run migrate().
	_, err = db.ExecContext(ctx, `
		DROP TABLE sync_events;
		DROP TABLE sync_log_state;
		DROP TABLE sync_device_cursors;
		PRAGMA user_version = 11;
	`)
	if err != nil {
		t.Fatalf("downgrade to v11: %v", err)
	}
	nowMs := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC).UnixMilli()
	taskID := mustTaskID(t, ctx, "Legacy Task")
	seeds := []struct {
		query string
		args  []any
	}{
		{
			`INSERT INTO task_operations(id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('leg-task-1', 'dev-legacy-1', ?, 'upsert', 'Legacy Task', '2026-12-26T09:00:00Z', ?, ?, 0)`,
			[]any{taskID, nowMs, nowMs},
		},
		{
			`INSERT INTO duration_operations(id, device_id, phase, duration_ms, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('leg-dur-1', 'dev-legacy-1', 'focus', 1800000, '2026-12-26T09:00:01Z', ?, ?, 0)`,
			[]any{nowMs + 1000, nowMs + 1000},
		},
		{
			`INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('leg-auto-1', 'dev-legacy-1', 1, '2026-12-26T09:00:02Z', ?, ?, 0)`,
			[]any{nowMs + 2000, nowMs + 2000},
		},
		{
			`INSERT INTO task_completions(task_id, done, edit_id, updated_at_ms)
			 VALUES (?, 1, 'leg-comp-1', ?)`,
			[]any{taskID, nowMs + 3000},
		},
		{
			`INSERT INTO task_plans(task_id, day, rank, estimate, edit_id, updated_at_ms)
			 VALUES (?, '2026-12-26', 0, 3, 'leg-plan-1', ?)`,
			[]any{taskID, nowMs + 4000},
		},
	}
	for _, seed := range seeds {
		if _, err = db.ExecContext(ctx, seed.query, seed.args...); err != nil {
			t.Fatalf("seed legacy v11 row: %v", err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatalf("migrate v11->v12: %v", err)
	}
	db.Close()

	res, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-v2-reader", AfterSeq: 0,
	}, time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatalf("SyncV2 after backfill: %v", err)
	}
	if len(res.Events) != 5 {
		t.Fatalf("expected 5 backfilled events, got %d", len(res.Events))
	}
	reduced := reduceViaCore(t, ctx, nil, res.Events, nowMs+10_000)
	if reduced["autoStartBreaks"] != true {
		t.Fatalf("expected autoStartBreaks=true, got %v", reduced["autoStartBreaks"])
	}
	if reduced["durationsMs"].(map[string]any)["focus"] != float64(1_800_000) {
		t.Fatalf("expected focus duration 1800000, got %v", reduced["durationsMs"])
	}
	if len(reduced["tasks"].([]any)) != 1 || len(reduced["taskCompletions"].([]any)) != 1 || len(reduced["taskPlans"].([]any)) != 1 {
		t.Fatalf("backfilled task/completion/plan mismatch: %+v", reduced)
	}
}

func TestSyncV2CompactionRetainsUncompactedEventsForLateCatchup(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "77777777777777777777777777777777"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	nowMs := now.UnixMilli()
	// Device A pushes 4 known events (seq 1..4). Device B pushes an unknown future
	// action (originSeq 1, seq 5) and a timer.finish for a timer not yet received (originSeq 2, seq 6).
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-a", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "a1", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs - 6000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "a2", DeviceID: "dev-a", OriginSeq: 2, AtMs: nowMs - 5000, Action: json.RawMessage(`{"type":"pref.duration","phase":"focus","durationMs":1800000}`)},
			{ID: "a3", DeviceID: "dev-a", OriginSeq: 3, AtMs: nowMs - 4000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
			{ID: "a4", DeviceID: "dev-a", OriginSeq: 4, AtMs: nowMs - 3000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("push dev-a: %v", err)
	}
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-b", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "b1-future", DeviceID: "dev-b", OriginSeq: 1, AtMs: nowMs - 2000, Action: json.RawMessage(`{"type":"future.feature","v":1}`)},
			{ID: "b2-orphan", DeviceID: "dev-b", OriginSeq: 2, AtMs: nowMs - 1000, Action: json.RawMessage(`{"type":"timer.finish","timerId":"tm-later"}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("push dev-b: %v", err)
	}

	// Compact with low thresholds: dev-a's 4 events compact, while b1-future & b2-orphan MUST stay in sync_events!
	compactedSeq, err := userStore.CompactSyncV2ForGeneration(ctx, userID, 1, now, CompactionPolicy{
		TriggerRowCount: 4, MinTailEvents: 0, MaxUncompactedRows: 4, ActiveDeviceWindow: 30 * 24 * time.Hour,
	})
	if err != nil {
		t.Fatalf("CompactSyncV2: %v", err)
	}
	if compactedSeq != 4 {
		t.Fatalf("compactedSeq = %d, want 4", compactedSeq)
	}
	// A fresh device catching up from afterSeq=0 MUST receive BOTH the snapshot AND the retained uncompacted events!
	catchup, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-fresh", AfterSeq: 0,
	}, now.Add(time.Second))
	if err != nil {
		t.Fatalf("fresh catchup: %v", err)
	}
	if len(catchup.Snapshot) == 0 || catchup.BaseSeq != 4 {
		t.Fatalf("expected snapshot at baseSeq=4, got baseSeq=%d snapLen=%d", catchup.BaseSeq, len(catchup.Snapshot))
	}
	ids := make([]string, 0, len(catchup.Events))
	for _, ev := range catchup.Events {
		ids = append(ids, ev.ID)
	}
	if len(ids) != 2 || ids[0] != "b1-future" || ids[1] != "b2-orphan" {
		t.Fatalf("expected retained uncompacted events [b1-future b2-orphan], got %v", ids)
	}
}

func TestSyncV2RejectsCoreInvalidAndUntrimmedEventsWithoutPoisoningLog(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "88888888888888888888888888888888"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 26, 12, 0, 0, 0, time.UTC)
	nowMs := now.UnixMilli()
	res, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-a", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "bad-start", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs - 3000, Action: json.RawMessage(`{"type":"timer.start"}`)},
			{ID: "bad-dur", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs - 2000, Action: json.RawMessage(`{"type":"pref.duration","phase":"focus","durationMs":1}`)},
			{ID: " bad-space ", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs - 1000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "good-1", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("SyncV2: %v", err)
	}
	if res.Acks[0].Status != "rejected" || res.Acks[1].Status != "rejected" || res.Acks[2].Status != "rejected" || res.Acks[3].Status != "accepted" {
		t.Fatalf("unexpected acks: %+v", res.Acks)
	}
	if len(res.Events) != 1 || res.Events[0].ID != "good-1" {
		t.Fatalf("expected only good-1 persisted, got %+v", res.Events)
	}
	// Verify reset enforces Core validation, rolls back on malformed push, and guards expectedLogEpoch.
	_, err = userStore.ResetSyncV2ForGeneration(ctx, userID, 1, SyncV2ResetRequest{
		DeviceID: "dev-a",
		Push: []SyncV2Event{
			{ID: "bad-reset", DeviceID: "dev-a", OriginSeq: 1, AtMs: nowMs + 1000, Action: json.RawMessage(`{"type":"timer.start"}`)},
		},
	}, now.Add(2*time.Second))
	if !errors.Is(err, ErrInvalidSyncV2Request) {
		t.Fatalf("expected ErrInvalidSyncV2Request on malformed reset push, got %v", err)
	}
	// Verify prior log survived the aborted reset untouched.
	afterAbort, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{DeviceID: "dev-a", AfterSeq: 0}, now.Add(3*time.Second))
	if err != nil || afterAbort.LogEpoch != 1 || len(afterAbort.Events) != 1 || afterAbort.Events[0].ID != "good-1" {
		t.Fatalf("aborted reset mutated prior state: %+v err=%v", afterAbort, err)
	}
	// Verify expectedLogEpoch mismatch on reset fails closed with ErrSyncV2EpochMismatch.
	_, err = userStore.ResetSyncV2ForGeneration(ctx, userID, 1, SyncV2ResetRequest{
		DeviceID: "dev-a", ExpectedLogEpoch: 99,
	}, now.Add(4*time.Second))
	if !errors.Is(err, ErrSyncV2EpochMismatch) {
		t.Fatalf("expected ErrSyncV2EpochMismatch, got %v", err)
	}
	// Perform valid reset to epoch 2, then verify stale epoch 1 push is rejected BEFORE insert!
	resetOK, err := userStore.ResetSyncV2ForGeneration(ctx, userID, 1, SyncV2ResetRequest{
		DeviceID: "dev-a", ExpectedLogEpoch: 1,
	}, now.Add(5*time.Second))
	if err != nil || resetOK.LogEpoch != 2 {
		t.Fatalf("valid reset failed: %+v err=%v", resetOK, err)
	}
	staleRes, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-b", AfterSeq: 0, ExpectedLogEpoch: 1,
		Push: []SyncV2Event{
			{ID: "stale-old-1", DeviceID: "dev-b", OriginSeq: 1, AtMs: nowMs + 6000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now.Add(6*time.Second))
	if err != nil || !staleRes.Reset || len(staleRes.Acks) != 1 || staleRes.Acks[0].Status != "rejected" || staleRes.HeadSeq != 0 {
		t.Fatalf("stale epoch push must not insert into new epoch: %+v err=%v", staleRes, err)
	}
}

func TestSyncV2BackfillPreservesHLCTiePrecedenceAndReusedEditIDs(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "99999999999999999999999999999999"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	if _, err := db.ExecContext(ctx, `DROP TABLE sync_events; DROP TABLE sync_log_state; DROP TABLE sync_device_cursors; PRAGMA user_version = 11;`); err != nil {
		t.Fatalf("downgrade to v11: %v", err)
	}
	taskID := mustTaskID(t, ctx, "Tie Task")
	nowMs := time.Date(2026, 12, 26, 9, 0, 0, 0, time.UTC).UnixMilli()
	// Two auto_start_operations at identical occurred_at_ms where higher HLC counter has lexicographically smaller ID ("a" < "z").
	seeds := []struct {
		q string
		a []any
	}{
		{
			`INSERT INTO task_operations(id, device_id, task_id, operation_type, title, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('legacy-task-01', 'dev-legacy-01', ?, 'upsert', 'Tie Task', '2026-12-26T09:00:00Z', ?, ?, 0)`,
			[]any{taskID, nowMs, nowMs},
		},
		{
			`INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('legacy-auto-z', 'dev-legacy-01', 1, '2026-12-26T09:00:00Z', ?, ?, 0)`,
			[]any{nowMs, nowMs},
		},
		{
			`INSERT INTO auto_start_operations(id, device_id, enabled, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter)
			 VALUES ('legacy-auto-a', 'dev-legacy-01', 0, '2026-12-26T09:00:00Z', ?, ?, 1)`,
			[]any{nowMs, nowMs},
		},
		// Reused edit_id across task_completions and task_plans must NOT silently drop either row!
		{
			`INSERT INTO task_completions(task_id, done, edit_id, updated_at_ms) VALUES (?, 1, 'shared-edit-id', ?)`,
			[]any{taskID, nowMs + 1000},
		},
		{
			`INSERT INTO task_plans(task_id, day, rank, estimate, edit_id, updated_at_ms) VALUES (?, '2026-12-26', 0, 2, 'shared-edit-id', ?)`,
			[]any{taskID, nowMs + 2000},
		},
	}
	for _, s := range seeds {
		if _, err := db.ExecContext(ctx, s.q, s.a...); err != nil {
			t.Fatalf("seed v11: %v", err)
		}
	}
	if err := migrate(ctx, db); err != nil {
		t.Fatalf("migrate v11->v12: %v", err)
	}
	db.Close()

	res, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{DeviceID: "dev-reader", AfterSeq: 0}, time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatalf("SyncV2: %v", err)
	}
	if len(res.Events) != 5 {
		t.Fatalf("expected all 5 backfilled events (reused editId preserved), got %d", len(res.Events))
	}
	reduced := reduceViaCore(t, ctx, nil, res.Events, nowMs+10_000)
	if reduced["autoStartBreaks"] != false {
		t.Fatalf("expected HLC counter=1 auto-a (enabled=false) to win over auto-z (enabled=true), got %v", reduced["autoStartBreaks"])
	}
	if len(reduced["taskCompletions"].([]any)) != 1 || len(reduced["taskPlans"].([]any)) != 1 {
		t.Fatalf("reused edit_id dropped completion or plan: %+v", reduced)
	}
}
