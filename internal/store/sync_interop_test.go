package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func TestCutoverClockSkewPreservesLegacyWinner(t *testing.T) {
	for _, walls := range [][2]int64{{5000, 5000}, {1000, 2000}} {
		rows := []backfillRow{
			{deviceID: "a", atMs: 4000, hlcWallMs: walls[0], hlcCounter: 1},
			{deviceID: "b", atMs: 3000, hlcWallMs: walls[1], hlcCounter: 1},
		}
		sortBackfillRows(rows)
		preserveHLCOrder(rows)
		if rows[1].deviceID != "b" || rows[1].atMs <= rows[0].atMs {
			t.Errorf("legacy winner changed: %+v", rows)
		}
	}
}

func TestCutoverRenameWithoutDestinationUpsert(t *testing.T) {
	ctx := context.Background()
	db := openVersionTenDatabase(t)
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	oldID := mustTaskID(t, ctx, "Draft")
	newID := mustTaskID(t, ctx, "Final")
	for i, kind := range []string{"upsert", "rename"} {
		insertTaskOperationRow(t, db, storedTaskOperationRow{
			id: "operation-" + kind, deviceID: "legacy-device", taskID: oldID,
			operationType: kind, title: []string{"Draft", "Final"}[i],
			occurredAt: "2026-12-26T10:00:00Z", occurredAtMs: 1798279200000,
			hlcWallMs: 1798279200000, hlcCounter: int64(i),
		})
	}
	rows, err := collectTaskBackfill(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	for _, row := range rows {
		var action struct{ Type, NewTaskID string }
		if err := json.Unmarshal([]byte(row.actionJSON), &action); err != nil {
			t.Fatal(err)
		}
		if action.Type == "task.rename" && action.NewTaskID == newID {
			return
		}
	}
	t.Fatalf("rename missing: %+v", rows)
}

func TestCancelCutoverInvalidatesDelayedRequest(t *testing.T) {
	ctx := context.Background()
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const account = "11111111111111111111111111111111"
	db, err := s.OpenUser(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var cancel SyncV2Request
	if err := json.Unmarshal([]byte(`{"deviceId":"legacy-device","cutoverRevision":0,"cancelCutover":true}`), &cancel); err != nil {
		t.Fatal(err)
	}
	send := func(req SyncV2Request, want error) {
		t.Helper()
		if _, err := s.SyncV2ForGeneration(ctx, account, 1, req, time.Now()); !errors.Is(err, want) {
			t.Fatalf("request %+v: got %v, want %v", req, err, want)
		}
	}
	send(cancel, ErrRevisionConflict)
	send(cancel, ErrRevisionConflict)
	send(SyncV2Request{DeviceID: cancel.DeviceID, CutoverRevision: cancel.CutoverRevision}, ErrRevisionConflict)
	result, err := s.Sync(ctx, db, account, SyncRequest{DeviceID: cancel.DeviceID}, time.Now())
	if err != nil || result.Revision != 1 {
		t.Fatalf("legacy sync after cancellation: %d %v", result.Revision, err)
	}
	send(SyncV2Request{DeviceID: cancel.DeviceID, CutoverRevision: &result.Revision}, nil)
	send(cancel, ErrUpgradeRequired)
}

func TestCoordinatedCutoverAfterMigration(t *testing.T) {
	ctx := context.Background()
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	const account = "11111111111111111111111111111111"
	db, err := s.OpenUser(ctx, account)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	legacy := SyncRequest{DeviceID: "legacy-device"}
	legacy.AutoStartOperations = []AutoStartOperation{{
		ID: "legacy-operation", Enabled: true, OccurredAt: now, HLCWallMs: now.UnixMilli(),
	}}
	first, err := s.Sync(ctx, db, account, legacy, now)
	if err != nil || len(first.AutoStartAcknowledgements) != 1 || !first.AutoStartBreaks {
		t.Fatalf("legacy write: %v %+v", err, first.AutoStartAcknowledgements)
	}
	next := now.Add(time.Second)
	request := SyncV2Request{
		DeviceID: legacy.DeviceID, Push: []SyncV2Event{{
			ID: "modern-operation", DeviceID: legacy.DeviceID, OriginSeq: 1, AtMs: next.UnixMilli(),
			Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`),
		}},
	}
	if _, err := s.SyncV2ForGeneration(ctx, account, 1, request, next); !errors.Is(err, ErrCutoverRequired) {
		t.Fatalf("uncoordinated push: %v", err)
	}
	stale := first.Revision - 1
	request.CutoverRevision = &stale
	if _, err := s.SyncV2ForGeneration(ctx, account, 1, request, next); !errors.Is(err, ErrRevisionConflict) {
		t.Fatalf("stale drain: %v", err)
	}
	request.CutoverRevision = &first.Revision
	result, err := s.SyncV2ForGeneration(ctx, account, 1, request, next)
	if err != nil || len(result.Acks) != 1 || result.Acks[0].Status != "accepted" {
		t.Fatalf("modern write: %v %+v", err, result.Acks)
	}
	if len(result.Events) != 2 || result.Events[0].ID != "legacy-operation" {
		t.Errorf("modern reader missing legacy write: %+v", result.Events)
	}
	if _, err := s.Sync(ctx, db, account, legacy, next); !errors.Is(err, ErrUpgradeRequired) {
		t.Errorf("legacy retry after cutover: %v", err)
	}
	if _, err := s.BootstrapForGeneration(ctx, account, 1, next); !errors.Is(err, ErrUpgradeRequired) {
		t.Errorf("cached bootstrap after cutover: %v", err)
	}
	retry, err := s.SyncV2ForGeneration(ctx, account, 1, request, next)
	if err != nil || retry.HeadSeq != result.HeadSeq || len(retry.Events) != 2 || retry.Changed {
		t.Fatalf("lost response retry: %+v %v", retry, err)
	}
}

func TestCutoverCollidingOperations(t *testing.T) {
	ctx := context.Background()
	db := openVersionTenDatabase(t)
	if err := migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	rows := []backfillRow{
		{id: "shared", deviceID: "device", atMs: 1798279200000, domain: "autoStart", actionJSON: `{"type":"pref.autoStart","enabled":true}`},
		{id: "shared", deviceID: "device", atMs: 1798279200000, domain: "selectedTask", actionJSON: `{"type":"pref.selectedTask","taskId":null}`},
	}
	if err := insertBackfillRows(ctx, tx, rows); err != nil {
		t.Fatal(err)
	}
	var count int
	if err := tx.QueryRowContext(ctx, "SELECT count(DISTINCT id) FROM sync_events").Scan(&count); err != nil || count != 2 {
		t.Fatalf("distinct operations: %d, %v", count, err)
	}
}

func TestCutoverTimerBoundsAndClockSkew(t *testing.T) {
	const at = 1798279200000
	rows := []backfillRow{
		{id: "a", domain: "timer", atMs: at - 5000, hlcWallMs: at, hlcCounter: 1},
		{id: "z", domain: "timer", atMs: at, hlcWallMs: at},
	}
	sortBackfillRows(rows)
	preserveHLCOrder(rows)
	if rows[0].id != "z" || rows[0].atMs >= rows[1].atMs {
		t.Errorf("reversed timer controls: %+v", rows)
	}
	action := timerBackfillAction("focus", sql.NullString{}, "pause", "focus", 60000, 9007199254740991, false)
	if action["observedElapsedMs"] != int64(86400000) {
		t.Errorf("unrepresentable elapsed: %+v", action)
	}
}

func TestCutoverReplaysOnlyCommittedBootstrapReceipts(t *testing.T) {
	ctx := context.Background()
	s, db, account, now := openTestUser(t, "cutover-bootstrap-receipt")
	defer db.Close()
	request := BootstrapResolutionRequest{RequestID: "bootstrap-receipt-01", DeviceID: "device-0001", Strategy: BootstrapKeepRemote}
	first, err := s.ResolveBootstrap(ctx, db, account, request, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, "UPDATE sync_log_state SET protocol=2"); err != nil {
		t.Fatal(err)
	}
	retry, err := s.ResolveBootstrap(ctx, db, account, request, now.Add(time.Minute))
	if err != nil || retry.Revision != first.Revision {
		t.Fatalf("lost bootstrap response: %v, revision %d", err, retry.Revision)
	}
	request.RequestID = "bootstrap-receipt-02"
	if _, err := s.ResolveBootstrap(ctx, db, account, request, now); !errors.Is(err, ErrUpgradeRequired) {
		t.Fatalf("new request after cutover: %v", err)
	}
}

func TestCutoverStreamHidesUnpublishedBackfill(t *testing.T) {
	ctx := context.Background()
	s, db, account, _ := openTestUser(t, "cutover-unpublished-head")
	defer db.Close()
	if _, err := db.ExecContext(ctx, `INSERT INTO sync_events(id,device_id,origin_seq,at_ms,action_json)
		VALUES ('unpublished','legacy',1,1,'{}')`); err != nil {
		t.Fatal(err)
	}
	head, err := s.EventLogHead(ctx, account, 1)
	if err != nil || head.HeadSeq != 0 || head.LogEpoch != 1 {
		t.Fatalf("unpublished head: %+v, %v", head, err)
	}
}

func TestCutoverSplitHistoryRequiresExplicitChoice(t *testing.T) {
	ctx := context.Background()
	s, db, account, now := openTestUser(t, "cutover-split-history")
	defer db.Close()
	if _, err := db.ExecContext(ctx, "UPDATE sync_log_state SET protocol=0"); err != nil {
		t.Fatal(err)
	}
	var revision int64
	request := SyncV2Request{DeviceID: "device-0001", CutoverRevision: &revision, ExpectedLogEpoch: 1}
	pull := func() error {
		_, err := s.SyncV2ForGeneration(ctx, account, 1, request, now)
		return err
	}
	if err := pull(); !errors.Is(err, ErrSplitHistory) {
		t.Fatalf("implicit choice: %v", err)
	}
	request.KeepEventLog = true
	revision++
	if err := pull(); !errors.Is(err, ErrRevisionConflict) {
		t.Fatalf("stale revision: %v", err)
	}
	revision--
	if err := requireLegacy(ctx, db); !errors.Is(err, ErrSplitHistory) {
		t.Fatalf("quarantine lost: %v", err)
	}
	for range 2 {
		if err := pull(); err != nil {
			t.Fatal(err)
		}
	}
	if err := requireLegacy(ctx, db); !errors.Is(err, ErrUpgradeRequired) {
		t.Fatalf("legacy writes enabled: %v", err)
	}
}
