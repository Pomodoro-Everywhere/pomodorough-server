package store

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/timer"
)

func TestReadinessAcquiresUserReadLock(t *testing.T) {
	t.Parallel()
	userStore, _ := newReadinessStore(t)
	unlock := userStore.LockUser(readinessTestUserID)
	released := false
	defer func() {
		if !released {
			unlock()
		}
	}()

	done := make(chan error, 1)
	go func() {
		done <- userStore.Ready(context.Background())
	}()

	waitForUserLockReferences(t, userStore, readinessTestUserID, 2)
	select {
	case err := <-done:
		t.Fatalf("Store.Ready bypassed active user write lock: %v", err)
	default:
	}

	unlock()
	released = true
	if err := <-done; err != nil {
		t.Fatalf("Store.Ready after releasing user write lock: %v", err)
	}
}

func TestReadinessIgnoresAccountDeletedBetweenScanAndLock(t *testing.T) {
	t.Parallel()
	userStore, databasePath := newReadinessStore(t)
	unlock := userStore.LockUser(readinessTestUserID)
	released := false
	defer func() {
		if !released {
			unlock()
		}
	}()

	done := make(chan error, 1)
	go func() {
		done <- userStore.Ready(context.Background())
	}()

	waitForUserLockReferences(t, userStore, readinessTestUserID, 2)
	if err := userStore.recordDeletion(readinessTestUserID, 1, time.Now()); err != nil {
		t.Fatal(err)
	}
	if err := removeUserFiles(databasePath); err != nil {
		t.Fatal(err)
	}
	unlock()
	released = true

	if err := <-done; err != nil {
		t.Fatalf("Store.Ready after concurrent deletion between scan and lock: %v", err)
	}
}

func TestReadinessStillRejectsOrphanSidecarWithoutDatabase(t *testing.T) {
	t.Parallel()
	userStore, databasePath := newReadinessStore(t)
	if err := os.Remove(databasePath); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(databasePath+"-wal", []byte("orphan"), 0o600); err != nil {
		t.Fatal(err)
	}
	assertStoreReadinessCode(t, userStore, "storage_unavailable")
}

func TestReadinessConcurrentWithSyncWrites(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, "readiness-concurrent-sync")
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}

	start := make(chan struct{})
	errCh := make(chan error, 64)
	var wg sync.WaitGroup
	runConcurrentSyncWriter(&wg, start, errCh, ctx, userStore, userID, now, 6)
	for range 4 {
		runConcurrentReadinessProbe(&wg, start, errCh, ctx, userStore, 8)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent readiness/sync error: %v", err)
	}
}

func TestReadinessConcurrentWithAuthenticateUserFallback(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for iteration := range 4 {
		userStore, userID, tokenHash, now := setupVersionEightAuthUser(t, fmt.Sprintf("readiness-auth-fallback-%d", iteration))
		path := filepath.Join(userStore.usersDir, userID+".sqlite")
		if err := os.Chmod(path, 0o600); err != nil {
			t.Fatal(err)
		}
		runConcurrentReadinessWithAuthFallback(t, ctx, userStore, userID, tokenHash, now, iteration)
		if err := userStore.Ready(ctx); err != nil {
			t.Fatalf("iteration %d post-migration Ready error: %v", iteration, err)
		}
	}
}

func TestReadinessConcurrentWithDeleteUser(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for iteration := range 6 {
		userStore, db, userID, _ := openTestUser(t, fmt.Sprintf("readiness-concurrent-delete-%d", iteration))
		if err := db.Close(); err != nil {
			t.Fatal(err)
		}
		deleteFn := userStore.DeleteUser
		if iteration%2 == 1 {
			deleteFn = func(callCtx context.Context, id string) error {
				return userStore.DeleteUserForGeneration(callCtx, id, 1)
			}
		}
		runConcurrentReadinessWithDelete(t, ctx, userStore, userID, deleteFn, iteration)
		if err := userStore.Ready(ctx); err != nil {
			t.Fatalf("iteration %d post-delete Ready error: %v", iteration, err)
		}
	}
}

func runConcurrentSyncWriter(wg *sync.WaitGroup, start <-chan struct{}, errCh chan<- error, ctx context.Context, userStore *Store, userID string, now time.Time, count int) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		for i := range count {
			at := now.Add(time.Duration(i+1) * time.Minute)
			cmd := testTimerCommand(fmt.Sprintf("readiness-cmd-%03d", i), "readiness-device", fmt.Sprintf("readiness-t-%03d", i), "start", int64(i+1), at)
			if _, err := userStore.SyncForGeneration(ctx, userID, 1, SyncRequest{
				DeviceID: "readiness-device", Commands: []timer.Command{cmd},
			}, at.Add(time.Second)); err != nil {
				errCh <- fmt.Errorf("sync %d: %w", i, err)
				return
			}
		}
	}()
}

func runConcurrentReadinessProbe(wg *sync.WaitGroup, start <-chan struct{}, errCh chan<- error, ctx context.Context, userStore *Store, count int) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		for i := range count {
			if err := userStore.Ready(ctx); err != nil {
				errCh <- fmt.Errorf("ready %d (code=%s): %w", i, ReadinessErrorCode(err), err)
				return
			}
		}
	}()
}

func runConcurrentReadinessWithAuthFallback(t *testing.T, ctx context.Context, userStore *Store, userID string, tokenHash [sha256.Size]byte, now time.Time, iteration int) {
	t.Helper()
	start := make(chan struct{})
	errCh := make(chan error, 16)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if _, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(time.Minute)); err != nil {
			errCh <- fmt.Errorf("authenticate fallback: %w", err)
		}
	}()
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			for range 4 {
				if err := userStore.Ready(ctx); err != nil && !isExpectedPreMigrationReadinessError(err) {
					errCh <- fmt.Errorf("unexpected ready error (code=%s): %w", ReadinessErrorCode(err), err)
					return
				}
			}
		}()
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("iteration %d concurrent readiness/auth fallback: %v", iteration, err)
	}
}

func isExpectedPreMigrationReadinessError(err error) bool {
	return ReadinessErrorCode(err) == "database_unavailable" &&
		strings.Contains(err.Error(), "account schema version 8 is unsupported")
}

func runConcurrentReadinessWithDelete(t *testing.T, ctx context.Context, userStore *Store, userID string, deleteFn func(context.Context, string) error, iteration int) {
	t.Helper()
	start := make(chan struct{})
	errCh := make(chan error, 16)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if err := deleteFn(ctx, userID); err != nil {
			errCh <- fmt.Errorf("delete user: %w", err)
		}
	}()
	for range 4 {
		runConcurrentReadinessProbe(&wg, start, errCh, ctx, userStore, 6)
	}
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("iteration %d concurrent readiness/delete: %v", iteration, err)
	}
	path := filepath.Join(userStore.usersDir, userID+".sqlite")
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("iteration %d deleted database stat error = %v, want os.ErrNotExist", iteration, err)
	}
}
