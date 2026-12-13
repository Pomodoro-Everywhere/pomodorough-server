package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestEntrypointRendersConfiguredWebDSN(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "index.html", `<!doctype html><meta name="sentry-dsn" content="%POMODOROUGH_SENTRY_DSN%">`)
	fixture.application.cfg.SentryWebDSN = "https://web-key@o1.ingest.sentry.io/2"

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", response.Code, response.Body.String())
	}
	if body := response.Body.String(); !strings.Contains(body, `content="https://web-key@o1.ingest.sentry.io/2"`) {
		t.Fatalf("rendered entrypoint missing DSN: %s", body)
	} else if strings.Contains(body, sentryDSNPlaceholder) {
		t.Fatalf("rendered entrypoint leaked placeholder: %s", body)
	}
	if response.Header().Get("Cache-Control") != "no-store" {
		t.Errorf("Cache-Control = %q, want no-store", response.Header().Get("Cache-Control"))
	}
}

func TestEntrypointClearsPlaceholderWithoutWebDSN(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "index.html", `<!doctype html><meta name="sentry-dsn" content="%POMODOROUGH_SENTRY_DSN%">`)

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	if body := response.Body.String(); !strings.Contains(body, `content=""`) {
		t.Fatalf("unconfigured entrypoint = %s, want empty DSN", body)
	} else if strings.Contains(body, sentryDSNPlaceholder) {
		t.Fatalf("unconfigured entrypoint leaked placeholder: %s", body)
	}
}

func TestEntrypointEscapesWebDSNAttribute(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "index.html", `<!doctype html><meta name="sentry-dsn" content="%POMODOROUGH_SENTRY_DSN%">`)
	fixture.application.cfg.SentryWebDSN = `https://x@o1.ingest.sentry.io/2"><script>`

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	want := `content="https://x@o1.ingest.sentry.io/2&quot;&gt;&lt;script&gt;"`
	if body := response.Body.String(); !strings.Contains(body, want) {
		t.Fatalf("escaped entrypoint = %s, want substring %s", body, want)
	}
}

func TestNonEntrypointKeepsPlaceholderVerbatim(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "landing.css", "body::after { content: \"%POMODOROUGH_SENTRY_DSN%\"; }")
	fixture.application.cfg.SentryWebDSN = "https://web-key@o1.ingest.sentry.io/2"

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/landing.css", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	if body := response.Body.String(); !strings.Contains(body, sentryDSNPlaceholder) {
		t.Fatalf("static asset = %s, want verbatim placeholder", body)
	}
}

func TestSentryClientScriptIsPublic(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "sentry-client.js", "globalThis.sentryClientLoaded = true;")

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/sentry-client.js?v=1", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	if response.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body=%s", response.Code, response.Body.String())
	}
	if body := response.Body.String(); !strings.Contains(body, "sentryClientLoaded") {
		t.Fatalf("sentry client body = %q", body)
	}
}

func TestEntrypointRendersConfiguredSentryEnvironment(t *testing.T) {
	fixture := newServerFixture(t)
	markup := `<!doctype html><meta name="sentry-dsn" content="%POMODOROUGH_SENTRY_DSN%"><meta name="sentry-environment" content="%POMODOROUGH_SENTRY_ENVIRONMENT%">`
	writeFixtureWebFile(t, fixture, "index.html", markup)
	writeFixtureWebFile(t, fixture, "app.html", markup)
	fixture.application.cfg.SentryEnvironment = "staging"

	for _, tc := range []struct {
		name     string
		path     string
		signedIn bool
	}{
		{"index", "/", false},
		{"app", "/app", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me"+tc.path, nil)
			if tc.signedIn {
				addWebAuthentication(request, fixture)
			}
			response := httptest.NewRecorder()
			fixture.handler.ServeHTTP(response, request)
			if response.Code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body=%s", response.Code, response.Body.String())
			}
			body := response.Body.String()
			want := `<meta name="sentry-environment" content="staging">`
			if !strings.Contains(body, want) {
				t.Fatalf("rendered %s = %s, want %s", tc.name, body, want)
			}
			if strings.Contains(body, sentryEnvironmentPlaceholder) {
				t.Fatalf("rendered %s leaked placeholder: %s", tc.name, body)
			}
		})
	}
}

func TestEntrypointFailsClosedForInvalidSentryEnvironment(t *testing.T) {
	cases := []struct {
		name  string
		value string
	}{
		{"unset", ""},
		{"blank", "   "},
		{"placeholder", "%POMODOROUGH_SENTRY_ENVIRONMENT%"},
		{"double quote html", `staging"><script>alert(1)</script>`},
		{"single quote html", `staging'><script>`},
		{"spaces", "staging env"},
		{"slash", "staging/eu"},
		{"overlong", strings.Repeat("a", 65)},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			fixture := newServerFixture(t)
			writeFixtureWebFile(t, fixture, "index.html", `<!doctype html><meta name="sentry-environment" content="%POMODOROUGH_SENTRY_ENVIRONMENT%">`)
			fixture.application.cfg.SentryEnvironment = tc.value

			request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/", nil)
			response := httptest.NewRecorder()
			fixture.handler.ServeHTTP(response, request)

			body := response.Body.String()
			want := `<meta name="sentry-environment" content="production">`
			if !strings.Contains(body, want) {
				t.Fatalf("rendered entrypoint = %s, want %s", body, want)
			}
			if strings.Contains(body, sentryEnvironmentPlaceholder) || strings.Contains(body, "<script") {
				t.Fatalf("rendered entrypoint leaked unsafe content: %s", body)
			}
		})
	}
}

func TestNonEntrypointKeepsSentryEnvironmentPlaceholderVerbatim(t *testing.T) {
	fixture := newServerFixture(t)
	writeFixtureWebFile(t, fixture, "landing.css", `body::after { content: "%POMODOROUGH_SENTRY_ENVIRONMENT%"; }`)
	fixture.application.cfg.SentryEnvironment = "staging"

	request := httptest.NewRequest(http.MethodGet, "https://pomodorough.egigoka.me/landing.css", nil)
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)

	if body := response.Body.String(); !strings.Contains(body, sentryEnvironmentPlaceholder) {
		t.Fatalf("static asset = %s, want verbatim placeholder", body)
	}
}
