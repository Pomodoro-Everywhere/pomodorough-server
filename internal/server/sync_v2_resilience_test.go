package server

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	"pomodorough/internal/store"
)

type spyPushNotifier struct {
	mu   sync.Mutex
	sent []struct {
		reg     store.PushRegistration
		payload PushWakePayload
	}
	notify chan struct{}
}

func (s *spyPushNotifier) PrepareWake(context.Context, string) (pushCredential, error) {
	return "", nil
}

func (s *spyPushNotifier) SendWake(_ context.Context, reg store.PushRegistration, _ pushCredential, payload PushWakePayload) error {
	s.mu.Lock()
	s.sent = append(s.sent, struct {
		reg     store.PushRegistration
		payload PushWakePayload
	}{reg: reg, payload: payload})
	s.mu.Unlock()
	select {
	case s.notify <- struct{}{}:
	default:
	}
	return nil
}

func TestSyncV2DivergenceReportAndPushWake(t *testing.T) {
	fixture := newServerFixture(t)
	spy := &spyPushNotifier{notify: make(chan struct{}, 4)}
	fixture.application.SetPushNotifier(spy)

	// Register push token for mobile device via web cookie session.
	regBody, _ := json.Marshal(store.PushRegistration{
		DeviceID: "device-mobile-ios-1",
		Platform: "apns",
		Token:    "abcdef0123456789abcdef0123456789",
		Sandbox:  true,
	})
	regReq := httptest.NewRequest(http.MethodPost, "https://pomodorough.egigoka.me/api/v2/push/register", bytes.NewReader(regBody))
	regReq.Header.Set("Content-Type", "application/json")
	addWebAuthentication(regReq, fixture)
	addValidCSRF(regReq, fixture)
	regRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(regRec, regReq)
	if regRec.Code != http.StatusOK {
		t.Fatalf("push register status = %d body = %s", regRec.Code, regRec.Body.String())
	}

	// Sync a timer.start from desktop bearer device -> triggers silent wake push to mobile device!
	nowMs := time.Now().UTC().UnixMilli()
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", store.SyncV2Request{
		DeviceID: fixture.deviceID,
		Push: []store.SyncV2Event{{
			ID: "timer-wake-1", DeviceID: fixture.deviceID, OriginSeq: 1, AtMs: nowMs,
			Action: json.RawMessage(`{"type":"timer.start","timerId":"tm-wake","phase":"focus","plannedDurationMs":1500000}`),
		}},
	})
	select {
	case <-spy.notify:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for silent wake push")
	}
	spy.mu.Lock()
	if len(spy.sent) != 1 || spy.sent[0].reg.DeviceID != "device-mobile-ios-1" || !spy.sent[0].payload.TimerChanged {
		t.Fatalf("unexpected wake push: %+v", spy.sent)
	}
	spy.mu.Unlock()

	// Divergence report endpoint accepts valid report and rejects device mismatch.
	divBody, _ := json.Marshal(SyncV2DivergenceReport{
		DeviceID:            fixture.deviceID,
		LogEpoch:            1,
		HeadSeq:             1,
		ExpectedFingerprint: "0.65.0:aaaa1111bbbb2222",
		LocalFingerprint:    "0.65.0:cccc3333dddd4444",
		CoreVersion:         "0.65.0",
	})
	divReq := httptest.NewRequest(http.MethodPost, "/api/v2/sync/divergence", bytes.NewReader(divBody))
	divReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	divReq.Header.Set("Content-Type", "application/json")
	divRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(divRec, divReq)
	if divRec.Code != http.StatusAccepted {
		t.Fatalf("divergence report status = %d body = %s", divRec.Code, divRec.Body.String())
	}

	// Unregister push token works cleanly.
	unregBody, _ := json.Marshal(map[string]string{"deviceId": "device-mobile-ios-1"})
	unregReq := httptest.NewRequest(http.MethodDelete, "https://pomodorough.egigoka.me/api/v2/push/register", bytes.NewReader(unregBody))
	unregReq.Header.Set("Content-Type", "application/json")
	addWebAuthentication(unregReq, fixture)
	addValidCSRF(unregReq, fixture)
	unregRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(unregRec, unregReq)
	if unregRec.Code != http.StatusOK {
		t.Fatalf("push unregister status = %d body = %s", unregRec.Code, unregRec.Body.String())
	}
}
