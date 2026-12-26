package irohsync

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestEventLogHelloAndDeltaRoundTrip(t *testing.T) {
	secret := bytes.Repeat([]byte{0x42}, 32)
	roomID := RoomID(secret)

	hello := EventLogHello{
		RoomID:         roomID,
		DeviceID:       "device-alpha-01",
		VectorClock:    map[string]int64{"device-alpha-01": 12, "device-beta-02": 7},
		CompactedClock: map[string]int64{"device-alpha-01": 5},
	}
	frame, err := EncodeEventLogHello(secret, hello)
	if err != nil {
		t.Fatalf("EncodeEventLogHello: %v", err)
	}
	decodedHello, err := DecodeEventLogHello(bytes.NewReader(frame), secret)
	if err != nil {
		t.Fatalf("DecodeEventLogHello: %v", err)
	}
	if decodedHello.RoomID != roomID || decodedHello.VectorClock["device-alpha-01"] != 12 {
		t.Fatalf("unexpected hello: %+v", decodedHello)
	}

	delta := EventLogDelta{
		RoomID:         roomID,
		DeviceID:       "device-beta-02",
		Snapshot:       json.RawMessage(`{"version":1}`),
		Events:         []json.RawMessage{json.RawMessage(`{"id":"e1"}`)},
		VectorClock:    map[string]int64{"device-beta-02": 8},
		CompactedClock: map[string]int64{"device-beta-02": 4},
	}
	deltaFrame, err := EncodeEventLogDelta(secret, delta)
	if err != nil {
		t.Fatalf("EncodeEventLogDelta: %v", err)
	}
	decodedDelta, err := DecodeEventLogDelta(bytes.NewReader(deltaFrame), secret)
	if err != nil {
		t.Fatalf("DecodeEventLogDelta: %v", err)
	}
	if len(decodedDelta.Events) != 1 || string(decodedDelta.Snapshot) != `{"version":1}` {
		t.Fatalf("unexpected delta: %+v", decodedDelta)
	}

	// Tampered frame must fail authentication.
	deltaFrame[len(deltaFrame)-1] ^= 0xff
	if _, err := DecodeEventLogDelta(bytes.NewReader(deltaFrame), secret); err == nil {
		t.Fatal("expected tampered frame to fail authentication")
	}
}
