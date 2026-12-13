package server

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

var r55S01Start = time.Date(2026, 11, 14, 10, 0, 0, 0, time.UTC)

// fillLimiterR55S01 adds count live keys named key-0000, key-0001, ... whose
// windows start one millisecond apart, so key-0000 is the oldest.
func fillLimiterR55S01(t *testing.T, limiter *windowRateLimiter, count int) {
	t.Helper()
	for index := 0; index < count; index++ {
		at := r55S01Start.Add(time.Duration(index) * time.Millisecond)
		if allowed, _ := limiter.allow(fmt.Sprintf("key-%04d", index), at); !allowed {
			t.Fatalf("fill request %d was refused", index)
		}
	}
}

func assertLimiterKeysR55S01(t *testing.T, limiter *windowRateLimiter, wantCount int, present []string, absent []string) {
	t.Helper()
	if got := len(limiter.entries); got != wantCount {
		t.Fatalf("entry count = %d, want %d", got, wantCount)
	}
	for _, key := range present {
		if _, exists := limiter.entries[key]; !exists {
			t.Fatalf("key %q was dropped", key)
		}
	}
	for _, key := range absent {
		if _, exists := limiter.entries[key]; exists {
			t.Fatalf("key %q is still in the table", key)
		}
	}
}

func TestR55S01FullTableAdmitsNewKeyAndEvictsOldestLiveKey(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	fillLimiterR55S01(t, limiter, windowRateLimiterCapacity)
	allowed, retryAfter := limiter.allow("new-client", r55S01Start.Add(10*time.Second))
	if !allowed || retryAfter != 0 {
		t.Fatalf("new key at capacity allowed=%v retryAfter=%v, want true/0", allowed, retryAfter)
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity,
		[]string{"new-client", "key-0001", "key-4095"}, []string{"key-0000"})
	allowed, retryAfter = limiter.allow("second-client", r55S01Start.Add(11*time.Second))
	if !allowed || retryAfter != 0 {
		t.Fatalf("second new key allowed=%v retryAfter=%v, want true/0", allowed, retryAfter)
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity,
		[]string{"new-client", "second-client", "key-0002"}, []string{"key-0000", "key-0001"})
}

func TestR55S01EvictionKeepsKeysAtTheLimitLimited(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	// The key at the limit owns the oldest window, so an age-only policy would evict it first.
	for attempt := 1; attempt <= 2; attempt++ {
		if allowed, _ := limiter.allow("over-limit", r55S01Start.Add(-time.Second)); !allowed {
			t.Fatalf("attempt %d below the limit was refused", attempt)
		}
	}
	fillLimiterR55S01(t, limiter, windowRateLimiterCapacity-1)
	for index := 0; index < 100; index++ {
		key := fmt.Sprintf("flood-%03d", index)
		if allowed, _ := limiter.allow(key, r55S01Start.Add(5*time.Second)); !allowed {
			t.Fatalf("flood key %d was refused", index)
		}
	}
	allowed, retryAfter := limiter.allow("over-limit", r55S01Start.Add(9*time.Second))
	if allowed || retryAfter != 50*time.Second {
		t.Fatalf("key at the limit after a key flood allowed=%v retryAfter=%v, want false/50s", allowed, retryAfter)
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity,
		[]string{"over-limit", "key-0100", "flood-099"}, []string{"key-0000", "key-0099"})
}

func TestR55S01TableOfKeysAtTheLimitStillAdmitsNewKey(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(1, time.Minute)
	fillLimiterR55S01(t, limiter, windowRateLimiterCapacity)
	allowed, retryAfter := limiter.allow("new-client", r55S01Start.Add(10*time.Second))
	if !allowed || retryAfter != 0 {
		t.Fatalf("new key allowed=%v retryAfter=%v, want true/0", allowed, retryAfter)
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity,
		[]string{"new-client", "key-0001"}, []string{"key-0000"})
	allowed, retryAfter = limiter.allow("key-0001", r55S01Start.Add(10*time.Second))
	if allowed || retryAfter != 50*time.Second+time.Millisecond {
		t.Fatalf("surviving key at the limit allowed=%v retryAfter=%v, want false/50.001s", allowed, retryAfter)
	}
}

func TestR55S01EvictionTieBreaksOnKey(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	for index := 0; index < windowRateLimiterCapacity; index++ {
		limiter.allow(fmt.Sprintf("key-%04d", index), r55S01Start)
	}
	limiter.allow("new-client", r55S01Start.Add(time.Second))
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity,
		[]string{"new-client", "key-0001"}, []string{"key-0000"})
}

func TestR55S01KnownKeyInFullTableKeepsItsCountAndEvictsNothing(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	fillLimiterR55S01(t, limiter, windowRateLimiterCapacity)
	at := r55S01Start.Add(10 * time.Second)
	if allowed, retryAfter := limiter.allow("key-0000", at); !allowed || retryAfter != 0 {
		t.Fatalf("second request of a known key allowed=%v retryAfter=%v, want true/0", allowed, retryAfter)
	}
	if allowed, retryAfter := limiter.allow("key-0000", at); allowed || retryAfter != 50*time.Second {
		t.Fatalf("third request of a known key allowed=%v retryAfter=%v, want false/50s", allowed, retryAfter)
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity, []string{"key-0000", "key-0001", "key-4095"}, nil)
}

func TestR55S01TableBelowCapacityEvictsNothing(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	fillLimiterR55S01(t, limiter, windowRateLimiterCapacity-1)
	if allowed, _ := limiter.allow("new-client", r55S01Start.Add(10*time.Second)); !allowed {
		t.Fatal("new key below capacity was refused")
	}
	assertLimiterKeysR55S01(t, limiter, windowRateLimiterCapacity, []string{"new-client", "key-0000", "key-4094"}, nil)
}

func TestR55S01FullTableDropsExpiredKeysBeforeEvictingLiveKeys(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	half := windowRateLimiterCapacity / 2
	for index := 0; index < windowRateLimiterCapacity; index++ {
		at := r55S01Start
		if index >= half {
			at = r55S01Start.Add(30 * time.Second)
		}
		limiter.allow(fmt.Sprintf("key-%04d", index), at)
	}
	if allowed, _ := limiter.allow("new-client", r55S01Start.Add(time.Minute)); !allowed {
		t.Fatal("new key was refused")
	}
	assertLimiterKeysR55S01(t, limiter, half+1,
		[]string{"new-client", fmt.Sprintf("key-%04d", half), "key-4095"}, []string{"key-0000", fmt.Sprintf("key-%04d", half-1)})
}

func TestR55S01ConcurrentNewKeysKeepTheTableBoundedAndAdmitted(t *testing.T) {
	t.Parallel()
	limiter := newWindowRateLimiter(2, time.Minute)
	var workers sync.WaitGroup
	var refused atomic.Int64
	for worker := 0; worker < 8; worker++ {
		workers.Add(1)
		go func() {
			defer workers.Done()
			for index := 0; index < windowRateLimiterCapacity/4; index++ {
				key := fmt.Sprintf("worker-%d-key-%04d", worker, index)
				if allowed, _ := limiter.allow(key, r55S01Start); !allowed {
					refused.Add(1)
				}
			}
		}()
	}
	workers.Wait()
	if got := refused.Load(); got != 0 {
		t.Errorf("refused new keys = %d, want 0", got)
	}
	if got := len(limiter.entries); got != windowRateLimiterCapacity {
		t.Fatalf("entry count after %d distinct keys = %d, want %d", 2*windowRateLimiterCapacity, got, windowRateLimiterCapacity)
	}
}

func TestR55S01IPRateLimitKey(t *testing.T) {
	t.Parallel()
	tests := []struct{ clientAddress, want string }{
		{"198.51.100.7", "198.51.100.7"},
		{"198.51.100.8", "198.51.100.8"},
		{"::ffff:198.51.100.7", "198.51.100.7"},
		{"2001:db8:1:2::1", "2001:db8:1:2::/64"},
		{"2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"},
		{"2001:db8:1:3::1", "2001:db8:1:3::/64"},
		{"2001:db8:1::1", "2001:db8:1::/64"},
		{"::1", "::/64"},
		{"fe80::1%eth0", "fe80::/64"},
		{"not-an-address", "not-an-address"},
		{"", ""},
	}
	for _, test := range tests {
		if got := ipRateLimitKey(test.clientAddress); got != test.want {
			t.Errorf("ipRateLimitKey(%q) = %q, want %q", test.clientAddress, got, test.want)
		}
	}
}
