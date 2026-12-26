package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"
)

func openEndedCommand(t *testing.T, commandType, phase, openEnded string) syncCommandJSON {
	t.Helper()
	now := time.Now().UTC().Truncate(time.Millisecond)
	raw, err := json.Marshal(map[string]any{
		"id": "command-open-ended-0001", "deviceSequence": 1, "timerId": "timer-open-ended-0001",
		"type": commandType, "phase": phase, "plannedDurationMs": 1_500_000, "observedElapsedMs": 0,
		"occurredAt": now.Format(time.RFC3339Nano), "hlcWallMs": now.UnixMilli(), "hlcCounter": 0,
	})
	if err != nil {
		t.Fatal(err)
	}
	if openEnded != "" {
		raw = append(raw[:len(raw)-1], []byte(`,"openEnded":`+openEnded+`}`)...)
	}
	var command syncCommandJSON
	if err := json.Unmarshal(raw, &command); err != nil {
		t.Fatalf("decode %s: %v", raw, err)
	}
	return command
}

func TestOnlyAFocusStartCanStayOpen(t *testing.T) {
	t.Parallel()
	for _, test := range []struct {
		name, commandType, phase, openEnded string
		valid, open                         bool
	}{
		{"ordinary start", "start", "focus", "", true, false},
		{"open focus", "start", "focus", "true", true, true},
		{"explicit false", "start", "focus", "false", false, false},
		{"explicit null", "start", "focus", "null", false, false},
		{"number", "start", "focus", "1", false, false},
		{"text", "start", "focus", `"true"`, false, false},
		{"break", "start", "short_break", "true", false, false},
		{"finish", "finish", "focus", "true", false, false},
		{"pause", "pause", "focus", "true", false, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			t.Parallel()
			command, err := parseCommand("device-a", openEndedCommand(t, test.commandType, test.phase, test.openEnded), time.Now())
			if (err == nil) != test.valid || command.OpenEnded != test.open {
				t.Fatalf("open=%v err=%v", command.OpenEnded, err)
			}
		})
	}
}

func TestRetargetCannotStayOpen(t *testing.T) {
	t.Parallel()
	var command syncCommandJSON
	raw := `{"id":"command-open-ended-0002","deviceSequence":2,"timerId":"timer-open-ended-0001","type":"retarget","phase":"focus","taskId":null,"occurredAt":"2026-12-24T00:00:00Z","hlcWallMs":1787443200000,"hlcCounter":0,"openEnded":true}`
	if err := json.Unmarshal([]byte(raw), &command); err != nil {
		t.Fatal(err)
	}
	if _, err := parseCommand("device-a", command, time.UnixMilli(1787443200000)); err == nil || err.Error() != "invalid open-ended timer" {
		t.Fatalf("retarget error %v", err)
	}
}

func TestSyncReturnsAnOpenFocus(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	payload := syncRequestJSON{
		DeviceID: fixture.deviceID, LastRevision: int64Pointer(0),
		Commands: []syncCommandJSON{openEndedCommand(t, "start", "focus", "true")},
	}
	response := p221Request(t, fixture, http.MethodPost, "/api/v1/sync", payload, "")
	if response.Result().Header.Get("X-Pomodorough-Open-Ended") != "1" {
		t.Fatalf("missing X-Pomodorough-Open-Ended header: %v", response.Result().Header)
	}
	snapshot := p221Decode(t, response)
	timer, ok := snapshot["canonicalTimer"].(map[string]any)
	if !ok || timer["openEnded"] != true || timer["startedAt"] == nil {
		t.Fatalf("canonical timer %v", snapshot["canonicalTimer"])
	}
}

func TestBootstrapAdvertisesCapabilityHeaders(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	response := p221Request(t, fixture, http.MethodGet, "/api/v1/bootstrap", nil, "")
	for _, header := range []string{
		"X-Pomodorough-Task-Completions",
		"X-Pomodorough-Task-Plans",
		"X-Pomodorough-Open-Ended",
	} {
		if response.Result().Header.Get(header) != "1" {
			t.Fatalf("bootstrap missing %s=1", header)
		}
	}
}
