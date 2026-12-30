package server

import (
	"bytes"
	"context"
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"pomodorough/internal/store"
)

func generateP256PEM(t *testing.T) (*ecdsa.PrivateKey, []byte) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate p256: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal pkcs8: %v", err)
	}
	return key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func generateRSAPEM(t *testing.T) (*rsa.PrivateKey, []byte) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa: %v", err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatalf("marshal rsa pkcs8: %v", err)
	}
	return key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
}

func verifyES256JWT(t *testing.T, pub *ecdsa.PublicKey, token string) (map[string]any, map[string]any) {
	t.Helper()
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		t.Fatalf("expected 3 JWT parts, got %d", len(parts))
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		t.Fatalf("invalid es256 signature len=%d err=%v", len(sig), err)
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	r := new(big.Int).SetBytes(sig[:32])
	s := new(big.Int).SetBytes(sig[32:])
	if !ecdsa.Verify(pub, digest[:], r, s) {
		t.Fatal("ES256 signature verification failed")
	}
	hdrRaw, _ := base64.RawURLEncoding.DecodeString(parts[0])
	clmRaw, _ := base64.RawURLEncoding.DecodeString(parts[1])
	var hdr, clm map[string]any
	_ = json.Unmarshal(hdrRaw, &hdr)
	_ = json.Unmarshal(clmRaw, &clm)
	return hdr, clm
}

func decryptRFC8291(t *testing.T, payload []byte, uaPriv *ecdh.PrivateKey, authSecret []byte) []byte {
	t.Helper()
	if len(payload) < 16+4+1+65+16 {
		t.Fatalf("ciphertext too short: %d", len(payload))
	}
	salt := payload[:16]
	rs := binary.BigEndian.Uint32(payload[16:20])
	if rs != 4096 || payload[20] != 65 {
		t.Fatalf("unexpected header rs=%d idlen=%d", rs, payload[20])
	}
	asPubBytes := payload[21:86]
	ciphertext := payload[86:]
	asPub, err := ecdh.P256().NewPublicKey(asPubBytes)
	if err != nil {
		t.Fatalf("parse as pub: %v", err)
	}
	shared, err := uaPriv.ECDH(asPub)
	if err != nil {
		t.Fatalf("ecdh: %v", err)
	}
	uaPubBytes := uaPriv.PublicKey().Bytes()
	info := append(append([]byte("WebPush: info\x00"), uaPubBytes...), asPubBytes...)
	ikm := hkdfExpandSHA256(hkdfExtractSHA256(authSecret, shared), info, 32)
	prk := hkdfExtractSHA256(salt, ikm)
	cek := hkdfExpandSHA256(prk, []byte("Content-Encoding: aes128gcm\x00"), 16)
	nonce := hkdfExpandSHA256(prk, []byte("Content-Encoding: nonce\x00"), 12)
	block, _ := aes.NewCipher(cek)
	gcm, _ := cipher.NewGCM(block)
	plain, err := gcm.Open(nil, nonce, ciphertext, nil)
	if err != nil {
		t.Fatalf("aes-gcm open failed: %v", err)
	}
	if len(plain) == 0 || plain[len(plain)-1] != 0x02 {
		t.Fatalf("missing RFC8291 delimiter: %x", plain)
	}
	return plain[:len(plain)-1]
}

func TestAPNsTokenProviderSignsCachesAndRefreshes(t *testing.T) {
	key, pemBytes := generateP256PEM(t)
	now := time.Unix(1_760_000_000, 0).UTC()
	provider, err := newAPNsTokenProvider(pemBytes, "KEY1234567", "TEAM987654", func() time.Time { return now })
	if err != nil {
		t.Fatalf("newAPNsTokenProvider: %v", err)
	}
	tok1, err := provider.Token(context.Background())
	if err != nil {
		t.Fatalf("Token 1: %v", err)
	}
	hdr, clm := verifyES256JWT(t, &key.PublicKey, tok1)
	if hdr["kid"] != "KEY1234567" || clm["iss"] != "TEAM987654" {
		t.Fatalf("unexpected jwt header=%v claims=%v", hdr, clm)
	}
	now = now.Add(30 * time.Minute)
	tok2, _ := provider.Token(context.Background())
	if tok2 != tok1 {
		t.Fatal("expected cached APNs token within 45m TTL")
	}
	now = now.Add(20 * time.Minute)
	tok3, _ := provider.Token(context.Background())
	if tok3 == tok1 {
		t.Fatal("expected refreshed APNs token after 45m TTL")
	}
	provider.Invalidate()
	tok4, _ := provider.Token(context.Background())
	if tok4 == tok3 {
		t.Fatal("expected fresh APNs token after Invalidate")
	}
}

func TestFCMTokenProviderExchangesCachesAndRefreshesOn401(t *testing.T) {
	rsaKey, pemBytes := generateRSAPEM(t)
	var tokenCalls atomic.Int32
	oauthSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := tokenCalls.Add(1)
		_ = r.ParseForm()
		assertion := r.FormValue("assertion")
		parts := strings.Split(assertion, ".")
		if len(parts) != 3 {
			t.Errorf("invalid assertion")
		}
		sig, _ := base64.RawURLEncoding.DecodeString(parts[2])
		digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
		if err := rsa.VerifyPKCS1v15(&rsaKey.PublicKey, crypto.SHA256, digest[:], sig); err != nil {
			t.Errorf("invalid RS256 assertion signature: %v", err)
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": "fcm-tok-" + string(rune('0'+n)),
			"expires_in":   3600,
		})
	}))
	defer oauthSrv.Close()

	var fcmCalls atomic.Int32
	fcmSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fcmCalls.Add(1) == 1 {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if r.Header.Get("Authorization") != "Bearer fcm-tok-2" {
			t.Errorf("expected refreshed bearer, got %q", r.Header.Get("Authorization"))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer fcmSrv.Close()

	saJSON, _ := json.Marshal(fcmServiceAccount{
		ClientEmail: "push@example.iam.gserviceaccount.com",
		PrivateKey:  string(pemBytes),
		TokenURI:    oauthSrv.URL,
	})
	provider, err := newFCMTokenProvider(saJSON, oauthSrv.Client(), nil)
	if err != nil {
		t.Fatalf("newFCMTokenProvider: %v", err)
	}
	notifier := &httpPushNotifier{
		client:      fcmSrv.Client(),
		fcmEndpoint: fcmSrv.URL,
		fcmTokens:   provider,
	}
	dispatchPushTo(t, newServerFixture(t), notifier, store.PushRegistration{
		DeviceID: "dev-android-1", Platform: "fcm", Token: "valid-fcm-token-1234567890",
	})
	if tokenCalls.Load() != 2 || fcmCalls.Load() != 2 {
		t.Fatalf("expected 2 oauth calls and 2 fcm calls, got %d/%d", tokenCalls.Load(), fcmCalls.Load())
	}
}

func TestWebPushEncryptsRFC8291AndSignsVAPID(t *testing.T) {
	vapidKey, vapidPEM := generateP256PEM(t)
	vapid, err := newWebPushVAPID(string(vapidPEM), "mailto:ops@example.com", nil)
	if err != nil {
		t.Fatalf("newWebPushVAPID: %v", err)
	}
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("ua key: %v", err)
	}
	authSecret := make([]byte, 16)
	_, _ = rand.Read(authSecret)

	var gotAuth string
	var gotBody []byte
	pushSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotBody, _ = io.ReadAll(r.Body)
		if r.Header.Get("Content-Encoding") != "aes128gcm" {
			t.Errorf("unexpected Content-Encoding: %q", r.Header.Get("Content-Encoding"))
		}
		w.WriteHeader(http.StatusCreated)
	}))
	defer pushSrv.Close()

	subJSON, _ := json.Marshal(map[string]any{
		"endpoint": pushSrv.URL + "/push/sub-1",
		"keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
			"auth":   base64.RawURLEncoding.EncodeToString(authSecret),
		},
	})
	notifier := &httpPushNotifier{client: pushSrv.Client(), webPush: vapid}
	want := PushWakePayload{Type: "sync_v2_wake", LogEpoch: 2, HeadSeq: 42, TimerChanged: true}
	if err := notifier.SendWake(context.Background(), store.PushRegistration{
		DeviceID: "dev-pwa-1", Platform: "webpush", Token: string(subJSON),
	}, "", want); err != nil {
		t.Fatalf("sendWebPush: %v", err)
	}
	if !strings.HasPrefix(gotAuth, "vapid t=") {
		t.Fatalf("unexpected Authorization header: %q", gotAuth)
	}
	jwtPart := strings.TrimPrefix(strings.Split(gotAuth, ",")[0], "vapid t=")
	_, clm := verifyES256JWT(t, &vapidKey.PublicKey, jwtPart)
	if clm["sub"] != "mailto:ops@example.com" || clm["aud"] != pushSrv.URL {
		t.Fatalf("unexpected vapid claims: %v", clm)
	}
	decrypted := decryptRFC8291(t, gotBody, uaPriv, authSecret)
	var got PushWakePayload
	if err := json.Unmarshal(decrypted, &got); err != nil || got != want {
		t.Fatalf("decrypted payload = %+v (err=%v), want %+v", got, err, want)
	}
}

type scriptedPushNotifier struct {
	mu       sync.Mutex
	outcomes map[string][]error
	calls    []struct {
		deviceID string
		payload  PushWakePayload
	}
	done chan struct{}
}

func (n *scriptedPushNotifier) PrepareWake(context.Context, string) (pushCredential, error) {
	return "", nil
}

func (n *scriptedPushNotifier) SendWake(_ context.Context, reg store.PushRegistration, _ pushCredential, payload PushWakePayload) error {
	n.mu.Lock()
	n.calls = append(n.calls, struct {
		deviceID string
		payload  PushWakePayload
	}{deviceID: reg.DeviceID, payload: payload})
	queue := n.outcomes[reg.DeviceID]
	var err error
	if len(queue) > 0 {
		err = queue[0]
		n.outcomes[reg.DeviceID] = queue[1:]
	}
	n.mu.Unlock()
	if err == nil || errors.Is(err, ErrPushRegistrationGone) {
		select {
		case n.done <- struct{}{}:
		default:
		}
	}
	return err
}

func TestPushDispatcherCoalescesRetriesAndDeletesDeadRegistrations(t *testing.T) {
	fixture := newServerFixture(t)
	ctx := context.Background()
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
		DeviceID: "dev-live-1", Platform: "fcm", Token: "live-fcm-token-0123456789abcdef",
	}, time.Now()); err != nil {
		t.Fatalf("register live: %v", err)
	}
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
		DeviceID: "dev-dead-1", Platform: "apns", Token: strings.Repeat("ab", 16),
	}, time.Now()); err != nil {
		t.Fatalf("register dead: %v", err)
	}

	scripted := &scriptedPushNotifier{
		outcomes: map[string][]error{
			"dev-live-1": {
				&pushRetryableError{err: errors.New("503"), retryAfter: time.Millisecond},
				&pushRetryableError{err: errors.New("429"), retryAfter: time.Millisecond},
				nil,
			},
			"dev-dead-1": {ErrPushRegistrationGone},
		},
		done: make(chan struct{}, 8),
	}
	dispatcher := newPushDispatcher(fixture.application.store, scripted, nil)
	dispatcher.coalesceWindow = 30 * time.Millisecond
	dispatcher.baseBackoff = time.Millisecond
	defer dispatcher.close()

	// Enqueue 4 rapid bursts from two different devices -> coalesced into 1 batch.
	dispatcher.enqueue(fixture.userID, 1, "dev-origin-a", PushWakePayload{Type: "sync_v2_wake", LogEpoch: 1, HeadSeq: 1})
	dispatcher.enqueue(fixture.userID, 1, "dev-origin-a", PushWakePayload{Type: "sync_v2_wake", LogEpoch: 1, HeadSeq: 2, TimerChanged: true})
	dispatcher.enqueue(fixture.userID, 1, "dev-origin-b", PushWakePayload{Type: "sync_v2_wake", LogEpoch: 1, HeadSeq: 5})
	dispatcher.enqueue(fixture.userID, 1, "dev-origin-b", PushWakePayload{Type: "sync_v2_wake", LogEpoch: 1, HeadSeq: 3})

	for range 2 {
		select {
		case <-scripted.done:
		case <-time.After(3 * time.Second):
			t.Fatal("timed out waiting for coalesced push delivery")
		}
	}
	// Allow dead-registration delete to complete.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		regs, err := fixture.application.store.ListPushRegistrationsForGeneration(ctx, fixture.userID, 1, "", time.Now)
		if err == nil && len(regs) == 1 && regs[0].DeviceID == "dev-live-1" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	regs, err := fixture.application.store.ListPushRegistrationsForGeneration(ctx, fixture.userID, 1, "", time.Now)
	if err != nil || len(regs) != 1 || regs[0].DeviceID != "dev-live-1" {
		t.Fatalf("expected dead registration removed and live kept, got %+v err=%v", regs, err)
	}
	scripted.mu.Lock()
	defer scripted.mu.Unlock()
	var liveCalls, deadCalls int
	for _, call := range scripted.calls {
		if call.payload.HeadSeq != 5 || !call.payload.TimerChanged {
			t.Fatalf("expected coalesced payload HeadSeq=5 TimerChanged=true, got %+v", call.payload)
		}
		if call.deviceID == "dev-live-1" {
			liveCalls++
		} else if call.deviceID == "dev-dead-1" {
			deadCalls++
		}
	}
	if liveCalls != 3 || deadCalls != 1 {
		t.Fatalf("expected 3 attempts for live and 1 for dead, got live=%d dead=%d", liveCalls, deadCalls)
	}
}

func TestPushConfigAndWebPushRegistrationValidation(t *testing.T) {
	fixture := newServerFixture(t)
	_, vapidPEM := generateP256PEM(t)
	vapid, err := newWebPushVAPID(string(vapidPEM), "mailto:ops@example.com", nil)
	if err != nil {
		t.Fatalf("vapid: %v", err)
	}
	fixture.application.SetPushNotifier(&httpPushNotifier{client: newPushHTTPClient(), webPush: vapid})

	cfgReq := httptest.NewRequest(http.MethodGet, "/api/v2/push/config", nil)
	cfgReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	cfgRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(cfgRec, cfgReq)
	if cfgRec.Code != http.StatusOK {
		t.Fatalf("config status = %d body=%s", cfgRec.Code, cfgRec.Body.String())
	}
	var cfg struct {
		WebPushPublicKey string `json:"webPushPublicKey"`
	}
	if err := json.Unmarshal(cfgRec.Body.Bytes(), &cfg); err != nil || cfg.WebPushPublicKey != vapid.publicB64 {
		t.Fatalf("unexpected push config: %+v", cfg)
	}

	// Register valid webpush subscription.
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSecret := make([]byte, 16)
	_, _ = rand.Read(authSecret)
	subJSON, _ := json.Marshal(map[string]any{
		"endpoint": "https://push.example.com/v1/abc",
		"keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
			"auth":   base64.RawURLEncoding.EncodeToString(authSecret),
		},
	})
	body, _ := json.Marshal(store.PushRegistration{
		DeviceID: fixture.deviceID, Platform: "webpush", Token: string(subJSON),
	})
	req := httptest.NewRequest(http.MethodPost, "/api/v2/push/register", bytes.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("webpush register status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Reject non-HTTPS webpush endpoint.
	badSub, _ := json.Marshal(map[string]any{
		"endpoint": "http://insecure.example.com/push",
		"keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
			"auth":   base64.RawURLEncoding.EncodeToString(authSecret),
		},
	})
	badBody, _ := json.Marshal(store.PushRegistration{
		DeviceID: fixture.deviceID, Platform: "webpush", Token: string(badSub),
	})
	badReq := httptest.NewRequest(http.MethodPost, "/api/v2/push/register", bytes.NewReader(badBody))
	badReq.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	badReq.Header.Set("Content-Type", "application/json")
	badRec := httptest.NewRecorder()
	fixture.handler.ServeHTTP(badRec, badReq)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for non-HTTPS webpush endpoint, got %d", badRec.Code)
	}
}

func TestDeadRegistrationCleanupPreservesRotatedToken(t *testing.T) {
	fixture := newServerFixture(t)
	ctx := context.Background()
	tok1 := "11111111111111111111111111111111"
	tok2 := "22222222222222222222222222222222"
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
		DeviceID: "dev-rot-1", Platform: "apns", Token: tok1,
	}, time.Now()); err != nil {
		t.Fatalf("register tok1: %v", err)
	}
	rotated := make(chan struct{})
	notifier := &funcPushNotifier{fn: func(ctx context.Context, reg store.PushRegistration, _ PushWakePayload) error {
		// Simulate device rotating its token to tok2 while tok1 delivery is in flight.
		_ = fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
			DeviceID: "dev-rot-1", Platform: "apns", Token: tok2,
		}, time.Now())
		close(rotated)
		return ErrPushRegistrationGone
	}}
	dispatcher := newPushDispatcher(fixture.application.store, notifier, nil)
	dispatcher.coalesceWindow = 0
	defer dispatcher.close()

	dispatcher.dispatch(pushJob{userID: fixture.userID, generation: 1, payload: PushWakePayload{Type: "sync_v2_head", LogEpoch: 1, HeadSeq: 1}})
	<-rotated
	regs, err := fixture.application.store.ListPushRegistrationsForGeneration(ctx, fixture.userID, 1, "", time.Now)
	if err != nil || len(regs) != 1 || regs[0].Token != tok2 {
		t.Fatalf("expected rotated token %s to survive stale cleanup, got %+v err=%v", tok2, regs, err)
	}
}

// signInPushDevice gives the device a live session, so that the server can tell
// when it signs out.
func signInPushDevice(t *testing.T, fixture serverFixture, deviceID, registration string) {
	t.Helper()
	ctx, now := context.Background(), time.Now()
	db, err := fixture.application.store.OpenExistingUser(ctx, fixture.userID)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := store.CreateSession(ctx, db, store.Session{
		ID: "session-" + deviceID, Kind: "native", DeviceID: deviceID, Platform: "android", CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}, []store.TokenRecord{{Hash: sha256.Sum256([]byte(deviceID)), Kind: "access", CreatedAt: now, ExpiresAt: now.Add(time.Hour)}}); err != nil {
		t.Fatalf("sign in %s: %v", deviceID, err)
	}
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
		DeviceID: deviceID, Platform: "fcm", Token: registration,
	}, now); err != nil {
		t.Fatalf("register %s: %v", deviceID, err)
	}
}

func TestPushDeliveryStopsWhenDevicesSignOutDuringTheJob(t *testing.T) {
	fixture := newServerFixture(t)
	devices := []string{"dev-first-1", "dev-second-1"}
	for _, device := range devices {
		signInPushDevice(t, fixture, device, "sign-out-registration-"+device)
	}
	var woken []string
	notifier := &funcPushNotifier{fn: func(ctx context.Context, reg store.PushRegistration, _ PushWakePayload) error {
		woken = append(woken, reg.DeviceID)
		for _, device := range devices {
			if err := fixture.application.store.RevokeSessionForGeneration(ctx, fixture.userID, 1, "session-"+device, time.Now()); err != nil {
				t.Errorf("sign out %s: %v", device, err)
			}
		}
		return &pushRetryableError{err: errors.New("503"), retryAfter: time.Millisecond}
	}}
	dispatcher := newPushDispatcher(fixture.application.store, notifier, nil)
	defer dispatcher.close()

	dispatcher.dispatch(pushJob{userID: fixture.userID, generation: 1, payload: PushWakePayload{Type: "sync_v2_head", LogEpoch: 1, HeadSeq: 1}})
	if len(woken) != 1 {
		t.Fatalf("woken devices = %v, want only the delivery that started before the sign-out", woken)
	}
}

// dispatchPushTo registers one device and delivers one wake to it.
func dispatchPushTo(t *testing.T, fixture serverFixture, notifier PushNotifier, reg store.PushRegistration) {
	t.Helper()
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(context.Background(), fixture.userID, 1, reg, time.Now()); err != nil {
		t.Fatalf("register %s: %v", reg.DeviceID, err)
	}
	dispatcher := newPushDispatcher(fixture.application.store, notifier, nil)
	defer dispatcher.close()
	dispatcher.dispatch(pushJob{userID: fixture.userID, generation: 1, payload: PushWakePayload{Type: "sync_v2_head", LogEpoch: 1, HeadSeq: 7}})
}

func TestPushStopsWhenTheDeviceSignsOutDuringCredentialRefresh(t *testing.T) {
	for _, platform := range []string{"fcm", "apns"} {
		t.Run(platform, func(t *testing.T) {
			fixture := newServerFixture(t)
			signInPushDevice(t, fixture, "dev-refresh-1", "registration-before-refresh")
			var posts atomic.Int32
			provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				posts.Add(1)
				w.WriteHeader(http.StatusUnauthorized)
			}))
			defer provider.Close()
			credentials := &rotatingTestTokenProvider{tokens: []string{"stale", "fresh"}, onInvalidate: func() {
				if err := fixture.application.store.RevokeSessionForGeneration(context.Background(), fixture.userID, 1, "session-dev-refresh-1", time.Now()); err != nil {
					t.Errorf("sign out: %v", err)
				}
			}}
			notifier := &httpPushNotifier{
				client: provider.Client(), fcmEndpoint: provider.URL, fcmTokens: credentials,
				apnsEndpoint: provider.URL, apnsTokens: credentials,
			}
			dispatchPushTo(t, fixture, notifier, store.PushRegistration{
				DeviceID: "dev-refresh-1", Platform: platform, Token: strings.Repeat("ab", 16),
			})
			if posts.Load() != 1 || credentials.invalidations.Load() != 1 {
				t.Fatalf("posts = %d, refreshes = %d, want one of each", posts.Load(), credentials.invalidations.Load())
			}
		})
	}
}

// expiringTestTokenProvider needs a new exchange for every read, like a cached
// credential that expires between two reads.
type expiringTestTokenProvider struct {
	reads      atomic.Int32
	onExchange func(read int32)
}

func (p *expiringTestTokenProvider) Token(context.Context) (string, error) {
	read := p.reads.Add(1)
	if p.onExchange != nil {
		p.onExchange(read)
	}
	return fmt.Sprintf("credential-%d", read), nil
}

func (p *expiringTestTokenProvider) Invalidate() {}

func TestPushSendsWithTheCredentialPreparedBeforeTheRegistrationCheck(t *testing.T) {
	for _, platform := range []string{"fcm", "apns"} {
		t.Run(platform, func(t *testing.T) {
			fixture := newServerFixture(t)
			signInPushDevice(t, fixture, "dev-expiry-1", "registration-before-expiry")
			var sent []string
			provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sent = append(sent, strings.ToLower(r.Header.Get("Authorization")))
			}))
			defer provider.Close()
			credentials := &expiringTestTokenProvider{onExchange: func(read int32) {
				if read == 1 {
					return
				}
				if err := fixture.application.store.RevokeSessionForGeneration(context.Background(), fixture.userID, 1, "session-dev-expiry-1", time.Now()); err != nil {
					t.Errorf("sign out: %v", err)
				}
			}}
			notifier := &httpPushNotifier{
				client: provider.Client(), fcmEndpoint: provider.URL, fcmTokens: credentials,
				apnsEndpoint: provider.URL, apnsTokens: credentials,
			}
			dispatchPushTo(t, fixture, notifier, store.PushRegistration{
				DeviceID: "dev-expiry-1", Platform: platform, Token: strings.Repeat("ab", 16),
			})
			if want := []string{"bearer credential-1"}; !slices.Equal(sent, want) || credentials.reads.Load() != 1 {
				t.Fatalf("sent = %v after %d credential reads, want %v after 1", sent, credentials.reads.Load(), want)
			}
		})
	}
}

func TestPushUsesTheCredentialOfTheCurrentPlatform(t *testing.T) {
	fixture := newServerFixture(t)
	signInPushDevice(t, fixture, "dev-platform-1", "registration-before-move")
	var sent []string
	provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent = append(sent, r.URL.Path+" "+r.Header.Get("Authorization"))
	}))
	defer provider.Close()
	moved := strings.Repeat("cd", 16)
	fcm := &expiringTestTokenProvider{onExchange: func(int32) {
		if err := fixture.application.store.UpsertPushRegistrationForGeneration(context.Background(), fixture.userID, 1, store.PushRegistration{
			DeviceID: "dev-platform-1", Platform: "apns", Token: moved,
		}, time.Now()); err != nil {
			t.Errorf("move to apns: %v", err)
		}
	}}
	notifier := &httpPushNotifier{
		client: provider.Client(), fcmEndpoint: provider.URL, fcmTokens: fcm,
		apnsEndpoint: provider.URL, apnsTokens: &staticTokenProvider{token: "apns-credential"},
	}
	dispatchPushTo(t, fixture, notifier, store.PushRegistration{
		DeviceID: "dev-platform-1", Platform: "fcm", Token: strings.Repeat("ab", 16),
	})
	if want := []string{"/3/device/" + moved + " bearer apns-credential"}; !slices.Equal(sent, want) {
		t.Fatalf("sent = %v, want %v", sent, want)
	}
}

// failingAfterMoveTokenProvider serves one credential. The device then moves to
// another provider and later exchanges fail.
type failingAfterMoveTokenProvider struct {
	move  func()
	moved bool
}

func (p *failingAfterMoveTokenProvider) Token(context.Context) (string, error) {
	if p.moved {
		return "", errors.New("credential exchange failed")
	}
	return "fcm-credential", nil
}

func (p *failingAfterMoveTokenProvider) Invalidate() {
	p.move()
	p.moved = true
}

func TestPushFollowsThePlatformWhenTheOldCredentialRefreshFails(t *testing.T) {
	fixture := newServerFixture(t)
	signInPushDevice(t, fixture, "dev-platform-2", "registration-before-move")
	var sent []string
	provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		sent = append(sent, r.URL.Path+" "+r.Header.Get("Authorization"))
		if r.URL.Path == "/fcm" {
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	defer provider.Close()
	moved := strings.Repeat("cd", 16)
	fcm := &failingAfterMoveTokenProvider{move: func() {
		if err := fixture.application.store.UpsertPushRegistrationForGeneration(context.Background(), fixture.userID, 1, store.PushRegistration{
			DeviceID: "dev-platform-2", Platform: "apns", Token: moved,
		}, time.Now()); err != nil {
			t.Errorf("move to apns: %v", err)
		}
	}}
	notifier := &httpPushNotifier{
		client: provider.Client(), fcmEndpoint: provider.URL + "/fcm", fcmTokens: fcm,
		apnsEndpoint: provider.URL, apnsTokens: &staticTokenProvider{token: "apns-credential"},
	}
	dispatchPushTo(t, fixture, notifier, store.PushRegistration{
		DeviceID: "dev-platform-2", Platform: "fcm", Token: strings.Repeat("ab", 16),
	})
	want := []string{"/fcm Bearer fcm-credential", "/3/device/" + moved + " bearer apns-credential"}
	if !slices.Equal(sent, want) {
		t.Fatalf("sent = %v, want %v", sent, want)
	}
}

func TestPushRedirectDoesNotRepeatTheWakeAfterSignOut(t *testing.T) {
	for _, platform := range []string{"fcm", "apns"} {
		for _, status := range []int{http.StatusTemporaryRedirect, http.StatusPermanentRedirect} {
			t.Run(fmt.Sprintf("%s-%d", platform, status), func(t *testing.T) {
				fixture := newServerFixture(t)
				signInPushDevice(t, fixture, "dev-redirect-1", "registration-before-redirect")
				var posts atomic.Int32
				provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if posts.Add(1) > 1 {
						return
					}
					if err := fixture.application.store.RevokeSessionForGeneration(context.Background(), fixture.userID, 1, "session-dev-redirect-1", time.Now()); err != nil {
						t.Errorf("sign out: %v", err)
					}
					http.Redirect(w, r, "/elsewhere", status)
				}))
				defer provider.Close()
				client := newPushHTTPClient()
				client.Transport = provider.Client().Transport
				notifier := &httpPushNotifier{client: client, fcmEndpoint: provider.URL, apnsEndpoint: provider.URL}
				dispatchPushTo(t, fixture, notifier, store.PushRegistration{
					DeviceID: "dev-redirect-1", Platform: platform, Token: strings.Repeat("ab", 16),
				})
				if posts.Load() != 1 {
					t.Fatalf("posts = %d, want only the one before the sign-out", posts.Load())
				}
			})
		}
	}
	if err := newPublicPushHTTPClient().CheckRedirect(nil, nil); !errors.Is(err, http.ErrUseLastResponse) {
		t.Fatalf("web push client redirect policy = %v, want the redirect response itself", err)
	}
}

// refuseHTTP2Streams answers each request on conn with REFUSED_STREAM.
func refuseHTTP2Streams(conn io.ReadWriter, onRequest func()) {
	const headersFrame, rstStreamFrame, settingsFrame = 1, 3, 4
	if _, err := io.CopyN(io.Discard, conn, int64(len("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n"))); err != nil {
		return
	}
	_, _ = conn.Write([]byte{0, 0, 0, settingsFrame, 0, 0, 0, 0, 0})
	header := make([]byte, 9)
	for {
		if _, err := io.ReadFull(conn, header); err != nil {
			return
		}
		length := int64(header[0])<<16 | int64(header[1])<<8 | int64(header[2])
		if _, err := io.CopyN(io.Discard, conn, length); err != nil {
			return
		}
		if header[3] != headersFrame {
			continue
		}
		onRequest()
		refused := append([]byte{0, 0, 4, rstStreamFrame, 0}, header[5:]...)
		_, _ = conn.Write(append(refused, 0, 0, 0, 7))
	}
}

func TestPushRefusedStreamDoesNotRepeatTheWakeAfterSignOut(t *testing.T) {
	for _, platform := range []string{"fcm", "apns"} {
		t.Run(platform, func(t *testing.T) {
			fixture := newServerFixture(t)
			signInPushDevice(t, fixture, "dev-refused-1", "registration-before-refusal")
			var posts atomic.Int32
			signOut := func() {
				if posts.Add(1) > 1 {
					return
				}
				if err := fixture.application.store.RevokeSessionForGeneration(context.Background(), fixture.userID, 1, "session-dev-refused-1", time.Now()); err != nil {
					t.Errorf("sign out: %v", err)
				}
			}
			provider := httptest.NewUnstartedServer(http.NotFoundHandler())
			provider.EnableHTTP2 = true
			provider.Config.TLSNextProto = map[string]func(*http.Server, *tls.Conn, http.Handler){
				"h2": func(_ *http.Server, conn *tls.Conn, _ http.Handler) { refuseHTTP2Streams(conn, signOut) },
			}
			provider.StartTLS()
			defer provider.Close()
			client := newPushHTTPClient()
			client.Transport = provider.Client().Transport
			notifier := &httpPushNotifier{client: client, fcmEndpoint: provider.URL, apnsEndpoint: provider.URL}
			dispatchPushTo(t, fixture, notifier, store.PushRegistration{
				DeviceID: "dev-refused-1", Platform: platform, Token: strings.Repeat("ab", 16),
			})
			if posts.Load() != 1 {
				t.Fatalf("posts = %d, want only the one before the sign-out", posts.Load())
			}
		})
	}
}

func TestDeadRegistrationCleanupPreservesCorrectedEnvironment(t *testing.T) {
	fixture := newServerFixture(t)
	reg := store.PushRegistration{DeviceID: "dev-corrected-1", Platform: "apns", Token: strings.Repeat("ab", 16)}
	notifier := &funcPushNotifier{fn: func(ctx context.Context, sent store.PushRegistration, _ PushWakePayload) error {
		sent.Sandbox = true
		if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, sent, time.Now()); err != nil {
			t.Errorf("correct the environment: %v", err)
		}
		return fmt.Errorf("%w: apns BadDeviceToken", ErrPushRegistrationGone)
	}}
	dispatchPushTo(t, fixture, notifier, reg)
	kept, live, err := fixture.application.store.LivePushRegistrationForGeneration(context.Background(), fixture.userID, 1, reg.DeviceID, time.Now)
	if err != nil || !live || !kept.Sandbox || kept.Token != reg.Token {
		t.Fatalf("registration = %+v live = %v err = %v, want the corrected sandbox registration", kept, live, err)
	}
}

func TestPushRejectedAfterCredentialRefreshIsNotSentAgain(t *testing.T) {
	var posts atomic.Int32
	provider := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		posts.Add(1)
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer provider.Close()
	credentials := &rotatingTestTokenProvider{tokens: []string{"stale", "also-rejected"}}
	notifier := &httpPushNotifier{client: provider.Client(), fcmEndpoint: provider.URL, fcmTokens: credentials}
	dispatchPushTo(t, newServerFixture(t), notifier, store.PushRegistration{
		DeviceID: "dev-android-1", Platform: "fcm", Token: "valid-fcm-token-1234567890",
	})
	if posts.Load() != 2 || credentials.invalidations.Load() != 1 {
		t.Fatalf("posts = %d, refreshes = %d, want 2 and 1", posts.Load(), credentials.invalidations.Load())
	}
}

func TestPushRetryUsesTheCurrentRegistration(t *testing.T) {
	fixture := newServerFixture(t)
	signInPushDevice(t, fixture, "dev-rotate-1", "registration-before-rotation")
	var used []string
	notifier := &funcPushNotifier{fn: func(ctx context.Context, reg store.PushRegistration, _ PushWakePayload) error {
		used = append(used, reg.Token)
		if len(used) > 1 {
			return nil
		}
		if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
			DeviceID: reg.DeviceID, Platform: "fcm", Token: "registration-after-rotation",
		}, time.Now()); err != nil {
			t.Errorf("rotate: %v", err)
		}
		return &pushRetryableError{err: errors.New("503"), retryAfter: time.Millisecond}
	}}
	dispatcher := newPushDispatcher(fixture.application.store, notifier, nil)
	defer dispatcher.close()

	dispatcher.dispatch(pushJob{userID: fixture.userID, generation: 1, payload: PushWakePayload{Type: "sync_v2_head", LogEpoch: 1, HeadSeq: 1}})
	if want := []string{"registration-before-rotation", "registration-after-rotation"}; !slices.Equal(used, want) {
		t.Fatalf("registrations used = %v, want %v", used, want)
	}
}

func TestPushDispatchStopsWhenJobDeadlineExpires(t *testing.T) {
	fixture := newServerFixture(t)
	ctx := context.Background()
	for i := range 5 {
		if err := fixture.application.store.UpsertPushRegistrationForGeneration(ctx, fixture.userID, 1, store.PushRegistration{
			DeviceID: "dev-slow-" + string(rune('a'+i)), Platform: "fcm", Token: "slow-fcm-token-0123456789abcdef" + string(rune('a'+i)),
		}, time.Now()); err != nil {
			t.Fatalf("register slow %d: %v", i, err)
		}
	}
	var calls atomic.Int32
	notifier := &funcPushNotifier{fn: func(_ context.Context, _ store.PushRegistration, _ PushWakePayload) error {
		calls.Add(1)
		return &pushRetryableError{err: errors.New("429"), retryAfter: time.Minute}
	}}
	dispatcher := newPushDispatcher(fixture.application.store, notifier, nil)
	// Long enough for five store reads on a loaded runner, shorter than the retry.
	dispatcher.jobTimeout = 10 * time.Second
	dispatcher.baseBackoff = time.Minute
	defer dispatcher.close()

	start := time.Now()
	dispatcher.dispatch(pushJob{userID: fixture.userID, generation: 1, payload: PushWakePayload{Type: "sync_v2_head", LogEpoch: 1, HeadSeq: 1}})
	elapsed := time.Since(start)
	if elapsed >= dispatcher.jobTimeout {
		t.Fatalf("dispatch waited for a retry past the %v job deadline: elapsed=%v", dispatcher.jobTimeout, elapsed)
	}
	if calls.Load() != 5 {
		t.Fatalf("expected initial fan-out to attempt all 5 registrations without retrying past deadline, got %d calls", calls.Load())
	}
}

func TestPushClassificationAndSecurityGuards(t *testing.T) {
	if err := classifyAPNsResponse(http.StatusBadRequest, "", []byte(`{"reason":"DeviceTokenNotForTopic"}`)); errors.Is(err, ErrPushRegistrationGone) {
		t.Fatalf("DeviceTokenNotForTopic must not delete registration: %v", err)
	}
	if err := classifyAPNsResponse(http.StatusBadRequest, "", []byte(`{"reason":"BadDeviceToken"}`)); !errors.Is(err, ErrPushRegistrationGone) {
		t.Fatalf("BadDeviceToken should delete registration: %v", err)
	}
	if err := classifyFCMResponse(http.StatusNotFound, "", []byte(`{"error":{"message":"wrong url"}}`)); errors.Is(err, ErrPushRegistrationGone) {
		t.Fatalf("generic FCM 404 must not delete registration: %v", err)
	}
	if err := classifyFCMResponse(http.StatusNotFound, "", []byte(`{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}`)); !errors.Is(err, ErrPushRegistrationGone) {
		t.Fatalf("FCM 404 UNREGISTERED should delete registration: %v", err)
	}
	pubClient := newPublicPushHTTPClient()
	if tr, ok := pubClient.Transport.(*http.Transport); !ok || tr.Proxy != nil {
		t.Fatalf("expected public webpush transport to disable Proxy")
	}
	if isPublicPushIP(netip.MustParseAddr("100.64.0.1")) {
		t.Fatal("expected RFC 6598 shared address space 100.64.0.1 to be rejected")
	}

	// APNs 403 ExpiredProviderToken refreshes provider token and retries once.
	var apnsCalls atomic.Int32
	apnsSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if apnsCalls.Add(1) == 1 {
			w.WriteHeader(http.StatusForbidden)
			_, _ = w.Write([]byte(`{"reason":"ExpiredProviderToken"}`))
			return
		}
		if r.Header.Get("Authorization") != "bearer fresh-tok" {
			t.Errorf("expected refreshed APNs bearer, got %q", r.Header.Get("Authorization"))
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer apnsSrv.Close()
	tokens := &rotatingTestTokenProvider{tokens: []string{"stale-tok", "fresh-tok"}}
	notifier := &httpPushNotifier{client: apnsSrv.Client(), apnsEndpoint: apnsSrv.URL, apnsTokens: tokens}
	dispatchPushTo(t, newServerFixture(t), notifier, store.PushRegistration{
		DeviceID: "dev-ios-1", Platform: "apns", Token: strings.Repeat("ab", 16),
	})
	if apnsCalls.Load() != 2 || tokens.invalidations.Load() != 1 {
		t.Fatalf("expected 403 ExpiredProviderToken refresh retry, calls=%d inv=%d", apnsCalls.Load(), tokens.invalidations.Load())
	}

	// WebPush registration rejects surrounding whitespace in endpoint or keys.
	uaPriv, _ := ecdh.P256().GenerateKey(rand.Reader)
	authSecret := make([]byte, 16)
	_, _ = rand.Read(authSecret)
	spacedSub, _ := json.Marshal(map[string]any{
		"endpoint": "https://push.example.com/v1/abc",
		"keys": map[string]string{
			"p256dh": base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes()),
			"auth":   " " + base64.RawURLEncoding.EncodeToString(authSecret) + " ",
		},
	})
	fixture := newServerFixture(t)
	if err := fixture.application.store.UpsertPushRegistrationForGeneration(context.Background(), fixture.userID, 1, store.PushRegistration{
		DeviceID: fixture.deviceID, Platform: "webpush", Token: string(spacedSub),
	}, time.Now()); !errors.Is(err, store.ErrInvalidPushRegistration) {
		t.Fatalf("expected whitespace-padded webpush auth to be rejected, got %v", err)
	}
}

type rotatingTestTokenProvider struct {
	mu            sync.Mutex
	tokens        []string
	idx           int
	invalidations atomic.Int32
	onInvalidate  func()
}

func (p *rotatingTestTokenProvider) Token(context.Context) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.idx >= len(p.tokens) {
		return p.tokens[len(p.tokens)-1], nil
	}
	return p.tokens[p.idx], nil
}

func (p *rotatingTestTokenProvider) Invalidate() {
	p.invalidations.Add(1)
	if p.onInvalidate != nil {
		p.onInvalidate()
	}
	p.mu.Lock()
	if p.idx+1 < len(p.tokens) {
		p.idx++
	}
	p.mu.Unlock()
}

type funcPushNotifier struct {
	fn func(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error
}

func (f *funcPushNotifier) PrepareWake(context.Context, string) (pushCredential, error) {
	return "", nil
}

func (f *funcPushNotifier) SendWake(ctx context.Context, reg store.PushRegistration, _ pushCredential, payload PushWakePayload) error {
	return f.fn(ctx, reg, payload)
}
