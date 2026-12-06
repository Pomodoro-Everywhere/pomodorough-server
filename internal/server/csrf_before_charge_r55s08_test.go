package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"pomodorough/internal/authn"
)

// forgedProofR55S08 removes or spoils one part of an otherwise valid CSRF
// proof on a same-origin cookie request. A page on a sibling subdomain gets
// the session and CSRF cookies sent with its requests but cannot read the
// CSRF cookie, so it cannot build the header.
type forgedProofR55S08 struct {
	name   string
	mutate func(*http.Request)
}

var forgedProofsR55S08 = []forgedProofR55S08{
	{"no CSRF header", func(r *http.Request) { r.Header.Del("X-CSRF-Token") }},
	{"wrong CSRF header", func(r *http.Request) { r.Header.Set("X-CSRF-Token", "guessed") }},
	{"no CSRF cookie", func(r *http.Request) {
		session, _ := r.Cookie(authn.WebSessionCookie)
		r.Header.Del("Cookie")
		r.AddCookie(session)
	}},
	{"no Origin", func(r *http.Request) { r.Header.Del("Origin") }},
}

// csrfRouteR55S08 is a cookie route that requires a CSRF proof. The account
// must be deleted first for routes that read a deletion receipt.
type csrfRouteR55S08 struct {
	name           string
	method         string
	path           string
	payload        func() any
	needsReceipt   bool
	acceptedStatus int
}

var csrfRoutesR55S08 = []csrfRouteR55S08{
	{"sync", http.MethodPost, "/api/v1/sync", func() any { return validSyncRequestJSON(time.Now().UTC()) }, false, http.StatusOK},
	{"deletion receipt lookup", http.MethodPost, "/api/v1/account/deletion-receipt", nil, true, http.StatusNoContent},
	{"deletion receipt replay", http.MethodDelete, "/api/v1/account", func() any { return map[string]string{"confirmation": "DELETE"} }, true, http.StatusNoContent},
}

// sendCSRFRouteR55S08 sends a same-origin cookie request with the fixture's
// valid CSRF proof, after forge (when set) has spoiled the proof.
func sendCSRFRouteR55S08(t *testing.T, fixture serverFixture, route csrfRouteR55S08, forge func(*http.Request)) *httptest.ResponseRecorder {
	t.Helper()
	var payload any
	if route.payload != nil {
		payload = route.payload()
	}
	request, response := newJSONRequest(t, route.method, fixture.application.cfg.PublicURL+route.path, payload)
	request.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: fixture.webToken})
	addValidCSRF(request, fixture)
	sameOriginR55S05.apply(request)
	if forge != nil {
		forge(request)
	}
	fixture.handler.ServeHTTP(response, request)
	return response
}

func deleteFixtureAccountR55S08(t *testing.T, fixture serverFixture) {
	t.Helper()
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("account deletion status = %d body=%s", response.Code, response.Body.String())
	}
}

// The S08 probe, inverted: more same-origin cookie requests with a spoiled
// CSRF proof than the account allowance holds are all refused as forbidden,
// none of them charges the account, and the account can still use the route
// with a valid proof afterwards, which charges it once.
func TestR55S08ForgedCSRFRequestsDoNotChargeTheAccount(t *testing.T) {
	t.Parallel()
	for _, route := range csrfRoutesR55S08 {
		for _, forged := range forgedProofsR55S08 {
			t.Run(route.name+" "+forged.name, func(t *testing.T) {
				t.Parallel()
				assertForgedCSRFLeavesAccountUnchargedR55S08(t, route, forged)
			})
		}
	}
}

func assertForgedCSRFLeavesAccountUnchargedR55S08(t *testing.T, route csrfRouteR55S08, forged forgedProofR55S08) {
	t.Helper()
	fixture := newServerFixture(t)
	if route.needsReceipt {
		deleteFixtureAccountR55S08(t, fixture)
	}
	useLongWindowAccountLimiterR55S04(t, fixture.application)
	// The receipt lookup is also IP-limited at 30 a minute; lift that bound so
	// only the account limiter is under test.
	fixture.application.authIPLimiter = newWindowRateLimiter(1<<20, r55S01TestWindow)
	for index := 0; index <= fixture.application.accountLimiter.limit; index++ {
		response := sendCSRFRouteR55S08(t, fixture, route, forged.mutate)
		if response.Code != http.StatusForbidden {
			t.Fatalf("forged request %d: status = %d body=%s, want 403", index+1, response.Code, response.Body.String())
		}
	}
	assertForbiddenR55S05(t, sendCSRFRouteR55S08(t, fixture, route, forged.mutate))
	if charges := accountChargesR55S05(fixture); charges != 0 {
		t.Fatalf("account charged %d times by forged CSRF requests, want 0", charges)
	}
	if response := sendCSRFRouteR55S08(t, fixture, route, nil); response.Code != route.acceptedStatus {
		t.Fatalf("valid request after the forged ones: status = %d body=%s, want %d", response.Code, response.Body.String(), route.acceptedStatus)
	}
	if charges := accountChargesR55S05(fixture); charges != 1 {
		t.Fatalf("account charges = %d after one valid request, want 1", charges)
	}
}

// A forged mutation also leaves read routes usable: after a full allowance of
// forged syncs, a signed-in PWA can still read its profile.
func TestR55S08ForgedMutationsLeaveReadRoutesUsable(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	useLongWindowAccountLimiterR55S04(t, fixture.application)
	for index := 0; index <= fixture.application.accountLimiter.limit; index++ {
		assertForbiddenR55S05(t, sendCSRFRouteR55S08(t, fixture, csrfRoutesR55S08[0], forgedProofsR55S08[0].mutate))
	}
	if response := sendR55S05(t, fixture, getMeR55S05, cookieWithoutCSRFR55S05, sameOriginR55S05); response.Code != http.StatusOK {
		t.Fatalf("same-origin GET after forged syncs: status = %d body=%s", response.Code, response.Body.String())
	}
}

// Valid same-origin cookie requests keep spending the allowance: with a limit
// of one, the first valid request on each route passes and the next one gets
// 429, not 403.
func TestR55S08ValidCSRFRequestsStillCharge(t *testing.T) {
	t.Parallel()
	for _, route := range csrfRoutesR55S08 {
		t.Run(route.name, func(t *testing.T) {
			t.Parallel()
			fixture := newServerFixture(t)
			if route.needsReceipt {
				deleteFixtureAccountR55S08(t, fixture)
			}
			fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
			if response := sendCSRFRouteR55S08(t, fixture, route, nil); response.Code != route.acceptedStatus {
				t.Fatalf("first valid request: status = %d body=%s, want %d", response.Code, response.Body.String(), route.acceptedStatus)
			}
			assertRateLimitedR55S01(t, sendCSRFRouteR55S08(t, fixture, route, nil), r55S01TestWindow)
		})
	}
}

// Bearer requests carry no ambient credential and need no CSRF proof, so a
// spoiled proof beside a bearer token changes nothing: the request is served
// and charged.
func TestR55S08BearerRequestsIgnoreCSRFAndStillCharge(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	send := func() *httptest.ResponseRecorder {
		request, response := newJSONRequest(t, http.MethodPost, fixture.application.cfg.PublicURL+"/api/v1/sync", validSyncRequestJSON(time.Now().UTC()))
		request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
		request.Header.Set("X-CSRF-Token", "guessed")
		request.Header.Set("Origin", "https://attacker.invalid")
		fixture.handler.ServeHTTP(response, request)
		return response
	}
	if response := send(); response.Code != http.StatusOK {
		t.Fatalf("bearer sync status = %d body=%s", response.Code, response.Body.String())
	}
	assertRateLimitedR55S01(t, send(), r55S01TestWindow)
}
