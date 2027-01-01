package store

import (
	"context"
	"encoding/json"
	"fmt"
	"testing"
	"time"
)

const costTestUser = "cccccccccccccccccccccccccccccccc"

var costTestStart = time.Date(2026, 1, 5, 10, 0, 0, 0, time.UTC)

// seedSyncV2Sessions pushes finished focus sessions 30 minutes apart and
// compacts them, leaving a tail of about 200 events. It returns the head
// sequence and the time after the last session.
func seedSyncV2Sessions(tb testing.TB, s *Store, sessions int) (int64, time.Time) {
	tb.Helper()
	ctx := context.Background()
	db, err := s.OpenUser(ctx, costTestUser)
	if err != nil {
		tb.Fatalf("open account: %v", err)
	}
	if err := db.Close(); err != nil {
		tb.Fatalf("close account: %v", err)
	}
	head, now := int64(0), costTestStart
	for first := 0; first < sessions; first += maxSyncV2Push / 2 {
		var push []SyncV2Event
		for i := first; i < min(first+maxSyncV2Push/2, sessions); i++ {
			now = costTestStart.Add(time.Duration(i) * 30 * time.Minute)
			push = append(push, finishedSessionEvents(i, now)...)
			now = now.Add(25 * time.Minute)
		}
		result, err := s.SyncV2ForGeneration(ctx, costTestUser, 1, SyncV2Request{DeviceID: "cost-device", AfterSeq: head, Push: push}, now)
		if err != nil {
			tb.Fatalf("seed sessions from %d: %v", first, err)
		}
		head = result.HeadSeq
		if result.NeedsCompaction {
			if _, err := s.CompactSyncV2DefaultForGeneration(ctx, costTestUser, 1, now, 0); err != nil {
				tb.Fatalf("compact seeded sessions: %v", err)
			}
		}
	}
	return head, now
}

func finishedSessionEvents(index int, startedAt time.Time) []SyncV2Event {
	timerID := fmt.Sprintf("cost-timer-%06d", index)
	event := func(offset int, at time.Time, action string) SyncV2Event {
		return SyncV2Event{
			ID: fmt.Sprintf("cost-event-%06d-%d", index, offset), DeviceID: "cost-device",
			OriginSeq: int64(index*2 + offset), AtMs: at.UnixMilli(), Action: json.RawMessage(action),
		}
	}
	return []SyncV2Event{
		event(1, startedAt, fmt.Sprintf(`{"type":"timer.start","timerId":%q,"phase":"focus","plannedDurationMs":1500000}`, timerID)),
		event(2, startedAt.Add(25*time.Minute), fmt.Sprintf(`{"type":"timer.finish","timerId":%q}`, timerID)),
	}
}

func BenchmarkSyncV2Request(b *testing.B) {
	for _, sessions := range []int{250, 1000} {
		s, err := New(b.TempDir())
		if err != nil {
			b.Fatal(err)
		}
		head, now := seedSyncV2Sessions(b, s, sessions)
		b.Run(fmt.Sprintf("sessions=%d/refresh", sessions), func(b *testing.B) {
			for b.Loop() {
				s.syncHeads = newSyncV2HeadCache()
				if err := s.RefreshSyncV2FingerprintForGeneration(context.Background(), costTestUser, 1, now); err != nil {
					b.Fatal(err)
				}
			}
		})
		for _, fingerprint := range []bool{false, true} {
			b.Run(fmt.Sprintf("sessions=%d/fingerprint=%t", sessions, fingerprint), func(b *testing.B) {
				if fingerprint {
					if err := s.RefreshSyncV2FingerprintForGeneration(context.Background(), costTestUser, 1, now); err != nil {
						b.Fatal(err)
					}
				}
				for b.Loop() {
					result, err := s.SyncV2ForGeneration(context.Background(), costTestUser, 1, SyncV2Request{
						DeviceID: "cost-device", AfterSeq: head, IncludeFingerprint: fingerprint,
					}, now)
					if err != nil {
						b.Fatal(err)
					}
					if fingerprint != (result.Fingerprint != "") {
						b.Fatalf("fingerprint = %q", result.Fingerprint)
					}
				}
			})
		}
	}
}
