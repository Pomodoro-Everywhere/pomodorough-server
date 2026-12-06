package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"pomodorough/internal/authn"
)

const siblingOriginR55S05 = "https://sibling.egigoka.me"

// fetchContextR55S05 is what a browser tells the server about where a request
// came from. An empty field means the header is absent.
type fetchContextR55S05 struct {
	site   string
	origin string
}

var (
	sameOriginR55S05      = fetchContextR55S05{site: "same-origin"}
	siblingPageR55S05     = fetchContextR55S05{site: "same-site", origin: siblingOriginR55S05}
	crossSitePageR55S05   = fetchContextR55S05{site: "cross-site", origin: "https://attacker.invalid"}
	noFetchMetadataR55S05 = fetchContextR55S05{}
)

func (c fetchContextR55S05) name() string {
	if c.site == "" {
		return "no Sec-Fetch-Site"
	}
	return c.site
}

func (c fetchContextR55S05) apply(request *http.Request) {
	if c.site != "" {
		request.Header.Set("Sec-Fetch-Site", c.site)
	}
	if c.origin != "" {
		request.Header.Set("Origin", c.origin)
	}
}

// accountRouteR55S05 sends one request to an account-limited route with the
// web session cookie, or with the native bearer token when bearer is set. A
// cookie mutation carries the fixture's CSRF proof only when withCSRF is set;
// a page on another site cannot read the CSRF cookie, so its requests have none.
// A served GET /api/v1/me issues a new CSRF token, so each scenario sends its
// fixture-token mutation before its first served read.
type accountRouteR55S05 struct {
	method string
	path   string
}

var (
	getMeR55S05    = accountRouteR55S05{http.MethodGet, "/api/v1/me"}
	postSyncR55S05 = accountRouteR55S05{http.MethodPost, "/api/v1/sync"}
)

type credentialR55S05 int

const (
	cookieWithoutCSRFR55S05 credentialR55S05 = iota
	cookieWithCSRFR55S05
	bearerR55S05
)

func sendR55S05(t *testing.T, fixture serverFixture, route accountRouteR55S05, credential credentialR55S05, context fetchContextR55S05) *httptest.ResponseRecorder {
	t.Helper()
	var payload any
	if route.method == http.MethodPost {
		payload = validSyncRequestJSON(time.Now().UTC())
	}
	request, response := newJSONRequest(t, route.method, fixture.application.cfg.PublicURL+route.path, payload)
	switch credential {
	case bearerR55S05:
		request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	case cookieWithCSRFR55S05:
		request.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: fixture.webToken})
		addValidCSRF(request, fixture)
	default:
		request.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: fixture.webToken})
	}
	context.apply(request)
	fixture.handler.ServeHTTP(response, request)
	return response
}

func accountChargesR55S05(fixture serverFixture) int {
	fixture.application.accountLimiter.mu.Lock()
	defer fixture.application.accountLimiter.mu.Unlock()
	return fixture.application.accountLimiter.entries[fixture.userID].count
}

func assertForbiddenR55S05(t *testing.T, response *httptest.ResponseRecorder) {
	t.Helper()
	if response.Code != http.StatusForbidden {
		t.Fatalf("status = %d body=%s, want 403", response.Code, response.Body.String())
	}
	if body := strings.TrimSpace(response.Body.String()); body != `{"error":"forbidden"}` {
		t.Fatalf("refusal body = %s", body)
	}
}

// The R55-S04 test reviewer's probe, inverted: a page on a sibling subdomain
// (same-site) or on another site sends the account's cookie more times than
// the account allowance holds. Every request is refused as forbidden, none of
// them charges the account, and the signed-in PWA can still use both a read
// route and a mutation route afterwards.
func TestR55S05ForeignSiteCookieRequestsDoNotChargeTheAccount(t *testing.T) {
	t.Parallel()
	for _, page := range []fetchContextR55S05{siblingPageR55S05, crossSitePageR55S05} {
		for _, route := range []accountRouteR55S05{getMeR55S05, postSyncR55S05} {
			t.Run(page.name()+" "+route.method, func(t *testing.T) {
				t.Parallel()
				fixture := newServerFixture(t)
				useLongWindowAccountLimiterR55S04(t, fixture.application)
				for index := 0; index < fixture.application.accountLimiter.limit; index++ {
					response := sendR55S05(t, fixture, route, cookieWithoutCSRFR55S05, page)
					if response.Code != http.StatusForbidden {
						t.Fatalf("request %d: status = %d body=%s, want 403", index+1, response.Code, response.Body.String())
					}
				}
				assertForbiddenR55S05(t, sendR55S05(t, fixture, route, cookieWithoutCSRFR55S05, page))
				if charges := accountChargesR55S05(fixture); charges != 0 {
					t.Fatalf("account charged %d times by foreign-site requests, want 0", charges)
				}
				if response := sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, sameOriginR55S05); response.Code != http.StatusOK {
					t.Fatalf("same-origin sync after the foreign requests: status = %d body=%s", response.Code, response.Body.String())
				}
				if response := sendR55S05(t, fixture, getMeR55S05, cookieWithoutCSRFR55S05, sameOriginR55S05); response.Code != http.StatusOK {
					t.Fatalf("same-origin GET after the foreign requests: status = %d body=%s", response.Code, response.Body.String())
				}
				if charges := accountChargesR55S05(fixture); charges != 2 {
					t.Fatalf("account charges = %d after two same-origin requests, want 2", charges)
				}
			})
		}
	}
}

// A cookie request that presents this origin and a valid CSRF proof is still
// refused when Sec-Fetch-Site names another site, or a value this server does
// not know: the Fetch Metadata header decides, ahead of the CSRF check that
// runs later, so the refusal comes before the charge on read routes too.
func TestR55S05SecFetchSiteAloneRefusesTheCookieRequest(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	for _, site := range []string{"same-site", "cross-site", "same-origin-in-future"} {
		forged := fetchContextR55S05{site: site, origin: fixture.application.cfg.PublicURL}
		for _, route := range []accountRouteR55S05{postSyncR55S05, getMeR55S05} {
			assertForbiddenR55S05(t, sendR55S05(t, fixture, route, cookieWithCSRFR55S05, forged))
		}
	}
	if charges := accountChargesR55S05(fixture); charges != 0 {
		t.Fatalf("account charged %d times, want 0", charges)
	}
}

// Same-origin cookie requests keep their answers and charges: the allowance
// is spent across the read and the mutation route, and the next request on
// either gets the usual 429.
func TestR55S05SameOriginCookieRequestsStillCharge(t *testing.T) {
	t.Parallel()
	for _, context := range []fetchContextR55S05{sameOriginR55S05, {site: "none"}} {
		t.Run(context.name(), func(t *testing.T) {
			t.Parallel()
			fixture := newServerFixture(t)
			fixture.application.accountLimiter = newWindowRateLimiter(2, r55S01TestWindow)
			if response := sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, context); response.Code != http.StatusOK {
				t.Fatalf("sync status = %d body=%s", response.Code, response.Body.String())
			}
			// The GET carries the CSRF cookie, as the PWA does, so it keeps the
			// fixture's token and the last sync still has a valid proof: since
			// R55-S08 a stale proof would be refused before the charge.
			if response := sendR55S05(t, fixture, getMeR55S05, cookieWithCSRFR55S05, context); response.Code != http.StatusOK {
				t.Fatalf("GET status = %d body=%s", response.Code, response.Body.String())
			}
			assertRateLimitedR55S01(t, sendR55S05(t, fixture, getMeR55S05, cookieWithoutCSRFR55S05, context), r55S01TestWindow)
			assertRateLimitedR55S01(t, sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, context), r55S01TestWindow)
		})
	}
}

// Bearer requests carry no ambient credential, so where they claim to come
// from does not matter: native clients keep their answers and charges.
func TestR55S05BearerRequestsIgnoreFetchMetadata(t *testing.T) {
	t.Parallel()
	for _, context := range []fetchContextR55S05{siblingPageR55S05, crossSitePageR55S05, noFetchMetadataR55S05} {
		t.Run(context.name(), func(t *testing.T) {
			t.Parallel()
			fixture := newServerFixture(t)
			fixture.application.accountLimiter = newWindowRateLimiter(2, r55S01TestWindow)
			for _, route := range []accountRouteR55S05{getMeR55S05, postSyncR55S05} {
				if response := sendR55S05(t, fixture, route, bearerR55S05, context); response.Code != http.StatusOK {
					t.Fatalf("bearer %s status = %d body=%s", route.method, response.Code, response.Body.String())
				}
			}
			assertRateLimitedR55S01(t, sendR55S05(t, fixture, getMeR55S05, bearerR55S05, context), r55S01TestWindow)
		})
	}
}

// Browsers without Fetch Metadata send no Sec-Fetch-Site. Such a request is
// served and charged as before when it names no origin or this origin; a
// different Origin shows it came from another page, so it is refused uncharged.
func TestR55S05RequestsWithoutFetchMetadataFallBackToOrigin(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	if response := sendR55S05(t, fixture, postSyncR55S05, cookieWithCSRFR55S05, noFetchMetadataR55S05); response.Code != http.StatusOK {
		t.Fatalf("sync without Fetch Metadata: status = %d body=%s", response.Code, response.Body.String())
	}
	if response := sendR55S05(t, fixture, getMeR55S05, cookieWithoutCSRFR55S05, noFetchMetadataR55S05); response.Code != http.StatusOK {
		t.Fatalf("GET without Fetch Metadata: status = %d body=%s", response.Code, response.Body.String())
	}
	if charges := accountChargesR55S05(fixture); charges != 2 {
		t.Fatalf("account charges = %d, want 2", charges)
	}
	for _, origin := range []string{siblingOriginR55S05, "null"} {
		for _, route := range []accountRouteR55S05{getMeR55S05, postSyncR55S05} {
			assertForbiddenR55S05(t, sendR55S05(t, fixture, route, cookieWithoutCSRFR55S05, fetchContextR55S05{origin: origin}))
		}
	}
	if charges := accountChargesR55S05(fixture); charges != 2 {
		t.Fatalf("account charges = %d after refused requests, want 2", charges)
	}
}

// The verified deletion-receipt lookup charges the account too, so a cookie
// lookup from a sibling page is refused before that charge.
func TestR55S05ForeignSiteDeletionReceiptLookupDoesNotCharge(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("account deletion status = %d", response.Code)
	}
	fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	for range 2 {
		assertForbiddenR55S05(t, lookupDeletionReceipt(t, fixture, siblingPageR55S05.apply))
	}
	if response := lookupDeletionReceipt(t, fixture, sameOriginR55S05.apply); response.Code != http.StatusNoContent {
		t.Fatalf("same-origin lookup after the sibling requests: status = %d body=%s, want 204", response.Code, response.Body.String())
	}
	assertRateLimitedR55S01(t, lookupDeletionReceipt(t, fixture, sameOriginR55S05.apply), r55S01TestWindow)
}

// The receipt replay of DELETE /api/v1/account charges the account as well.
// Browsers preflight a cross-origin DELETE, so a sibling page cannot send it
// today; the same refusal still runs before that charge.
func TestR55S05ForeignSiteDeletionReplayDoesNotCharge(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	request, response := webDeletionRequest(t, fixture)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("account deletion status = %d", response.Code)
	}
	fixture.application.accountLimiter = newWindowRateLimiter(1, r55S01TestWindow)
	for range 2 {
		request, response := webDeletionRequest(t, fixture)
		siblingPageR55S05.apply(request)
		fixture.handler.ServeHTTP(response, request)
		assertForbiddenR55S05(t, response)
	}
	request, response = webDeletionRequest(t, fixture)
	sameOriginR55S05.apply(request)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusNoContent {
		t.Fatalf("same-origin replay after the sibling requests: status = %d body=%s, want 204", response.Code, response.Body.String())
	}
}
