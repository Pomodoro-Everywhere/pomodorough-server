package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/config"
	"pomodorough/internal/store"
	"pomodorough/internal/task"
	"pomodorough/internal/timer"
)

func newBenchServerFixture(b *testing.B, timerCount, taskCount int) serverFixture {
	b.Helper()
	secret := []byte(strings.Repeat("s", 32))
	dataDir := b.TempDir()
	userStore, err := store.New(dataDir)
	if err != nil {
		b.Fatal(err)
	}
	now := time.Now().UTC()
	historyStart := now.Add(-time.Duration(timerCount+10) * time.Minute)
	userID := authn.UserID(secret, googleIssuer, "bench-subject")
	db, err := userStore.OpenUser(context.Background(), userID)
	if err != nil {
		b.Fatal(err)
	}
	seed, err := seedServerFixtureAccount(db, userID, now)
	if err != nil {
		_ = db.Close()
		b.Fatal(err)
	}
	if err := db.Close(); err != nil {
		b.Fatal(err)
	}
	if timerCount > 0 || taskCount > 0 {
		seedBenchServerHistory(b, userStore, userID, seed.deviceID, historyStart, timerCount, taskCount)
	}
	webRoot := b.TempDir()
	for name, body := range map[string]string{
		"index.html": "<!doctype html><title>Pomodorough landing</title>",
		"app.html":   "<!doctype html><title>Pomodorough application</title>",
		"app.js":     strings.Repeat("// pomodorough app script\n", 400),
	} {
		if err := os.WriteFile(filepath.Join(webRoot, name), []byte(body), 0o600); err != nil {
			b.Fatal(err)
		}
	}
	cfg := config.Config{
		PublicURL: "https://pomodorough.egigoka.me", WebRoot: webRoot,
		AppSecret: secret, GoogleNativeClientIDSet: map[string]struct{}{},
	}
	application, err := New(cfg, userStore, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err != nil {
		b.Fatal(err)
	}
	application.accountLimiter = newWindowRateLimiter(1_000_000, time.Minute)
	return serverFixture{
		application: application, handler: application.Handler(), userStore: userStore,
		userID: seed.userID, webToken: seed.webToken, accessToken: seed.accessToken,
		refreshToken: seed.refreshToken, csrfToken: seed.csrfToken, deviceID: seed.deviceID,
	}
}

func seedBenchServerHistory(b *testing.B, userStore *store.Store, userID, deviceID string, now time.Time, timerCount, taskCount int) {
	b.Helper()
	commands := make([]timer.Command, 0, timerCount)
	for i := range timerCount {
		at := now.Add(time.Duration(i) * time.Minute)
		commands = append(commands, timer.Command{
			ID: fmt.Sprintf("bench-srv-cmd-%06d", i), DeviceID: deviceID,
			DeviceSequence: int64(i + 1), TimerID: fmt.Sprintf("bench-srv-timer-%06d", i),
			Type: "start", Phase: "focus", PlannedDurationMs: 25 * 60_000,
			OccurredAt: at, HLCWallMs: at.UnixMilli(),
		})
	}
	taskOps := make([]task.Operation, 0, taskCount)
	for i := range taskCount {
		title := fmt.Sprintf("Server Bench Task %03d", i)
		at := now.Add(time.Duration(i) * time.Second)
		taskOps = append(taskOps, task.Operation{
			ID: fmt.Sprintf("bench-srv-task-%06d", i), DeviceID: deviceID,
			TaskID: task.ID(title), Type: "upsert", Title: title,
			OccurredAt: at, HLCWallMs: at.UnixMilli(),
		})
	}
	if _, err := userStore.SyncForGeneration(context.Background(), userID, 1, store.SyncRequest{
		DeviceID: deviceID, Commands: commands, TaskOperations: taskOps,
	}, now.Add(time.Duration(timerCount+1)*time.Minute)); err != nil {
		b.Fatal(err)
	}
}

func BenchmarkHTTPMe(b *testing.B) {
	fixture := newBenchServerFixture(b, 20, 10)
	b.ResetTimer()
	for range b.N {
		req := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/api/v1/me", nil)
		req.Header.Set("Authorization", "Bearer "+fixture.accessToken)
		res := httptest.NewRecorder()
		fixture.handler.ServeHTTP(res, req)
		if res.Code != http.StatusOK {
			b.Fatalf("status = %d body = %s", res.Code, res.Body.String())
		}
	}
}

func BenchmarkHTTPAuthenticatedStatic(b *testing.B) {
	fixture := newBenchServerFixture(b, 20, 10)
	b.ResetTimer()
	for range b.N {
		req := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/app.js", nil)
		addWebAuthentication(req, fixture)
		res := httptest.NewRecorder()
		fixture.handler.ServeHTTP(res, req)
		if res.Code != http.StatusOK {
			b.Fatalf("status = %d", res.Code)
		}
	}
}

func BenchmarkHTTPBootstrapMedium(b *testing.B) {
	fixture := newBenchServerFixture(b, 50, 15)
	b.ResetTimer()
	for range b.N {
		req := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/api/v1/bootstrap", nil)
		req.Header.Set("Authorization", "Bearer "+fixture.accessToken)
		res := httptest.NewRecorder()
		fixture.handler.ServeHTTP(res, req)
		if res.Code != http.StatusOK {
			b.Fatalf("status = %d body = %s", res.Code, res.Body.String())
		}
	}
}

func BenchmarkHTTPSyncNoOpMedium(b *testing.B) {
	fixture := newBenchServerFixture(b, 50, 15)
	body, err := json.Marshal(syncRequestJSON{
		DeviceID: fixture.deviceID, LastRevision: int64Pointer(1), Commands: []syncCommandJSON{},
	})
	if err != nil {
		b.Fatal(err)
	}
	b.ResetTimer()
	for range b.N {
		req := httptest.NewRequest(http.MethodPost, "https://pomodorough.egigoka.me/api/v1/sync", bytes.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Authorization", "Bearer "+fixture.accessToken)
		res := httptest.NewRecorder()
		fixture.handler.ServeHTTP(res, req)
		if res.Code != http.StatusOK {
			b.Fatalf("status = %d body = %s", res.Code, res.Body.String())
		}
	}
}

func BenchmarkHTTPStreamInitialRevisionMedium(b *testing.B) {
	fixture := newBenchServerFixture(b, 50, 15)
	identity := principal{UserID: fixture.userID, Generation: 1}
	b.ResetTimer()
	for range b.N {
		req := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/api/v1/stream", nil)
		if _, err := fixture.application.currentStreamRevision(req, identity); err != nil {
			b.Fatal(err)
		}
	}
}
