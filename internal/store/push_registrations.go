package store

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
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

func (s *Store) ListPushRegistrationsForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	excludeDeviceID string,
) ([]PushRegistration, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) ([]PushRegistration, error) {
		rows, err := db.QueryContext(
			ctx,
			`SELECT p.device_id, p.platform, p.push_token, p.sandbox, p.updated_at_ms
			 FROM push_registrations p
			 LEFT JOIN devices d ON d.id = p.device_id
			 WHERE p.device_id != ? AND (d.revoked_at_ms IS NULL)
			 ORDER BY p.updated_at_ms DESC
			 LIMIT 64`,
			excludeDeviceID,
		)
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
	})
}

func validatePushRegistration(reg PushRegistration) error {
	if len(reg.DeviceID) < 1 || len(reg.DeviceID) > 128 || strings.TrimSpace(reg.DeviceID) != reg.DeviceID {
		return fmt.Errorf("%w: invalid deviceId", ErrInvalidPushRegistration)
	}
	if reg.Platform != "apns" && reg.Platform != "fcm" {
		return fmt.Errorf("%w: unsupported push platform", ErrInvalidPushRegistration)
	}
	if len(reg.Token) < 16 || len(reg.Token) > 4096 || strings.TrimSpace(reg.Token) != reg.Token {
		return fmt.Errorf("%w: invalid push token", ErrInvalidPushRegistration)
	}
	if reg.Platform == "apns" && !isHexToken(reg.Token) {
		return fmt.Errorf("%w: invalid apns device token", ErrInvalidPushRegistration)
	}
	return nil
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
