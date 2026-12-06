package server

import (
	"sync"
	"time"
)

// windowRateLimiterCapacity bounds the memory of one limiter.
const windowRateLimiterCapacity = 4096

type windowRateEntry struct {
	startedAt time.Time
	count     int
}

type windowRateLimiter struct {
	mu       sync.Mutex
	limit    int
	window   time.Duration
	entries  map[string]windowRateEntry
	requests uint64
}

func newWindowRateLimiter(limit int, window time.Duration) *windowRateLimiter {
	return &windowRateLimiter{limit: limit, window: window, entries: make(map[string]windowRateEntry)}
}

func (l *windowRateLimiter) allow(key string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.requests++
	entry, exists := l.entries[key]
	if !exists && len(l.entries) >= windowRateLimiterCapacity {
		l.makeRoom(now)
	}
	if !exists || l.expired(entry, now) {
		l.entries[key] = windowRateEntry{startedAt: now, count: 1}
		l.prune(now)
		return true, 0
	}
	if entry.count >= l.limit {
		return false, entry.startedAt.Add(l.window).Sub(now)
	}
	entry.count++
	l.entries[key] = entry
	l.prune(now)
	return true, 0
}

func (l *windowRateLimiter) expired(entry windowRateEntry, now time.Time) bool {
	return now.Before(entry.startedAt) || !now.Before(entry.startedAt.Add(l.window))
}

// makeRoom frees a slot for a key the full table does not hold. Expired keys
// go first. When every key is live, one live key is evicted instead of
// refusing the new key, so a sender with many keys cannot lock out a key the
// table has not seen.
func (l *windowRateLimiter) makeRoom(now time.Time) {
	var evictKey string
	var evictEntry windowRateEntry
	live := false
	for key, entry := range l.entries {
		if l.expired(entry, now) {
			delete(l.entries, key)
			continue
		}
		if !live || l.evictsBefore(key, entry, evictKey, evictEntry) {
			evictKey, evictEntry, live = key, entry, true
		}
	}
	if len(l.entries) >= windowRateLimiterCapacity {
		delete(l.entries, evictKey)
	}
}

// evictsBefore orders live keys for eviction. A key below the limit goes
// before a key at the limit: forgetting it only resets a count that was not
// limiting anyone, while a key at the limit must stay limited for as long as
// any other key can make room. Inside each group the oldest window goes first
// because it is the closest to expiring. The key breaks ties so that eviction
// does not depend on map order.
func (l *windowRateLimiter) evictsBefore(key string, entry windowRateEntry, otherKey string, other windowRateEntry) bool {
	limited, otherLimited := entry.count >= l.limit, other.count >= l.limit
	if limited != otherLimited {
		return otherLimited
	}
	if !entry.startedAt.Equal(other.startedAt) {
		return entry.startedAt.Before(other.startedAt)
	}
	return key < otherKey
}

func (l *windowRateLimiter) prune(now time.Time) {
	if l.requests%256 != 0 {
		return
	}
	for key, entry := range l.entries {
		if now.Sub(entry.startedAt) >= l.window || now.Before(entry.startedAt) {
			delete(l.entries, key)
		}
	}
}

type concurrentLimiter struct {
	mu     sync.Mutex
	limit  int
	active map[string]int
}

func newConcurrentLimiter(limit int) *concurrentLimiter {
	return &concurrentLimiter{limit: limit, active: make(map[string]int)}
}

func (l *concurrentLimiter) acquire(key string) (func(), bool) {
	l.mu.Lock()
	if l.active[key] >= l.limit {
		l.mu.Unlock()
		return nil, false
	}
	l.active[key]++
	l.mu.Unlock()
	var once sync.Once
	return func() {
		once.Do(func() {
			l.mu.Lock()
			l.active[key]--
			if l.active[key] == 0 {
				delete(l.active, key)
			}
			l.mu.Unlock()
		})
	}, true
}
