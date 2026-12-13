package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/authn"
)

func TestAuthenticateUserFallbackAcquiresWriteLockOnMigration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, userID, tokenHash, now := setupVersionEightAuthUser(t, "fallback-migration-lock")

	unlockRead := userStore.rlockUser(userID)
	readReleased := false
	defer func() {
		if !readReleased {
			unlockRead()
		}
	}()

	type authOutcome struct {
		info AuthInfo
		err  error
	}
	done := make(chan authOutcome, 1)
	go func() {
		info, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(time.Minute))
		done <- authOutcome{info: info, err: err}
	}()

	waitForUserLockReferences(t, userStore, userID, 2)
	select {
	case outcome := <-done:
		t.Fatalf("AuthenticateUser fallback bypassed active read lock: %#v, %v", outcome.info, outcome.err)
	default:
	}

	unlockRead()
	readReleased = true
	outcome := <-done
	if outcome.err != nil {
		t.Fatalf("AuthenticateUser fallback: %v", outcome.err)
	}
	if outcome.info.Profile.ID != userID || outcome.info.SessionID != "fallback-session" || outcome.info.Generation != 1 {
		t.Fatalf("AuthenticateUser fallback info = %#v", outcome.info)
	}
	assertReadOnlyAuthFastPath(t, userStore, userID, tokenHash, now.Add(2*time.Minute))
}

func TestAuthenticateUserFallbackAcquiresWriteLockOnStaleGeneration(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	userStore, userID, tokenHash, now := setupStaleGenerationAuthUser(t, "fallback-stale-lock")

	unlockRead := userStore.rlockUser(userID)
	readReleased := false
	defer func() {
		if !readReleased {
			unlockRead()
		}
	}()

	done := make(chan error, 1)
	go func() {
		_, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(time.Minute))
		done <- err
	}()

	waitForUserLockReferences(t, userStore, userID, 2)
	select {
	case err := <-done:
		t.Fatalf("AuthenticateUser stale-generation fallback bypassed active read lock: %v", err)
	default:
	}

	unlockRead()
	readReleased = true
	if err := <-done; !errors.Is(err, ErrAccountDeleted) {
		t.Fatalf("AuthenticateUser stale generation error = %v, want ErrAccountDeleted", err)
	}
	path, err := userStore.userPath(userID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stale user database stat error = %v, want os.ErrNotExist", err)
	}
}

func TestAuthenticateUserFallbackConcurrentWithReadersAndSync(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for iteration := range 4 {
		userStore, userID, tokenHash, now := setupVersionEightAuthUser(t, "fallback-concurrent-sync")
		runConcurrentFallbackWithSync(t, ctx, userStore, userID, tokenHash, now, iteration)
		assertReadOnlyAuthFastPath(t, userStore, userID, tokenHash, now.Add(2*time.Minute))
	}
}

func runConcurrentFallbackWithSync(t *testing.T, ctx context.Context, userStore *Store, userID string, tokenHash [sha256.Size]byte, now time.Time, iteration int) {
	t.Helper()
	start := make(chan struct{})
	errCh := make(chan error, 12)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			info, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(time.Minute))
			if err != nil {
				errCh <- err
				return
			}
			if info.Profile.ID != userID || info.Generation != 1 {
				errCh <- errors.New("unexpected auth info during concurrent fallback")
			}
		}()
	}
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			if err := userStore.ValidateAccountGeneration(ctx, userID, 1); err != nil {
				errCh <- err
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		_, err := userStore.SyncForGeneration(ctx, userID, 1, SyncRequest{DeviceID: "fallback-device"}, now.Add(time.Minute))
		if err != nil {
			errCh <- err
		}
	}()
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("iteration %d concurrent fallback error: %v", iteration, err)
	}
}

func TestAuthenticateUserFallbackConcurrentWithDelete(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	for iteration := range 4 {
		userStore, userID, tokenHash, now := setupVersionEightAuthUser(t, "fallback-concurrent-delete")
		runConcurrentFallbackWithDelete(t, ctx, userStore, userID, tokenHash, now, iteration)
		if _, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(2*time.Minute)); !errors.Is(err, ErrNotFound) {
			t.Fatalf("iteration %d post-delete AuthenticateUser error = %v, want ErrNotFound", iteration, err)
		}
	}
}

func runConcurrentFallbackWithDelete(t *testing.T, ctx context.Context, userStore *Store, userID string, tokenHash [sha256.Size]byte, now time.Time, iteration int) {
	t.Helper()
	start := make(chan struct{})
	errCh := make(chan error, 10)
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			_, err := userStore.AuthenticateUser(ctx, userID, tokenHash, "access", now.Add(time.Minute))
			if err != nil && !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrAccountDeleted) {
				errCh <- err
			}
		}()
	}
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			err := userStore.ValidateAccountGeneration(ctx, userID, 1)
			if err != nil && !errors.Is(err, ErrNotFound) && !errors.Is(err, ErrAccountDeleted) {
				errCh <- err
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		<-start
		if err := userStore.DeleteUserForGeneration(ctx, userID, 1); err != nil {
			errCh <- err
		}
	}()
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("iteration %d concurrent delete error: %v", iteration, err)
	}
}

func setupVersionEightAuthUser(t *testing.T, subject string) (*Store, string, [sha256.Size]byte, time.Time) {
	t.Helper()
	ctx := context.Background()
	userStore, err := New(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	userID := authn.UserID([]byte(strings.Repeat("s", 32)), "https://accounts.google.com", subject)
	initialDB, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	if err := initialDB.Close(); err != nil {
		t.Fatal(err)
	}
	path, err := userStore.userPath(userID)
	if err != nil {
		t.Fatal(err)
	}
	if err := removeUserFiles(path); err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)
	tokenHash := writeVersionEightAuthDatabase(t, ctx, path, userID, subject, now)
	return userStore, userID, tokenHash, now
}

func writeVersionEightAuthDatabase(t *testing.T, ctx context.Context, path, userID, subject string, now time.Time) [sha256.Size]byte {
	t.Helper()
	db, err := sql.Open("sqlite", "file:"+filepath.ToSlash(path)+userDatabasePragmaQuery)
	if err != nil {
		t.Fatal(err)
	}
	db.SetMaxOpenConns(1)
	conn, err := db.Conn(ctx)
	if err != nil {
		db.Close()
		t.Fatal(err)
	}
	if err := initializeVersionEightSchema(ctx, conn); err != nil {
		conn.Close()
		db.Close()
		t.Fatal(err)
	}
	if err := conn.Close(); err != nil {
		db.Close()
		t.Fatal(err)
	}
	tokenHash := seedAuthSession(t, ctx, db, userID, subject, now)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	return tokenHash
}

func initializeVersionEightSchema(ctx context.Context, conn *sql.Conn) error {
	statements := append([]string{}, initialSchemaStatements...)
	for _, migration := range incrementalMigrations {
		if migration.version <= 8 {
			statements = append(statements, migration.statements...)
		}
	}
	if err := executeMigrationStatements(ctx, conn, statements); err != nil {
		return err
	}
	if err := replaceImmutableDeleteTriggers(ctx, conn); err != nil {
		return err
	}
	_, err := conn.ExecContext(ctx, `PRAGMA user_version = 8`)
	return err
}

func seedAuthSession(t *testing.T, ctx context.Context, db *sql.DB, userID, subject string, now time.Time) [sha256.Size]byte {
	t.Helper()
	profile := Profile{
		ID: userID, Issuer: "https://accounts.google.com", Subject: subject,
		Email: "user@example.com", Name: "Fallback User", AvatarURL: "https://example.com/avatar.png",
	}
	if err := UpsertProfile(ctx, db, profile, now); err != nil {
		t.Fatal(err)
	}
	tokenHash := testTokenHash(t, userID)
	session := Session{
		ID: "fallback-session", Kind: "native", DeviceID: "fallback-device",
		Platform: "ios", CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	tokens := []TokenRecord{{Hash: tokenHash, Kind: "access", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}}
	if err := CreateSession(ctx, db, session, tokens); err != nil {
		t.Fatal(err)
	}
	return tokenHash
}

func setupStaleGenerationAuthUser(t *testing.T, subject string) (*Store, string, [sha256.Size]byte, time.Time) {
	t.Helper()
	ctx := context.Background()
	userStore, db, userID, now := openTestUser(t, subject)
	tokenHash := seedAuthSession(t, ctx, db, userID, subject, now)
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	path, err := userStore.userPath(userID)
	if err != nil {
		t.Fatal(err)
	}
	backup, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := userStore.DeleteUserForGeneration(ctx, userID, 1); err != nil {
		t.Fatal(err)
	}
	restoreDatabase(t, path, backup)
	return userStore, userID, tokenHash, now
}

func assertReadOnlyAuthFastPath(t *testing.T, userStore *Store, userID string, tokenHash [sha256.Size]byte, now time.Time) {
	t.Helper()
	info, ok, err := userStore.authenticateUserReadOnly(context.Background(), userID, tokenHash, "access", now)
	if err != nil || !ok {
		t.Fatalf("read-only auth fast path after migration = %#v, ok=%v, err=%v", info, ok, err)
	}
	if info.Profile.ID != userID || info.SessionID != "fallback-session" || info.Generation != 1 {
		t.Fatalf("read-only auth fast path info = %#v", info)
	}
}
