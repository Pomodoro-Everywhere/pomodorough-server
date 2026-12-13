package store

import (
	"context"
	"database/sql"
	"reflect"
	"testing"
	"time"

	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

func openParityStores(t *testing.T, subject string) (*Store, *sql.DB, *Store, *sql.DB, string, time.Time) {
	t.Helper()
	cachedStore, cachedDB, userID, now := openTestUser(t, subject)
	coldStore, coldDB, coldUserID, _ := openTestUser(t, subject)
	if coldUserID != userID {
		t.Fatalf("user IDs differ: %q vs %q", userID, coldUserID)
	}
	coldStore.cache = nil
	t.Cleanup(func() {
		_ = cachedDB.Close()
		_ = coldDB.Close()
	})
	return cachedStore, cachedDB, coldStore, coldDB, userID, now
}

func assertSyncParity(t *testing.T, label string, got, want SyncResult) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%s mismatch:\ngot:  %+v\nwant: %+v", label, got, want)
	}
}

func TestProjectionCacheParityOnDeltaAndAutoComplete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cachedStore, cachedDB, coldStore, coldDB, userID, now := openParityStores(t, "cache-parity")
	taskTitle := "Deep Work"
	taskID := task.ID(taskTitle)
	seedReq := SyncRequest{
		DeviceID: "device-cache",
		TaskOperations: []task.Operation{{
			ID: "task-op-1", DeviceID: "device-cache", TaskID: taskID,
			Type: "upsert", Title: taskTitle, OccurredAt: now, HLCWallMs: now.UnixMilli(),
		}},
		Commands: []timer.Command{{
			ID: "cmd-1", DeviceID: "device-cache", DeviceSequence: 1,
			TimerID: "timer-1", TaskID: taskID, Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: now, HLCWallMs: now.UnixMilli(),
		}},
	}
	gotSeed, err := cachedStore.Sync(ctx, cachedDB, userID, seedReq, now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	wantSeed, err := coldStore.Sync(ctx, coldDB, userID, seedReq, now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "initial seed", gotSeed, wantSeed)
	verifyCacheFastReadsAndAutoComplete(t, cachedStore, cachedDB, coldStore, coldDB, userID, taskID, now)
}

func verifyCacheFastReadsAndAutoComplete(
	t *testing.T,
	cachedStore *Store, cachedDB *sql.DB,
	coldStore *Store, coldDB *sql.DB,
	userID, taskID string, now time.Time,
) {
	t.Helper()
	ctx := context.Background()
	beforeDeadline := now.Add(5 * time.Minute)
	gotNoOp, err := cachedStore.Sync(ctx, cachedDB, userID, SyncRequest{DeviceID: "device-cache"}, beforeDeadline)
	if err != nil {
		t.Fatal(err)
	}
	wantNoOp, err := coldStore.Sync(ctx, coldDB, userID, SyncRequest{DeviceID: "device-cache"}, beforeDeadline)
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "no-op cache hit", gotNoOp, wantNoOp)

	gotBoot, err := cachedStore.BootstrapForGeneration(ctx, userID, 1, beforeDeadline)
	if err != nil {
		t.Fatal(err)
	}
	wantBoot, err := coldStore.BootstrapForGeneration(ctx, userID, 1, beforeDeadline)
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "read-only bootstrap fast path", gotBoot, wantBoot)

	afterDeadline := now.Add(30 * time.Minute)
	gotHist, gotRev, gotChanged, err := cachedStore.HistoryForGeneration(ctx, userID, 1, afterDeadline)
	if err != nil {
		t.Fatal(err)
	}
	wantHist, wantRev, wantChanged, err := coldStore.HistoryForGeneration(ctx, userID, 1, afterDeadline)
	if err != nil {
		t.Fatal(err)
	}
	if !gotChanged || gotRev != wantRev || gotChanged != wantChanged || !reflect.DeepEqual(gotHist, wantHist) {
		t.Fatalf("auto-complete delta mismatch: got=(rev=%d changed=%v hist=%+v) want=(rev=%d changed=%v hist=%+v)",
			gotRev, gotChanged, gotHist, wantRev, wantChanged, wantHist)
	}

	deltaAt := now.Add(35 * time.Minute)
	deltaReq := SyncRequest{
		DeviceID: "device-cache",
		Commands: []timer.Command{
			{
				ID: "cmd-2", DeviceID: "device-cache", DeviceSequence: 2,
				TimerID: "timer-2", Type: "start", Phase: "focus",
				PlannedDurationMs: 25 * 60_000, OccurredAt: deltaAt, HLCWallMs: deltaAt.UnixMilli(),
			},
			{
				ID: "cmd-3", DeviceID: "device-cache", DeviceSequence: 3,
				TimerID: "timer-2", TaskID: taskID, Type: "retarget", Phase: "focus",
				PlannedDurationMs: 25 * 60_000, OccurredAt: deltaAt.Add(time.Second),
				HLCWallMs: deltaAt.Add(time.Second).UnixMilli(),
			},
		},
	}
	gotDelta, err := cachedStore.Sync(ctx, cachedDB, userID, deltaReq, deltaAt.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	wantDelta, err := coldStore.Sync(ctx, coldDB, userID, deltaReq, deltaAt.Add(2*time.Second))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "delta timer replay", gotDelta, wantDelta)
}

func TestProjectionCacheBackwardTimeTravelAndOutOfOrderFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cachedStore, cachedDB, coldStore, coldDB, userID, now := openParityStores(t, "cache-fallback")
	startReq := SyncRequest{
		DeviceID: "device-a",
		Commands: []timer.Command{{
			ID: "cmd-10", DeviceID: "device-a", DeviceSequence: 1,
			TimerID: "timer-10", Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: now.Add(10 * time.Minute),
			HLCWallMs: now.Add(10 * time.Minute).UnixMilli(),
		}},
	}
	if _, err := cachedStore.Sync(ctx, cachedDB, userID, startReq, now.Add(40*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := coldStore.Sync(ctx, coldDB, userID, startReq, now.Add(40*time.Minute)); err != nil {
		t.Fatal(err)
	}
	// Backward time travel before auto-completion must not serve the cached auto-completed snapshot.
	gotBoot, err := cachedStore.BootstrapForGeneration(ctx, userID, 1, now.Add(15*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	wantBoot, err := coldStore.BootstrapForGeneration(ctx, userID, 1, now.Add(15*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "backward time travel", gotBoot, wantBoot)

	// Out-of-order HLC command earlier than cached tail must fall back to full Core replay.
	earlierReq := SyncRequest{
		DeviceID: "device-b",
		Commands: []timer.Command{{
			ID: "cmd-01", DeviceID: "device-b", DeviceSequence: 1,
			TimerID: "timer-01", Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: now, HLCWallMs: now.UnixMilli(),
		}},
	}
	gotOOO, err := cachedStore.Sync(ctx, cachedDB, userID, earlierReq, now.Add(45*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	wantOOO, err := coldStore.Sync(ctx, coldDB, userID, earlierReq, now.Add(45*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "out-of-order HLC fallback", gotOOO, wantOOO)
}

func TestProjectionCacheTaskRenameCarryAndInvalidation(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cachedStore, cachedDB, coldStore, coldDB, userID, now := openParityStores(t, "cache-carry")
	oldID := task.ID("Alpha")
	newID := task.ID("Beta")
	seedReq := SyncRequest{
		DeviceID: "device-a",
		TaskOperations: []task.Operation{{
			ID: "op-add", DeviceID: "device-a", TaskID: oldID,
			Type: "upsert", Title: "Alpha", OccurredAt: now, HLCWallMs: now.UnixMilli(),
		}},
		Commands: []timer.Command{{
			ID: "cmd-a", DeviceID: "device-a", DeviceSequence: 1,
			TimerID: "timer-a", TaskID: oldID, Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: now.Add(time.Second),
			HLCWallMs: now.Add(time.Second).UnixMilli(),
		}},
	}
	if _, err := cachedStore.Sync(ctx, cachedDB, userID, seedReq, now.Add(30*time.Minute)); err != nil {
		t.Fatal(err)
	}
	if _, err := coldStore.Sync(ctx, coldDB, userID, seedReq, now.Add(30*time.Minute)); err != nil {
		t.Fatal(err)
	}
	renameAt := now.Add(31 * time.Minute)
	renameReq := SyncRequest{
		DeviceID: "device-a",
		TaskOperations: []task.Operation{
			{
				ID: "op-add-beta", DeviceID: "device-a", TaskID: newID,
				Type: "upsert", Title: "Beta", OccurredAt: renameAt, HLCWallMs: renameAt.UnixMilli(),
			},
			{
				ID: "op-rename", DeviceID: "device-a", TaskID: oldID,
				Type: "rename", Title: "Beta", OccurredAt: renameAt, HLCWallMs: renameAt.UnixMilli(),
			},
		},
	}
	gotRename, err := cachedStore.Sync(ctx, cachedDB, userID, renameReq, renameAt.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	wantRename, err := coldStore.Sync(ctx, coldDB, userID, renameReq, renameAt.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "task rename carry", gotRename, wantRename)

	// Next timer delta must preserve the carried task ID on prior history via carryDeltaReturnedHistory.
	nextAt := now.Add(35 * time.Minute)
	nextReq := SyncRequest{
		DeviceID: "device-a",
		Commands: []timer.Command{{
			ID: "cmd-b", DeviceID: "device-a", DeviceSequence: 2,
			TimerID: "timer-b", TaskID: newID, Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: nextAt, HLCWallMs: nextAt.UnixMilli(),
		}},
	}
	gotNext, err := cachedStore.Sync(ctx, cachedDB, userID, nextReq, nextAt.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	wantNext, err := coldStore.Sync(ctx, coldDB, userID, nextReq, nextAt.Add(time.Second))
	if err != nil {
		t.Fatal(err)
	}
	assertSyncParity(t, "post-rename delta carry", gotNext, wantNext)

	if err := cachedStore.DeleteUserForGeneration(ctx, userID, 1); err != nil {
		t.Fatal(err)
	}
	if cachedStore.cache.get(userID) != nil {
		t.Fatal("expected account projection cache entry to be invalidated on DeleteUserForGeneration")
	}
}

func TestStreamRevisionForGenerationFastPathAndFallbacks(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "stream-rev")
	defer db.Close()

	seeded, err := userStore.Sync(ctx, db, userID, SyncRequest{
		DeviceID: "device-s",
		Commands: []timer.Command{{
			ID: "cmd-s1", DeviceID: "device-s", DeviceSequence: 1,
			TimerID: "timer-s1", Type: "start", Phase: "focus",
			PlannedDurationMs: 25 * 60_000, OccurredAt: now, HLCWallMs: now.UnixMilli(),
		}},
	}, now.Add(time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	rev, changed, err := userStore.StreamRevisionForGeneration(ctx, userID, 1, now.Add(5*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if rev != seeded.Revision || changed {
		t.Fatalf("expected stable fast-path revision %d/false, got %d/%v", seeded.Revision, rev, changed)
	}
	revAfter, changedAfter, err := userStore.StreamRevisionForGeneration(ctx, userID, 1, now.Add(30*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !changedAfter || revAfter != seeded.Revision+1 {
		t.Fatalf("expected auto-complete fallback revision %d/true, got %d/%v", seeded.Revision+1, revAfter, changedAfter)
	}
	// Inserting an unmaterialized command row must trigger fallback materialization.
	if _, err := db.ExecContext(ctx, `INSERT INTO timer_commands(
		id, device_id, device_sequence, timer_id, task_id, command_type, phase,
		planned_duration_ms, occurred_at, occurred_at_ms, hlc_wall_ms, hlc_counter, observed_elapsed_ms
	) VALUES (?, ?, ?, ?, NULL, 'start', 'focus', ?, ?, ?, ?, 0, 0)`,
		"cmd-s2", "device-s", 2, "timer-s2", 25*60_000,
		now.Add(31*time.Minute).Format(time.RFC3339Nano), now.Add(31*time.Minute).UnixMilli(),
		now.Add(31*time.Minute).UnixMilli(),
	); err != nil {
		t.Fatal(err)
	}
	revUnmat, changedUnmat, err := userStore.StreamRevisionForGeneration(ctx, userID, 1, now.Add(32*time.Minute))
	if err != nil {
		t.Fatal(err)
	}
	if !changedUnmat || revUnmat != revAfter+1 {
		t.Fatalf("expected unmaterialized fallback revision %d/true, got %d/%v", revAfter+1, revUnmat, changedUnmat)
	}
}
