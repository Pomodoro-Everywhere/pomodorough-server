package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

type migratedUserDBSeed struct {
	data      []byte
	lifecycle []byte
}

var cachedMigratedUserDB struct {
	once sync.Once
	seed migratedUserDBSeed
	err  error
}

func migratedUserDBTemplate(t *testing.T) migratedUserDBSeed {
	t.Helper()
	cachedMigratedUserDB.once.Do(func() {
		seedDir, err := os.MkdirTemp("", "pomodorough-store-seed-*")
		if err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		defer os.RemoveAll(seedDir)
		defer os.RemoveAll(seedDir + "-deletion-ledger")
		userStore, err := New(seedDir)
		if err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		seedUserID := authn.UserID([]byte(strings.Repeat("s", 32)), "https://accounts.google.com", "seed-template")
		db, err := userStore.OpenUser(context.Background(), seedUserID)
		if err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		if err := db.Close(); err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		cachedMigratedUserDB.seed.data, err = os.ReadFile(filepath.Join(seedDir, "users", seedUserID+".sqlite"))
		if err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		lifecyclePath, err := userStore.accountLifecyclePath(seedUserID)
		if err != nil {
			cachedMigratedUserDB.err = err
			return
		}
		cachedMigratedUserDB.seed.lifecycle, cachedMigratedUserDB.err = os.ReadFile(lifecyclePath)
	})
	if cachedMigratedUserDB.err != nil {
		t.Fatal(cachedMigratedUserDB.err)
	}
	return cachedMigratedUserDB.seed
}

func openTestUser(t *testing.T, subject string) (*Store, *sql.DB, string, time.Time) {
	t.Helper()
	ctx := context.Background()
	dataDir := t.TempDir()
	userStore, err := New(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	userID := authn.UserID([]byte(strings.Repeat("s", 32)), "https://accounts.google.com", subject)
	seed := migratedUserDBTemplate(t)
	if err := os.WriteFile(filepath.Join(dataDir, "users", userID+".sqlite"), seed.data, 0o600); err != nil {
		t.Fatal(err)
	}
	lifecyclePath := filepath.Join(dataDir+"-deletion-ledger", fmt.Sprintf("account-%x.json", sha256.Sum256([]byte(userID))))
	if err := os.WriteFile(lifecyclePath, seed.lifecycle, 0o600); err != nil {
		t.Fatal(err)
	}
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)
	if err := UpsertProfile(ctx, db, Profile{
		ID: userID, Issuer: "https://accounts.google.com", Subject: subject, Email: "user@example.com", Name: "Test User", AvatarURL: "https://example.com/avatar.png",
	}, now); err != nil {
		db.Close()
		t.Fatal(err)
	}
	return userStore, db, userID, now
}

func testTokenHash(t *testing.T, userID string) [sha256.Size]byte {
	t.Helper()
	_, hash, err := authn.NewOpaqueToken(userID)
	if err != nil {
		t.Fatal(err)
	}
	return hash
}

func testTimerCommand(id, deviceID, timerID, commandType string, sequence int64, at time.Time) timer.Command {
	observed := int64(0)
	if commandType == "pause" || commandType == "cancel" || commandType == "finish" {
		observed = 1_000
	}
	return timer.Command{
		ID: id, DeviceID: deviceID, DeviceSequence: sequence, TimerID: timerID, Type: commandType,
		Phase: "focus", PlannedDurationMs: 25 * 60_000, OccurredAt: at, HLCWallMs: at.UnixMilli(), ObservedElapsedMs: observed,
	}
}

// canonicalTaskID derives the task identity core v0.54.0 requires for an
// upsert title, mirroring the production parse path.
func canonicalTaskID(t *testing.T, title string) string {
	t.Helper()
	identity, err := task.SharedIdentity(context.Background(), title)
	if err != nil {
		t.Fatal(err)
	}
	return identity.ID
}
