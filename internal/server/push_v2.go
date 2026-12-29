package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"os"
	"strings"
	"sync"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/store"
)

type PushWakePayload struct {
	Type         string `json:"type"`
	LogEpoch     int64  `json:"logEpoch"`
	HeadSeq      int64  `json:"headSeq"`
	TimerChanged bool   `json:"timerChanged"`
}

type PushNotifier interface {
	SendWake(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error
}

type SyncV2DivergenceReport struct {
	DeviceID            string `json:"deviceId"`
	LogEpoch            int64  `json:"logEpoch"`
	HeadSeq             int64  `json:"headSeq"`
	ExpectedFingerprint string `json:"expectedFingerprint"`
	LocalFingerprint    string `json:"localFingerprint"`
	CoreVersion         string `json:"coreVersion,omitempty"`
}

type pushDispatcher struct {
	store    *store.Store
	notifier PushNotifier
	logger   *slog.Logger
	ctx      context.Context
	cancel   context.CancelFunc
	jobs     chan pushJob
	wg       sync.WaitGroup
}

type pushJob struct {
	userID          string
	generation      int64
	excludeDeviceID string
	payload         PushWakePayload
}

func newPushDispatcher(userStore *store.Store, notifier PushNotifier, logger *slog.Logger) *pushDispatcher {
	ctx, cancel := context.WithCancel(context.Background())
	dispatcher := &pushDispatcher{
		store:    userStore,
		notifier: notifier,
		logger:   logger,
		ctx:      ctx,
		cancel:   cancel,
		jobs:     make(chan pushJob, 256),
	}
	dispatcher.wg.Add(1)
	go dispatcher.run()
	return dispatcher
}

func (d *pushDispatcher) enqueue(userID string, generation int64, excludeDeviceID string, payload PushWakePayload) {
	if d == nil || d.notifier == nil || d.store == nil {
		return
	}
	select {
	case d.jobs <- pushJob{userID: userID, generation: generation, excludeDeviceID: excludeDeviceID, payload: payload}:
	default:
	}
}

func (d *pushDispatcher) close() {
	if d == nil {
		return
	}
	d.cancel()
	d.wg.Wait()
}

func (d *pushDispatcher) run() {
	defer d.wg.Done()
	for {
		select {
		case <-d.ctx.Done():
			return
		case job := <-d.jobs:
			d.dispatch(job)
		}
	}
}

func (d *pushDispatcher) dispatch(job pushJob) {
	ctx, cancel := context.WithTimeout(d.ctx, 10*time.Second)
	defer cancel()
	regs, err := d.store.ListPushRegistrationsForGeneration(ctx, job.userID, job.generation, job.excludeDeviceID)
	if err != nil || len(regs) == 0 {
		return
	}
	for _, reg := range regs {
		if err := d.notifier.SendWake(ctx, reg, job.payload); err != nil && d.logger != nil {
			d.logger.Warn("silent wake push failed", "platform", reg.Platform, "error", err)
		}
	}
}

// httpPushNotifier sends silent wake pushes via configured FCM/APNs endpoints.
// When neither endpoint is configured it acts as a safe no-op.
type httpPushNotifier struct {
	client              *http.Client
	fcmEndpoint         string
	fcmBearer           string
	apnsEndpoint        string
	apnsSandboxEndpoint string
	apnsBearer          string
	apnsTopic           string
}

func newDefaultPushNotifier() PushNotifier {
	fcmURL := validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_FCM_ENDPOINT"))
	apnsURL := strings.TrimRight(validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_APNS_ENDPOINT")), "/")
	apnsSandboxURL := strings.TrimRight(validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_APNS_SANDBOX_ENDPOINT")), "/")
	if fcmURL == "" && apnsURL == "" && apnsSandboxURL == "" {
		return nil
	}
	return &httpPushNotifier{
		client:              newPushHTTPClient(),
		fcmEndpoint:         fcmURL,
		fcmBearer:           strings.TrimSpace(os.Getenv("POMODOROUGH_FCM_BEARER")),
		apnsEndpoint:        apnsURL,
		apnsSandboxEndpoint: apnsSandboxURL,
		apnsBearer:          strings.TrimSpace(os.Getenv("POMODOROUGH_APNS_BEARER")),
		apnsTopic:           strings.TrimSpace(os.Getenv("POMODOROUGH_APNS_TOPIC")),
	}
}

func validateHTTPSPushEndpoint(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" {
		return ""
	}
	return parsed.String()
}

func newPushHTTPClient() *http.Client {
	return &http.Client{
		Timeout: 3 * time.Second,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= 10 {
				return errors.New("stopped after 10 redirects")
			}
			if !strings.EqualFold(req.URL.Scheme, "https") {
				return errors.New("refusing non-HTTPS push redirect")
			}
			return nil
		},
	}
}

func sanitizeTransportError(platform string, err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return fmt.Errorf("%s transport %s failed: %w", platform, urlErr.Op, urlErr.Err)
	}
	return fmt.Errorf("%s transport failed", platform)
}

func (n *httpPushNotifier) SendWake(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error {
	switch reg.Platform {
	case "fcm":
		return n.sendFCM(ctx, reg, payload)
	case "apns":
		return n.sendAPNs(ctx, reg, payload)
	default:
		return fmt.Errorf("unsupported push platform: %s", reg.Platform)
	}
}

func (n *httpPushNotifier) sendFCM(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error {
	if n.fcmEndpoint == "" {
		return nil
	}
	body, err := json.Marshal(map[string]any{
		"message": map[string]any{
			"token": reg.Token,
			"android": map[string]any{
				"priority": "high",
			},
			"data": map[string]string{
				"type":         payload.Type,
				"logEpoch":     fmt.Sprintf("%d", payload.LogEpoch),
				"headSeq":      fmt.Sprintf("%d", payload.HeadSeq),
				"timerChanged": fmt.Sprintf("%t", payload.TimerChanged),
			},
		},
	})
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, n.fcmEndpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if n.fcmBearer != "" {
		req.Header.Set("Authorization", "Bearer "+n.fcmBearer)
	}
	resp, err := n.client.Do(req)
	if err != nil {
		return sanitizeTransportError("fcm", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("fcm push returned status %d", resp.StatusCode)
	}
	return nil
}

func (n *httpPushNotifier) sendAPNs(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error {
	endpoint := n.apnsEndpoint
	if reg.Sandbox {
		endpoint = n.apnsSandboxEndpoint
	}
	if endpoint == "" {
		return nil
	}
	body, err := json.Marshal(map[string]any{
		"aps":  map[string]any{"content-available": 1},
		"sync": payload,
	})
	if err != nil {
		return err
	}
	targetURL := endpoint + "/3/device/" + url.PathEscape(reg.Token)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, targetURL, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("apns-push-type", "background")
	req.Header.Set("apns-priority", "5")
	if n.apnsTopic != "" {
		req.Header.Set("apns-topic", n.apnsTopic)
	}
	if n.apnsBearer != "" {
		req.Header.Set("Authorization", "bearer "+n.apnsBearer)
	}
	resp, err := n.client.Do(req)
	if err != nil {
		return sanitizeTransportError("apns", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("apns push returned status %d", resp.StatusCode)
	}
	return nil
}

func (s *Server) SetPushNotifier(notifier PushNotifier) {
	if s.push != nil {
		s.push.close()
	}
	s.push = newPushDispatcher(s.store, notifier, s.logger)
}

func (s *Server) handleRegisterPush(w http.ResponseWriter, r *http.Request, identity principal) {
	var reg store.PushRegistration
	if err := decodeJSON(w, r, 16*1024, &reg); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, "invalid push registration")
		return
	}
	if !validID(reg.DeviceID) {
		writeAPIError(w, r, http.StatusBadRequest, "invalid deviceId")
		return
	}
	if identity.Method == "bearer" && !authn.EqualString(identity.DeviceID, reg.DeviceID) {
		writeAPIError(w, r, http.StatusForbidden, "device mismatch")
		return
	}
	if err := s.store.UpsertPushRegistrationForGeneration(r.Context(), identity.UserID, identity.Generation, reg, time.Now()); err != nil {
		if errors.Is(err, store.ErrInvalidPushRegistration) {
			writeAPIError(w, r, http.StatusBadRequest, err.Error())
			return
		}
		s.writeSyncV2Error(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"registered": true})
}

func (s *Server) handleUnregisterPush(w http.ResponseWriter, r *http.Request, identity principal) {
	var req struct {
		DeviceID string `json:"deviceId"`
	}
	if err := decodeJSON(w, r, 4*1024, &req); err != nil || !validID(req.DeviceID) {
		writeAPIError(w, r, http.StatusBadRequest, "invalid deviceId")
		return
	}
	if identity.Method == "bearer" && !authn.EqualString(identity.DeviceID, req.DeviceID) {
		writeAPIError(w, r, http.StatusForbidden, "device mismatch")
		return
	}
	if err := s.store.DeletePushRegistrationForGeneration(r.Context(), identity.UserID, identity.Generation, req.DeviceID); err != nil {
		s.writeSyncV2Error(w, r, err)
		return
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"unregistered": true})
}

func (s *Server) handleSyncV2Divergence(w http.ResponseWriter, r *http.Request, identity principal) {
	var report SyncV2DivergenceReport
	if err := decodeJSON(w, r, 16*1024, &report); err != nil {
		writeAPIError(w, r, http.StatusBadRequest, "invalid divergence report")
		return
	}
	if !validID(report.DeviceID) || report.LogEpoch < 1 || report.HeadSeq < 0 ||
		len(report.ExpectedFingerprint) < 8 || len(report.ExpectedFingerprint) > 128 ||
		len(report.LocalFingerprint) < 8 || len(report.LocalFingerprint) > 128 {
		writeAPIError(w, r, http.StatusBadRequest, "invalid divergence report fields")
		return
	}
	if identity.Method == "bearer" && !authn.EqualString(identity.DeviceID, report.DeviceID) {
		writeAPIError(w, r, http.StatusForbidden, "device mismatch")
		return
	}
	if s.logger != nil {
		s.logger.Warn(
			"sync v2 client projection divergence detected",
			"logEpoch", report.LogEpoch,
			"headSeq", report.HeadSeq,
			"expectedFingerprint", report.ExpectedFingerprint,
			"localFingerprint", report.LocalFingerprint,
			"coreVersion", report.CoreVersion,
		)
	}
	reportInternalErrorToErrorMonitoring(
		fmt.Errorf("sync v2 divergence at epoch=%d seq=%d", report.LogEpoch, report.HeadSeq),
		r,
		"sync v2 divergence",
	)
	writeJSON(w, r, http.StatusAccepted, map[string]any{"recorded": true})
}
