package irohsync

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
)

const (
	InviteV3Prefix = "pomodorough3."
)

var frameDomainV3 = []byte("pomodorough-iroh-frame-v3\x00")

type InviteV3 struct {
	Version        int    `json:"v"`
	RoomID         string `json:"roomId"`
	KeyEpoch       uint64 `json:"keyEpoch"`
	RoomName       string `json:"roomName,omitempty"`
	EndpointTicket string `json:"endpointTicket"`
	RoomSecret     string `json:"roomSecret"`
}

type RoomKeyRotation struct {
	Type              string   `json:"type"`
	RoomID            string   `json:"roomId"`
	FromKeyEpoch      uint64   `json:"fromKeyEpoch"`
	ToKeyEpoch        uint64   `json:"toKeyEpoch"`
	NewRoomSecret     string   `json:"newRoomSecret"`
	RevokedPeerIDs    []string `json:"revokedPeerIds"`
	RotatedByDeviceID string   `json:"rotatedByDeviceId"`
	RotatedAtMs       int64    `json:"rotatedAtMs"`
}

func NewInviteV3(roomID string, keyEpoch uint64, roomName, endpointTicket string, secret []byte) (string, error) {
	if roomID == "" || keyEpoch < 1 {
		return "", errors.New("v3 invite requires roomId and positive keyEpoch")
	}
	if err := validateInviteFields(roomName, endpointTicket, secret); err != nil {
		return "", err
	}
	invite := InviteV3{
		Version:        VersionV3,
		RoomID:         roomID,
		KeyEpoch:       keyEpoch,
		RoomName:       roomName,
		EndpointTicket: endpointTicket,
		RoomSecret:     base64.RawURLEncoding.EncodeToString(secret),
	}
	body, err := json.Marshal(invite)
	if err != nil {
		return "", fmt.Errorf("encode v3 invite: %w", err)
	}
	return InviteV3Prefix + base64.RawURLEncoding.EncodeToString(body), nil
}

func ParseInviteV3(value string) (InviteV3, []byte, error) {
	if !strings.HasPrefix(value, InviteV3Prefix) {
		return InviteV3{}, nil, errors.New("invalid v3 invite prefix")
	}
	body, err := base64.RawURLEncoding.DecodeString(strings.TrimPrefix(value, InviteV3Prefix))
	if err != nil {
		return InviteV3{}, nil, errors.New("invalid v3 invite encoding")
	}
	var invite InviteV3
	if err := decodeStrictJSON(body, &invite); err != nil {
		return InviteV3{}, nil, fmt.Errorf("invalid v3 invite JSON: %w", err)
	}
	if invite.Version != VersionV3 || invite.RoomID == "" || invite.KeyEpoch < 1 {
		return InviteV3{}, nil, errors.New("unsupported or incomplete v3 invite")
	}
	secret, err := base64.RawURLEncoding.DecodeString(invite.RoomSecret)
	if err != nil {
		return InviteV3{}, nil, errors.New("invalid room secret encoding")
	}
	if err := validateInviteFields(invite.RoomName, invite.EndpointTicket, secret); err != nil {
		return InviteV3{}, nil, err
	}
	return invite, secret, nil
}

func EncodeEpochFrame(secret []byte, keyEpoch uint64, body []byte) ([]byte, error) {
	if len(secret) != 32 || keyEpoch < 1 {
		return nil, errors.New("epoch frame requires 32-byte secret and positive keyEpoch")
	}
	if len(body) == 0 || len(body) > MaxFrameBytes {
		return nil, errors.New("frame body length is outside limits")
	}
	mac := epochFrameMAC(secret, keyEpoch, body)
	frame := make([]byte, 4+sha256.Size+len(body))
	binary.BigEndian.PutUint32(frame[:4], uint32(len(body)))
	copy(frame[4:4+sha256.Size], mac)
	copy(frame[4+sha256.Size:], body)
	return frame, nil
}

func DecodeEpochFrame(reader io.Reader, secret []byte, keyEpoch uint64) ([]byte, error) {
	if len(secret) != 32 || keyEpoch < 1 {
		return nil, errors.New("epoch frame requires 32-byte secret and positive keyEpoch")
	}
	header := make([]byte, 4+sha256.Size)
	if _, err := io.ReadFull(reader, header); err != nil {
		return nil, fmt.Errorf("read frame header: %w", err)
	}
	size := binary.BigEndian.Uint32(header[:4])
	if size == 0 || size > MaxFrameBytes {
		return nil, errors.New("frame body length is outside limits")
	}
	body := make([]byte, size)
	if _, err := io.ReadFull(reader, body); err != nil {
		return nil, fmt.Errorf("read frame body: %w", err)
	}
	if !hmac.Equal(header[4:], epochFrameMAC(secret, keyEpoch, body)) {
		return nil, errors.New("epoch frame authentication failed")
	}
	if err := requireStreamEOF(reader); err != nil {
		return nil, err
	}
	return body, nil
}

func requireStreamEOF(reader io.Reader) error {
	var extra [1]byte
	for {
		n, err := reader.Read(extra[:])
		if n > 0 {
			return errors.New("trailing bytes after epoch frame")
		}
		if errors.Is(err, io.EOF) {
			return nil
		}
		if err != nil {
			return fmt.Errorf("verify epoch frame EOF: %w", err)
		}
	}
}

func validateRoomKeyRotation(rotation RoomKeyRotation, expectedFromEpoch uint64) error {
	if rotation.Type != "room_key_rotate" || strings.TrimSpace(rotation.RoomID) != rotation.RoomID || rotation.RoomID == "" {
		return errors.New("invalid room_key_rotate metadata")
	}
	if expectedFromEpoch < 1 || expectedFromEpoch == ^uint64(0) ||
		rotation.FromKeyEpoch != expectedFromEpoch || rotation.ToKeyEpoch != expectedFromEpoch+1 {
		return errors.New("invalid room key rotation epoch")
	}
	if strings.TrimSpace(rotation.RotatedByDeviceID) != rotation.RotatedByDeviceID || rotation.RotatedByDeviceID == "" || rotation.RotatedAtMs < 1 {
		return errors.New("incomplete room key rotation")
	}
	secret, err := base64.RawURLEncoding.DecodeString(rotation.NewRoomSecret)
	if err != nil || len(secret) != 32 {
		return errors.New("invalid newRoomSecret")
	}
	return nil
}

func EncodeRoomKeyRotation(oldSecret []byte, rotation RoomKeyRotation) ([]byte, error) {
	rotation.Type = "room_key_rotate"
	if err := validateRoomKeyRotation(rotation, rotation.FromKeyEpoch); err != nil {
		return nil, err
	}
	if rotation.RevokedPeerIDs == nil {
		rotation.RevokedPeerIDs = []string{}
	}
	body, err := json.Marshal(rotation)
	if err != nil {
		return nil, err
	}
	return EncodeEpochFrame(oldSecret, rotation.FromKeyEpoch, body)
}

func DecodeRoomKeyRotation(reader io.Reader, oldSecret []byte, currentKeyEpoch uint64) (RoomKeyRotation, error) {
	body, err := DecodeEpochFrame(reader, oldSecret, currentKeyEpoch)
	if err != nil {
		return RoomKeyRotation{}, err
	}
	var rotation RoomKeyRotation
	if err := decodeStrictJSON(body, &rotation); err != nil {
		return RoomKeyRotation{}, err
	}
	if err := validateRoomKeyRotation(rotation, currentKeyEpoch); err != nil {
		return RoomKeyRotation{}, err
	}
	return rotation, nil
}

func epochFrameMAC(secret []byte, keyEpoch uint64, body []byte) []byte {
	var epochBytes [8]byte
	binary.BigEndian.PutUint64(epochBytes[:], keyEpoch)
	mac := hmac.New(sha256.New, secret)
	mac.Write(frameDomainV3)
	mac.Write(epochBytes[:])
	mac.Write(body)
	return mac.Sum(nil)
}

func VerifyEpochFrameBytes(frame []byte, secret []byte, keyEpoch uint64) ([]byte, error) {
	return DecodeEpochFrame(bytes.NewReader(frame), secret, keyEpoch)
}
