package server

import (
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
	"time"
)

func sendR55S01(handler http.Handler, method, path, remoteAddr string) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, "https://pomodorough.egigoka.me"+path, strings.NewReader("{}"))
	request.Header.Set("Content-Type", "application/json")
	request.RemoteAddr = remoteAddr
	response := httptest.NewRecorder()
	handler.ServeHTTP(response, request)
	return response
}

func refreshR55S01(handler http.Handler, remoteAddr string) *httptest.ResponseRecorder {
	return sendR55S01(handler, http.MethodPost, "/api/v1/auth/refresh", remoteAddr)
}

// r55S01TestWindow is the window of the auth limiter in tests that send many
// requests. rateLimitByIP reads time.Now() and Server has no clock seam, so a
// one-minute window would let a slow run on a loaded machine cross the window
// and change the counts. A window no test run can outlast keeps the counts
// independent of how fast the requests are sent.
const r55S01TestWindow = 24 * time.Hour

// useLongWindowAuthLimiterR55S01 checks the production auth limit, then
// replaces the limiter with one that keeps that limit but uses r55S01TestWindow.
func useLongWindowAuthLimiterR55S01(t *testing.T, application *Server) {
	t.Helper()
	production := application.authIPLimiter
	if production.limit != 30 || production.window != time.Minute {
		t.Fatalf("production auth limit = %d per %v, want 30 per 1m0s", production.limit, production.window)
	}
	application.authIPLimiter = newWindowRateLimiter(production.limit, r55S01TestWindow)
}

func assertRateLimitedR55S01(t *testing.T, response *httptest.ResponseRecorder, window time.Duration) {
	t.Helper()
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("status = %d body=%s, want 429", response.Code, response.Body.String())
	}
	seconds, err := strconv.Atoi(response.Header().Get("Retry-After"))
	if maxSeconds := int(window / time.Second); err != nil || seconds < 1 || seconds > maxSeconds {
		t.Fatalf("Retry-After = %q, want whole seconds from 1 through %d", response.Header().Get("Retry-After"), maxSeconds)
	}
	if body := strings.TrimSpace(response.Body.String()); body != `{"error":"rate limit exceeded"}` {
		t.Fatalf("rate limit body = %s", body)
	}
}

// The audit probe with inverted assertions: one /64 is one limiter identity,
// and its 4096 addresses neither escape the limit nor lock out other clients.
func TestR55S01OneIPv6Prefix64CannotEscapeTheLimitOrLockOutOthers(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	useLongWindowAuthLimiterR55S01(t, fixture.application)
	limited := 0
	for index := 0; index < windowRateLimiterCapacity; index++ {
		response := refreshR55S01(fixture.handler, fmt.Sprintf("[2001:db8:1:2::%x]:4000", index+1))
		switch {
		case index < 30 && response.Code == http.StatusTooManyRequests:
			t.Fatalf("request %d of the /64 was limited below 30 per minute", index+1)
		case index == 30:
			assertRateLimitedR55S01(t, response, r55S01TestWindow)
		}
		if response.Code == http.StatusTooManyRequests {
			limited++
		}
	}
	if want := windowRateLimiterCapacity - 30; limited != want {
		t.Fatalf("limited requests from one /64 = %d, want %d", limited, want)
	}
	if response := refreshR55S01(fixture.handler, "203.0.113.50:5000"); response.Code == http.StatusTooManyRequests {
		t.Fatalf("unrelated client was locked out: Retry-After=%q", response.Header().Get("Retry-After"))
	}
}

func TestR55S01FullLimiterTableDoesNotLockOutNewClientsOnAnyRoute(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	useLongWindowAuthLimiterR55S01(t, fixture.application)
	for index := 0; index < windowRateLimiterCapacity; index++ {
		remoteAddr := fmt.Sprintf("[2001:db8:%x:%x::1]:4000", index/256, index%256)
		if response := refreshR55S01(fixture.handler, remoteAddr); response.Code == http.StatusTooManyRequests {
			t.Fatalf("first request of prefix %d was limited", index)
		}
	}
	routes := []struct{ method, path string }{
		{http.MethodGet, "/auth/google/start"},
		{http.MethodGet, "/auth/google/callback"},
		{http.MethodPost, "/api/v1/auth/google/challenge"},
		{http.MethodPost, "/api/v1/auth/google/exchange"},
		{http.MethodPost, "/api/v1/auth/refresh"},
	}
	for index, route := range routes {
		remoteAddr := fmt.Sprintf("203.0.113.%d:5000", 50+index)
		response := sendR55S01(fixture.handler, route.method, route.path, remoteAddr)
		if response.Code == http.StatusTooManyRequests {
			t.Fatalf("%s %s locked out a new client: Retry-After=%q", route.method, route.path, response.Header().Get("Retry-After"))
		}
	}
}

func TestR55S01DifferentIPv6Prefixes64AreIndependent(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	useLongWindowAuthLimiterR55S01(t, fixture.application)
	for attempt := 1; attempt <= 30; attempt++ {
		response := refreshR55S01(fixture.handler, fmt.Sprintf("[2001:db8:1:2::%x]:4000", attempt))
		if response.Code == http.StatusTooManyRequests {
			t.Fatalf("request %d of the first /64 was limited", attempt)
		}
	}
	assertRateLimitedR55S01(t, refreshR55S01(fixture.handler, "[2001:db8:1:2:ffff:ffff:ffff:ffff]:4000"), r55S01TestWindow)
	for _, neighbour := range []string{"[2001:db8:1:3::1]:4000", "[2001:db8:1:1:ffff:ffff:ffff:ffff]:4000"} {
		if response := refreshR55S01(fixture.handler, neighbour); response.Code == http.StatusTooManyRequests {
			t.Fatalf("neighbouring /64 %s shares the limit of 2001:db8:1:2::/64", neighbour)
		}
	}
}

func TestR55S01IPv4ClientsKeepPerAddressLimit(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	useLongWindowAuthLimiterR55S01(t, fixture.application)
	for attempt := 1; attempt <= 30; attempt++ {
		if response := refreshR55S01(fixture.handler, "198.51.100.9:4321"); response.Code == http.StatusTooManyRequests {
			t.Fatalf("request %d of the IPv4 client was limited", attempt)
		}
	}
	assertRateLimitedR55S01(t, refreshR55S01(fixture.handler, "198.51.100.9:4322"), r55S01TestWindow)
	assertRateLimitedR55S01(t, refreshR55S01(fixture.handler, "[::ffff:198.51.100.9]:4323"), r55S01TestWindow)
	for _, neighbour := range []string{"198.51.100.8:4321", "198.51.100.10:4321", "[::ffff:198.51.100.8]:4321"} {
		if response := refreshR55S01(fixture.handler, neighbour); response.Code == http.StatusTooManyRequests {
			t.Fatalf("IPv4 neighbour %s shares the limit of 198.51.100.9", neighbour)
		}
	}
}

// The expected value is bracketed by the clock readings around the limited
// request, so the assertion does not depend on how fast the test runs.
func TestR55S01IPv6RetryAfterIsTheRemainingWindow(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	limiter := newWindowRateLimiter(1, r55S01TestWindow)
	fixture.application.authIPLimiter = limiter
	if response := refreshR55S01(fixture.handler, "[2001:db8:1:2::1]:4000"); response.Code == http.StatusTooManyRequests {
		t.Fatal("first request of the /64 was limited")
	}
	entry, exists := limiter.entries["2001:db8:1:2::/64"]
	if !exists || len(limiter.entries) != 1 {
		t.Fatalf("limiter keys = %v, want only 2001:db8:1:2::/64", limiter.entries)
	}
	windowEnd := entry.startedAt.Add(r55S01TestWindow)
	before := time.Now()
	response := refreshR55S01(fixture.handler, "[2001:db8:1:2::2]:4000")
	after := time.Now()
	assertRateLimitedR55S01(t, response, r55S01TestWindow)
	got, _ := strconv.Atoi(response.Header().Get("Retry-After"))
	low, high := wholeSecondsR55S01(windowEnd.Sub(after)), wholeSecondsR55S01(windowEnd.Sub(before))
	if got < low || got > high {
		t.Fatalf("Retry-After = %d, want the remaining window rounded up (%d through %d)", got, low, high)
	}
}

func wholeSecondsR55S01(remaining time.Duration) int {
	return int((remaining + time.Second - 1) / time.Second)
}

func TestR55S01TrustedProxyClientsShareTheirIPv6Prefix64(t *testing.T) {
	t.Parallel()
	policy := mustClientIPPolicyS5(t, []string{"127.0.0.0/8"}, 1)
	application := &Server{authIPLimiter: newWindowRateLimiter(1, r55S01TestWindow), clientIPs: policy, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	handler := application.rateLimitByIP(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	steps := []struct {
		forwarded string
		want      int
	}{
		{"2001:db8:1:2::1", http.StatusNoContent},
		{"2001:db8:1:2::2", http.StatusTooManyRequests},
		{"2001:db8:1:3::1", http.StatusNoContent},
	}
	for index, step := range steps {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, proxyRequestS5("127.0.0.1:443", step.forwarded))
		if response.Code != step.want {
			t.Fatalf("request %d from %s status = %d, want %d", index, step.forwarded, response.Code, step.want)
		}
	}
}

// rateLimitStepR55S01 is one request through rateLimitByIP and the status it must get.
type rateLimitStepR55S01 struct {
	remoteAddr, forwarded string
	want                  int
}

func runRateLimitStepsR55S01(t *testing.T, policy clientIPPolicy, steps []rateLimitStepR55S01) {
	t.Helper()
	application := &Server{authIPLimiter: newWindowRateLimiter(1, r55S01TestWindow), clientIPs: policy, logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	handler := application.rateLimitByIP(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }))
	for index, step := range steps {
		response := httptest.NewRecorder()
		handler.ServeHTTP(response, proxyRequestS5(step.remoteAddr, step.forwarded))
		if response.Code != step.want {
			t.Fatalf("request %d from %q forwarded %q status = %d, want %d", index, step.remoteAddr, step.forwarded, response.Code, step.want)
		}
	}
}

// A peer value that is not an IP address keeps its own bucket: distinct
// unparsable values never share a bucket with each other or with a real
// address. clientIP trims surrounding spaces, so a padded copy is the same value.
func TestR55S01UnparsablePeerValuesAreEachTheirOwnIdentity(t *testing.T) {
	t.Parallel()
	runRateLimitStepsR55S01(t, clientIPPolicy{}, []rateLimitStepR55S01{
		{"peer-without-address", "", http.StatusNoContent},
		{"peer-without-address", "", http.StatusTooManyRequests},
		{" peer-without-address ", "", http.StatusTooManyRequests},
		{"another-peer", "", http.StatusNoContent},
		{"", "", http.StatusNoContent},
		{"", "", http.StatusTooManyRequests},
		{"[2001:db8:1:2::1]:4000", "", http.StatusNoContent},
		{"[2001:db8:1:2::2]", "", http.StatusNoContent},
		{"2001:db8:1:2::2/64", "", http.StatusNoContent},
		{"[2001:db8:1:2::3]:4000", "", http.StatusTooManyRequests},
	})
}

// The trusted-proxy rules decide the client address exactly as before; the
// /64 rule applies only to the address they select. A rejected chain from a
// trusted proxy falls back to the proxy, and an untrusted peer is keyed by its
// own /64 whatever chain it sends.
func TestR55S01TrustedProxyFallbackKeepsTheDirectPeerIdentity(t *testing.T) {
	t.Parallel()
	policy := mustClientIPPolicyS5(t, []string{"127.0.0.0/8"}, 1)
	runRateLimitStepsR55S01(t, policy, []rateLimitStepR55S01{
		{"127.0.0.1:443", "not-an-address", http.StatusNoContent},
		{"127.0.0.1:443", "198.51.100.1, 192.0.2.1, 10.0.0.1,", http.StatusTooManyRequests},
		{"127.0.0.1:443", "127.0.0.2", http.StatusTooManyRequests},
		{"127.0.0.1:443", "2001:db8:1:2::1", http.StatusNoContent},
		{"[2001:db8:9:9::1]:443", "2001:db8:1:3::1", http.StatusNoContent},
		{"[2001:db8:9:9::2]:443", "203.0.113.4", http.StatusTooManyRequests},
		{"[2001:db8:9:9::3]:443", "2001:db8:1:3::1", http.StatusTooManyRequests},
		{"127.0.0.1:443", "2001:db8:1:3::1", http.StatusNoContent},
	})
}
