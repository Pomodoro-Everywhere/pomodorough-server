package store

import (
	"context"
	"database/sql"
	"fmt"
	"testing"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

func seedBenchAccount(b *testing.B, timerCount, taskCount int) (*Store, *sql.DB, string, [32]byte, time.Time) {
	b.Helper()
	ctx := context.Background()
	dataDir := b.TempDir()
	userStore, err := New(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	userID := authn.UserID([]byte("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"), "https://accounts.google.com", "bench-user")
	db, err := userStore.OpenUser(ctx, userID)
	if err != nil {
		b.Fatal(err)
	}
	b.Cleanup(func() { _ = db.Close() })
	now := time.Date(2026, 7, 15, 10, 0, 0, 0, time.UTC)
	if err := UpsertProfile(ctx, db, Profile{
		ID: userID, Issuer: "https://accounts.google.com", Subject: "bench-user",
		Email: "bench@example.com", Name: "Bench User",
	}, now); err != nil {
		b.Fatal(err)
	}
	_, hash, err := authn.NewOpaqueToken(userID)
	if err != nil {
		b.Fatal(err)
	}
	if err := CreateSession(ctx, db, Session{
		ID: "bench-session", Kind: "native", DeviceID: "device-bench", Platform: "ios",
		CreatedAt: now, ExpiresAt: now.Add(24 * time.Hour),
	}, []TokenRecord{{Hash: hash, Kind: "access", CreatedAt: now, ExpiresAt: now.Add(24 * time.Hour)}}); err != nil {
		b.Fatal(err)
	}
	if timerCount > 0 || taskCount > 0 {
		seedBenchOperations(b, userStore, db, userID, now, timerCount, taskCount)
	}
	return userStore, db, userID, hash, now
}

func seedBenchOperations(b *testing.B, userStore *Store, db *sql.DB, userID string, now time.Time, timerCount, taskCount int) {
	b.Helper()
	ctx := context.Background()
	commands := make([]timer.Command, 0, timerCount)
	for i := range timerCount {
		at := now.Add(time.Duration(i) * time.Minute)
		commands = append(commands, timer.Command{
			ID: fmt.Sprintf("bench-cmd-%06d", i), DeviceID: "device-bench",
			DeviceSequence: int64(i + 1), TimerID: fmt.Sprintf("bench-timer-%06d", i),
			Type: "start", Phase: "focus", PlannedDurationMs: 25 * 60_000,
			OccurredAt: at, HLCWallMs: at.UnixMilli(),
		})
	}
	taskOps := make([]task.Operation, 0, taskCount)
	for i := range taskCount {
		title := fmt.Sprintf("Bench Task %03d", i)
		at := now.Add(time.Duration(i) * time.Second)
		taskOps = append(taskOps, task.Operation{
			ID: fmt.Sprintf("bench-task-op-%06d", i), DeviceID: "device-bench",
			TaskID: task.ID(title), Type: "upsert", Title: title,
			OccurredAt: at, HLCWallMs: at.UnixMilli(),
		})
	}
	if _, err := userStore.Sync(ctx, db, userID, SyncRequest{
		DeviceID: "device-bench", Commands: commands, TaskOperations: taskOps,
	}, now.Add(time.Duration(timerCount+1)*time.Minute)); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkOpenExistingUser(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, _, _ := seedBenchAccount(b, 20, 10)
	b.ResetTimer()
	for range b.N {
		db, err := userStore.OpenExistingUser(ctx, userID)
		if err != nil {
			b.Fatal(err)
		}
		if err := db.Close(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkOpenAndAuthenticate(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, hash, now := seedBenchAccount(b, 20, 10)
	b.ResetTimer()
	for range b.N {
		db, err := userStore.OpenExistingUser(ctx, userID)
		if err != nil {
			b.Fatal(err)
		}
		if _, err := Authenticate(ctx, db, hash, "access", now.Add(time.Minute)); err != nil {
			_ = db.Close()
			b.Fatal(err)
		}
		if err := db.Close(); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSyncNoOpMedium(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, _, now := seedBenchAccount(b, 100, 20)
	at := now.Add(200 * time.Minute)
	b.ResetTimer()
	for range b.N {
		if _, err := userStore.SyncForGeneration(ctx, userID, 1, SyncRequest{
			DeviceID: "device-bench",
		}, at); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkSyncSingleCommandMedium(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, _, now := seedBenchAccount(b, 100, 20)
	seq := int64(101)
	b.ResetTimer()
	for i := range b.N {
		at := now.Add(time.Duration(200+i) * time.Minute)
		cmd := timer.Command{
			ID: fmt.Sprintf("bench-live-%06d", i), DeviceID: "device-bench",
			DeviceSequence: seq + int64(i), TimerID: fmt.Sprintf("bench-live-t-%06d", i),
			Type: "start", Phase: "focus", PlannedDurationMs: 25 * 60_000,
			OccurredAt: at, HLCWallMs: at.UnixMilli(),
		}
		if _, err := userStore.SyncForGeneration(ctx, userID, 1, SyncRequest{
			DeviceID: "device-bench", Commands: []timer.Command{cmd},
		}, at.Add(time.Second)); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkBootstrapMedium(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, _, now := seedBenchAccount(b, 100, 20)
	at := now.Add(200 * time.Minute)
	b.ResetTimer()
	for range b.N {
		if _, err := userStore.BootstrapForGeneration(ctx, userID, 1, at); err != nil {
			b.Fatal(err)
		}
	}
}

func BenchmarkHistoryMedium(b *testing.B) {
	ctx := context.Background()
	userStore, _, userID, _, now := seedBenchAccount(b, 100, 20)
	at := now.Add(200 * time.Minute)
	b.ResetTimer()
	for range b.N {
		if _, _, _, err := userStore.HistoryForGeneration(ctx, userID, 1, at); err != nil {
			b.Fatal(err)
		}
	}
}
