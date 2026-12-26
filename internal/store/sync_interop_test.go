package store

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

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
		DeviceID: "modern-device", Push: []SyncV2Event{{
			ID: "modern-operation", DeviceID: "modern-device", OriginSeq: 1, AtMs: next.UnixMilli(),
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
