package irohsync

import (
	"bytes"
	"encoding/base64"
	"testing"
)

func TestInviteV3AndRoomKeyRotation(t *testing.T) {
	secret1 := bytes.Repeat([]byte{0x11}, 32)
	secret2 := bytes.Repeat([]byte{0x22}, 32)
	roomID := RoomID(secret1)

	inviteText, err := NewInviteV3(roomID, 2, "Team Room", "endpoint-test-ticket", secret2)
	if err != nil {
		t.Fatalf("NewInviteV3: %v", err)
	}
	parsed, parsedSecret, err := ParseInviteV3(inviteText)
	if err != nil {
		t.Fatalf("ParseInviteV3: %v", err)
	}
	if parsed.RoomID != roomID || parsed.KeyEpoch != 2 || !bytes.Equal(parsedSecret, secret2) {
		t.Fatalf("unexpected parsed v3 invite: %+v", parsed)
	}

	rotation := RoomKeyRotation{
		RoomID:            roomID,
		FromKeyEpoch:      1,
		ToKeyEpoch:        2,
		NewRoomSecret:     base64.RawURLEncoding.EncodeToString(secret2),
		RevokedPeerIDs:    []string{"peer-removed"},
		RotatedByDeviceID: "peer-owner",
		RotatedAtMs:       1_766_728_800_000,
	}
	frame, err := EncodeRoomKeyRotation(secret1, rotation)
	if err != nil {
		t.Fatalf("EncodeRoomKeyRotation: %v", err)
	}
	decoded, err := DecodeRoomKeyRotation(bytes.NewReader(frame), secret1, 1)
	if err != nil {
		t.Fatalf("DecodeRoomKeyRotation: %v", err)
	}
	if decoded.ToKeyEpoch != 2 || len(decoded.RevokedPeerIDs) != 1 || decoded.RevokedPeerIDs[0] != "peer-removed" {
		t.Fatalf("unexpected decoded rotation: %+v", decoded)
	}
	// Wrong key epoch must fail MAC verification!
	if _, err := DecodeRoomKeyRotation(bytes.NewReader(frame), secret1, 2); err == nil {
		t.Fatal("expected epoch 2 verification to reject epoch 1 frame")
	}
}
