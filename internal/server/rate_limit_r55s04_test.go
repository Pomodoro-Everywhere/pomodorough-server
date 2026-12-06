package server

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"pomodorough/internal/authn"
)

// useLongWindowAccountLimiterR55S04 checks the production account limit, then
// replaces the limiter with one that keeps that limit but uses r55S01TestWindow,
// so the counts do not depend on how fast a loaded machine sends the requests.
func useLongWindowAccountLimiterR55S04(t *testing.T, application *Server) {
	t.Helper()
	production := application.accountLimiter
	if production.limit != 240 || production.window != time.Minute {
		t.Fatalf("production account limit = %d per %v, want 240 per 1m0s", production.limit, production.window)
	}
	application.accountLimiter = newWindowRateLimiter(production.limit, r55S01TestWindow)
}

// credentialMethodsR55S04 are the two ways a deletion request presents its
// opaque token; every forged-token scenario runs in both.
var credentialMethodsR55S04 = []string{"bearer", "cookie"}

// presentCredentialR55S04 attaches token in the given form. A cookie request
// also carries the fixture's valid CSRF proof, so only the token is forged.
func presentCredentialR55S04(request *http.Request, fixture serverFixture, method, token string) {
	if method == "cookie" {
		request.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: token})
		addValidCSRF(request, fixture)
		return
	}
	request.Header.Set("Authorization", "Bearer "+token)
}

func deletionReceiptR55S04(fixture serverFixture, method, token, remoteAddr string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodPost, fixture.application.cfg.PublicURL+"/api/v1/account/deletion-receipt", nil)
	presentCredentialR55S04(request, fixture, method, token)
	request.RemoteAddr = remoteAddr
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)
	return response
}

func accountDeletionR55S04(t *testing.T, fixture serverFixture, method, token string) *httptest.ResponseRecorder {
	t.Helper()
	request, response := newJSONRequest(t, http.MethodDelete, fixture.application.cfg.PublicURL+"/api/v1/account", map[string]string{"confirmation": "DELETE"})
	presentCredentialR55S04(request, fixture, method, token)
	fixture.handler.ServeHTTP(response, request)
	return response
}

func forgedTokenR55S04(t *testing.T, userID string) string {
	t.Helper()
	forged, _, err := authn.NewOpaqueToken(userID)
	if err != nil {
		t.Fatal(err)
	}
	return forged
}

func getMeR55S04(fixture serverFixture) *httptest.ResponseRecorder {
	request := httptest.NewRequest(http.MethodGet, fixture.application.cfg.PublicURL+"/api/v1/me", nil)
	request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)
	return response
}

// assertForgedRequestsLeftAccountUnchargedR55S04 checks that the account
// limiter holds nothing after the forged requests, and that the named account
// can still use its own routes and is charged by that verified request.
func assertForgedRequestsLeftAccountUnchargedR55S04(t *testing.T, fixture serverFixture) {
	t.Helper()
	if entries := len(fixture.application.accountLimiter.entries); entries != 0 {
		t.Fatalf("account limiter holds %d identities after forged requests, want none", entries)
	}
	if response := getMeR55S04(fixture); response.Code != http.StatusOK {
		t.Fatalf("named account after forged requests: status = %d Retry-After=%q, want 200", response.Code, response.Header().Get("Retry-After"))
	}
	if _, charged := fixture.application.accountLimiter.entries[fixture.userID]; !charged {
		t.Fatal("the verified request to /api/v1/me did not charge the account limiter")
	}
	if entries := len(fixture.application.accountLimiter.entries); entries != 1 {
		t.Fatalf("account limiter holds %d identities, want only the verified account", entries)
	}
}

// A full account allowance of forged deletion-receipt requests, each from its
// own address so that the IP limiter does not stop them first, must neither
// change their answer nor lock the named account out of its own routes.
func TestR55S04ForgedDeletionReceiptTokensDoNotChargeTheNamedAccount(t *testing.T) {
	t.Parallel()
	for _, method := range credentialMethodsR55S04 {
		t.Run(method, func(t *testing.T) {
			fixture := newServerFixture(t)
			useLongWindowAccountLimiterR55S04(t, fixture.application)
			for index := 0; index < fixture.application.accountLimiter.limit; index++ {
				remoteAddr := fmt.Sprintf("198.18.%d.%d:4000", index/250, index%250+1)
				response := deletionReceiptR55S04(fixture, method, forgedTokenR55S04(t, fixture.userID), remoteAddr)
				if response.Code != http.StatusNotFound {
					t.Fatalf("forged request %d status = %d body=%s, want 404", index+1, response.Code, response.Body.String())
				}
			}
			assertForgedRequestsLeftAccountUnchargedR55S04(t, fixture)
		})
	}
}

// The receipt replay of DELETE /api/v1/account also charges only a proven
// token. A forged token that names the account finds no receipt, falls through
// to live deletion, fails authentication there, and leaves the account's
// allowance untouched.
func TestR55S04ForgedAccountDeletionTokensDoNotChargeTheNamedAccount(t *testing.T) {
	t.Parallel()
	for _, method := range credentialMethodsR55S04 {
		t.Run(method, func(t *testing.T) {
			fixture := newServerFixture(t)
			useLongWindowAccountLimiterR55S04(t, fixture.application)
			for index := 0; index < fixture.application.accountLimiter.limit; index++ {
				response := accountDeletionR55S04(t, fixture, method, forgedTokenR55S04(t, fixture.userID))
				if response.Code != http.StatusUnauthorized {
					t.Fatalf("forged deletion %d status = %d body=%s, want 401", index+1, response.Code, response.Body.String())
				}
			}
			assertForgedRequestsLeftAccountUnchargedR55S04(t, fixture)
		})
	}
}

// A lookup that finds a committed receipt has proved its token, so it still
// charges the account bucket of the user ID it names: the same bucket that the
// receipt replay of DELETE /api/v1/account charges.
func TestR55S04VerifiedDeletionReceiptLookupChargesTheAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("account deletion status = %d", response.Code)
	}
	fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	if response := lookupDeletionReceipt(t, fixture, nil); response.Code != http.StatusNoContent {
		t.Fatalf("first verified lookup status = %d body=%s, want 204", response.Code, response.Body.String())
	}
	request, response = webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	assertRateLimitedR55S01(t, response, r55S01TestWindow)
	assertRateLimitedR55S01(t, lookupDeletionReceipt(t, fixture, nil), r55S01TestWindow)
}

// All six IP-limited routes share one bucket: with a limit of one, the first
// request from a /64 passes and every later request to any of these routes
// from the same /64 is refused.
func TestR55S04SignInAndDeletionReceiptRoutesShareOneIPBucket(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.authIPLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	routes := []struct{ method, path string }{
		{http.MethodPost, "/api/v1/auth/refresh"},
		{http.MethodGet, "/auth/google/start"},
		{http.MethodGet, "/auth/google/callback"},
		{http.MethodPost, "/api/v1/account/deletion-receipt"},
		{http.MethodPost, "/api/v1/auth/google/challenge"},
		{http.MethodPost, "/api/v1/auth/google/exchange"},
	}
	for index, route := range routes {
		response := sendR55S01(fixture.handler, route.method, route.path, fmt.Sprintf("[2001:db8:1:2::%x]:4000", index+1))
		if index == 0 {
			if response.Code == http.StatusTooManyRequests {
				t.Fatalf("first request %s %s was limited", route.method, route.path)
			}
			continue
		}
		if response.Code != http.StatusTooManyRequests {
			t.Fatalf("%s %s after the shared bucket was spent: status = %d, want 429", route.method, route.path, response.Code)
		}
		assertRateLimitedR55S01(t, response, r55S01TestWindow)
	}
}

// A bearer lookup that finds the receipt of a native deletion has proved its
// token as well, so it charges the account bucket that the bearer receipt
// replay of DELETE /api/v1/account also charges.
func TestR55S04VerifiedBearerDeletionReceiptLookupChargesTheAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	deleteWithBearer(t, fixture, fixture.accessToken, http.StatusNoContent)
	fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	if response := deletionReceiptR55S04(fixture, "bearer", fixture.accessToken, "192.0.2.10:4000"); response.Code != http.StatusNoContent {
		t.Fatalf("first verified bearer lookup status = %d body=%s, want 204", response.Code, response.Body.String())
	}
	assertRateLimitedR55S01(t, deletionReceiptR55S04(fixture, "bearer", fixture.accessToken, "192.0.2.10:4000"), r55S01TestWindow)
	assertRateLimitedR55S01(t, accountDeletionR55S04(t, fixture, "bearer", fixture.accessToken), r55S01TestWindow)
}

// The lookup charges the account as soon as the receipt proves the token and
// the cookie's CSRF proof passes, before the incarnation and purge-readiness
// checks. A proven request that fails one of those checks therefore still
// spends the allowance, and the next one gets 429 instead of that check's own
// answer. A failed CSRF proof is refused before the charge (R55-S08).
func TestR55S04DeletionReceiptLookupChargesBeforeLaterChecks(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	dataDir := deletionFixtureDataDir(t, fixture)
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("account deletion status = %d", response.Code)
	}
	pendingPurge := filepath.Join(dataDir, "users", fixture.userID+".sqlite-wal")
	for _, check := range []struct {
		name         string
		status       int
		mutate       func(*http.Request)
		pendingPurge bool
	}{
		{"incarnation", http.StatusConflict, func(r *http.Request) { r.Header.Set(accountIncarnationHeader, "wrong") }, false},
		{"purge readiness", http.StatusServiceUnavailable, nil, true},
	} {
		t.Run(check.name, func(t *testing.T) {
			fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
			if check.pendingPurge {
				leavePurgePendingR55S04(t, pendingPurge)
			}
			if got := lookupDeletionReceipt(t, fixture, check.mutate); got.Code != check.status {
				t.Fatalf("first lookup status = %d body=%s, want %d", got.Code, got.Body.String(), check.status)
			}
			assertRateLimitedR55S01(t, lookupDeletionReceipt(t, fixture, check.mutate), r55S01TestWindow)
		})
	}
}

// leavePurgePendingR55S04 leaves a write-ahead log beside the deleted account's
// database, which store.Ready reports as an unfinished purge, until the test ends.
func leavePurgePendingR55S04(t *testing.T, path string) {
	t.Helper()
	if err := os.WriteFile(path, []byte("retained purge evidence"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := os.Remove(path); err != nil {
			t.Errorf("remove pending purge marker: %v", err)
		}
	})
}
