package store

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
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
	// The snapshot keeps this digest in its segment reference, so it has no column here.
	TimerKeysSHA256 string          `json:"timerKeysSha256"`
	Segment         json.RawMessage `json:"segment"`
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
	return nil
}

// verifySyncV2Segments lets Core compare the bodies with their digests. Core hashes its own
// field order, so a hash of the JSON bytes does not equal sha256.
func verifySyncV2Segments(ctx context.Context, segments []SyncV2EmittedSegment) error {
	type coreRef struct {
		SyncV2HistorySegmentRef
		TimerKeysSHA256 string `json:"timerKeysSha256"`
	}
	refs := make([]coreRef, 0, len(segments))
	bodies := make([]json.RawMessage, 0, len(segments))
	for _, seg := range segments {
		if err := validateEmittedSegment(seg); err != nil {
			return err
		}
		refs = append(refs, coreRef{seg.SyncV2HistorySegmentRef, seg.TimerKeysSHA256})
		bodies = append(bodies, seg.Segment)
	}
	var verified struct {
		History      json.RawMessage `json:"history"`
		VerifiedRefs json.RawMessage `json:"verifiedRefs"`
	}
	payload := map[string]any{"segments": bodies, "expectedRefs": refs}
	if err := callAccountSharedCore(ctx, "eventLog.projectSegments.v1", payload, &verified); err != nil {
		return fmt.Errorf("%w: %w", ErrInvalidHistorySegment, err)
	}
	return nil
}

func persistSyncV2SegmentsTx(ctx context.Context, tx *sql.Tx, segments []SyncV2EmittedSegment) error {
	if len(segments) == 0 {
		return nil
	}
	if err := verifySyncV2Segments(ctx, segments); err != nil {
		return err
	}
	for _, seg := range segments {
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

func referencedSyncV2SegmentIDs(snapshot json.RawMessage) ([]string, error) {
	if len(snapshot) == 0 {
		return nil, nil
	}
	var sealed struct {
		HistorySegments map[string]json.RawMessage `json:"historySegments"`
	}
	if err := json.Unmarshal(snapshot, &sealed); err != nil {
		return nil, fmt.Errorf("decode snapshot segment references: %w", err)
	}
	return slices.Sorted(maps.Keys(sealed.HistorySegments)), nil
}

func loadSyncV2SegmentBodiesTx(ctx context.Context, tx *sql.Tx, segmentIDs []string) ([]json.RawMessage, error) {
	bodies := make([]json.RawMessage, 0, len(segmentIDs))
	for _, segmentID := range segmentIDs {
		var body string
		if err := tx.QueryRowContext(
			ctx, `SELECT body_json FROM sync_history_segments WHERE segment_id = ?`, segmentID,
		).Scan(&body); err != nil {
			return nil, fmt.Errorf("load history segment %s: %w", segmentID, err)
		}
		bodies = append(bodies, json.RawMessage(body))
	}
	return bodies, nil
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
