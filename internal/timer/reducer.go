package timer

import (
	"time"
)

type Command struct {
	ID                string
	DeviceID          string
	DeviceSequence    int64
	TimerID           string
	TaskID            string
	Type              string
	Phase             string
	PlannedDurationMs int64
	OccurredAt        time.Time
	HLCWallMs         int64
	HLCCounter        int64
	ObservedElapsedMs int64
	// OpenEnded starts a focus that counts on after its planned time. Only a
	// focus start carries it. Stored bootstrap digests cover this struct, so the
	// zero value must stay out of its JSON.
	OpenEnded bool `json:",omitempty"`
}

type Intent struct {
	Type       string `json:"type"`
	CommandID  string `json:"commandId"`
	OccurredAt string `json:"occurredAt"`
}

type CanonicalTimer struct {
	ID                string  `json:"id"`
	TaskID            string  `json:"taskId,omitempty"`
	Phase             string  `json:"phase"`
	Status            string  `json:"status"`
	PlannedDurationMs int64   `json:"plannedDurationMs"`
	ElapsedAtAnchorMs int64   `json:"elapsedAtAnchorMs"`
	AnchorAt          string  `json:"anchorAt"`
	StartedByDeviceID string  `json:"startedByDeviceId,omitempty"`
	LastIntent        *Intent `json:"lastIntent,omitempty"`
	// StartedAt is absent when Core only knows an estimated start.
	StartedAt string `json:"startedAt,omitempty"`
	OpenEnded bool   `json:"openEnded,omitempty"`
}

type HistoryItem struct {
	ID                string `json:"id"`
	TimerID           string `json:"timerId"`
	TaskID            string `json:"taskId,omitempty"`
	CommandID         string `json:"commandId,omitempty"`
	Phase             string `json:"phase"`
	Status            string `json:"status"`
	PlannedDurationMs int64  `json:"plannedDurationMs"`
	// ElapsedMs is the time the session really ran, in 0..PlannedDurationMs,
	// or up to four hours when the session is open-ended.
	// Core writes it on every projected row; a row stored before the field
	// existed has none, and the server passes it through without a default.
	ElapsedMs   *int64 `json:"elapsedMs,omitempty"`
	CompletedAt string `json:"completedAt,omitempty"`
	EndedAt     string `json:"endedAt,omitempty"`
	// StartedAt is absent when Core only knows an estimated start.
	StartedAt string `json:"startedAt,omitempty"`
	OpenEnded bool   `json:"openEnded,omitempty"`
}

type Outcome struct {
	Outcome string
	Reason  string
}

type Session struct {
	TimerID             string
	TaskID              string
	Phase               string
	Status              string
	PlannedDurationMs   int64
	ElapsedAtAnchorMs   int64
	AnchorAt            time.Time
	StartedAt           time.Time
	StartedByDeviceID   string
	EndedAt             time.Time
	LastCommandID       string
	TerminalCommandID   string
	SupersededByTimerID string
	LastIntent          *Intent
	OpenEnded           bool
	// StartEstimated marks a StartedAt that no start command recorded.
	StartEstimated bool
}

type Result struct {
	Canonical *CanonicalTimer
	History   []HistoryItem
	Sessions  []Session
	Outcomes  map[string]Outcome
}
