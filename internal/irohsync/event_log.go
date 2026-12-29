package irohsync

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"strconv"
	"unicode/utf8"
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
	if hello.KeyEpoch > 0 {
		return EncodeEpochFrame(secret, hello.KeyEpoch, body)
	}
	return EncodeFrame(secret, body)
}

func DecodeEventLogHello(reader io.Reader, secret []byte) (EventLogHello, error) {
	body, err := DecodeFrame(reader, secret)
	if err != nil {
		return EventLogHello{}, err
	}
	return decodeEventLogHelloBody(body, 0)
}

func DecodeEventLogHelloV3(reader io.Reader, secret []byte, keyEpoch uint64) (EventLogHello, error) {
	body, err := DecodeEpochFrame(reader, secret, keyEpoch)
	if err != nil {
		return EventLogHello{}, err
	}
	return decodeEventLogHelloBody(body, keyEpoch)
}

func decodeEventLogHelloBody(body []byte, expectedEpoch uint64) (EventLogHello, error) {
	var hello EventLogHello
	if err := decodeStrictJSON(body, &hello); err != nil {
		return EventLogHello{}, err
	}
	if hello.Type != "event_log_hello" || hello.RoomID == "" || hello.DeviceID == "" {
		return EventLogHello{}, errors.New("invalid event_log_hello message")
	}
	if expectedEpoch > 0 && hello.KeyEpoch != expectedEpoch {
		return EventLogHello{}, errors.New("event_log_hello keyEpoch mismatch")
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
	if delta.KeyEpoch > 0 {
		return EncodeEpochFrame(secret, delta.KeyEpoch, body)
	}
	return EncodeFrame(secret, body)
}

func DecodeEventLogDelta(reader io.Reader, secret []byte) (EventLogDelta, error) {
	body, err := DecodeFrame(reader, secret)
	if err != nil {
		return EventLogDelta{}, err
	}
	return decodeEventLogDeltaBody(body, 0)
}

func DecodeEventLogDeltaV3(reader io.Reader, secret []byte, keyEpoch uint64) (EventLogDelta, error) {
	body, err := DecodeEpochFrame(reader, secret, keyEpoch)
	if err != nil {
		return EventLogDelta{}, err
	}
	return decodeEventLogDeltaBody(body, keyEpoch)
}

func decodeEventLogDeltaBody(body []byte, expectedEpoch uint64) (EventLogDelta, error) {
	var delta EventLogDelta
	if err := decodeStrictJSON(body, &delta); err != nil {
		return EventLogDelta{}, err
	}
	if delta.Type != "event_log_delta" || delta.RoomID == "" || delta.DeviceID == "" {
		return EventLogDelta{}, errors.New("invalid event_log_delta message")
	}
	if expectedEpoch > 0 && delta.KeyEpoch != expectedEpoch {
		return EventLogDelta{}, errors.New("event_log_delta keyEpoch mismatch")
	}
	return delta, nil
}

func decodeStrictJSON(body []byte, target any) error {
	if err := validateStrictJSON(body); err != nil {
		return err
	}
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

func validateStrictJSON(body []byte) error {
	if !utf8.Valid(body) {
		return errors.New("invalid UTF-8 in json payload")
	}
	if err := rejectUnpairedSurrogates(body); err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	if err := validateJSONValue(dec, 0); err != nil {
		return err
	}
	if _, err := dec.Token(); err != io.EOF {
		return errors.New("trailing json payload")
	}
	return nil
}

func validateJSONValue(dec *json.Decoder, depth int) error {
	if depth > 64 {
		return errors.New("json nesting too deep")
	}
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := tok.(json.Delim)
	if !ok {
		return nil
	}
	if delim == '{' {
		seen := make(map[string]struct{})
		for dec.More() {
			keyTok, err := dec.Token()
			if err != nil {
				return err
			}
			key, ok := keyTok.(string)
			if !ok {
				return errors.New("expected json object key")
			}
			if _, dup := seen[key]; dup {
				return errors.New("duplicate json object key")
			}
			seen[key] = struct{}{}
			if err := validateJSONValue(dec, depth+1); err != nil {
				return err
			}
		}
		_, err = dec.Token()
		return err
	}
	if delim == '[' {
		for dec.More() {
			if err := validateJSONValue(dec, depth+1); err != nil {
				return err
			}
		}
		_, err = dec.Token()
		return err
	}
	return errors.New("unexpected json delimiter")
}

func rejectUnpairedSurrogates(body []byte) error {
	inString := false
	for i := 0; i < len(body); i++ {
		b := body[i]
		if !inString {
			if b == '"' {
				inString = true
			}
			continue
		}
		if b == '"' {
			inString = false
			continue
		}
		if b != '\\' {
			continue
		}
		i++
		if i >= len(body) {
			return errors.New("truncated json escape")
		}
		if body[i] != 'u' {
			continue
		}
		if i+4 >= len(body) {
			return errors.New("truncated unicode escape")
		}
		code, err := strconv.ParseUint(string(body[i+1:i+5]), 16, 16)
		if err != nil {
			return errors.New("invalid unicode escape")
		}
		i += 4
		if code >= 0xDC00 && code <= 0xDFFF {
			return errors.New("unpaired low surrogate")
		}
		if code >= 0xD800 && code <= 0xDBFF {
			if i+6 >= len(body) || body[i+1] != '\\' || body[i+2] != 'u' {
				return errors.New("unpaired high surrogate")
			}
			low, err := strconv.ParseUint(string(body[i+3:i+7]), 16, 16)
			if err != nil || low < 0xDC00 || low > 0xDFFF {
				return errors.New("invalid surrogate pair")
			}
			i += 6
		}
	}
	return nil
}
