package config

import (
	"strings"
	"testing"
)

func TestLoadRejectsInvalidSentryDSN(t *testing.T) {
	invalid := []string{
		"http://key@o1.ingest.sentry.io/1",
		"%POMODOROUGH_SENTRY_DSN%",
		"not a dsn",
		"https://key@o1.ingest.sentry.io/1\"><script>",
		"https://key@o1.ingest.sentry.io/",
		"https://@o1.ingest.sentry.io/1",
	}
	for _, value := range invalid {
		t.Run(value, func(t *testing.T) {
			setConfigEnvironment(t)
			t.Setenv("SENTRY_DSN", value)
			t.Setenv("SENTRY_DSN_WEB", value)
			if _, err := Load(); err == nil {
				t.Fatalf("Load accepted invalid Sentry DSN %q", value)
			}
		})
	}
}

func TestLoadAcceptsEmptyAndValidSentryDSN(t *testing.T) {
	setConfigEnvironment(t)
	t.Setenv("SENTRY_DSN", "")
	t.Setenv("SENTRY_DSN_WEB", "")
	if _, err := Load(); err != nil {
		t.Fatalf("Load rejected empty DSNs: %v", err)
	}
	setConfigEnvironment(t)
	t.Setenv("SENTRY_DSN", "https://backend-key@o1.ingest.sentry.io/1")
	t.Setenv("SENTRY_DSN_WEB", "https://web-key@o1.ingest.sentry.io/2")
	if _, err := Load(); err != nil {
		t.Fatalf("Load rejected valid DSNs: %v", err)
	}
}

func TestLoadNormalizesSentryEnvironment(t *testing.T) {
	cases := []struct {
		name  string
		value string
		want  string
	}{
		{"blank", "", DefaultSentryEnvironment},
		{"whitespace", "   ", DefaultSentryEnvironment},
		{"staging", "staging", "staging"},
		{"trimmed slug", "  production-eu  ", "production-eu"},
		{"dots and underscores", "qa_1.eu-west", "qa_1.eu-west"},
		{"placeholder", "%POMODOROUGH_SENTRY_ENVIRONMENT%", DefaultSentryEnvironment},
		{"html double quote", `staging"><script>`, DefaultSentryEnvironment},
		{"html single quote", `staging'><script>`, DefaultSentryEnvironment},
		{"spaces inside", "staging env", DefaultSentryEnvironment},
		{"slash", "staging/eu", DefaultSentryEnvironment},
		{"leading dot", ".staging", DefaultSentryEnvironment},
		{"overlong", strings.Repeat("a", 65), DefaultSentryEnvironment},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setConfigEnvironment(t)
			t.Setenv("SENTRY_ENVIRONMENT", tc.value)
			cfg, err := Load()
			if err != nil {
				t.Fatalf("Load returned error for SENTRY_ENVIRONMENT=%q: %v", tc.value, err)
			}
			if cfg.SentryEnvironment != tc.want {
				t.Fatalf("SentryEnvironment = %q, want %q", cfg.SentryEnvironment, tc.want)
			}
		})
	}
}
