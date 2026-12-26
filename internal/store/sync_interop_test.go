package store

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestMixedProtocolWritesAfterMigration(t *testing.T) {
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
	result, err := s.SyncV2ForGeneration(ctx, account, 1, SyncV2Request{
		DeviceID: "modern-device", Push: []SyncV2Event{{
			ID: "modern-operation", DeviceID: "modern-device", OriginSeq: 1, AtMs: next.UnixMilli(),
			Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`),
		}},
	}, next)
	if err != nil || len(result.Acks) != 1 || result.Acks[0].Status != "accepted" {
		t.Fatalf("modern write: %v %+v", err, result.Acks)
	}
	if len(result.Events) != 2 || result.Events[0].ID != "legacy-operation" {
		t.Errorf("modern reader missing legacy write: %+v", result.Events)
	}
	read, err := s.Sync(ctx, db, account, SyncRequest{DeviceID: legacy.DeviceID}, next)
	if err != nil || read.AutoStartBreaks {
		t.Errorf("legacy reader missing modern write: enabled=%t err=%v", read.AutoStartBreaks, err)
	}
}
