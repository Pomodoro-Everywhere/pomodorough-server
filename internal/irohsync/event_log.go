package irohsync

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
)

const (
	ALPNV3    = "me.egigoka.pomodorough/sync/3"
	VersionV3 = 3
)

// EventLogHello exchanges vector clocks and compacted watermarks so two Iroh
// peers send only missing delta events (or a CRDT compacted snapshot when one
// peer was offline past the other peer's log shrinkage).
type EventLogHello struct {
	Type           string           `json:"type"`
	RoomID         string           `json:"roomId"`
	DeviceID       string           `json:"deviceId"`
	VectorClock    map[string]int64 `json:"vectorClock"`
	CompactedClock map[string]int64 `json:"compactedClock"`
	KeyEpoch       uint64           `json:"keyEpoch,omitempty"`
}

// EventLogDelta carries the optional CRDT compacted snapshot and missing tail
// events computed by Core's `eventLog.planPeerDelta.v1`.
type EventLogDelta struct {
	Type           string            `json:"type"`
	RoomID         string            `json:"roomId"`
	DeviceID       string            `json:"deviceId"`
	Snapshot       json.RawMessage   `json:"snapshot,omitempty"`
	Events         []json.RawMessage `json:"events"`
	VectorClock    map[string]int64  `json:"vectorClock"`
	CompactedClock map[string]int64  `json:"compactedClock"`
	KeyEpoch       uint64            `json:"keyEpoch,omitempty"`
}

func EncodeEventLogHello(secret []byte, hello EventLogHello) ([]byte, error) {
	hello.Type = "event_log_hello"
	if hello.RoomID == "" || hello.DeviceID == "" {
		return nil, errors.New("hello requires roomId and deviceId")
	}
	if hello.VectorClock == nil {
		hello.VectorClock = map[string]int64{}
	}
	if hello.CompactedClock == nil {
		hello.CompactedClock = map[string]int64{}
	}
	body, err := json.Marshal(hello)
	if err != nil {
		return nil, err
	}
	return EncodeFrame(secret, body)
}

func DecodeEventLogHello(reader io.Reader, secret []byte) (EventLogHello, error) {
	body, err := DecodeFrame(reader, secret)
	if err != nil {
		return EventLogHello{}, err
	}
	var hello EventLogHello
	if err := decodeStrictJSON(body, &hello); err != nil {
		return EventLogHello{}, err
	}
	if hello.Type != "event_log_hello" || hello.RoomID == "" || hello.DeviceID == "" {
		return EventLogHello{}, errors.New("invalid event_log_hello message")
	}
	return hello, nil
}

func EncodeEventLogDelta(secret []byte, delta EventLogDelta) ([]byte, error) {
	delta.Type = "event_log_delta"
	if delta.RoomID == "" || delta.DeviceID == "" {
		return nil, errors.New("delta requires roomId and deviceId")
	}
	if delta.Events == nil {
		delta.Events = []json.RawMessage{}
	}
	if delta.VectorClock == nil {
		delta.VectorClock = map[string]int64{}
	}
	if delta.CompactedClock == nil {
		delta.CompactedClock = map[string]int64{}
	}
	body, err := json.Marshal(delta)
	if err != nil {
		return nil, err
	}
	return EncodeFrame(secret, body)
}

func DecodeEventLogDelta(reader io.Reader, secret []byte) (EventLogDelta, error) {
	body, err := DecodeFrame(reader, secret)
	if err != nil {
		return EventLogDelta{}, err
	}
	var delta EventLogDelta
	if err := decodeStrictJSON(body, &delta); err != nil {
		return EventLogDelta{}, err
	}
	if delta.Type != "event_log_delta" || delta.RoomID == "" || delta.DeviceID == "" {
		return EventLogDelta{}, errors.New("invalid event_log_delta message")
	}
	return delta, nil
}

func decodeStrictJSON(body []byte, target any) error {
	decoder := json.NewDecoder(bytes.NewReader(body))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(target); err != nil {
		return err
	}
	if decoder.Decode(&struct{}{}) != io.EOF {
		return errors.New("trailing json payload")
	}
	return nil
}
