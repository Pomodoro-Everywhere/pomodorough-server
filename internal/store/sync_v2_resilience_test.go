package store

import (
	"context"
	"encoding/json"
	"testing"
	"time"
)

func TestSyncV2ClockSkewCodeAndAlwaysOriginHead(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	res, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-skew-test", AfterSeq: 0, IncludeFingerprint: true,
		Push: []SyncV2Event{
			{ID: "ok-1", DeviceID: "dev-skew-test", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "skew-2", DeviceID: "dev-skew-test", OriginSeq: 2, AtMs: now.Add(15 * time.Minute).UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("SyncV2: %v", err)
	}
	if res.OriginHead != 1 {
		t.Fatalf("OriginHead = %d, want 1 on normal non-reset sync", res.OriginHead)
	}
	if res.Acks[0].Status != "accepted" || res.Acks[1].Status != "rejected" || res.Acks[1].Code != "clock_skew" {
		t.Fatalf("unexpected acks: %+v", res.Acks)
	}
	if res.Fingerprint != "" || !res.NeedsFingerprint {
		t.Fatalf("first sync fingerprint = %q, needs refresh = %t; want a background refresh", res.Fingerprint, res.NeedsFingerprint)
	}
}

func TestSyncV2CompactedReceiptsProveDuplicateConflictAndUnverified(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Date(2026, 12, 30, 10, 0, 0, 0, time.UTC)
	_, err = userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-restore-1", AfterSeq: 0,
		Push: []SyncV2Event{
			{ID: "orig-1", DeviceID: "dev-restore-1", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "orig-2", DeviceID: "dev-restore-1", OriginSeq: 2, AtMs: now.UnixMilli() + 1000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now)
	if err != nil {
		t.Fatalf("initial sync: %v", err)
	}
	if _, err := userStore.CompactSyncV2ForGeneration(ctx, userID, 1, now.Add(time.Minute), CompactionPolicy{
		TriggerRowCount: 2, MinTailEvents: 0, MaxUncompactedRows: 2, ActiveDeviceWindow: 30 * 24 * time.Hour,
	}); err != nil {
		t.Fatalf("compact: %v", err)
	}

	// 1. Exact retry of orig-1 -> proven duplicate.
	// 2. Restored backup reusing originSeq=2 with a new event -> proven origin_conflict.
	res1, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-restore-1", AfterSeq: 2,
		Push: []SyncV2Event{
			{ID: "orig-1", DeviceID: "dev-restore-1", OriginSeq: 1, AtMs: now.UnixMilli(), Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "restored-new-2", DeviceID: "dev-restore-1", OriginSeq: 2, AtMs: now.UnixMilli() + 5000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
		},
	}, now.Add(2*time.Minute))
	if err != nil {
		t.Fatalf("sync after compaction: %v", err)
	}
	if res1.Acks[0].Status != "duplicate" {
		t.Fatalf("expected proven duplicate for orig-1, got %+v", res1.Acks[0])
	}
	if res1.Acks[1].Status != "rejected" || res1.Acks[1].Code != "origin_conflict" {
		t.Fatalf("expected origin_conflict for restored-new-2, got %+v", res1.Acks[1])
	}

	// 3. Evict receipts (simulating ancient compaction) -> unverified_compacted!
	if _, err := db.ExecContext(ctx, `DELETE FROM sync_compacted_receipts`); err != nil {
		t.Fatalf("evict receipts: %v", err)
	}
	res2, err := userStore.SyncV2ForGeneration(ctx, userID, 1, SyncV2Request{
		DeviceID: "dev-restore-1", AfterSeq: 2,
		Push: []SyncV2Event{
			{ID: "restored-ancient-1", DeviceID: "dev-restore-1", OriginSeq: 1, AtMs: now.UnixMilli() + 6000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	}, now.Add(3*time.Minute))
	if err != nil {
		t.Fatalf("sync after receipt eviction: %v", err)
	}
	if res2.Acks[0].Status != "unverified_compacted" || res2.Acks[0].Code != "compacted_unverified" {
		t.Fatalf("expected unverified_compacted, got %+v", res2.Acks[0])
	}
	if res2.OriginHead != 2 {
		t.Fatalf("expected OriginHead=2, got %d", res2.OriginHead)
	}
}

func TestPushRegistrationCRUDAndExclusion(t *testing.T) {
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	userID := "cccccccccccccccccccccccccccccccc"
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatalf("OpenUser: %v", err)
	}
	defer db.Close()

	now := time.Now()
	if err := userStore.UpsertPushRegistrationForGeneration(ctx, userID, 1, PushRegistration{
		DeviceID: "dev-ios-1", Platform: "apns", Token: "0123456789abcdef0123456789abcdef", Sandbox: true,
	}, now); err != nil {
		t.Fatalf("upsert apns: %v", err)
	}
	if err := userStore.UpsertPushRegistrationForGeneration(ctx, userID, 1, PushRegistration{
		DeviceID: "dev-android-1", Platform: "fcm", Token: "fcm-token-0123456789abcdef",
	}, now); err != nil {
		t.Fatalf("upsert fcm: %v", err)
	}
	regs, err := userStore.ListPushRegistrationsForGeneration(ctx, userID, 1, "dev-ios-1", func() time.Time { return now })
	if err != nil || len(regs) != 1 || regs[0].DeviceID != "dev-android-1" {
		t.Fatalf("unexpected registrations: %+v err=%v", regs, err)
	}
	if err := userStore.DeletePushRegistrationForGeneration(ctx, userID, 1, "dev-android-1"); err != nil {
		t.Fatalf("delete registration: %v", err)
	}
	regsAfter, err := userStore.ListPushRegistrationsForGeneration(ctx, userID, 1, "dev-ios-1", func() time.Time { return now })
	if err != nil || len(regsAfter) != 0 {
		t.Fatalf("expected 0 registrations after delete, got %+v err=%v", regsAfter, err)
	}
}
