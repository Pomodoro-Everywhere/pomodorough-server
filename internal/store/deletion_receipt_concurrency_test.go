package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/task"
)

type recreatedReceiptFixture struct {
	store      *Store
	userID     string
	gen1Cred   DeletionCredential
	gen2Access [sha256.Size]byte
	now        time.Time
}

func newRecreatedReceiptFixture(t *testing.T, subject string) recreatedReceiptFixture {
	t.Helper()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, subject)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	gen1Cred := DeletionCredential{TokenHash: testTokenHash(t, userID), Method: "bearer"}
	if err := userStore.DeleteUserWithReceipt(ctx, userID, 1, gen1Cred, nil); err != nil {
		t.Fatal(err)
	}
	gen2Access := testTokenHash(t, userID)
	recreateAccountWithSession(t, userStore, userID, subject, gen2Access, now)
	return recreatedReceiptFixture{
		store: userStore, userID: userID, gen1Cred: gen1Cred, gen2Access: gen2Access, now: now,
	}
}

func recreateAccountWithSession(t *testing.T, userStore *Store, userID, subject string, tokenHash [sha256.Size]byte, now time.Time) {
	t.Helper()
	ctx := context.Background()
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("close recreated account: %v", err)
		}
	}()
	profile := Profile{
		ID: userID, Issuer: "https://accounts.google.com", Subject: subject,
		Email: "recreated@example.com", Name: "Recreated User",
	}
	if err := UpsertProfile(ctx, db, profile, now); err != nil {
		t.Fatal(err)
	}
	session := Session{
		ID: "gen2-session", Kind: "native", DeviceID: "gen2-device", Platform: "ios",
		CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	tokens := []TokenRecord{{Hash: tokenHash, Kind: "access", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}}
	if err := CreateSession(ctx, db, session, tokens); err != nil {
		t.Fatal(err)
	}
}

func TestR56S02CommittedDeletionReceiptCoordinatesWithUserLock(t *testing.T) {
	t.Parallel()
	fixture := newRecreatedReceiptFixture(t, "r56-s02-lock-coord")
	unlock := fixture.store.LockUser(fixture.userID)
	var once sync.Once
	release := func() { once.Do(unlock) }
	t.Cleanup(release)

	type lookupResult struct {
		receipt DeletionReceipt
		err     error
	}
	done := make(chan lookupResult, 1)
	go func() {
		receipt, err := fixture.store.CommittedDeletionReceipt(fixture.userID, fixture.gen1Cred)
		done <- lookupResult{receipt: receipt, err: err}
	}()
	waitForUserLockReferences(t, fixture.store, fixture.userID, 2)
	select {
	case result := <-done:
		t.Fatalf("CommittedDeletionReceipt bypassed held user lock: %+v", result)
	default:
	}
	release()
	select {
	case result := <-done:
		if result.err != nil || result.receipt.Generation != 1 {
			t.Fatalf("CommittedDeletionReceipt = %+v, %v; want generation 1", result.receipt, result.err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("CommittedDeletionReceipt did not finish after lock release")
	}
	// DeleteUserWithReceipt holds LockUser internally; replaying gen1 must not deadlock.
	if err := fixture.store.DeleteUserWithReceipt(context.Background(), fixture.userID, 1, fixture.gen1Cred, nil); err != nil {
		t.Fatalf("replayed gen1 DeleteUserWithReceipt failed: %v", err)
	}
	if err := fixture.store.ValidateAccountGeneration(context.Background(), fixture.userID, 2); err != nil {
		t.Fatalf("replayed gen1 receipt affected live gen2 account: %v", err)
	}
}

func TestR56S02CommittedDeletionReceiptReadOnlyPathAndFallback(t *testing.T) {
	t.Parallel()
	fixture := newRecreatedReceiptFixture(t, "r56-s02-readonly-fallback")
	path, err := fixture.store.userPath(fixture.userID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path + "-wal"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected clean recreated DB without WAL sidecar, got stat err=%v", err)
	}
	receipt, err := fixture.store.CommittedDeletionReceipt(fixture.userID, fixture.gen1Cred)
	if err != nil || receipt.Generation != 1 {
		t.Fatalf("read-only CommittedDeletionReceipt = %+v, %v; want generation 1", receipt, err)
	}
	if _, err := os.Stat(path + "-wal"); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("read-only CommittedDeletionReceipt created WAL sidecar: err=%v", err)
	}
	setUserSchemaVersionForTest(t, fixture.store, fixture.userID, path, 99)
	if _, err := fixture.store.CommittedDeletionReceipt(fixture.userID, fixture.gen1Cred); err == nil || !strings.Contains(err.Error(), "newer than supported schema") {
		t.Fatalf("fallback CommittedDeletionReceipt error = %v, want unsupported schema error", err)
	}
}

func TestR56S02CommittedDeletionReceiptFallbackAcquiresWriteLockOnMigration(t *testing.T) {
	t.Parallel()
	fixture := newRecreatedReceiptFixture(t, "r56-s02-fallback-migration-lock")
	replaceRecreatedAccountWithVersionEight(t, fixture)

	result := runReceiptLookupBlockedByReadLock(t, fixture)
	if result.err != nil || result.receipt.Generation != 1 {
		t.Fatalf("CommittedDeletionReceipt fallback = %+v, %v; want generation 1", result.receipt, result.err)
	}
	path, err := fixture.store.deletionReceiptPath(fixture.userID, fixture.gen1Cred)
	if err != nil {
		t.Fatal(err)
	}
	receipt, ok, err := fixture.store.committedDeletionReceiptReadOnly(fixture.userID, path, fixture.gen1Cred.Method)
	if err != nil || !ok || receipt.Generation != 1 {
		t.Fatalf("post-migration read-only receipt = %+v, ok=%v, err=%v; want ok=true, generation 1", receipt, ok, err)
	}
}

func TestR56S02CommittedDeletionReceiptFallbackAcquiresWriteLockOnUnsupportedSchema(t *testing.T) {
	t.Parallel()
	fixture := newRecreatedReceiptFixture(t, "r56-s02-fallback-schema-lock")
	path, err := fixture.store.userPath(fixture.userID)
	if err != nil {
		t.Fatal(err)
	}
	setUserSchemaVersionForTest(t, fixture.store, fixture.userID, path, 99)

	result := runReceiptLookupBlockedByReadLock(t, fixture)
	if result.err == nil || !strings.Contains(result.err.Error(), "newer than supported schema") {
		t.Fatalf("CommittedDeletionReceipt fallback error = %v, want unsupported schema error", result.err)
	}
}

type receiptLookupResult struct {
	receipt DeletionReceipt
	err     error
}

func runReceiptLookupBlockedByReadLock(t *testing.T, fixture recreatedReceiptFixture) receiptLookupResult {
	t.Helper()
	unlockRead := fixture.store.rlockUser(fixture.userID)
	var once sync.Once
	release := func() { once.Do(unlockRead) }
	t.Cleanup(release)

	done := make(chan receiptLookupResult, 1)
	go func() {
		receipt, err := fixture.store.CommittedDeletionReceipt(fixture.userID, fixture.gen1Cred)
		done <- receiptLookupResult{receipt: receipt, err: err}
	}()
	waitForUserLockReferences(t, fixture.store, fixture.userID, 2)
	waitForWriteLockWaiter(t, fixture.store, fixture.userID, done)
	select {
	case result := <-done:
		t.Fatalf("CommittedDeletionReceipt fallback bypassed held read lock: %+v", result)
	default:
	}
	release()
	select {
	case result := <-done:
		return result
	case <-time.After(5 * time.Second):
		t.Fatal("CommittedDeletionReceipt fallback did not finish after read lock release")
		return receiptLookupResult{}
	}
}

func waitForWriteLockWaiter(t *testing.T, userStore *Store, userID string, done <-chan receiptLookupResult) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for {
		select {
		case result := <-done:
			t.Fatalf("CommittedDeletionReceipt fallback bypassed held read lock: %+v", result)
		default:
		}
		userStore.locksMu.Lock()
		lock := userStore.locks[userID]
		refs := 0
		if lock != nil {
			refs = lock.refs
		}
		userStore.locksMu.Unlock()
		if lock != nil && refs == 2 {
			if !lock.mutex.TryRLock() {
				return
			}
			lock.mutex.RUnlock()
		}
		if time.Now().After(deadline) {
			t.Fatalf("CommittedDeletionReceipt did not block on exclusive write lock (refs=%d)", refs)
		}
		runtime.Gosched()
	}
}

func replaceRecreatedAccountWithVersionEight(t *testing.T, fixture recreatedReceiptFixture) {
	t.Helper()
	ctx := context.Background()
	path, err := fixture.store.userPath(fixture.userID)
	if err != nil {
		t.Fatal(err)
	}
	unlock := fixture.store.LockUser(fixture.userID)
	defer unlock()
	if err := removeUserFiles(path); err != nil {
		t.Fatal(err)
	}
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+userDatabasePragmaQuery)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("close version-8 account database: %v", err)
		}
	}()
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := initializeVersionEightSchema(ctx, conn); err != nil {
		_ = conn.Close()
		t.Fatal(err)
	}
	if err := conn.Close(); err != nil {
		t.Fatal(err)
	}
	if err := setAccountGeneration(ctx, db, 2); err != nil {
		t.Fatal(err)
	}
}

func setUserSchemaVersionForTest(t *testing.T, userStore *Store, userID, path string, version int) {
	t.Helper()
	unlock := userStore.LockUser(userID)
	defer unlock()
	db, err := openDatabase(context.Background(), path)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("close DB after schema version update: %v", err)
		}
	}()
	if _, err := db.Exec(fmt.Sprintf("PRAGMA user_version = %d", version)); err != nil {
		t.Fatal(err)
	}
}

func TestR56S02ConcurrentReceiptChecksWithAuthSyncAndDelete(t *testing.T) {
	t.Parallel()
	fixture := newRecreatedReceiptFixture(t, "r56-s02-concurrent")
	ctx := context.Background()
	requests := buildConcurrentSyncRequests(t, fixture.now, 6)

	runConcurrentReceiptAuthAndSync(t, ctx, fixture, requests)
	runConcurrentReceiptAuthAndDelete(t, ctx, fixture)
}

func buildConcurrentSyncRequests(t *testing.T, now time.Time, count int) []SyncRequest {
	t.Helper()
	requests := make([]SyncRequest, count)
	for i := range count {
		title := fmt.Sprintf("Task %d", i)
		at := now.Add(time.Duration(i) * time.Second)
		requests[i] = SyncRequest{
			DeviceID:     "gen2-device",
			LastRevision: int64(i),
			TaskOperations: []task.Operation{{
				ID: fmt.Sprintf("r56-s02-task-op-%d", i), DeviceID: "gen2-device",
				TaskID: canonicalTaskID(t, title), Type: "upsert", Title: title,
				OccurredAt: at, HLCWallMs: at.UnixMilli(),
			}},
		}
	}
	return requests
}

func runConcurrentReceiptAuthAndSync(t *testing.T, ctx context.Context, fixture recreatedReceiptFixture, requests []SyncRequest) {
	t.Helper()
	errCh := make(chan error, 32)
	var wg sync.WaitGroup
	startReceiptWorkers(&wg, nil, errCh, fixture, 3, 15)
	startLiveAuthWorkers(&wg, errCh, ctx, fixture, 3, 15)
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i, req := range requests {
			if _, err := fixture.store.SyncForGeneration(ctx, fixture.userID, 2, req, fixture.now); err != nil {
				errCh <- fmt.Errorf("SyncForGeneration(%d): %w", i, err)
				return
			}
		}
	}()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func runConcurrentReceiptAuthAndDelete(t *testing.T, ctx context.Context, fixture recreatedReceiptFixture) {
	t.Helper()
	errCh := make(chan error, 32)
	gate := make(chan struct{})
	var wg sync.WaitGroup
	startReceiptWorkers(&wg, gate, errCh, fixture, 3, 15)
	startDeleteRaceAuthWorkers(&wg, gate, errCh, ctx, fixture, 2, 15)
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-gate
		if err := fixture.store.DeleteUser(ctx, fixture.userID); err != nil {
			errCh <- fmt.Errorf("DeleteUser: %w", err)
		}
	}()
	close(gate)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
}

func startReceiptWorkers(wg *sync.WaitGroup, gate <-chan struct{}, errCh chan<- error, fixture recreatedReceiptFixture, workers, loops int) {
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if gate != nil {
				<-gate
			}
			for range loops {
				receipt, err := fixture.store.CommittedDeletionReceipt(fixture.userID, fixture.gen1Cred)
				if err != nil || receipt.Generation != 1 {
					errCh <- fmt.Errorf("CommittedDeletionReceipt = %+v, %v; want generation 1", receipt, err)
					return
				}
			}
		}()
	}
}

func startLiveAuthWorkers(wg *sync.WaitGroup, errCh chan<- error, ctx context.Context, fixture recreatedReceiptFixture, workers, loops int) {
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range loops {
				info, err := fixture.store.AuthenticateUser(ctx, fixture.userID, fixture.gen2Access, "access", fixture.now)
				if err != nil || info.Generation != 2 {
					errCh <- fmt.Errorf("AuthenticateUser = gen %d, %v; want generation 2", info.Generation, err)
					return
				}
			}
		}()
	}
}

func startDeleteRaceAuthWorkers(wg *sync.WaitGroup, gate <-chan struct{}, errCh chan<- error, ctx context.Context, fixture recreatedReceiptFixture, workers, loops int) {
	for range workers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-gate
			for range loops {
				info, err := fixture.store.AuthenticateUser(ctx, fixture.userID, fixture.gen2Access, "access", fixture.now)
				if err == nil {
					if info.Generation != 2 {
						errCh <- fmt.Errorf("AuthenticateUser during delete = gen %d, want 2", info.Generation)
						return
					}
					continue
				}
				if !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrAccountDeleted) {
					errCh <- fmt.Errorf("AuthenticateUser during delete unexpected err: %w", err)
					return
				}
			}
		}()
	}
}
