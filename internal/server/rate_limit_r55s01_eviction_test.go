package server

import (
	"fmt"
	"testing"
	"time"
)

// sendR55S01Requests sends count requests for key at one instant and fails
// when the limiter refuses any of them.
func sendR55S01Requests(t *testing.T, limiter *windowRateLimiter, key string, count int, at time.Time) {
	t.Helper()
	for attempt := 1; attempt <= count; attempt++ {
		if allowed, _ := limiter.allow(key, at); !allowed {
			t.Fatalf("request %d of %q at %v was refused", attempt, key, at)
		}
	}
}

// The full table holds 4094 keys at the limit, all older than two keys below
// the limit. The older of those two has the higher count, so an order by
// count would evict the newer one first. Each arrival reaches the limit at
// once, so the below-limit group empties and the at-limit group is next.
func TestR55S01EvictionOrderIsBelowLimitGroupThenWindowAge(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(3, time.Minute)
	for index := 0; index < windowRateLimiterCapacity-2; index++ {
		sendR55S01Requests(t, limiter, fmt.Sprintf("key-%04d", index), 3, r55S01Start.Add(time.Duration(index)*time.Microsecond))
	}
	sendR55S01Requests(t, limiter, "older-busy", 2, r55S01Start.Add(time.Second))
	sendR55S01Requests(t, limiter, "newer-idle", 1, r55S01Start.Add(2*time.Second))
	steps := []struct {
		arrival, evicted string
		kept             []string
	}{
		{"arrival-1", "older-busy", []string{"newer-idle", "key-0000"}},
		{"arrival-2", "newer-idle", []string{"arrival-1", "key-0000"}},
		{"arrival-3", "key-0000", []string{"arrival-1", "arrival-2", "key-0001"}},
		{"arrival-4", "key-0001", []string{"arrival-3", "key-0002", "key-4093"}},
	}
	for index, step := range steps {
		sendR55S01Requests(t, limiter, step.arrival, 3, r55S01Start.Add(time.Duration(10+index)*time.Second))
		assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity, append([]string{step.arrival}, step.kept...), []string{step.evicted})
	}
	if allowed, retryAfter := limiter.allow("key-0002", r55S01Start.Add(20*time.Second)); allowed || retryAfter <= 0 {
		t.Fatalf("surviving key at the limit allowed=%v retryAfter=%v, want it still limited", allowed, retryAfter)
	}
}

// A backward clock step makes every window that starts after the new time
// expired: the key starts a new window at the new time. It is not refused
// until its old window ends (which would be longer than one window from the
// new time), and it is limited again after limit requests in the new window,
// with Retry-After counted from the new window. The baseline limiter did the same.
func TestR55S01BackwardClockStepRestartsTheWindowOfAKnownKey(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	sendR55S01Requests(t, limiter, "client", 2, r55S01Start)
	if allowed, retryAfter := limiter.allow("client", r55S01Start.Add(10*time.Second)); allowed || retryAfter != 50*time.Second {
		t.Fatalf("limited request before the step allowed=%v retryAfter=%v, want false/50s", allowed, retryAfter)
	}
	stepped := r55S01Start.Add(-30 * time.Second)
	sendR55S01Requests(t, limiter, "client", 2, stepped)
	if entry := limiter.entries["client"]; !entry.startedAt.Equal(stepped) || entry.count != 2 {
		t.Fatalf("entry after the step = %+v, want a window started at %v with count 2", entry, stepped)
	}
	allowed, retryAfter := limiter.allow("client", stepped.Add(10*time.Second))
	if allowed || retryAfter != 50*time.Second {
		t.Fatalf("third request in the new window allowed=%v retryAfter=%v, want false/50s", allowed, retryAfter)
	}
}

// On a full table, a window that starts after a backward-stepped clock counts
// as expired, so those keys are dropped and no live key is evicted.
func TestR55S01BackwardClockStepDropsFutureWindowsBeforeEvictingLiveKeys(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	half := windowRateLimiterCapacity / 2
	// Insert the earlier half first: prune runs every 256 requests and would drop
	// windows that start after its own time.
	for index := 0; index < windowRateLimiterCapacity; index++ {
		at := r55S01Start.Add(-40 * time.Second)
		if index >= half {
			at = r55S01Start
		}
		sendR55S01Requests(t, limiter, fmt.Sprintf("key-%04d", index), 1, at)
	}
	// Request 4097 is not a multiple of 256, so prune does not run and only
	// makeRoom decides which keys leave.
	sendR55S01Requests(t, limiter, "new-client", 1, r55S01Start.Add(-10*time.Second))
	assertLimiterKeysR55S01(t, limiter, half+1,
		[]string{"new-client", "key-0000", fmt.Sprintf("key-%04d", half-1)},
		[]string{fmt.Sprintf("key-%04d", half), "key-4095"})
}
