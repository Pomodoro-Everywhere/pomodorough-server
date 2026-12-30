package store

import (
	"context"
	"crypto/ecdh"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
)

var ErrInvalidPushRegistration = errors.New("invalid push registration")

type PushRegistration struct {
	DeviceID    string `json:"deviceId"`
	Platform    string `json:"platform"`
	Token       string `json:"token"`
	Sandbox     bool   `json:"sandbox,omitempty"`
	UpdatedAtMs int64  `json:"updatedAtMs,omitempty"`
}

func (s *Store) UpsertPushRegistrationForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	reg PushRegistration,
	now time.Time,
) error {
	if err := validatePushRegistration(reg); err != nil {
		return err
	}
	_, err := withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		nowMs := max(now.UTC().UnixMilli(), int64(1))
		sandbox := 0
		if reg.Sandbox {
			sandbox = 1
		}
		_, execErr := db.ExecContext(
			ctx,
			`INSERT INTO push_registrations(device_id, platform, push_token, sandbox, updated_at_ms)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(device_id) DO UPDATE SET
			   platform = excluded.platform,
			   push_token = excluded.push_token,
			   sandbox = excluded.sandbox,
			   updated_at_ms = excluded.updated_at_ms`,
			reg.DeviceID, reg.Platform, reg.Token, sandbox, nowMs,
		)
		if execErr != nil {
			return struct{}{}, execErr
		}
		_, execErr = db.ExecContext(
			ctx,
			`DELETE FROM push_registrations
			 WHERE device_id NOT IN (
			   SELECT device_id FROM push_registrations ORDER BY updated_at_ms DESC LIMIT 64
			 )`,
		)
		return struct{}{}, execErr
	})
	return err
}

func (s *Store) DeletePushRegistrationForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	deviceID string,
) error {
	if len(deviceID) < 1 || len(deviceID) > 128 || strings.TrimSpace(deviceID) != deviceID {
		return fmt.Errorf("%w: invalid deviceId", ErrInvalidPushRegistration)
	}
	_, err := withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		_, execErr := db.ExecContext(ctx, `DELETE FROM push_registrations WHERE device_id = ?`, deviceID)
		return struct{}{}, execErr
	})
	return err
}

// DeletePushRegistrationIfUnchangedForGeneration deletes a registration that a
// provider rejected. It keeps a row the device registered again after reg was
// read, even with the same token, because the rejection does not cover that row.
func (s *Store) DeletePushRegistrationIfUnchangedForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	reg PushRegistration,
) error {
	_, err := withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		_, execErr := db.ExecContext(
			ctx,
			`DELETE FROM push_registrations
			 WHERE device_id = ? AND platform = ? AND push_token = ? AND sandbox = ? AND updated_at_ms = ?`,
			reg.DeviceID, reg.Platform, reg.Token, reg.Sandbox, reg.UpdatedAtMs,
		)
		return struct{}{}, execErr
	})
	return err
}

// livePushRegistrationQuery selects the devices that may be woken. A signed-out
// device keeps its registration row, so the query skips a device whose sessions
// are all revoked or expired. A registration with no device session, such as a
// browser's, has no sign-in state to check and stays listed. It takes the
// current time as its first argument.
const livePushRegistrationQuery = `SELECT p.device_id, p.platform, p.push_token, p.sandbox, p.updated_at_ms
	FROM push_registrations p
	LEFT JOIN devices d ON d.id = p.device_id
	WHERE d.revoked_at_ms IS NULL
	  AND (
	    NOT EXISTS (SELECT 1 FROM auth_sessions a WHERE a.device_id = p.device_id)
	    OR EXISTS (
	      SELECT 1 FROM auth_sessions a
	      WHERE a.device_id = p.device_id AND a.revoked_at_ms IS NULL AND a.expires_at_ms > ?
	    )
	  )`

// ListPushRegistrationsForGeneration returns the devices to wake. It reads the
// clock after it holds the account lock, because a session can expire while the
// call waits for that lock.
func (s *Store) ListPushRegistrationsForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	excludeDeviceID string,
	clock func() time.Time,
) ([]PushRegistration, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) ([]PushRegistration, error) {
		return queryPushRegistrations(
			ctx, db,
			livePushRegistrationQuery+` AND p.device_id != ? ORDER BY p.updated_at_ms DESC LIMIT 64`,
			clock().UTC().UnixMilli(), excludeDeviceID,
		)
	})
}

// LivePushRegistrationForGeneration reads one device again and reports false
// when it may no longer be woken. It reads the clock under the account lock too.
func (s *Store) LivePushRegistrationForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	deviceID string,
	clock func() time.Time,
) (PushRegistration, bool, error) {
	regs, err := withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) ([]PushRegistration, error) {
		return queryPushRegistrations(
			ctx, db, livePushRegistrationQuery+` AND p.device_id = ?`, clock().UTC().UnixMilli(), deviceID,
		)
	})
	if err != nil || len(regs) == 0 {
		return PushRegistration{}, false, err
	}
	return regs[0], true, nil
}

func queryPushRegistrations(ctx context.Context, db *sql.DB, query string, args ...any) ([]PushRegistration, error) {
	rows, err := db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var regs []PushRegistration
	for rows.Next() {
		var reg PushRegistration
		var sandbox int
		if err := rows.Scan(&reg.DeviceID, &reg.Platform, &reg.Token, &sandbox, &reg.UpdatedAtMs); err != nil {
			return nil, err
		}
		reg.Sandbox = sandbox != 0
		regs = append(regs, reg)
	}
	return regs, rows.Err()
}

func validatePushRegistration(reg PushRegistration) error {
	if len(reg.DeviceID) < 1 || len(reg.DeviceID) > 128 || strings.TrimSpace(reg.DeviceID) != reg.DeviceID {
		return fmt.Errorf("%w: invalid deviceId", ErrInvalidPushRegistration)
	}
	if reg.Platform != "apns" && reg.Platform != "fcm" && reg.Platform != "webpush" {
		return fmt.Errorf("%w: unsupported push platform", ErrInvalidPushRegistration)
	}
	if len(reg.Token) < 16 || len(reg.Token) > 4096 || strings.TrimSpace(reg.Token) != reg.Token {
		return fmt.Errorf("%w: invalid push token", ErrInvalidPushRegistration)
	}
	if reg.Platform == "apns" && !isHexToken(reg.Token) {
		return fmt.Errorf("%w: invalid apns device token", ErrInvalidPushRegistration)
	}
	if reg.Platform == "webpush" {
		return validateWebPushSubscription(reg.Token)
	}
	return nil
}

type WebPushSubscription struct {
	Endpoint string `json:"endpoint"`
	Keys     struct {
		P256dh string `json:"p256dh"`
		Auth   string `json:"auth"`
	} `json:"keys"`
}

func validateWebPushSubscription(raw string) error {
	var sub WebPushSubscription
	if err := json.Unmarshal([]byte(raw), &sub); err != nil {
		return fmt.Errorf("%w: invalid webpush subscription json", ErrInvalidPushRegistration)
	}
	if sub.Endpoint == "" || strings.TrimSpace(sub.Endpoint) != sub.Endpoint {
		return fmt.Errorf("%w: invalid webpush endpoint", ErrInvalidPushRegistration)
	}
	parsed, err := url.Parse(sub.Endpoint)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" {
		return fmt.Errorf("%w: invalid webpush endpoint", ErrInvalidPushRegistration)
	}
	if strings.TrimSpace(sub.Keys.P256dh) != sub.Keys.P256dh {
		return fmt.Errorf("%w: invalid webpush p256dh key", ErrInvalidPushRegistration)
	}
	pubBytes, err := decodeBase64URLRaw(sub.Keys.P256dh)
	if err != nil || len(pubBytes) != 65 {
		return fmt.Errorf("%w: invalid webpush p256dh key", ErrInvalidPushRegistration)
	}
	if _, err := ecdh.P256().NewPublicKey(pubBytes); err != nil {
		return fmt.Errorf("%w: invalid webpush p256dh point", ErrInvalidPushRegistration)
	}
	if strings.TrimSpace(sub.Keys.Auth) != sub.Keys.Auth {
		return fmt.Errorf("%w: invalid webpush auth secret", ErrInvalidPushRegistration)
	}
	authBytes, err := decodeBase64URLRaw(sub.Keys.Auth)
	if err != nil || len(authBytes) != 16 {
		return fmt.Errorf("%w: invalid webpush auth secret", ErrInvalidPushRegistration)
	}
	return nil
}

func decodeBase64URLRaw(value string) ([]byte, error) {
	trimmed := strings.TrimRight(strings.TrimSpace(value), "=")
	return base64.RawURLEncoding.DecodeString(trimmed)
}

func isHexToken(token string) bool {
	if len(token) < 32 || len(token) > 512 || len(token)%2 != 0 {
		return false
	}
	for i := 0; i < len(token); i++ {
		c := token[i]
		isDigit := c >= '0' && c <= '9'
		isHexLower := c >= 'a' && c <= 'f'
		isHexUpper := c >= 'A' && c <= 'F'
		if !isDigit && !isHexLower && !isHexUpper {
			return false
		}
	}
	return true
}
