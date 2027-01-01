package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/sharedcore"
	"pomodorough/internal/store"
)

// makeTestHistorySegment lets Core seal one session, because Core verifies every stored segment.
// The second session stays in the snapshot as the current one.
func makeTestHistorySegment(t *testing.T, month string) store.SyncV2EmittedSegment {
	t.Helper()
	start, err := time.Parse("2006-01", month)
	if err != nil {
		t.Fatalf("parse month: %v", err)
	}
	event := func(seq int64, at time.Time, action string) map[string]any {
		return map[string]any{
			"id": fmt.Sprintf("seal-%d", seq), "deviceId": "seal-device", "originSeq": seq, "seq": seq,
			"atMs": at.UnixMilli(), "action": json.RawMessage(action),
		}
	}
	payload, err := json.Marshal(map[string]any{
		"events": []any{
			event(1, start.Add(time.Hour), `{"type":"timer.start","timerId":"tm-1","phase":"focus","plannedDurationMs":1500000}`),
			event(2, start.Add(time.Hour+25*time.Minute), `{"type":"timer.finish","timerId":"tm-1"}`),
			event(3, start.AddDate(0, 1, 1), `{"type":"timer.start","timerId":"tm-current","phase":"focus","plannedDurationMs":1500000}`),
		},
		"compactedUpToSeq": 3, "nowMs": start.AddDate(0, 2, 0).UnixMilli(),
		"sealHistoryBeforeMs": start.AddDate(0, 1, 0).UnixMilli(),
	})
	if err != nil {
		t.Fatalf("encode compaction: %v", err)
	}
	core, err := sharedcore.Default(t.Context())
	if err != nil {
		t.Fatalf("shared core: %v", err)
	}
	output, err := core.Call(t.Context(), "eventLog.compact.v1", payload)
	if err != nil {
		t.Fatalf("seal session: %v", err)
	}
	var sealed struct {
		Value struct {
			EmittedSegments []store.SyncV2EmittedSegment `json:"emittedSegments"`
		} `json:"value"`
	}
	if err := json.Unmarshal(output, &sealed); err != nil || len(sealed.Value.EmittedSegments) != 1 {
		t.Fatalf("sealed segments: err=%v output=%s", err, output)
	}
	return sealed.Value.EmittedSegments[0]
}

func TestSyncV2SegmentsEndpointsAndCompactedSeq(t *testing.T) {
	fixture := newServerFixture(t)
	ctx := context.Background()
	seg := makeTestHistorySegment(t, "2025-01")
	if err := fixture.application.store.PutSyncV2HistorySegmentsForGeneration(
		ctx, fixture.userID, 1, []store.SyncV2EmittedSegment{seg},
	); err != nil {
		t.Fatalf("put segment: %v", err)
	}

	// Tampered digest fails closed.
	badSeg := seg
	badSeg.Segment = bytes.ReplaceAll(seg.Segment, []byte(`"tm-1"`), []byte(`"tm-2"`))
	if err := fixture.application.store.PutSyncV2HistorySegmentsForGeneration(
		ctx, fixture.userID, 1, []store.SyncV2EmittedSegment{badSeg},
	); !errors.Is(err, store.ErrInvalidHistorySegment) {
		t.Fatalf("expected digest mismatch error for tampered segment, got %v", err)
	}

	// List segments returns metadata ref.
	listReq := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments", nil)
	listReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	listRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("list segments status=%d body=%s", listRec.Code, listRec.Body.String())
	}
	var listed struct {
		Segments []store.SyncV2HistorySegmentRef `json:"segments"`
	}
	if err := json.Unmarshal(listRec.Body.Bytes(), &listed); err != nil || len(listed.Segments) != 1 || listed.Segments[0].SegmentID != seg.SegmentID {
		t.Fatalf("unexpected listed segments: %+v err=%v", listed, err)
	}

	// Fetch segment returns immutable JSON body + ETag.
	getReq := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments/"+seg.SegmentID, nil)
	getReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	getRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(getRec, getReq)
	if getRec.Code != http.StatusOK {
		t.Fatalf("get segment status=%d body=%s", getRec.Code, getRec.Body.String())
	}
	if getRec.Header().Get("ETag") != `"`+seg.SHA256+`"` {
		t.Fatalf("unexpected ETag: %q", getRec.Header().Get("ETag"))
	}
	if getRec.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("unexpected Cache-Control: %q", getRec.Header().Get("Cache-Control"))
	}
	if string(getRec.Body.Bytes()) != string(seg.Segment) {
		t.Fatalf("body mismatch: got %s", getRec.Body.String())
	}

	// Bad ID returns 400; unknown valid ID returns 404.
	badIDReq := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments/not-valid", nil)
	badIDReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	badIDRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(badIDRec, badIDReq)
	if badIDRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for bad segmentId, got %d", badIDRec.Code)
	}
	missReq := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments/2025-02:0123456789abcdef", nil)
	missReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	missRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(missRec, missReq)
	if missRec.Code != http.StatusNotFound {
		t.Fatalf("expected 404 for unknown segmentId, got %d", missRec.Code)
	}

	// SyncV2Response exposes compactedSeq after server compaction.
	nowMs := time.Now().UTC().UnixMilli()
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", store.SyncV2Request{
		DeviceID: fixture.deviceID,
		Push: []store.SyncV2Event{
			{ID: "ev-seg-1", DeviceID: fixture.deviceID, OriginSeq: 1, AtMs: nowMs - 2000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)},
			{ID: "ev-seg-2", DeviceID: fixture.deviceID, OriginSeq: 2, AtMs: nowMs - 1000, Action: json.RawMessage(`{"type":"pref.autoStart","enabled":false}`)},
		},
	})
	compacted, err := fixture.application.store.CompactSyncV2ForGeneration(ctx, fixture.userID, 1, time.Now(), store.CompactionPolicy{
		TriggerRowCount: 2, MinTailEvents: 1, MaxUncompactedRows: 2, ActiveDeviceWindow: time.Hour,
	})
	if err != nil || compacted < 1 {
		t.Fatalf("compact failed: compacted=%d err=%v", compacted, err)
	}
	resp := postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", store.SyncV2Request{
		DeviceID: fixture.deviceID, AfterSeq: 2,
	})
	if resp.CompactedSeq != compacted {
		t.Fatalf("expected compactedSeq=%d in response, got %d", compacted, resp.CompactedSeq)
	}

	// Reset clears history segments for the discarded epoch.
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync/reset", store.SyncV2ResetRequest{
		DeviceID: fixture.deviceID, ExpectedLogEpoch: 1, Push: []store.SyncV2Event{},
	})
	refsAfter, err := fixture.application.store.ListSyncV2HistorySegmentsForGeneration(ctx, fixture.userID, 1)
	if err != nil || len(refsAfter) != 0 {
		t.Fatalf("expected segments cleared after reset, got %+v err=%v", refsAfter, err)
	}
}

func TestSyncV2SegmentCookieAccountSwitchDoesNotLeakPriorAccount(t *testing.T) {
	fixture := newServerFixture(t)
	ctx := context.Background()
	seg := makeTestHistorySegment(t, "2025-03")
	if err := fixture.application.store.PutSyncV2HistorySegmentsForGeneration(
		ctx, fixture.userID, 1, []store.SyncV2EmittedSegment{seg},
	); err != nil {
		t.Fatalf("put segment: %v", err)
	}

	// Account A fetches via web session cookie; response must be no-store.
	reqA := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments/"+seg.SegmentID, nil)
	reqA.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: fixture.webToken})
	recA := httptest.NewRecorder()
	fixture.handler.ServeHTTP(recA, reqA)
	if recA.Code != http.StatusOK || recA.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("account A status=%d cache-control=%q", recA.Code, recA.Header().Get("Cache-Control"))
	}

	// Switch to Account B cookie on the same segment URL; must not receive Account A's segment.
	otherUserID := "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	otherDB, err := fixture.application.store.OpenUser(ctx, otherUserID)
	if err != nil {
		t.Fatalf("open other user: %v", err)
	}
	otherSeed, err := seedServerFixtureAccount(otherDB, otherUserID, time.Now().UTC())
	_ = otherDB.Close()
	if err != nil {
		t.Fatalf("seed other user: %v", err)
	}
	reqB := httptest.NewRequest(http.MethodGet, "/api/v2/sync/segments/"+seg.SegmentID, nil)
	reqB.AddCookie(&http.Cookie{Name: authn.WebSessionCookie, Value: otherSeed.webToken})
	recB := httptest.NewRecorder()
	fixture.handler.ServeHTTP(recB, reqB)
	if recB.Code != http.StatusNotFound {
		t.Fatalf("expected 404 after account switch, got %d body=%s", recB.Code, recB.Body.String())
	}
}
