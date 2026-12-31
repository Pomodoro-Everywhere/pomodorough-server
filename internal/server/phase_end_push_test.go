package server

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"pomodorough/internal/store"
)

const phaseEndTestPlanMs = int64(25 * 60 * 1000)

type phaseEndHarness struct {
	fixture   serverFixture
	target    accountTarget
	scheduler *phaseEndScheduler
	announced []store.PhaseEnd
	seq       int64
}

// newPhaseEndHarness builds a scheduler without its goroutine, so a test calls
// refresh itself and sees at once whether a phase end was announced.
func newPhaseEndHarness(t *testing.T) *phaseEndHarness {
	t.Helper()
	fixture := newServerFixture(t)
	h := &phaseEndHarness{fixture: fixture, target: accountTarget{userID: fixture.userID, generation: 1}}
	h.restart(t)
	registerTestPush(t, fixture, "browser-1", "webpush")
	return h
}

func (h *phaseEndHarness) restart(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h.scheduler = &phaseEndScheduler{
		store:    h.fixture.application.store,
		announce: func(_ accountTarget, end store.PhaseEnd) { h.announced = append(h.announced, end) },
		ctx:      ctx,
		cancel:   cancel,
		changed:  make(map[accountTarget]struct{}),
		accounts: make(map[accountTarget]*phaseEndAccount),
	}
	h.scheduler.loadAccounts()
}

func (h *phaseEndHarness) record(t *testing.T, at time.Time, action string) {
	t.Helper()
	h.seq++
	postSyncV2Bearer(t, h.fixture.handler, h.fixture.accessToken, "/api/v2/sync", phaseEndRequest(h.fixture, h.seq, at, action))
}

func (h *phaseEndHarness) refresh(t *testing.T, wantAnnounced int) *phaseEndAccount {
	t.Helper()
	h.scheduler.refresh(h.target)
	account := h.scheduler.accounts[h.target]
	if account != nil && account.failures != 0 {
		_, err := h.scheduler.store.PhaseEndsForGeneration(context.Background(), h.target.userID, h.target.generation, time.Now(), phaseEndLookback)
		t.Fatalf("the phase end schedule could not be read: %v", err)
	}
	if len(h.announced) != wantAnnounced {
		t.Fatalf("announced %+v, want %d phase ends", h.announced, wantAnnounced)
	}
	return account
}

func phaseEndRequest(fixture serverFixture, seq int64, at time.Time, action string) store.SyncV2Request {
	return store.SyncV2Request{
		DeviceID: fixture.deviceID,
		Push: []store.SyncV2Event{{
			ID: fmt.Sprintf("phase-end-%d", seq), DeviceID: fixture.deviceID, OriginSeq: seq,
			AtMs: at.UnixMilli(), Action: json.RawMessage(action),
		}},
	}
}

func registerTestPush(t *testing.T, fixture serverFixture, deviceID, platform string) {
	t.Helper()
	address := "registration-" + deviceID
	if platform == "webpush" {
		address = testBrowserSubscription(t)
	}
	err := fixture.application.store.UpsertPushRegistrationForGeneration(context.Background(), fixture.userID, 1,
		store.PushRegistration{DeviceID: deviceID, Platform: platform, Token: address}, time.Now())
	if err != nil {
		t.Fatalf("register %s: %v", platform, err)
	}
}

func testBrowserSubscription(t *testing.T) string {
	t.Helper()
	key, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	encoded, err := json.Marshal(map[string]any{
		"endpoint": "https://push.example.com/v1/browser",
		"keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()),
			"auth":   base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return string(encoded)
}

func startAction(phase string) string {
	return fmt.Sprintf(`{"type":"timer.start","timerId":"tm-phase","phase":%q,"plannedDurationMs":%d}`, phase, phaseEndTestPlanMs)
}

func planAgo(extra time.Duration) time.Time {
	return time.Now().Add(-time.Duration(phaseEndTestPlanMs)*time.Millisecond - extra)
}

func TestPhaseEndIsAnnouncedOnceWhenTheTimerRunsOut(t *testing.T) {
	for _, phase := range []string{"focus", "short_break", "long_break"} {
		t.Run(phase, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.refresh(t, 0)
			startedAt := planAgo(5 * time.Second)
			h.record(t, startedAt, startAction(phase))
			account := h.refresh(t, 1)
			want := store.PhaseEnd{TimerID: "tm-phase", Phase: phase, EndsAtMs: startedAt.UnixMilli() + phaseEndTestPlanMs}
			if h.announced[0] != want || !account.due.IsZero() {
				t.Fatalf("announced %+v, want %+v; next due %v", h.announced[0], want, account.due)
			}
			h.refresh(t, 1)
			// The app records the end that the server already announced.
			h.record(t, time.Now(), `{"type":"timer.finish","timerId":"tm-phase"}`)
			h.refresh(t, 1)
		})
	}
}

func TestRunningTimerIsScheduledForItsEnd(t *testing.T) {
	h := newPhaseEndHarness(t)
	startedAt := time.Now().Add(-time.Minute)
	h.record(t, startedAt, startAction("focus"))
	account := h.refresh(t, 0)
	if want := startedAt.UnixMilli() + phaseEndTestPlanMs; account.due.UnixMilli() != want {
		t.Fatalf("due at %d, want %d", account.due.UnixMilli(), want)
	}
}

func TestTimerStoppedBeforeItsEndIsNotAnnounced(t *testing.T) {
	for name, action := range map[string]string{
		"paused":         `{"type":"timer.pause","timerId":"tm-phase","observedElapsedMs":65000}`,
		"cancelled":      `{"type":"timer.cancel","timerId":"tm-phase","observedElapsedMs":65000}`,
		"finished early": `{"type":"timer.finish","timerId":"tm-phase"}`,
	} {
		t.Run(name, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.refresh(t, 0)
			h.record(t, time.Now().Add(-90*time.Second), startAction("focus"))
			h.record(t, time.Now().Add(-25*time.Second), action)
			if account := h.refresh(t, 0); !account.due.IsZero() {
				t.Fatalf("stopped timer is still due at %v", account.due)
			}
		})
	}
}

func TestOpenEndedTimerHasNoPhaseEnd(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.refresh(t, 0)
	h.record(t, planAgo(5*time.Second), fmt.Sprintf(
		`{"type":"timer.start","timerId":"tm-phase","phase":"focus","plannedDurationMs":%d,"openEnded":true}`, phaseEndTestPlanMs))
	if account := h.refresh(t, 0); !account.due.IsZero() {
		t.Fatalf("open-ended timer is due at %v", account.due)
	}
}

func TestPhaseEndThatIsTooOldIsNotAnnounced(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.refresh(t, 0)
	h.record(t, planAgo(phaseEndLookback+time.Minute), startAction("focus"))
	h.refresh(t, 0)
}

func TestLateFinishDoesNotAnnounceAnOldPhaseEnd(t *testing.T) {
	late := `{"type":"timer.finish","timerId":"tm-phase"}`
	t.Run("uploaded with its start", func(t *testing.T) {
		h := newPhaseEndHarness(t)
		h.refresh(t, 0)
		h.record(t, planAgo(phaseEndLookback+time.Minute), startAction("focus"))
		h.record(t, time.Now().Add(-time.Second), late)
		h.refresh(t, 0)
		h.record(t, time.Now(), `{"type":"timer.start","timerId":"tm-break","phase":"short_break","plannedDurationMs":300000}`)
		if account := h.refresh(t, 0); account.due.IsZero() {
			t.Fatal("the break after the late finish is not scheduled")
		}
	})
	t.Run("uploaded after a restart", func(t *testing.T) {
		h := newPhaseEndHarness(t)
		h.record(t, planAgo(phaseEndLookback+time.Minute), startAction("focus"))
		h.refresh(t, 0)
		h.restart(t)
		h.record(t, time.Now(), late)
		h.refresh(t, 0)
	})
	t.Run("after a pause", func(t *testing.T) {
		h := newPhaseEndHarness(t)
		h.refresh(t, 0)
		resumedAt := planAgo(phaseEndLookback)
		h.record(t, resumedAt.Add(-time.Hour), startAction("focus"))
		h.record(t, resumedAt.Add(-59*time.Minute), `{"type":"timer.pause","timerId":"tm-phase","observedElapsedMs":60000}`)
		h.record(t, resumedAt, `{"type":"timer.resume","timerId":"tm-phase","observedElapsedMs":60000}`)
		h.record(t, time.Now(), late)
		h.refresh(t, 0)
	})
}

func TestFinishNearThePlannedEndIsAnnouncedOnce(t *testing.T) {
	for name, afterEnd := range map[string]time.Duration{"just before": -time.Second, "after": 20 * time.Second} {
		t.Run(name, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.refresh(t, 0)
			startedAt := planAgo(afterEnd)
			h.record(t, startedAt, startAction("focus"))
			h.record(t, time.Now(), `{"type":"timer.finish","timerId":"tm-phase"}`)
			h.refresh(t, 1)
			if got, plannedEnd := h.announced[0].EndsAtMs, startedAt.UnixMilli()+phaseEndTestPlanMs; got > plannedEnd {
				t.Fatalf("announced end %d is after the planned end %d", got, plannedEnd)
			}
			h.refresh(t, 1)
		})
	}
}

func TestNewBrowserDoesNotHearAboutAnEarlierPhaseEnd(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.scheduler.accounts = make(map[accountTarget]*phaseEndAccount)
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	h.refresh(t, 0)
	h.refresh(t, 0)
}

func TestRestartAnnouncesAPhaseEndThatItInterrupted(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	h.restart(t)
	if ready := h.scheduler.takeReady(time.Now()); len(ready) != 1 || ready[0] != h.target {
		t.Fatalf("accounts ready after a restart: %+v", ready)
	}
	h.refresh(t, 1)
}

func TestAccountWithoutABrowserIsNotWatched(t *testing.T) {
	fixture := newServerFixture(t)
	registerTestPush(t, fixture, "phone-1", "fcm")
	h := &phaseEndHarness{fixture: fixture, target: accountTarget{userID: fixture.userID, generation: 1}}
	h.restart(t)
	if len(h.scheduler.accounts) != 0 {
		t.Fatalf("watched accounts: %+v", h.scheduler.accounts)
	}
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	if account := h.refresh(t, 0); account != nil {
		t.Fatalf("account without a browser is watched: %+v", account)
	}
}

func TestResumedTimerIsScheduledForItsLaterEnd(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.record(t, time.Now().Add(-10*time.Minute), startAction("focus"))
	h.record(t, time.Now().Add(-9*time.Minute), `{"type":"timer.pause","timerId":"tm-phase","observedElapsedMs":60000}`)
	resumedAt := time.Now().Add(-time.Minute)
	h.record(t, resumedAt, `{"type":"timer.resume","timerId":"tm-phase","observedElapsedMs":60000}`)
	account := h.refresh(t, 0)
	if want := resumedAt.UnixMilli() + phaseEndTestPlanMs - 60_000; account.due.UnixMilli() != want {
		t.Fatalf("due at %d, want %d", account.due.UnixMilli(), want)
	}
}

type pushDelivery struct {
	platform string
	payload  PushWakePayload
}

// collectPushes runs the real scheduler and dispatcher.
func collectPushes(t *testing.T, fixture serverFixture) <-chan pushDelivery {
	t.Helper()
	deliveries := make(chan pushDelivery, 16)
	fixture.application.SetPushNotifier(&funcPushNotifier{fn: func(_ context.Context, reg store.PushRegistration, payload PushWakePayload) error {
		deliveries <- pushDelivery{platform: reg.Platform, payload: payload}
		return nil
	}})
	t.Cleanup(fixture.application.phaseEnds.close)
	return deliveries
}

func nextPush(t *testing.T, deliveries <-chan pushDelivery) pushDelivery {
	t.Helper()
	select {
	case next := <-deliveries:
		return next
	case <-time.After(15 * time.Second):
		t.Fatal("no push arrived")
		return pushDelivery{}
	}
}

func wantPhaseEndPush(startedAt time.Time) PushWakePayload {
	return PushWakePayload{
		Type: phaseEndPayloadType, TimerID: "tm-phase", Phase: "focus", EndedAtMs: startedAt.UnixMilli() + phaseEndTestPlanMs,
	}
}

func TestBrowserGetsOnlyPhaseEndPushes(t *testing.T) {
	fixture := newServerFixture(t)
	registerTestPush(t, fixture, "browser-1", "webpush")
	registerTestPush(t, fixture, "phone-1", "fcm")
	deliveries := collectPushes(t, fixture)
	startedAt := planAgo(-2 * time.Second)
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", phaseEndRequest(fixture, 1, startedAt, startAction("focus")))
	if wake := nextPush(t, deliveries); wake.platform != "fcm" || wake.payload.Type != "sync_v2_head" || wake.payload.TimerID != "" {
		t.Fatalf("first push = %+v, want the phone's silent wake", wake)
	}
	if end := nextPush(t, deliveries); end.platform != "webpush" || end.payload != wantPhaseEndPush(startedAt) {
		t.Fatalf("second push = %+v, want the browser's phase end", end)
	}
}

func TestBrowserRegisteredDuringATimerHearsItsEnd(t *testing.T) {
	fixture := newServerFixture(t)
	deliveries := collectPushes(t, fixture)
	startedAt := planAgo(-2 * time.Second)
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync", phaseEndRequest(fixture, 1, startedAt, startAction("focus")))
	body, err := json.Marshal(store.PushRegistration{DeviceID: fixture.deviceID, Platform: "webpush", Token: testBrowserSubscription(t)})
	if err != nil {
		t.Fatal(err)
	}
	request := httptest.NewRequest(http.MethodPost, "/api/v2/push/register", bytes.NewReader(body))
	request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	request.Header.Set("Content-Type", "application/json")
	response := httptest.NewRecorder()
	fixture.handler.ServeHTTP(response, request)
	if response.Code != http.StatusOK {
		t.Fatalf("register status = %d, body = %s", response.Code, response.Body.String())
	}
	if end := nextPush(t, deliveries); end.platform != "webpush" || end.payload != wantPhaseEndPush(startedAt) {
		t.Fatalf("push = %+v, want the browser's phase end", end)
	}
}

func TestPhaseEndScheduleRetriesAFailedRead(t *testing.T) {
	h := newPhaseEndHarness(t)
	account := h.refresh(t, 0)
	broken := errors.New("disk is busy")
	for attempt := 1; attempt < phaseEndMaxFailures; attempt++ {
		h.scheduler.retryLater(h.target, account, broken)
		if account.failures != attempt || !account.due.After(time.Now()) {
			t.Fatalf("attempt %d: failures %d, due %v", attempt, account.failures, account.due)
		}
	}
	h.scheduler.retryLater(h.target, account, broken)
	if account.failures != 0 || !account.due.IsZero() {
		t.Fatalf("the schedule must rest after %d failures: %+v", phaseEndMaxFailures, account)
	}
	h.scheduler.retryLater(h.target, account, store.ErrAccountGenerationChanged)
	if len(h.scheduler.accounts) != 0 {
		t.Fatal("a replaced account is still watched")
	}
}
