package server

import (
	"bufio"
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"pomodorough/internal/store"
)

func TestSyncV2StreamFollowsWritesAndEmptyReset(t *testing.T) {
	f := newServerFixture(t)
	server := httptest.NewServer(f.handler)
	defer server.Close()
	req, err := http.NewRequest(http.MethodGet, server.URL+"/api/v2/stream", nil)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+f.accessToken)
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		t.Fatalf("stream status %d", res.StatusCode)
	}
	scanner := bufio.NewScanner(res.Body)
	check := func(want string) {
		t.Helper()
		for _, line := range []string{"event: head", "data: " + want, ""} {
			if !scanner.Scan() || scanner.Text() != line {
				t.Fatalf("want %q, got %q: %v", line, scanner.Text(), scanner.Err())
			}
		}
	}
	check(`{"logEpoch":1,"headSeq":0}`)
	postSyncV2Bearer(t, f.handler, f.accessToken, "/api/v2/sync", store.SyncV2Request{
		DeviceID: f.deviceID, ExpectedLogEpoch: 1, Push: []store.SyncV2Event{{
			ID: "stream-event", DeviceID: f.deviceID, OriginSeq: 1, AtMs: time.Now().UnixMilli(),
			Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`),
		}},
	})
	check(`{"logEpoch":1,"headSeq":1}`)
	postSyncV2Bearer(t, f.handler, f.accessToken, "/api/v2/sync/reset", store.SyncV2ResetRequest{
		DeviceID: f.deviceID, ExpectedLogEpoch: 1,
	})
	check(`{"logEpoch":2,"headSeq":0}`)
}

func TestSyncV2HTTPFingerprintArrivesAfterTheBackgroundReplay(t *testing.T) {
	fixture := newServerFixture(t)
	first := postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", store.SyncV2Request{
		DeviceID: fixture.deviceID, IncludeFingerprint: true, Push: []store.SyncV2Event{{
			ID: "fingerprint-event", DeviceID: fixture.deviceID, OriginSeq: 1, AtMs: time.Now().UnixMilli(),
			Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`),
		}},
	})
	if first.HeadSeq != 1 || first.Fingerprint != "" {
		t.Fatalf("first page: head = %d, fingerprint = %q", first.HeadSeq, first.Fingerprint)
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		idle := postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", store.SyncV2Request{
			DeviceID: fixture.deviceID, AfterSeq: 1, IncludeFingerprint: true,
		})
		if idle.Fingerprint != "" {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("no fingerprint after the background replay")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestSyncV2HTTPDeltaAndResetEndpoints(t *testing.T) {
	fixture := newServerFixture(t)
	deviceA := fixture.deviceID
	deviceB := "device-http-v2-b"
	tokenA := fixture.accessToken
	nowMs := time.Now().UTC().UnixMilli()

	pushReq := store.SyncV2Request{
		DeviceID: deviceA,
		AfterSeq: 0,
		Push: []store.SyncV2Event{
			{
				ID:        "http-ev-1",
				DeviceID:  deviceA,
				OriginSeq: 1,
				AtMs:      nowMs - 2000,
				Action:    json.RawMessage(`{"type":"pref.autoStart","enabled":true}`),
			},
			{
				ID:        "http-ev-2",
				DeviceID:  deviceA,
				OriginSeq: 2,
				AtMs:      nowMs - 1000,
				Action:    json.RawMessage(`{"type":"pref.duration","phase":"focus","durationMs":1800000}`),
			},
		},
	}

	resA := postSyncV2Bearer(t, fixture.handler, tokenA, "/api/v2/sync", pushReq)
	if resA.HeadSeq != 2 || len(resA.Acks) != 2 || resA.Acks[0].Status != "accepted" {
		t.Fatalf("unexpected resA: %+v", resA)
	}

	// Bearer token for deviceA must reject deviceB with 403.
	mismatchBody, _ := json.Marshal(store.SyncV2Request{DeviceID: deviceB, AfterSeq: 0})
	mismatchReq := httptest.NewRequest(http.MethodPost, "/api/v2/sync", bytes.NewReader(mismatchBody))
	mismatchReq.Header.Set("Authorization", "Bearer "+tokenA)
	mismatchReq.Header.Set("Content-Type", "application/json")
	mismatchRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(mismatchRec, mismatchReq)
	if mismatchRec.Code != http.StatusForbidden {
		t.Fatalf("device mismatch status = %d, want 403", mismatchRec.Code)
	}

	// Web cookie session for deviceB pulls incremental delta from seq 0, then seq 2 -> empty.
	resB1 := postSyncV2Cookie(t, fixture, "/api/v2/sync", store.SyncV2Request{
		DeviceID: deviceB, AfterSeq: 0,
	})
	if len(resB1.Events) != 2 || resB1.HeadSeq != 2 || (len(resB1.Snapshot) != 0 && string(resB1.Snapshot) != "null") {
		t.Fatalf("unexpected resB1: %+v", resB1)
	}
	resB2 := postSyncV2Cookie(t, fixture, "/api/v2/sync", store.SyncV2Request{
		DeviceID: deviceB, AfterSeq: 2, ExpectedLogEpoch: resB1.LogEpoch,
	})
	if len(resB2.Events) != 0 || resB2.Reset {
		t.Fatalf("expected empty delta on resB2, got %+v", resB2)
	}

	// Reset increments logEpoch and propagates reset=true to deviceB.
	resetRes := postSyncV2Bearer(t, fixture.handler, tokenA, "/api/v2/sync/reset", store.SyncV2ResetRequest{
		DeviceID: deviceA,
		Push: []store.SyncV2Event{
			{
				ID:        "http-reset-1",
				DeviceID:  deviceA,
				OriginSeq: 1,
				AtMs:      nowMs,
				Action:    json.RawMessage(`{"type":"pref.autoStart","enabled":false}`),
			},
		},
	})
	if !resetRes.Reset || resetRes.LogEpoch != 2 {
		t.Fatalf("unexpected resetRes: %+v", resetRes)
	}
	resB3 := postSyncV2Cookie(t, fixture, "/api/v2/sync", store.SyncV2Request{
		DeviceID: deviceB, AfterSeq: 2, ExpectedLogEpoch: 1,
	})
	if !resB3.Reset || resB3.LogEpoch != 2 || len(resB3.Events) != 1 || resB3.Events[0].ID != "http-reset-1" {
		t.Fatalf("expected reset propagation on resB3, got %+v", resB3)
	}
}

func postSyncV2Bearer(t *testing.T, handler http.Handler, bearer, path string, payload any) store.SyncV2Result {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST %s status = %d, body = %s", path, rec.Code, rec.Body.String())
	}
	var out store.SyncV2Result
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode SyncV2Result: %v", err)
	}
	return out
}

func postSyncV2Cookie(t *testing.T, fixture serverFixture, path string, payload any) store.SyncV2Result {
	t.Helper()
	body, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal payload: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "https://pomodorough.egigoka.me"+path, bytes.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	addWebAuthentication(req, fixture)
	addValidCSRF(req, fixture)
	rec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST %s (cookie) status = %d, body = %s", path, rec.Code, rec.Body.String())
	}
	var out store.SyncV2Result
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode SyncV2Result: %v", err)
	}
	return out
}

func TestSyncV2HTTPRestoreAfterReset(t *testing.T) {
	f := newServerFixture(t)
	event := func(id string) []store.SyncV2Event {
		return []store.SyncV2Event{{ID: id, DeviceID: f.deviceID, OriginSeq: 1, AtMs: time.Now().UnixMilli(),
			Action: json.RawMessage(`{"type":"pref.autoStart","enabled":true}`)}}
	}
	call := func(method, path string, payload any) *httptest.ResponseRecorder {
		t.Helper()
		body, err := json.Marshal(payload)
		if err != nil {
			t.Fatal(err)
		}
		request := httptest.NewRequest(method, path, bytes.NewReader(body))
		request.Header.Set("Authorization", "Bearer "+f.accessToken)
		request.Header.Set("Content-Type", "application/json")
		recorder := httptest.NewRecorder()
		f.handler.ServeHTTP(recorder, request)
		return recorder
	}
	postSyncV2Bearer(t, f.handler, f.accessToken, "/api/v2/sync", store.SyncV2Request{DeviceID: f.deviceID, Push: event("kept")})
	postSyncV2Bearer(t, f.handler, f.accessToken, "/api/v2/sync/reset", store.SyncV2ResetRequest{DeviceID: f.deviceID, Push: event("fresh")})

	var listed struct {
		Archives []store.SyncV2Archive `json:"archives"`
	}
	list := call(http.MethodGet, "/api/v2/sync/archives", nil)
	if err := json.Unmarshal(list.Body.Bytes(), &listed); err != nil || list.Code != http.StatusOK ||
		len(listed.Archives) != 1 || listed.Archives[0].LogEpoch != 1 || listed.Archives[0].EventCount != 1 {
		t.Fatalf("archives = %d %s, %v", list.Code, list.Body, err)
	}
	restore := store.SyncV2RestoreRequest{DeviceID: f.deviceID, ArchivedLogEpoch: 1, ExpectedLogEpoch: 2}
	for _, test := range []struct {
		change func(*store.SyncV2RestoreRequest)
		want   int
	}{
		{func(r *store.SyncV2RestoreRequest) { r.DeviceID = "another-device-1" }, http.StatusForbidden},
		{func(r *store.SyncV2RestoreRequest) { r.ArchivedLogEpoch = 7 }, http.StatusNotFound},
		{func(r *store.SyncV2RestoreRequest) { r.ExpectedLogEpoch = 1 }, http.StatusConflict},
	} {
		request := restore
		test.change(&request)
		if got := call(http.MethodPost, "/api/v2/sync/restore", request); got.Code != test.want {
			t.Fatalf("restore %+v = %d %s, want %d", request, got.Code, got.Body, test.want)
		}
	}
	page := postSyncV2Bearer(t, f.handler, f.accessToken, "/api/v2/sync/restore", restore)
	if !page.Reset || page.LogEpoch != 3 || len(page.Events) != 1 || page.Events[0].ID != "kept" {
		t.Fatalf("restored page = %+v", page)
	}
}
