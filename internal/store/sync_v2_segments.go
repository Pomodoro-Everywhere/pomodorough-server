package store

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

var (
	ErrInvalidHistorySegment  = errors.New("invalid history segment")
	ErrHistorySegmentNotFound = errors.New("history segment not found")
)

type SyncV2HistorySegmentRef struct {
	SegmentID    string `json:"segmentId"`
	Month        string `json:"month"`
	SHA256       string `json:"sha256"`
	SessionCount int    `json:"sessionCount"`
	MinEndedAtMs int64  `json:"minEndedAtMs"`
	MaxEndedAtMs int64  `json:"maxEndedAtMs"`
}

type SyncV2EmittedSegment struct {
	SyncV2HistorySegmentRef
	Segment json.RawMessage `json:"segment"`
}

type SyncV2HistorySegmentRecord struct {
	SyncV2HistorySegmentRef
	Body json.RawMessage
}

func ValidateHistorySegmentID(segmentID string) error {
	if len(segmentID) != 24 || segmentID[4] != '-' || segmentID[7] != ':' {
		return fmt.Errorf("%w: invalid segmentId format", ErrInvalidHistorySegment)
	}
	if !isValidSegmentMonth(segmentID[:7]) || !isLowerHex(segmentID[8:]) {
		return fmt.Errorf("%w: invalid segmentId", ErrInvalidHistorySegment)
	}
	return nil
}

func validateEmittedSegment(seg SyncV2EmittedSegment) error {
	if err := ValidateHistorySegmentID(seg.SegmentID); err != nil {
		return err
	}
	if seg.Month != seg.SegmentID[:7] {
		return fmt.Errorf("%w: month mismatch", ErrInvalidHistorySegment)
	}
	if len(seg.SHA256) != 64 || !isLowerHex(seg.SHA256) || seg.SegmentID[8:] != seg.SHA256[:16] {
		return fmt.Errorf("%w: sha256 mismatch", ErrInvalidHistorySegment)
	}
	if seg.SessionCount < 1 || seg.MinEndedAtMs < 1 || seg.MaxEndedAtMs < seg.MinEndedAtMs || seg.MaxEndedAtMs > MaxSafeRevision {
		return fmt.Errorf("%w: invalid metadata", ErrInvalidHistorySegment)
	}
	sum := sha256.Sum256(seg.Segment)
	if hex.EncodeToString(sum[:]) != seg.SHA256 {
		return fmt.Errorf("%w: digest does not match body", ErrInvalidHistorySegment)
	}
	return nil
}

func persistSyncV2SegmentsTx(ctx context.Context, tx *sql.Tx, segments []SyncV2EmittedSegment) error {
	for _, seg := range segments {
		if err := validateEmittedSegment(seg); err != nil {
			return err
		}
		if _, err := tx.ExecContext(
			ctx,
			`INSERT OR IGNORE INTO sync_history_segments(
				segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json
			) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			seg.SegmentID, seg.Month, seg.SHA256, seg.SessionCount,
			seg.MinEndedAtMs, seg.MaxEndedAtMs, string(seg.Segment),
		); err != nil {
			return fmt.Errorf("persist history segment %s: %w", seg.SegmentID, err)
		}
	}
	return nil
}

func (s *Store) PutSyncV2HistorySegmentsForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	segments []SyncV2EmittedSegment,
) error {
	_, err := withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (struct{}, error) {
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			return struct{}{}, err
		}
		defer tx.Rollback()
		if err := persistSyncV2SegmentsTx(ctx, tx, segments); err != nil {
			return struct{}{}, err
		}
		return struct{}{}, tx.Commit()
	})
	return err
}

func (s *Store) GetSyncV2HistorySegmentForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
	segmentID string,
) (SyncV2HistorySegmentRecord, error) {
	if err := ValidateHistorySegmentID(segmentID); err != nil {
		return SyncV2HistorySegmentRecord{}, err
	}
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) (SyncV2HistorySegmentRecord, error) {
		var rec SyncV2HistorySegmentRecord
		var body string
		err := db.QueryRowContext(
			ctx,
			`SELECT segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms, body_json
			 FROM sync_history_segments WHERE segment_id = ?`,
			segmentID,
		).Scan(&rec.SegmentID, &rec.Month, &rec.SHA256, &rec.SessionCount, &rec.MinEndedAtMs, &rec.MaxEndedAtMs, &body)
		if errors.Is(err, sql.ErrNoRows) {
			return SyncV2HistorySegmentRecord{}, ErrHistorySegmentNotFound
		}
		if err != nil {
			return SyncV2HistorySegmentRecord{}, err
		}
		rec.Body = json.RawMessage(body)
		return rec, nil
	})
}

func (s *Store) ListSyncV2HistorySegmentsForGeneration(
	ctx context.Context,
	userID string,
	generation int64,
) ([]SyncV2HistorySegmentRef, error) {
	return withAccountGeneration(s, ctx, userID, generation, func(db *sql.DB) ([]SyncV2HistorySegmentRef, error) {
		rows, err := db.QueryContext(
			ctx,
			`SELECT segment_id, month, sha256, session_count, min_ended_at_ms, max_ended_at_ms
			 FROM sync_history_segments ORDER BY month ASC, segment_id ASC`,
		)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		refs := make([]SyncV2HistorySegmentRef, 0)
		for rows.Next() {
			var ref SyncV2HistorySegmentRef
			if err := rows.Scan(&ref.SegmentID, &ref.Month, &ref.SHA256, &ref.SessionCount, &ref.MinEndedAtMs, &ref.MaxEndedAtMs); err != nil {
				return nil, err
			}
			refs = append(refs, ref)
		}
		return refs, rows.Err()
	})
}

func isValidSegmentMonth(month string) bool {
	if len(month) != 7 || month[4] != '-' {
		return false
	}
	for _, i := range []int{0, 1, 2, 3, 5, 6} {
		if month[i] < '0' || month[i] > '9' {
			return false
		}
	}
	m := int(month[5]-'0')*10 + int(month[6]-'0')
	return m >= 1 && m <= 12
}

func isLowerHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return len(s) > 0
}
