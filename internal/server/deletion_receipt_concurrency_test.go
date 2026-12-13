package server

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/store"
)

func TestR56S02HTTPConcurrentStaleReceiptEndpointsWithLiveRecreatedAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("initial web deletion status=%d", response.Code)
	}
	gen2Token := recreateFixtureWithAccessToken(t, fixture)

	errCh := make(chan error, 32)
	var wg sync.WaitGroup
	startStaleReceiptHTTPWorkers(&wg, errCh, fixture, 10)
	startLiveRecreatedHTTPWorkers(&wg, errCh, fixture, gen2Token, 10, 6)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}
	if err := fixture.userStore.ValidateAccountGeneration(context.Background(), fixture.userID, 2); err != nil {
		t.Fatalf("recreated gen2 account affected by concurrent stale receipt checks: %v", err)
	}
}

func recreateFixtureWithAccessToken(t *testing.T, fixture serverFixture) string {
	t.Helper()
	ctx := context.Background()
	db, err := fixture.userStore.OpenUser(ctx, fixture.userID)
	if err != nil {
		t.Fatalf("recreate account: %v", err)
	}
	defer func() {
		if err := db.Close(); err != nil {
			t.Errorf("close recreated account: %v", err)
		}
	}()
	now := time.Now().UTC()
	if err := store.UpsertProfile(ctx, db, store.Profile{
		ID: fixture.userID, Issuer: googleIssuer, Subject: "r56-s02-fresh", Email: "fresh@example.com", Name: "Fresh User",
	}, now); err != nil {
		t.Fatalf("upsert recreated profile: %v", err)
	}
	token, hash, err := authn.NewOpaqueToken(fixture.userID)
	if err != nil {
		t.Fatalf("new gen2 access token: %v", err)
	}
	session := store.Session{
		ID: "gen2-native", Kind: "native", DeviceID: "gen2-device", Platform: "ios",
		CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}
	tokens := []store.TokenRecord{{Hash: hash, Kind: "access", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}}
	if err := store.CreateSession(ctx, db, session, tokens); err != nil {
		t.Fatalf("create gen2 session: %v", err)
	}
	return token
}

func startStaleReceiptHTTPWorkers(wg *sync.WaitGroup, errCh chan<- error, fixture serverFixture, loops int) {
	run := func(name string, fn func() error) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for range loops {
				if err := fn(); err != nil {
					errCh <- fmt.Errorf("%s: %w", name, err)
					return
				}
			}
		}()
	}
	run("POST /api/v1/account/deletion-receipt", func() error {
		req := buildWebHTTPRequest(http.MethodPost, fixture.application.cfg.PublicURL+"/api/v1/account/deletion-receipt", fixture, nil)
		rec := httptest.NewRecorder()
		fixture.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent && rec.Code != http.StatusServiceUnavailable {
			return fmt.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		return nil
	})
	run("DELETE /api/v1/account", func() error {
		req := buildWebHTTPRequest(http.MethodDelete, fixture.application.cfg.PublicURL+"/api/v1/account", fixture, map[string]string{"confirmation": "DELETE"})
		rec := httptest.NewRecorder()
		fixture.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusNoContent {
			return fmt.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		return nil
	})
	run("GET /app", func() error {
		req := buildWebHTTPRequest(http.MethodGet, fixture.application.cfg.PublicURL+"/app", fixture, nil)
		rec := httptest.NewRecorder()
		fixture.handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			return fmt.Errorf("status=%d body=%s", rec.Code, rec.Body.String())
		}
		return nil
	})
}

func startLiveRecreatedHTTPWorkers(wg *sync.WaitGroup, errCh chan<- error, fixture serverFixture, gen2Token string, readLoops, syncLoops int) {
	wg.Add(1)
	go func() {
		defer wg.Done()
		for range readLoops {
			req := httptest.NewRequest(http.MethodGet, fixture.application.cfg.PublicURL+"/api/v1/me", nil)
			req.Header.Set("Authorization", "Bearer "+gen2Token)
			rec := httptest.NewRecorder()
			fixture.handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				errCh <- fmt.Errorf("GET /api/v1/me status=%d body=%s", rec.Code, rec.Body.String())
				return
			}
		}
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		base := time.Now().UTC().Truncate(time.Millisecond)
		for i := range syncLoops {
			op := validTaskOperationJSON(base.Add(time.Duration(i)*time.Second), fmt.Sprintf("Live task %d", i))
			op.ID = fmt.Sprintf("r56-s02-http-op-%04d", i)
			op.HLCCounter = int64Pointer(int64(i))
			payload := syncRequestJSON{
				DeviceID: "gen2-device", LastRevision: int64Pointer(int64(i)),
				Commands: []syncCommandJSON{}, TaskOperations: []syncTaskOperationJSON{op},
			}
			encoded, err := json.Marshal(payload)
			if err != nil {
				errCh <- fmt.Errorf("marshal sync: %w", err)
				return
			}
			req := httptest.NewRequest(http.MethodPost, fixture.application.cfg.PublicURL+"/api/v1/sync", bytes.NewReader(encoded))
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+gen2Token)
			rec := httptest.NewRecorder()
			fixture.handler.ServeHTTP(rec, req)
			if rec.Code != http.StatusOK {
				errCh <- fmt.Errorf("POST /api/v1/sync(%d) status=%d body=%s", i, rec.Code, rec.Body.String())
				return
			}
		}
	}()
}

func buildWebHTTPRequest(method, target string, fixture serverFixture, payload any) *http.Request {
	var body *bytes.Reader
	if payload == nil {
		body = bytes.NewReader(nil)
	} else {
		encoded, _ := json.Marshal(payload)
		body = bytes.NewReader(encoded)
	}
	req := httptest.NewRequest(method, target, body)
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Cookie", authn.WebSessionCookie+"="+fixture.webToken+"; "+authn.CSRFCookie+"="+fixture.csrfToken)
	req.Header.Set("Origin", fixture.application.cfg.PublicURL)
	req.Header.Set("X-CSRF-Token", fixture.csrfToken)
	return req
}
