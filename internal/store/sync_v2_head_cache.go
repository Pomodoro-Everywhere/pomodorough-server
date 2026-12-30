package store

import (
	"container/list"
	"context"
	"database/sql"
	"encoding/json"
	"sync"
	"time"
)

const (
	maxCachedSyncV2Accounts       = 1024
	syncV2FingerprintRetryBackoff = 30 * time.Second
)

type cachedSyncV2Fingerprint struct {
	value      string
	final      bool
	retryAfter time.Time
}

// syncV2LogVersion identifies one compacted prefix. compactedAtMs is part of it
// because a compaction can rewrite the snapshot without moving compactedSeq.
type syncV2LogVersion struct {
	generation    int64
	logEpoch      int64
	compactedSeq  int64
	compactedAtMs int64
}

// syncV2HeadVersion identifies one complete log. Events are immutable and seq
// never repeats, so the prefix plus the head names the exact contents.
type syncV2HeadVersion struct {
	log     syncV2LogVersion
	headSeq int64
}

// versionedAccountCache keeps the newest value per account and drops the least
// recently used account when full. It lives in memory only, so a restart on
// another Core version starts empty.
type versionedAccountCache[K comparable, V any] struct {
	mu       sync.Mutex
	capacity int
	entries  map[string]*list.Element
	order    *list.List
}

type versionedAccountEntry[K comparable, V any] struct {
	userID  string
	version K
	value   V
}

func newVersionedAccountCache[K comparable, V any](capacity int) *versionedAccountCache[K, V] {
	return &versionedAccountCache[K, V]{
		capacity: capacity,
		entries:  make(map[string]*list.Element),
		order:    list.New(),
	}
}

func (c *versionedAccountCache[K, V]) get(userID string, version K) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	var zero V
	element, ok := c.entries[userID]
	if !ok {
		return zero, false
	}
	entry := element.Value.(versionedAccountEntry[K, V])
	if entry.version != version {
		return zero, false
	}
	c.order.MoveToFront(element)
	return entry.value, true
}

func (c *versionedAccountCache[K, V]) put(userID string, version K, value V) {
	c.mu.Lock()
	defer c.mu.Unlock()
	entry := versionedAccountEntry[K, V]{userID: userID, version: version, value: value}
	if element, ok := c.entries[userID]; ok {
		element.Value = entry
		c.order.MoveToFront(element)
		return
	}
	c.entries[userID] = c.order.PushFront(entry)
	for c.order.Len() > c.capacity {
		oldest := c.order.Back()
		delete(c.entries, oldest.Value.(versionedAccountEntry[K, V]).userID)
		c.order.Remove(oldest)
	}
}

// syncV2HeadCache holds what every sync request needs from the whole log, so an
// idle request reads neither the snapshot nor all events.
type syncV2HeadCache struct {
	clocks *versionedAccountCache[syncV2LogVersion, map[string]int64]
	// Final entries hold either a computed fingerprint or an empty deterministic failure.
	// Non-final entries record a transient failure backoff window.
	fingerprints *versionedAccountCache[syncV2HeadVersion, cachedSyncV2Fingerprint]
}

func newSyncV2HeadCache() *syncV2HeadCache {
	return &syncV2HeadCache{
		clocks:       newVersionedAccountCache[syncV2LogVersion, map[string]int64](maxCachedSyncV2Accounts),
		fingerprints: newVersionedAccountCache[syncV2HeadVersion, cachedSyncV2Fingerprint](maxCachedSyncV2Accounts),
	}
}

func (c *syncV2HeadCache) lookupFingerprint(userID string, version syncV2HeadVersion, now time.Time) (string, bool) {
	entry, ok := c.fingerprints.get(userID, version)
	if !ok {
		return "", false
	}
	if entry.final {
		return entry.value, true
	}
	if now.Before(entry.retryAfter) {
		return "", true
	}
	return "", false
}

// syncV2Account names the account whose log a locked operation works on.
type syncV2Account struct {
	userID     string
	generation int64
	heads      *syncV2HeadCache
}

func (a syncV2Account) logVersion(state syncLogStateRow) syncV2LogVersion {
	return syncV2LogVersion{
		generation: a.generation, logEpoch: state.logEpoch,
		compactedSeq: state.compactedSeq, compactedAtMs: state.compactedAtMs,
	}
}

// compactedClock returns the highest compacted origin sequence per device. The
// caller holds the account lock and must not have changed the compacted prefix
// in this transaction, because a rollback would leave the change cached.
func (a syncV2Account) compactedClock(ctx context.Context, tx *sql.Tx, state syncLogStateRow) (map[string]int64, error) {
	if state.compactedSeq == 0 {
		return nil, nil
	}
	version := a.logVersion(state)
	if clock, ok := a.heads.clocks.get(a.userID, version); ok {
		return clock, nil
	}
	snapshot, err := readSyncSnapshot(ctx, tx)
	if err != nil {
		return nil, err
	}
	clock := compactedVectorClock(snapshot)
	a.heads.clocks.put(a.userID, version, clock)
	return clock, nil
}

func compactedVectorClock(snapshot json.RawMessage) map[string]int64 {
	if len(snapshot) == 0 {
		return nil
	}
	var envelope struct {
		VectorClock map[string]int64 `json:"vectorClock"`
	}
	if err := json.Unmarshal(snapshot, &envelope); err != nil {
		return nil
	}
	return envelope.VectorClock
}
