package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestPublicAuthenticationRateLimitReturns429AndRetryAfter(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.authIPLimiter = newWindowRateLimiter(1, time.Minute)
	for attempt := 1; attempt <= 2; attempt++ {
		request := httptest.NewRequest(http.MethodPost, "https://pomodorough.egigoka.me/api/v1/auth/google/challenge", nil)
		request.RemoteAddr = "198.51.100.9:4321"
		response := httptest.NewRecorder()
		fixture.handler.ServeHTTP(response, request)
		if attempt == 1 && response.Code == http.StatusTooManyRequests {
			t.Fatalf("first request was rate limited: %s", response.Body.String())
		}
		if attempt == 2 {
			if response.Code != http.StatusTooManyRequests {
				t.Fatalf("second status = %d body=%s", response.Code, response.Body.String())
			}
			if response.Header().Get("Retry-After") != "60" {
				t.Fatalf("Retry-After = %q, want 60", response.Header().Get("Retry-After"))
			}
		}
	}
}

func TestAuthenticatedAccountRateLimitIsPerAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.accountLimiter = newWindowRateLimiter(1, time.Minute)
	for attempt := 1; attempt <= 2; attempt++ {
		request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/api/v1/me", nil)
		addWebAuthentication(request, fixture)
		response := httptest.NewRecorder()
		fixture.handler.ServeHTTP(response, request)
		if attempt == 1 && response.Code != http.StatusOK {
			t.Fatalf("first status = %d body=%s", response.Code, response.Body.String())
		}
		if attempt == 2 && response.Code != http.StatusTooManyRequests {
			t.Fatalf("second status = %d body=%s", response.Code, response.Body.String())
		}
	}
}

func TestStreamConcurrentLimitReturns429(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	fixture.application.streamLimiter = newConcurrentLimiter(0)
	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/api/v1/stream", nil)
	ctx, cancel := serverTestContext(t)
	defer cancel()
	request = request.WithContext(ctx)
	addWebAuthentication(request, fixture)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusTooManyRequests {
		t.Fatalf("stream status = %d body=%s", response.Code, response.Body.String())
	}
	if response.Header().Get("Retry-After") == "" {
		t.Fatal("stream response omitted Retry-After")
	}
}

func TestStreamAllowsFiveConcurrentDevicesByDefault(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	releases := make([]func(), 0, 5)
	for index := 0; index < 5; index++ {
		release, allowed := fixture.application.streamLimiter.acquire(fixture.userID)
		if !allowed {
			t.Fatalf("device %d stream was rate-limited by default limit", index+1)
		}
		releases = append(releases, release)
	}
	for _, release := range releases {
		release()
	}
}

func TestClientIPDefaultsToDirectPeer(t *testing.T) {
	t.Parallel()
	request := httptest.NewRequest(http.MethodGet, "https://example.test", nil)
	request.RemoteAddr = "127.0.0.1:9876"
	request.Header.Set("X-Forwarded-For", "203.0.113.7, 127.0.0.1")
	if got := clientIP(request); got != "127.0.0.1" {
		t.Fatalf("direct loopback clientIP = %q", got)
	}
	request.RemoteAddr = "198.51.100.2:9876"
	if got := clientIP(request); got != "198.51.100.2" {
		t.Fatalf("untrusted proxy clientIP = %q", got)
	}
}
