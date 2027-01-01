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
	queueFull bool
}

// newPhaseEndHarness builds a scheduler without its goroutine, so a test calls
// refresh itself and sees at once whether a phase end was announced.
func newPhaseEndHarness(t *testing.T) *phaseEndHarness {
	t.Helper()
	fixture := newServerFixture(t)
	h := &phaseEndHarness{fixture: fixture, target: accountTarget{userID: fixture.userID, generation: 1}}
	registerTestPush(t, fixture, "browser-1", "webpush")
	h.restart(t)
	return h
}

func (h *phaseEndHarness) restart(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	h.scheduler = &phaseEndScheduler{
		store: h.fixture.application.store,
		announce: func(_ accountTarget, end store.PhaseEnd) bool {
			if !h.queueFull {
				h.announced = append(h.announced, end)
			}
			return !h.queueFull
		},
		ctx:      ctx,
		cancel:   cancel,
		changed:  make(map[accountTarget]time.Time),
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

func TestAutomaticBreakThatWasOverWhenItWasRecordedIsNotAnnounced(t *testing.T) {
	const breakMs = int64(5 * 60 * 1000)
	for name, test := range map[string]struct {
		finishedAgo   time.Duration
		wantAnnounced int
	}{
		"the client finished the focus after the break ran out": {finishedAgo: time.Second},
		"the client finished the focus while the break ran":     {finishedAgo: time.Minute, wantAnnounced: 1},
	} {
		t.Run(name, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.refresh(t, 0)
			breakEndedAt := time.Now().Add(-30 * time.Second)
			focusEndedAt := breakEndedAt.Add(-time.Duration(breakMs)*time.Millisecond - time.Millisecond)
			h.record(t, focusEndedAt.Add(-time.Duration(phaseEndTestPlanMs)*time.Millisecond), startAction("focus"))
			h.record(t, time.Now().Add(-test.finishedAgo), `{"type":"timer.finish","timerId":"tm-phase"}`)
			h.record(t, focusEndedAt.Add(time.Millisecond), fmt.Sprintf(
				`{"type":"timer.start","timerId":"tm-break","phase":"short_break","plannedDurationMs":%d,"afterTimerId":"tm-phase"}`, breakMs))
			h.refresh(t, test.wantAnnounced)
			if test.wantAnnounced == 1 && h.announced[0].TimerID != "tm-break" {
				t.Fatalf("announced %+v, want the break", h.announced[0])
			}
		})
	}
}

func TestFinishNearThePlannedEndIsAnnouncedOnce(t *testing.T) {
	for name, afterEnd := range map[string]time.Duration{"just before": -time.Second, "after": 20 * time.Second} {
		t.Run(name, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.refresh(t, 0)
			startedAt := planAgo(afterEnd)
			h.record(t, startedAt, startAction("focus"))
			finishedAt := time.Now()
			h.record(t, finishedAt, `{"type":"timer.finish","timerId":"tm-phase"}`)
			h.refresh(t, 1)
			want := min(finishedAt.UnixMilli(), startedAt.UnixMilli()+phaseEndTestPlanMs)
			if got := h.announced[0].EndsAtMs; got != want {
				t.Fatalf("announced end %d, want %d", got, want)
			}
			h.refresh(t, 1)
		})
	}
}

// The finish of the focus tells that nobody saw the break run. A snapshot does
// not hold the time of that finish.
func TestEndedAutomaticBreakStaysSilentAfterItsLogIsFolded(t *testing.T) {
	const breakMs = int64(5 * 60 * 1000)
	h := newPhaseEndHarness(t)
	h.refresh(t, 0)
	breakEndedAt := time.Now().Add(-30 * time.Second)
	focusEndedAt := breakEndedAt.Add(-time.Duration(breakMs)*time.Millisecond - time.Millisecond)
	h.record(t, focusEndedAt.Add(-time.Duration(phaseEndTestPlanMs)*time.Millisecond), startAction("focus"))
	h.record(t, time.Now().Add(-time.Second), `{"type":"timer.finish","timerId":"tm-phase"}`)
	h.record(t, focusEndedAt.Add(time.Millisecond), fmt.Sprintf(
		`{"type":"timer.start","timerId":"tm-break","phase":"short_break","plannedDurationMs":%d,"afterTimerId":"tm-phase"}`, breakMs))
	h.refresh(t, 0)
	h.recordEdits(t, 1200)
	h.compact(t, time.Now())
	h.refresh(t, 0)
	if folded := h.compact(t, time.Now().Add(phaseEndLookback+time.Second)); folded < h.seq-1200 {
		t.Fatalf("the log is folded up to %d after the lookback, want the sessions in it", folded)
	}
}

// recordEdits buries the sessions under edits that the device has received, so
// that only the age of the events can keep them in the log.
func (h *phaseEndHarness) recordEdits(t *testing.T, edits int) {
	t.Helper()
	for edits > 0 {
		request := phaseEndRequest(h.fixture, h.seq+1, time.Now(), `{"type":"pref.autoStart","enabled":true}`)
		for len(request.Push) < min(edits, 400) {
			next := request.Push[len(request.Push)-1]
			next.OriginSeq++
			next.ID = fmt.Sprintf("phase-end-%d", next.OriginSeq)
			request.Push = append(request.Push, next)
		}
		h.seq += int64(len(request.Push))
		edits -= len(request.Push)
		request.AfterSeq = h.seq - int64(len(request.Push))
		postSyncV2Bearer(t, h.fixture.handler, h.fixture.accessToken, "/api/v2/sync", request)
	}
}

func (h *phaseEndHarness) compact(t *testing.T, now time.Time) int64 {
	t.Helper()
	folded, err := h.scheduler.store.CompactSyncV2DefaultForGeneration(context.Background(), h.target.userID, h.target.generation, now, 0)
	if err != nil {
		t.Fatal(err)
	}
	return folded
}

func TestNewBrowserDoesNotHearAboutAnEarlierPhaseEnd(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.scheduler.accounts = make(map[accountTarget]*phaseEndAccount)
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	h.scheduler.timerChanged(h.target.userID, h.target.generation)
	h.scheduler.takeReady(time.Now())
	h.refresh(t, 0)
	h.refresh(t, 0)
}

func TestNewBrowserHearsAPhaseEndAfterAFailedRead(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.scheduler.accounts = make(map[accountTarget]*phaseEndAccount)
	h.scheduler.changed[h.target] = time.Now().Add(-20 * time.Second)
	h.scheduler.takeReady(time.Now())
	h.scheduler.retryLater(h.target, h.scheduler.accounts[h.target], errors.New("disk is busy"))
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	// Another device and a second browser report changes before the next read.
	h.scheduler.timerChanged(h.target.userID, h.target.generation)
	h.scheduler.takeReady(time.Now())
	h.scheduler.browserRegistered(h.target.userID, h.target.generation)
	h.scheduler.takeReady(time.Now())
	h.scheduler.accounts[h.target].failures = 0
	h.refresh(t, 1)
}

func TestSecondBrowserDoesNotSilenceTheFirst(t *testing.T) {
	for name, read := range map[string]bool{"after a restart": false, "while watched": true} {
		t.Run(name, func(t *testing.T) {
			h := newPhaseEndHarness(t)
			h.restart(t)
			if read {
				h.scheduler.accounts[h.target] = &phaseEndAccount{silentBefore: time.Now().Add(-time.Minute)}
				h.refresh(t, 0)
			}
			h.record(t, planAgo(5*time.Second), startAction("focus"))
			h.scheduler.browserRegistered(h.target.userID, h.target.generation)
			h.scheduler.takeReady(time.Now())
			h.refresh(t, 1)
		})
	}
}

func TestFullPushQueueKeepsThePhaseEndForLater(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.refresh(t, 0)
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	h.record(t, time.Now(), `{"type":"timer.start","timerId":"tm-break","phase":"short_break","plannedDurationMs":300000}`)
	h.queueFull = true
	if wait := time.Until(h.refresh(t, 0).due); wait <= 0 || wait > phaseEndRetryDelay {
		t.Fatalf("next try in %v, want at most %v", wait, phaseEndRetryDelay)
	}
	h.queueFull = false
	if wait := time.Until(h.refresh(t, 1).due); wait < 4*time.Minute {
		t.Fatalf("the break is due in %v", wait)
	}
	h.refresh(t, 1)
}

func TestDispatcherReportsAFullQueueAndKeepsTheLatestEnd(t *testing.T) {
	fixture := newServerFixture(t)
	dispatcher := &pushDispatcher{
		store: fixture.application.store, notifier: &funcPushNotifier{},
		pending: make(map[pushAccountKey]pushJob), wake: make(chan struct{}, 1),
	}
	target := accountTarget{userID: fixture.userID, generation: 1}
	for index := range pushMaxPendingAccounts {
		if !dispatcher.enqueuePhaseEnd(target, store.PhaseEnd{TimerID: fmt.Sprint(index), Phase: "focus", EndsAtMs: 1000}) {
			t.Fatalf("job %d was dropped", index)
		}
	}
	if dispatcher.enqueuePhaseEnd(target, store.PhaseEnd{TimerID: "one too many"}) {
		t.Fatal("a dropped phase end was reported as stored")
	}
	if !dispatcher.enqueuePhaseEnd(target, store.PhaseEnd{TimerID: "0", Phase: "focus", EndsAtMs: 1030}) {
		t.Fatal("a later end of a pending timer was dropped")
	}
	job := dispatcher.pending[pushAccountKey{userID: fixture.userID, generation: 1, timerID: "0"}]
	want := PushWakePayload{Type: phaseEndPayloadType, TimerID: "0", Phase: "focus", EndedAtMs: 1030}
	if job.payload != want {
		t.Fatalf("pending payload %+v, want %+v", job.payload, want)
	}
}

func TestAccountsThatCouldNotBeReadAreFoundLater(t *testing.T) {
	h := newPhaseEndHarness(t)
	h.scheduler.accounts = make(map[accountTarget]*phaseEndAccount)
	working := h.scheduler.ctx
	stopped, cancel := context.WithCancel(context.Background())
	cancel()
	for _, want := range []time.Duration{phaseEndMaxSleep, 2 * phaseEndMaxSleep} {
		h.scheduler.ctx = stopped
		h.scheduler.loadAccounts()
		if wait := time.Until(h.scheduler.discoverAt); wait > want || wait < want-5*time.Second {
			t.Fatalf("next discovery in %v, want %v", wait, want)
		}
	}
	h.scheduler.ctx = working
	h.scheduler.loadAccounts()
	account := h.scheduler.accounts[h.target]
	if account == nil || !h.scheduler.discoverAt.IsZero() {
		t.Fatalf("account %+v, next discovery %v", account, h.scheduler.discoverAt)
	}
	if ready := h.scheduler.takeReady(time.Now()); len(ready) != 1 || ready[0] != h.target {
		t.Fatalf("accounts ready after a late discovery: %+v", ready)
	}
	h.record(t, planAgo(5*time.Second), startAction("focus"))
	h.refresh(t, 1)
	h.scheduler.loadAccounts()
	h.refresh(t, 1)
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
	for attempt := 1; attempt <= phaseEndQuickRetries+2; attempt++ {
		want := phaseEndRetryDelay
		if attempt > phaseEndQuickRetries {
			want = phaseEndMaxSleep
		}
		h.scheduler.retryLater(h.target, account, broken)
		if wait := time.Until(account.due); wait > want || wait < want-5*time.Second {
			t.Fatalf("attempt %d: next read in %v, want %v", attempt, wait, want)
		}
	}
	if h.scheduler.accounts[h.target] != account {
		t.Fatal("an unreadable account is no longer watched")
	}
	h.scheduler.retryLater(h.target, account, store.ErrAccountGenerationChanged)
	if len(h.scheduler.accounts) != 0 {
		t.Fatal("a replaced account is still watched")
	}
}
