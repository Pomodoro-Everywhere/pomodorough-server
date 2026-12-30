package store

import (
	"context"
	"database/sql"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/sharedcore"
)

func pullWithFingerprint(t *testing.T, s *Store, head int64, now time.Time, push ...SyncV2Event) SyncV2Result {
	t.Helper()
	result, err := s.SyncV2ForGeneration(context.Background(), costTestUser, 1, SyncV2Request{
		DeviceID: "cost-device", AfterSeq: head, IncludeFingerprint: true, Push: push,
	}, now)
	if err != nil {
		t.Fatalf("sync v2: %v", err)
	}
	return result
}

func refreshFingerprint(t *testing.T, s *Store, now time.Time) {
	t.Helper()
	if err := s.RefreshSyncV2FingerprintForGeneration(context.Background(), costTestUser, 1, now); err != nil {
		t.Fatalf("refresh fingerprint: %v", err)
	}
}

// clientFingerprint computes the value the way a client does: from the full
// page a new device receives.
func clientFingerprint(t *testing.T, s *Store, now time.Time) string {
	t.Helper()
	page, err := s.SyncV2ForGeneration(context.Background(), costTestUser, 1, SyncV2Request{DeviceID: "fresh-device", Limit: maxSyncV2Limit}, now)
	if err != nil || page.HasMore {
		t.Fatalf("full page: hasMore=%t err=%v", page.HasMore, err)
	}
	payload := map[string]any{"includeFingerprint": true, "events": page.Events, "nowMs": now.UnixMilli()}
	if len(page.Snapshot) > 0 {
		payload["snapshot"] = page.Snapshot
	}
	var reduced map[string]any
	if err := callAccountSharedCore(context.Background(), "eventLog.reduce.v1", payload, &reduced); err != nil {
		t.Fatalf("client reduce: %v", err)
	}
	fingerprint, _ := reduced["fingerprint"].(string)
	return fingerprint
}

func newSyncV2CostStore(t *testing.T, sessions int) (*Store, int64, time.Time) {
	t.Helper()
	s, err := New(t.TempDir())
	if err != nil {
		t.Fatalf("New store: %v", err)
	}
	head, now := seedSyncV2Sessions(t, s, sessions)
	return s, head, now
}

func TestSyncV2FingerprintFollowsTheLogVersion(t *testing.T) {
	s, head, now := newSyncV2CostStore(t, 20)

	expectRefreshed := func(step string) string {
		t.Helper()
		if stale := pullWithFingerprint(t, s, head, now); stale.Fingerprint != "" || !stale.NeedsFingerprint {
			t.Fatalf("%s: fingerprint = %q before refresh, needs refresh = %t", step, stale.Fingerprint, stale.NeedsFingerprint)
		}
		refreshFingerprint(t, s, now)
		fresh := pullWithFingerprint(t, s, head, now)
		want := clientFingerprint(t, s, now)
		if want == "" || fresh.Fingerprint != want || fresh.NeedsFingerprint {
			t.Fatalf("%s: fingerprint = %q, needs refresh = %t, want %q", step, fresh.Fingerprint, fresh.NeedsFingerprint, want)
		}
		return fresh.Fingerprint
	}
	first := expectRefreshed("seeded log")

	now = now.Add(30 * time.Minute)
	pushed := pullWithFingerprint(t, s, head, now, finishedSessionEvents(20, now.Add(-25*time.Minute))...)
	if pushed.Fingerprint != "" || !pushed.NeedsFingerprint {
		t.Fatalf("push returned the fingerprint of the old log: %q", pushed.Fingerprint)
	}
	head = pushed.HeadSeq
	if second := expectRefreshed("after push"); second == first {
		t.Fatal("fingerprint did not change with a new session")
	}

	policy := CompactionPolicy{TriggerRowCount: 1, MinTailEvents: 4, ActiveDeviceWindow: time.Nanosecond}
	if compacted, err := s.CompactSyncV2ForGeneration(context.Background(), costTestUser, 1, now.Add(time.Second), policy); err != nil || compacted == 0 {
		t.Fatalf("compact: seq=%d err=%v", compacted, err)
	}
	expectRefreshed("after compaction")

	reset, err := s.ResetSyncV2ForGeneration(context.Background(), costTestUser, 1, SyncV2ResetRequest{DeviceID: "cost-device"}, now)
	if err != nil {
		t.Fatalf("reset: %v", err)
	}
	head = reset.HeadSeq
	expectRefreshed("after reset")
}

func TestSyncV2FingerprintIsNotRequestedWithoutAReason(t *testing.T) {
	s, head, now := newSyncV2CostStore(t, 3)
	for name, request := range map[string]SyncV2Request{
		"not asked":       {DeviceID: "cost-device", AfterSeq: head},
		"incomplete page": {DeviceID: "cost-device", Limit: 1, IncludeFingerprint: true},
	} {
		result, err := s.SyncV2ForGeneration(context.Background(), costTestUser, 1, request, now)
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if result.NeedsFingerprint || result.Fingerprint != "" {
			t.Fatalf("%s: fingerprint = %q, needs refresh = %t", name, result.Fingerprint, result.NeedsFingerprint)
		}
	}
}

func TestSyncV2FailedFingerprintIsNotRetriedForTheSameLog(t *testing.T) {
	s, head, now := newSyncV2CostStore(t, 3)
	corruptSyncEvent(t, s, `{"type":"timer.finish"}`)

	if err := s.RefreshSyncV2FingerprintForGeneration(context.Background(), costTestUser, 1, now); err == nil {
		t.Fatal("refresh accepted an event Core rejects")
	}
	if result := pullWithFingerprint(t, s, head, now); result.Fingerprint != "" || result.NeedsFingerprint {
		t.Fatalf("fingerprint = %q, needs refresh = %t after a failure", result.Fingerprint, result.NeedsFingerprint)
	}
}

func TestSyncV2TransientFingerprintFailureBacksOffThenRetries(t *testing.T) {
	s, head, now := newSyncV2CostStore(t, 3)
	core, err := sharedcore.Default(context.Background())
	if err != nil {
		t.Fatalf("shared core: %v", err)
	}
	release := make(chan struct{})
	var done sync.WaitGroup
	acquired := make(chan error, 4)
	for range 4 {
		done.Add(1)
		go func() {
			defer done.Done()
			holding := false
			err := core.WithSession(context.Background(), func(sessionCtx context.Context) error {
				if _, callErr := core.Call(sessionCtx, "task.identity.v1", []byte(`{"title":"SlotHold"}`)); callErr != nil {
					return callErr
				}
				holding = true
				acquired <- nil
				<-release
				return nil
			})
			if !holding {
				acquired <- err
			}
		}()
	}
	for range 4 {
		if setupErr := <-acquired; setupErr != nil {
			close(release)
			done.Wait()
			t.Fatalf("acquire core slot: %v", setupErr)
		}
	}

	timeoutCtx, cancel := context.WithTimeout(context.Background(), 50*time.Millisecond)
	defer cancel()
	err = s.RefreshSyncV2FingerprintForGeneration(timeoutCtx, costTestUser, 1, now)
	close(release)
	done.Wait()
	if err == nil {
		t.Fatal("expected contended refresh to time out")
	}

	duringBackoff := pullWithFingerprint(t, s, head, now.Add(time.Second))
	if duringBackoff.Fingerprint != "" || duringBackoff.NeedsFingerprint {
		t.Fatalf("during backoff: fingerprint=%q needs=%t", duringBackoff.Fingerprint, duringBackoff.NeedsFingerprint)
	}
	afterBackoff := pullWithFingerprint(t, s, head, now.Add(syncV2FingerprintRetryBackoff+time.Second))
	if afterBackoff.Fingerprint != "" || !afterBackoff.NeedsFingerprint {
		t.Fatalf("after backoff: fingerprint=%q needs=%t, want NeedsFingerprint=true", afterBackoff.Fingerprint, afterBackoff.NeedsFingerprint)
	}
	refreshFingerprint(t, s, now.Add(time.Second))
	healed := pullWithFingerprint(t, s, head, now.Add(time.Second))
	if healed.Fingerprint == "" || healed.NeedsFingerprint {
		t.Fatalf("after retry: fingerprint=%q needs=%t", healed.Fingerprint, healed.NeedsFingerprint)
	}
}

func corruptSyncEvent(t *testing.T, s *Store, action string) {
	t.Helper()
	db, err := s.OpenUser(context.Background(), costTestUser)
	if err != nil {
		t.Fatalf("open account: %v", err)
	}
	defer db.Close()
	// Events are immutable by trigger; only a damaged file can look like this.
	if _, err := db.Exec(`DROP TRIGGER sync_events_no_update`); err != nil {
		t.Fatalf("drop trigger: %v", err)
	}
	if _, err := db.Exec(`UPDATE sync_events SET action_json = ? WHERE seq = 1`, action); err != nil {
		t.Fatalf("corrupt event: %v", err)
	}
}

func TestSyncV2CachedClockTracksCompaction(t *testing.T) {
	ctx := context.Background()
	s, head, now := newSyncV2CostStore(t, 20)
	policy := CompactionPolicy{TriggerRowCount: 1, MinTailEvents: 10, ActiveDeviceWindow: time.Nanosecond}
	for round, tail := range []int{10, 2} {
		policy.MinTailEvents = tail
		now = now.Add(time.Second)
		if _, err := s.CompactSyncV2ForGeneration(ctx, costTestUser, 1, now, policy); err != nil {
			t.Fatalf("compact round %d: %v", round, err)
		}
		// The second request must answer from the cache exactly like the first.
		for attempt := range 2 {
			result := pullWithFingerprint(t, s, head, now, finishedSessionEvents(0, costTestStart)...)
			if result.OriginHead != 40 || result.HeadSeq != head {
				t.Fatalf("round %d attempt %d: origin head = %d, head = %d", round, attempt, result.OriginHead, result.HeadSeq)
			}
			for _, ack := range result.Acks {
				if ack.Status != "duplicate" {
					t.Fatalf("round %d attempt %d: ack = %+v", round, attempt, ack)
				}
			}
		}
		if got, want := cachedCompactedClock(t, s), storedCompactedClock(t, s); got["cost-device"] != want["cost-device"] || want["cost-device"] == 0 {
			t.Fatalf("round %d: cached clock %v, stored clock %v", round, got, want)
		}
	}
}

func cachedCompactedClock(t *testing.T, s *Store) map[string]int64 {
	t.Helper()
	return readCompactedClock(t, s, func(ctx context.Context, tx *sql.Tx, state syncLogStateRow) (map[string]int64, error) {
		return syncV2Account{userID: costTestUser, generation: 1, heads: s.syncHeads}.compactedClock(ctx, tx, state)
	})
}

func storedCompactedClock(t *testing.T, s *Store) map[string]int64 {
	t.Helper()
	return readCompactedClock(t, s, func(ctx context.Context, tx *sql.Tx, _ syncLogStateRow) (map[string]int64, error) {
		snapshot, err := readSyncSnapshot(ctx, tx)
		return compactedVectorClock(snapshot), err
	})
}

func readCompactedClock(
	t *testing.T, s *Store, read func(context.Context, *sql.Tx, syncLogStateRow) (map[string]int64, error),
) map[string]int64 {
	t.Helper()
	ctx := context.Background()
	clock, err := withAccountGeneration(s, ctx, costTestUser, 1, func(db *sql.DB) (map[string]int64, error) {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return nil, err
		}
		defer tx.Rollback()
		state, err := readSyncLogState(ctx, tx)
		if err != nil {
			return nil, err
		}
		return read(ctx, tx, state)
	})
	if err != nil {
		t.Fatalf("read compacted clock: %v", err)
	}
	return clock
}

func TestVersionedAccountCacheEvictsAndIgnoresOldVersions(t *testing.T) {
	cache := newVersionedAccountCache[int, string](2)
	cache.put("a", 1, "a1")
	cache.put("b", 1, "b1")
	if _, ok := cache.get("a", 2); ok {
		t.Fatal("returned a value for another version")
	}
	if value, ok := cache.get("a", 1); !ok || value != "a1" {
		t.Fatalf("a = %q, %t", value, ok)
	}
	cache.put("c", 1, "c1")
	if _, ok := cache.get("b", 1); ok {
		t.Fatal("kept the least recently used account")
	}
	if len(cache.entries) != 2 || cache.order.Len() != 2 {
		t.Fatalf("size = %d entries, %d ordered", len(cache.entries), cache.order.Len())
	}
}
