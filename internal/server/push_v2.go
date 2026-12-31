package server

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/store"
)

const (
	pushMaxPendingAccounts    = 1024
	pushMaxConcurrentAccounts = 8
	pushMaxAttempts           = 3
	pushDefaultCoalesce       = 150 * time.Millisecond
	pushDefaultBaseBackoff    = 250 * time.Millisecond
	pushMaxRetryAfter         = 5 * time.Second
)

// ErrPushRegistrationGone signals that the push provider permanently rejected
// the registration token so the dispatcher should delete it.
var ErrPushRegistrationGone = errors.New("push registration no longer valid")

type pushRetryableError struct {
	err        error
	retryAfter time.Duration
}

func (e *pushRetryableError) Error() string { return e.err.Error() }
func (e *pushRetryableError) Unwrap() error { return e.err }

// pushCredentialsRejectedError asks the dispatcher to refresh the provider
// credentials and send again. The notifier does not resend by itself, because
// the device can sign out while the credentials are refreshed.
type pushCredentialsRejectedError struct {
	err         error
	credentials tokenProvider
}

func (e *pushCredentialsRejectedError) Error() string { return e.err.Error() }
func (e *pushCredentialsRejectedError) Unwrap() error { return e.err }

// pushCredential is the bearer value for one provider. It is empty when the
// provider needs none.
type pushCredential string

// errPushDeliverySkipped reports a device that may no longer be woken.
var errPushDeliverySkipped = errors.New("push delivery skipped")

type PushWakePayload struct {
	Type         string `json:"type"`
	LogEpoch     int64  `json:"logEpoch"`
	HeadSeq      int64  `json:"headSeq"`
	TimerChanged bool   `json:"timerChanged"`
	// The fields below are set only when Type is phaseEndPayloadType.
	TimerID   string `json:"timerId,omitempty"`
	Phase     string `json:"phase,omitempty"`
	EndedAtMs int64  `json:"endedAtMs,omitempty"`
}

type PushNotifier interface {
	// PrepareWake fetches the provider credential for a platform. This can be
	// slow, so the dispatcher does it before it checks that the device may
	// still be woken.
	PrepareWake(ctx context.Context, platform string) (pushCredential, error)
	// SendWake sends with the prepared credential and never fetches another.
	SendWake(ctx context.Context, reg store.PushRegistration, credential pushCredential, payload PushWakePayload) error
}

type webPushKeyProvider interface {
	WebPushPublicKey() string
}

type SyncV2DivergenceReport struct {
	DeviceID            string `json:"deviceId"`
	LogEpoch            int64  `json:"logEpoch"`
	HeadSeq             int64  `json:"headSeq"`
	ExpectedFingerprint string `json:"expectedFingerprint"`
	LocalFingerprint    string `json:"localFingerprint"`
	CoreVersion         string `json:"coreVersion,omitempty"`
}

// pushAccountKey names one pending job. Wakes for an account merge into one
// job; each phase end stays separate under its timer ID.
type pushAccountKey struct {
	userID     string
	generation int64
	timerID    string
}

type pushDispatcher struct {
	store          *store.Store
	notifier       PushNotifier
	logger         *slog.Logger
	ctx            context.Context
	cancel         context.CancelFunc
	mu             sync.Mutex
	pending        map[pushAccountKey]pushJob
	wake           chan struct{}
	sem            chan struct{}
	coalesceWindow time.Duration
	baseBackoff    time.Duration
	jobTimeout     time.Duration
	wg             sync.WaitGroup
}

type pushJob struct {
	userID          string
	generation      int64
	excludeDeviceID string
	payload         PushWakePayload
}

// reaches keeps silent wakes away from browsers and phase ends away from
// native apps, which schedule their own alerts.
func (j pushJob) reaches(platform string) bool {
	return (platform == "webpush") == (j.payload.Type == phaseEndPayloadType)
}

func newPushDispatcher(userStore *store.Store, notifier PushNotifier, logger *slog.Logger) *pushDispatcher {
	ctx, cancel := context.WithCancel(context.Background())
	dispatcher := &pushDispatcher{
		store:          userStore,
		notifier:       notifier,
		logger:         logger,
		ctx:            ctx,
		cancel:         cancel,
		pending:        make(map[pushAccountKey]pushJob),
		wake:           make(chan struct{}, 1),
		sem:            make(chan struct{}, pushMaxConcurrentAccounts),
		coalesceWindow: pushDefaultCoalesce,
		baseBackoff:    pushDefaultBaseBackoff,
		jobTimeout:     15 * time.Second,
	}
	dispatcher.wg.Add(1)
	go dispatcher.run()
	return dispatcher
}

func (d *pushDispatcher) enqueue(userID string, generation int64, excludeDeviceID string, payload PushWakePayload) {
	d.enqueueJob(pushAccountKey{userID: userID, generation: generation}, excludeDeviceID, payload)
}

func (d *pushDispatcher) enqueuePhaseEnd(target accountTarget, end store.PhaseEnd) bool {
	key := pushAccountKey{userID: target.userID, generation: target.generation, timerID: end.TimerID}
	return d.enqueueJob(key, "", PushWakePayload{
		Type: phaseEndPayloadType, TimerID: end.TimerID, Phase: end.Phase, EndedAtMs: end.EndsAtMs,
	})
}

// enqueueJob returns false when the queue is full and the job was dropped.
func (d *pushDispatcher) enqueueJob(key pushAccountKey, excludeDeviceID string, payload PushWakePayload) bool {
	if d == nil || d.notifier == nil || d.store == nil {
		return false
	}
	d.mu.Lock()
	existing, merged := d.pending[key]
	stored := merged || len(d.pending) < pushMaxPendingAccounts
	if merged {
		d.pending[key] = mergePushJobs(existing, excludeDeviceID, payload)
	} else if stored {
		d.pending[key] = pushJob{
			userID: key.userID, generation: key.generation, excludeDeviceID: excludeDeviceID, payload: payload,
		}
	}
	d.mu.Unlock()
	select {
	case d.wake <- struct{}{}:
	default:
	}
	return stored
}

func mergePushJobs(existing pushJob, excludeDeviceID string, incoming PushWakePayload) pushJob {
	if incoming.Type == phaseEndPayloadType {
		// A late resume moved the end of this timer.
		existing.payload = incoming
		return existing
	}
	if incoming.LogEpoch > existing.payload.LogEpoch ||
		(incoming.LogEpoch == existing.payload.LogEpoch && incoming.HeadSeq > existing.payload.HeadSeq) {
		existing.payload.LogEpoch = incoming.LogEpoch
		existing.payload.HeadSeq = incoming.HeadSeq
	}
	if incoming.Type != "" {
		existing.payload.Type = incoming.Type
	}
	existing.payload.TimerChanged = existing.payload.TimerChanged || incoming.TimerChanged
	if existing.excludeDeviceID != excludeDeviceID {
		existing.excludeDeviceID = ""
	}
	return existing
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
		case <-d.wake:
			if !d.sleepContext(d.ctx, d.coalesceWindow) {
				return
			}
			for _, job := range d.drainPending() {
				select {
				case <-d.ctx.Done():
					return
				case d.sem <- struct{}{}:
				}
				d.wg.Add(1)
				go func(j pushJob) {
					defer func() {
						<-d.sem
						d.wg.Done()
					}()
					d.dispatch(j)
				}(job)
			}
		}
	}
}

func (d *pushDispatcher) drainPending() []pushJob {
	d.mu.Lock()
	defer d.mu.Unlock()
	jobs := make([]pushJob, 0, len(d.pending))
	for k, job := range d.pending {
		jobs = append(jobs, job)
		delete(d.pending, k)
	}
	return jobs
}

func (d *pushDispatcher) sleepContext(ctx context.Context, duration time.Duration) bool {
	if duration <= 0 {
		return ctx.Err() == nil
	}
	timer := time.NewTimer(duration)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return ctx.Err() == nil
	}
}

type pushPendingRetry struct {
	reg     store.PushRegistration
	readyAt time.Time
}

func (d *pushDispatcher) dispatch(job pushJob) {
	timeout := d.jobTimeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	ctx, cancel := context.WithTimeout(d.ctx, timeout)
	defer cancel()
	regs, err := d.store.ListPushRegistrationsForGeneration(ctx, job.userID, job.generation, job.excludeDeviceID, time.Now)
	if err != nil || len(regs) == 0 {
		return
	}
	var retries []pushPendingRetry
	for _, reg := range regs {
		if ctx.Err() != nil {
			return
		}
		if !job.reaches(reg.Platform) {
			continue
		}
		if retryAfter, shouldRetry := d.tryDeliver(ctx, job, reg, 0); shouldRetry {
			delay := d.computeRetryDelay(retryAfter, 0)
			retries = append(retries, pushPendingRetry{reg: reg, readyAt: time.Now().Add(delay)})
		}
	}
	for _, pending := range retries {
		if ctx.Err() != nil {
			return
		}
		d.retryDelivery(ctx, job, pending.reg, pending.readyAt)
	}
}

func (d *pushDispatcher) tryDeliver(ctx context.Context, job pushJob, listed store.PushRegistration, attempt int) (time.Duration, bool) {
	reg, err := d.sendToCurrentRegistration(ctx, job, listed)
	var rejected *pushCredentialsRejectedError
	if errors.As(err, &rejected) {
		rejected.credentials.Invalidate()
		reg, err = d.sendToCurrentRegistration(ctx, job, listed)
	}
	if errors.Is(err, errPushDeliverySkipped) {
		return 0, false
	}
	if err == nil {
		return 0, false
	}
	if errors.Is(err, ErrPushRegistrationGone) {
		d.removeDeadRegistration(ctx, job, reg)
		return 0, false
	}
	if ctx.Err() != nil {
		return 0, false
	}
	var retryable *pushRetryableError
	if !errors.As(err, &retryable) || attempt+1 >= pushMaxAttempts {
		if d.logger != nil {
			d.logger.Warn("silent wake push failed", "platform", reg.Platform, "error", err)
		}
		return 0, false
	}
	return retryable.retryAfter, true
}

// sendToCurrentRegistration sends one wake. It reads the registration last,
// because the device can sign out or rotate it while the job waits or while the
// provider credentials are fetched.
func (d *pushDispatcher) sendToCurrentRegistration(ctx context.Context, job pushJob, reg store.PushRegistration) (store.PushRegistration, error) {
	for {
		prepared := reg.Platform
		credential, prepareErr := d.notifier.PrepareWake(ctx, prepared)
		current, live, err := d.store.LivePushRegistrationForGeneration(ctx, job.userID, job.generation, reg.DeviceID, time.Now)
		if err != nil && ctx.Err() == nil && d.logger != nil {
			d.logger.Warn("push registration check failed", "platform", prepared, "error", err)
		}
		if err != nil || !live || !job.reaches(current.Platform) {
			return reg, errPushDeliverySkipped
		}
		reg = current
		if reg.Platform == prepared {
			if prepareErr != nil {
				return reg, prepareErr
			}
			return reg, d.notifier.SendWake(ctx, reg, credential, job.payload)
		}
		// The device moved to another provider, so its credential is not the
		// prepared one. The job deadline bounds this loop.
	}
}

func (d *pushDispatcher) retryDelivery(ctx context.Context, job pushJob, reg store.PushRegistration, readyAt time.Time) {
	for attempt := 1; attempt < pushMaxAttempts; attempt++ {
		if deadline, ok := ctx.Deadline(); ok && !readyAt.Before(deadline) {
			return
		}
		if wait := time.Until(readyAt); wait > 0 && !d.sleepContext(ctx, wait) {
			return
		}
		nextRetryAfter, shouldRetry := d.tryDeliver(ctx, job, reg, attempt)
		if !shouldRetry {
			return
		}
		readyAt = time.Now().Add(d.computeRetryDelay(nextRetryAfter, attempt))
	}
}

func (d *pushDispatcher) computeRetryDelay(providerRetryAfter time.Duration, attempt int) time.Duration {
	if providerRetryAfter > 0 {
		return providerRetryAfter
	}
	delay := d.baseBackoff << attempt
	if delay > pushMaxRetryAfter {
		return pushMaxRetryAfter
	}
	return delay
}

func (d *pushDispatcher) removeDeadRegistration(ctx context.Context, job pushJob, reg store.PushRegistration) {
	if err := d.store.DeletePushRegistrationIfUnchangedForGeneration(ctx, job.userID, job.generation, reg); err != nil && d.logger != nil {
		d.logger.Warn("dead push registration cleanup failed", "platform", reg.Platform, "error", err)
	}
}

// httpPushNotifier sends silent wake pushes via configured FCM/APNs/WebPush endpoints.
type httpPushNotifier struct {
	client              *http.Client
	webPushClient       *http.Client
	fcmEndpoint         string
	fcmTokens           tokenProvider
	apnsEndpoint        string
	apnsSandboxEndpoint string
	apnsTokens          tokenProvider
	apnsTopic           string
	webPush             *webPushVAPID
}

func (n *httpPushNotifier) WebPushPublicKey() string {
	if n == nil || n.webPush == nil {
		return ""
	}
	return n.webPush.publicB64
}

func newDefaultPushNotifier(logger *slog.Logger) PushNotifier {
	client := newPushHTTPClient()
	fcmURL := validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_FCM_ENDPOINT"))
	apnsURL := strings.TrimRight(validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_APNS_ENDPOINT")), "/")
	apnsSandboxURL := strings.TrimRight(validateHTTPSPushEndpoint(os.Getenv("POMODOROUGH_APNS_SANDBOX_ENDPOINT")), "/")
	fcmTokens := buildFCMTokenProvider(client, logger)
	apnsTokens := buildAPNsTokenProvider(logger)
	webPush := buildWebPushVAPID(logger)
	if fcmURL == "" && apnsURL == "" && apnsSandboxURL == "" && webPush == nil {
		return nil
	}
	return &httpPushNotifier{
		client:              client,
		webPushClient:       newPublicPushHTTPClient(),
		fcmEndpoint:         fcmURL,
		fcmTokens:           fcmTokens,
		apnsEndpoint:        apnsURL,
		apnsSandboxEndpoint: apnsSandboxURL,
		apnsTokens:          apnsTokens,
		apnsTopic:           strings.TrimSpace(os.Getenv("POMODOROUGH_APNS_TOPIC")),
		webPush:             webPush,
	}
}

func newPublicPushHTTPClient() *http.Client {
	dialer := &net.Dialer{Timeout: 2 * time.Second}
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	transport.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
		host, port, err := net.SplitHostPort(addr)
		if err != nil {
			return nil, err
		}
		ips, err := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if err != nil || len(ips) == 0 {
			return nil, errors.New("webpush endpoint DNS resolution failed")
		}
		for _, ip := range ips {
			if !isPublicPushIP(ip) {
				return nil, errors.New("refusing non-public webpush endpoint")
			}
		}
		return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].String(), port))
	}
	client := newPushHTTPClient()
	client.Transport = transport
	return client
}

var sharedAddressSpace = netip.MustParsePrefix("100.64.0.0/10")

func isPublicPushIP(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsValid() && ip.IsGlobalUnicast() && !ip.IsPrivate() && !ip.IsLoopback() &&
		!ip.IsLinkLocalUnicast() && !ip.IsLinkLocalMulticast() && !ip.IsMulticast() && !ip.IsUnspecified() &&
		!sharedAddressSpace.Contains(ip)
}

func buildAPNsTokenProvider(logger *slog.Logger) tokenProvider {
	if pemBytes := readEnvOrFile("POMODOROUGH_APNS_KEY_PEM", "POMODOROUGH_APNS_KEY_PATH"); len(pemBytes) > 0 {
		provider, err := newAPNsTokenProvider(
			pemBytes,
			os.Getenv("POMODOROUGH_APNS_KEY_ID"),
			os.Getenv("POMODOROUGH_APNS_TEAM_ID"),
			nil,
		)
		if err == nil {
			return provider
		}
		if logger != nil {
			logger.Warn("push credential unusable", "env", "POMODOROUGH_APNS_KEY_PEM/PATH", "error", err)
		}
	}
	if bearer := strings.TrimSpace(os.Getenv("POMODOROUGH_APNS_BEARER")); bearer != "" {
		return &staticTokenProvider{token: bearer}
	}
	return nil
}

func buildFCMTokenProvider(client *http.Client, logger *slog.Logger) tokenProvider {
	if saJSON := readEnvOrFile("POMODOROUGH_FCM_SERVICE_ACCOUNT_JSON", "POMODOROUGH_FCM_SERVICE_ACCOUNT_PATH"); len(saJSON) > 0 {
		provider, err := newFCMTokenProvider(saJSON, client, nil)
		if err == nil {
			return provider
		}
		if logger != nil {
			logger.Warn("push credential unusable", "env", "POMODOROUGH_FCM_SERVICE_ACCOUNT_JSON/PATH", "error", err)
		}
	}
	if bearer := strings.TrimSpace(os.Getenv("POMODOROUGH_FCM_BEARER")); bearer != "" {
		return &staticTokenProvider{token: bearer}
	}
	return nil
}

func buildWebPushVAPID(logger *slog.Logger) *webPushVAPID {
	rawKey := string(readEnvOrFile("POMODOROUGH_VAPID_PRIVATE_KEY", "POMODOROUGH_VAPID_PRIVATE_KEY_PATH"))
	if strings.TrimSpace(rawKey) == "" {
		return nil
	}
	vapid, err := newWebPushVAPID(rawKey, os.Getenv("POMODOROUGH_VAPID_SUBJECT"), nil)
	if err != nil {
		if logger != nil {
			logger.Warn("push credential unusable", "env", "POMODOROUGH_VAPID_PRIVATE_KEY/PATH", "error", err)
		}
		return nil
	}
	return vapid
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
		// A followed 307 or 308 repeats the wake without a new registration
		// check, so the redirect response is classified as a failed delivery.
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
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

func (n *httpPushNotifier) PrepareWake(ctx context.Context, platform string) (pushCredential, error) {
	var credentials tokenProvider
	switch {
	case platform == "fcm" && n.fcmEndpoint != "":
		credentials = n.fcmTokens
	case platform == "apns" && (n.apnsEndpoint != "" || n.apnsSandboxEndpoint != ""):
		credentials = n.apnsTokens
	}
	if credentials == nil {
		return "", nil
	}
	bearer, err := credentials.Token(ctx)
	if err != nil {
		return "", &pushRetryableError{err: err}
	}
	return pushCredential(bearer), nil
}

func (n *httpPushNotifier) SendWake(ctx context.Context, reg store.PushRegistration, credential pushCredential, payload PushWakePayload) error {
	switch reg.Platform {
	case "fcm":
		return n.sendFCM(ctx, reg, credential, payload)
	case "apns":
		return n.sendAPNs(ctx, reg, credential, payload)
	case "webpush":
		return n.sendWebPush(ctx, reg, payload)
	default:
		return fmt.Errorf("unsupported push platform: %s", reg.Platform)
	}
}

func (n *httpPushNotifier) sendFCM(ctx context.Context, reg store.PushRegistration, credential pushCredential, payload PushWakePayload) error {
	if n.fcmEndpoint == "" {
		return nil
	}
	body, err := json.Marshal(map[string]any{
		"message": map[string]any{
			"token":   reg.Token,
			"android": map[string]any{"priority": "high"},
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
	req, err := newWakeRequest(ctx, n.fcmEndpoint, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if credential != "" {
		req.Header.Set("Authorization", "Bearer "+string(credential))
	}
	resp, err := n.client.Do(req)
	if err != nil {
		return &pushRetryableError{err: sanitizeTransportError("fcm", err)}
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024))
	err = classifyFCMResponse(resp.StatusCode, resp.Header.Get("Retry-After"), respBody)
	if resp.StatusCode == http.StatusUnauthorized && n.fcmTokens != nil {
		return &pushCredentialsRejectedError{err: err, credentials: n.fcmTokens}
	}
	return err
}

// newWakeRequest builds a POST that the HTTP transport cannot send again. A
// refused HTTP/2 stream is otherwise replayed after a delay without another
// registration check. The dispatcher retries instead, after that check.
func newWakeRequest(ctx context.Context, endpoint string, body []byte) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.GetBody = nil
	return req, nil
}

func (n *httpPushNotifier) sendAPNs(ctx context.Context, reg store.PushRegistration, credential pushCredential, payload PushWakePayload) error {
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
	req, err := newWakeRequest(ctx, targetURL, body)
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("apns-push-type", "background")
	req.Header.Set("apns-priority", "5")
	if n.apnsTopic != "" {
		req.Header.Set("apns-topic", n.apnsTopic)
	}
	if credential != "" {
		req.Header.Set("Authorization", "bearer "+string(credential))
	}
	resp, err := n.client.Do(req)
	if err != nil {
		return &pushRetryableError{err: sanitizeTransportError("apns", err)}
	}
	defer resp.Body.Close()
	respBody, _ := io.ReadAll(io.LimitReader(resp.Body, 8*1024))
	err = classifyAPNsResponse(resp.StatusCode, resp.Header.Get("Retry-After"), respBody)
	if n.apnsTokens != nil &&
		(resp.StatusCode == http.StatusUnauthorized || isAPNsExpiredProviderToken(resp.StatusCode, respBody)) {
		return &pushCredentialsRejectedError{err: err, credentials: n.apnsTokens}
	}
	return err
}

func isAPNsExpiredProviderToken(status int, body []byte) bool {
	if status != http.StatusForbidden {
		return false
	}
	var payload struct {
		Reason string `json:"reason"`
	}
	return json.Unmarshal(body, &payload) == nil && payload.Reason == "ExpiredProviderToken"
}

func (n *httpPushNotifier) sendWebPush(ctx context.Context, reg store.PushRegistration, payload PushWakePayload) error {
	if n.webPush == nil {
		return nil
	}
	var sub store.WebPushSubscription
	if err := json.Unmarshal([]byte(reg.Token), &sub); err != nil {
		return fmt.Errorf("%w: malformed webpush subscription", ErrPushRegistrationGone)
	}
	uaPub, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(sub.Keys.P256dh, "="))
	if err != nil {
		return fmt.Errorf("%w: invalid webpush p256dh", ErrPushRegistrationGone)
	}
	authSecret, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(sub.Keys.Auth, "="))
	if err != nil {
		return fmt.Errorf("%w: invalid webpush auth", ErrPushRegistrationGone)
	}
	plaintext, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	encrypted, err := encryptWebPushPayload(plaintext, uaPub, authSecret)
	if err != nil {
		return err
	}
	authHeader, err := n.webPush.authorizationHeader(sub.Endpoint)
	if err != nil {
		return err
	}
	req, err := newWakeRequest(ctx, sub.Endpoint, encrypted)
	if err != nil {
		return err
	}
	req.Header.Set("Authorization", authHeader)
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("Content-Type", "application/octet-stream")
	req.Header.Set("TTL", "300")
	req.Header.Set("Urgency", "high")
	httpClient := n.webPushClient
	if httpClient == nil {
		httpClient = n.client
	}
	resp, err := httpClient.Do(req)
	if err != nil {
		return &pushRetryableError{err: sanitizeTransportError("webpush", err)}
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4*1024))
	return classifyWebPushResponse(resp.StatusCode, resp.Header.Get("Retry-After"))
}

func classifyAPNsResponse(status int, retryAfter string, body []byte) error {
	if status < 300 {
		return nil
	}
	if status == http.StatusGone {
		return fmt.Errorf("%w: apns status 410", ErrPushRegistrationGone)
	}
	if status == http.StatusBadRequest {
		var payload struct {
			Reason string `json:"reason"`
		}
		if json.Unmarshal(body, &payload) == nil &&
			(payload.Reason == "BadDeviceToken" || payload.Reason == "Unregistered") {
			return fmt.Errorf("%w: apns %s", ErrPushRegistrationGone, payload.Reason)
		}
	}
	if status == http.StatusTooManyRequests || status >= 500 {
		return &pushRetryableError{
			err:        fmt.Errorf("apns push returned status %d", status),
			retryAfter: parseRetryAfterHeader(retryAfter),
		}
	}
	return fmt.Errorf("apns push returned status %d", status)
}

func classifyFCMResponse(status int, retryAfter string, body []byte) error {
	if status < 300 {
		return nil
	}
	if status == http.StatusGone || (status == http.StatusNotFound && isFCMUnregisteredBody(body)) {
		return fmt.Errorf("%w: fcm status %d", ErrPushRegistrationGone, status)
	}
	if status == http.StatusBadRequest &&
		(bytes.Contains(body, []byte("UNREGISTERED")) || bytes.Contains(body, []byte("not a valid FCM registration token"))) {
		return fmt.Errorf("%w: fcm rejected invalid token", ErrPushRegistrationGone)
	}
	if status == http.StatusTooManyRequests || status >= 500 {
		return &pushRetryableError{
			err:        fmt.Errorf("fcm push returned status %d", status),
			retryAfter: parseRetryAfterHeader(retryAfter),
		}
	}
	return fmt.Errorf("fcm push returned status %d", status)
}

func isFCMUnregisteredBody(body []byte) bool {
	var payload struct {
		Error struct {
			Details []struct {
				ErrorCode string `json:"errorCode"`
			} `json:"details"`
		} `json:"error"`
	}
	if json.Unmarshal(body, &payload) != nil {
		return false
	}
	for _, detail := range payload.Error.Details {
		if detail.ErrorCode == "UNREGISTERED" {
			return true
		}
	}
	return false
}

func classifyWebPushResponse(status int, retryAfter string) error {
	if status < 300 {
		return nil
	}
	if status == http.StatusNotFound || status == http.StatusGone {
		return fmt.Errorf("%w: webpush status %d", ErrPushRegistrationGone, status)
	}
	if status == http.StatusTooManyRequests || status >= 500 {
		return &pushRetryableError{
			err:        fmt.Errorf("webpush returned status %d", status),
			retryAfter: parseRetryAfterHeader(retryAfter),
		}
	}
	return fmt.Errorf("webpush returned status %d", status)
}

func parseRetryAfterHeader(raw string) time.Duration {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	if seconds, err := strconv.Atoi(trimmed); err == nil && seconds > 0 {
		return time.Duration(seconds) * time.Second
	}
	return 0
}

func (s *Server) SetPushNotifier(notifier PushNotifier) {
	s.phaseEnds.close()
	s.push.close()
	s.startPush(notifier)
}

func (s *Server) startPush(notifier PushNotifier) {
	s.push = newPushDispatcher(s.store, notifier, s.logger)
	s.phaseEnds = newPhaseEndScheduler(s.store, s.push, s.logger)
}

func (s *Server) handlePushConfig(w http.ResponseWriter, r *http.Request, _ principal) {
	var pubKey any
	if s.push != nil {
		if provider, ok := s.push.notifier.(webPushKeyProvider); ok {
			if key := provider.WebPushPublicKey(); key != "" {
				pubKey = key
			}
		}
	}
	writeJSON(w, r, http.StatusOK, map[string]any{"webPushPublicKey": pubKey})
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
	if reg.Platform == "webpush" {
		s.phaseEnds.browserRegistered(identity.UserID, identity.Generation)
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
