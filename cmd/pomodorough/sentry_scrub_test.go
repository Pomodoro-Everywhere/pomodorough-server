package main

import (
	"strings"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"
)

// S69: the backend BeforeSend drop-list keeps identity and credential
// material out of error monitoring even if the SDK attaches it.
func TestSentryBeforeSendDropsRequestUserAndBreadcrumbs(t *testing.T) {
	event := &sentry.Event{
		Message: "sync account mutations",
		Request: &sentry.Request{
			URL:     "https://pomodorough.egigoka.me/api/v1/sync?token=token-secret-xyz",
			Headers: map[string]string{"Authorization": "Bearer bearer-secret-123"},
		},
		User:        sentry.User{ID: "user-1", Email: "user@example.com"},
		Breadcrumbs: []*sentry.Breadcrumb{{Message: "session-secret-456"}},
		Tags:        map[string]string{"error.operation": "sync account mutations"},
	}
	got := sentryBeforeSend(event, nil)
	if got == nil {
		t.Fatal("BeforeSend dropped the event; want scrubbed delivery")
	}
	if got.Request != nil {
		t.Fatalf("event request = %+v, want nil", got.Request)
	}
	if !got.User.IsEmpty() {
		t.Fatalf("event user = %+v, want empty", got.User)
	}
	if len(got.Breadcrumbs) != 0 {
		t.Fatalf("breadcrumbs = %+v, want non-repeat SDK trail dropped", got.Breadcrumbs)
	}
	if got.Tags["error.operation"] != "sync account mutations" {
		t.Fatalf("error.operation = %q, want pattern tag kept", got.Tags["error.operation"])
	}
	if sentryBeforeSend(nil, nil) != nil {
		t.Fatal("BeforeSend(nil) must stay nil")
	}
}

func TestSentryBeforeSendPreservesLastRepeatBreadcrumb(t *testing.T) {
	event := &sentry.Event{
		Message: "sync account mutations",
		Breadcrumbs: []*sentry.Breadcrumb{
			{Category: "http", Message: "https://example.com/sync?token=secret", Data: map[string]interface{}{"token": "secret"}},
			{Category: "error.repeat", Message: "suppressed repeat sync account mutations", Data: map[string]interface{}{"repeats": 3, "secret": "drop-me"}},
			{Category: "console", Message: "session-secret-456"},
		},
		Tags: map[string]string{"error.operation": "sync account mutations"},
	}
	got := sentryBeforeSend(event, nil)
	if got == nil || len(got.Breadcrumbs) != 1 {
		t.Fatalf("breadcrumbs = %+v, want 1 scrubbed repeat breadcrumb", got)
	}
	crumb := got.Breadcrumbs[0]
	if crumb.Category != "error.repeat" || crumb.Message != "suppressed repeat sync account mutations" {
		t.Fatalf("crumb = %+v, want preserved repeat breadcrumb", crumb)
	}
	if len(crumb.Data) != 1 || crumb.Data["repeats"] != 3 {
		t.Fatalf("crumb.Data = %+v, want only repeats=3", crumb.Data)
	}
}

func TestKeepLastBreadcrumbDropsNonRepeatTrails(t *testing.T) {
	if got := keepLastBreadcrumb(nil); got != nil {
		t.Fatalf("empty trail = %+v, want nil", got)
	}
	trail := []*sentry.Breadcrumb{
		nil,
		{Category: "http", Message: "https://example.com/sync?token=secret", Data: map[string]interface{}{"token": "secret"}},
		{Category: "console", Message: "session-secret-456", Data: map[string]interface{}{"cookie": "secret"}},
	}
	if got := keepLastBreadcrumb(trail); got != nil {
		t.Fatalf("non-repeat trail = %+v, want nil", got)
	}
}

func TestKeepLastBreadcrumbKeepsLastRepeatWithOperationAndCount(t *testing.T) {
	ts := time.Date(2026, time.May, 1, 12, 0, 0, 0, time.UTC)
	trail := []*sentry.Breadcrumb{
		{Category: "http", Message: "https://example.com/sync?token=secret", Data: map[string]interface{}{"token": "secret"}},
		{Category: "error.repeat", Message: "suppressed repeat sync account mutations", Data: map[string]interface{}{"repeats": 1}},
		{
			Type:      "debug",
			Category:  "error.repeat",
			Message:   "suppressed repeat open public page not-found.html",
			Data:      map[string]interface{}{"repeats": 4, "token": "secret", "email": "user@example.com"},
			Level:     sentry.LevelWarning,
			Timestamp: ts,
		},
		{Category: "http", Message: "trailing SDK breadcrumb", Data: map[string]interface{}{"url": "https://example.com"}},
	}
	got := keepLastBreadcrumb(trail)
	if len(got) != 1 {
		t.Fatalf("breadcrumbs = %d, want 1", len(got))
	}
	crumb := got[0]
	if crumb.Category != "error.repeat" || crumb.Level != sentry.LevelWarning || crumb.Type != "" {
		t.Fatalf("unexpected metadata: %+v", crumb)
	}
	if crumb.Message != "suppressed repeat open public page not-found.html" {
		t.Fatalf("message = %q, want static operation preserved", crumb.Message)
	}
	if !crumb.Timestamp.Equal(ts) {
		t.Fatalf("timestamp = %v, want %v", crumb.Timestamp, ts)
	}
	if len(crumb.Data) != 1 || crumb.Data["repeats"] != 4 {
		t.Fatalf("data = %+v, want only repeats=4", crumb.Data)
	}
}

func TestKeepLastBreadcrumbSanitizesUnsafeRepeatMessageAndData(t *testing.T) {
	cases := []struct {
		name        string
		message     string
		data        map[string]interface{}
		wantMessage string
		wantRepeats int
		wantHasData bool
	}{
		{"plain marker", "suppressed repeat", map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"url in message", "suppressed repeat https://example.com?token=secret", map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"email in message", "suppressed repeat user@example.com", map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"path traversal", "suppressed repeat ../secret", map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"missing prefix", "session-secret-456", map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"overlong message", "suppressed repeat " + strings.Repeat("a", maxRepeatBreadcrumbMessageLen), map[string]interface{}{"repeats": 2}, "suppressed repeat", 2, true},
		{"string repeats dropped", "suppressed repeat sync account mutations", map[string]interface{}{"repeats": "secret-token"}, "suppressed repeat sync account mutations", 0, false},
		{"zero repeats dropped", "suppressed repeat sync account mutations", map[string]interface{}{"repeats": 0}, "suppressed repeat sync account mutations", 0, false},
		{"negative repeats dropped", "suppressed repeat sync account mutations", map[string]interface{}{"repeats": -3}, "suppressed repeat sync account mutations", 0, false},
		{"oversized repeats clamped", "suppressed repeat sync account mutations", map[string]interface{}{"repeats": maxRepeatBreadcrumbCount + 50}, "suppressed repeat sync account mutations", maxRepeatBreadcrumbCount, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := keepLastBreadcrumb([]*sentry.Breadcrumb{{Category: "error.repeat", Message: tc.message, Data: tc.data}})
			if len(got) != 1 {
				t.Fatalf("breadcrumbs = %d, want 1", len(got))
			}
			if got[0].Message != tc.wantMessage {
				t.Fatalf("message = %q, want %q", got[0].Message, tc.wantMessage)
			}
			if !tc.wantHasData {
				if len(got[0].Data) != 0 {
					t.Fatalf("data = %+v, want empty", got[0].Data)
				}
				return
			}
			if len(got[0].Data) != 1 || got[0].Data["repeats"] != tc.wantRepeats {
				t.Fatalf("data = %+v, want repeats=%d", got[0].Data, tc.wantRepeats)
			}
		})
	}
}
