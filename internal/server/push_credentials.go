package server

import (
	"context"
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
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
	"net/url"
	"os"
	"strings"
	"sync"
	"time"
)

const (
	apnsTokenTTL       = 45 * time.Minute
	fcmRefreshMargin   = 5 * time.Minute
	fcmDefaultTokenURI = "https://oauth2.googleapis.com/token"
	fcmScope           = "https://www.googleapis.com/auth/firebase.messaging"
	vapidTokenTTL      = 12 * time.Hour
)

type tokenProvider interface {
	Token(ctx context.Context) (string, error)
	Invalidate()
}

type staticTokenProvider struct {
	token string
}

func (p *staticTokenProvider) Token(_ context.Context) (string, error) { return p.token, nil }
func (p *staticTokenProvider) Invalidate()                             {}

type apnsTokenProvider struct {
	mu      sync.Mutex
	key     *ecdsa.PrivateKey
	keyID   string
	teamID  string
	now     func() time.Time
	cached  string
	expires time.Time
}

func newAPNsTokenProvider(pemBytes []byte, keyID, teamID string, now func() time.Time) (*apnsTokenProvider, error) {
	key, err := parseP256PrivateKey(pemBytes)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(keyID) == "" || strings.TrimSpace(teamID) == "" {
		return nil, errors.New("apns key id and team id are required")
	}
	if now == nil {
		now = time.Now
	}
	return &apnsTokenProvider{key: key, keyID: strings.TrimSpace(keyID), teamID: strings.TrimSpace(teamID), now: now}, nil
}

func (p *apnsTokenProvider) Token(_ context.Context) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	now := p.now().UTC()
	if p.cached != "" && now.Before(p.expires) {
		return p.cached, nil
	}
	token, err := signES256JWT(
		p.key,
		map[string]any{"alg": "ES256", "kid": p.keyID},
		map[string]any{"iss": p.teamID, "iat": now.Unix()},
	)
	if err != nil {
		return "", err
	}
	p.cached = token
	p.expires = now.Add(apnsTokenTTL)
	return token, nil
}

func (p *apnsTokenProvider) Invalidate() {
	p.mu.Lock()
	p.cached = ""
	p.expires = time.Time{}
	p.mu.Unlock()
}

type fcmServiceAccount struct {
	ClientEmail string `json:"client_email"`
	PrivateKey  string `json:"private_key"`
	TokenURI    string `json:"token_uri"`
}

type fcmTokenProvider struct {
	mu       sync.Mutex
	email    string
	key      *rsa.PrivateKey
	tokenURI string
	client   *http.Client
	now      func() time.Time
	cached   string
	expires  time.Time
}

func newFCMTokenProvider(saJSON []byte, client *http.Client, now func() time.Time) (*fcmTokenProvider, error) {
	var sa fcmServiceAccount
	if err := json.Unmarshal(saJSON, &sa); err != nil {
		return nil, fmt.Errorf("parse fcm service account: %w", err)
	}
	key, err := parseRSAPrivateKey([]byte(sa.PrivateKey))
	if err != nil {
		return nil, err
	}
	tokenURI := strings.TrimSpace(sa.TokenURI)
	if tokenURI == "" {
		tokenURI = fcmDefaultTokenURI
	}
	if strings.TrimSpace(sa.ClientEmail) == "" || validateHTTPSPushEndpoint(tokenURI) == "" {
		return nil, errors.New("invalid fcm service account email or token_uri")
	}
	if client == nil {
		client = newPushHTTPClient()
	}
	if now == nil {
		now = time.Now
	}
	return &fcmTokenProvider{email: sa.ClientEmail, key: key, tokenURI: tokenURI, client: client, now: now}, nil
}

func (p *fcmTokenProvider) Token(ctx context.Context) (string, error) {
	p.mu.Lock()
	now := p.now().UTC()
	if p.cached != "" && now.Before(p.expires) {
		token := p.cached
		p.mu.Unlock()
		return token, nil
	}
	p.mu.Unlock()

	assertion, err := signRS256JWT(
		p.key,
		map[string]any{"alg": "RS256", "typ": "JWT"},
		map[string]any{
			"iss":   p.email,
			"scope": fcmScope,
			"aud":   p.tokenURI,
			"iat":   now.Unix(),
			"exp":   now.Add(time.Hour).Unix(),
		},
	)
	if err != nil {
		return "", err
	}
	accessToken, ttl, err := p.exchangeAssertion(ctx, assertion)
	if err != nil {
		return "", err
	}
	p.mu.Lock()
	p.cached = accessToken
	margin := min(fcmRefreshMargin, ttl/2)
	p.expires = now.Add(ttl - margin)
	p.mu.Unlock()
	return accessToken, nil
}

func (p *fcmTokenProvider) exchangeAssertion(ctx context.Context, assertion string) (string, time.Duration, error) {
	form := url.Values{
		"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"},
		"assertion":  {assertion},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, p.tokenURI, strings.NewReader(form.Encode()))
	if err != nil {
		return "", 0, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := p.client.Do(req)
	if err != nil {
		return "", 0, sanitizeTransportError("fcm-oauth", err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 16*1024))
	if resp.StatusCode >= 300 {
		return "", 0, fmt.Errorf("fcm oauth token endpoint returned status %d", resp.StatusCode)
	}
	var parsed struct {
		AccessToken string `json:"access_token"`
		ExpiresIn   int64  `json:"expires_in"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil || parsed.AccessToken == "" {
		return "", 0, errors.New("invalid fcm oauth token response")
	}
	ttl := time.Duration(max(parsed.ExpiresIn, int64(60))) * time.Second
	return parsed.AccessToken, ttl, nil
}

func (p *fcmTokenProvider) Invalidate() {
	p.mu.Lock()
	p.cached = ""
	p.expires = time.Time{}
	p.mu.Unlock()
}

type webPushVAPID struct {
	privateKey *ecdsa.PrivateKey
	publicB64  string
	subject    string
	now        func() time.Time
}

func newWebPushVAPID(rawKey, subject string, now func() time.Time) (*webPushVAPID, error) {
	key, err := parseVAPIDPrivateKey(rawKey)
	if err != nil {
		return nil, err
	}
	subj := strings.TrimSpace(subject)
	if !strings.HasPrefix(subj, "mailto:") && !strings.HasPrefix(subj, "https://") {
		return nil, errors.New("vapid subject must start with mailto: or https://")
	}
	ecdhKey, err := key.ECDH()
	if err != nil {
		return nil, err
	}
	if now == nil {
		now = time.Now
	}
	return &webPushVAPID{
		privateKey: key,
		publicB64:  base64.RawURLEncoding.EncodeToString(ecdhKey.PublicKey().Bytes()),
		subject:    subj,
		now:        now,
	}, nil
}

func (v *webPushVAPID) authorizationHeader(endpoint string) (string, error) {
	parsed, err := url.Parse(endpoint)
	if err != nil || !strings.EqualFold(parsed.Scheme, "https") || parsed.Host == "" {
		return "", errors.New("invalid webpush endpoint")
	}
	aud := "https://" + parsed.Host
	jwt, err := signES256JWT(
		v.privateKey,
		map[string]any{"typ": "JWT", "alg": "ES256"},
		map[string]any{
			"aud": aud,
			"exp": v.now().UTC().Add(vapidTokenTTL).Unix(),
			"sub": v.subject,
		},
	)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("vapid t=%s, k=%s", jwt, v.publicB64), nil
}

// encryptWebPushPayload implements RFC 8291 (aes128gcm) content encryption.
func encryptWebPushPayload(plaintext, uaPublicBytes, authSecret []byte) ([]byte, error) {
	uaPub, err := ecdh.P256().NewPublicKey(uaPublicBytes)
	if err != nil {
		return nil, fmt.Errorf("invalid ua p256dh key: %w", err)
	}
	asPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, err
	}
	shared, err := asPriv.ECDH(uaPub)
	if err != nil {
		return nil, err
	}
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		return nil, err
	}
	return sealRFC8291(plaintext, uaPublicBytes, asPriv.PublicKey().Bytes(), authSecret, shared, salt)
}

func sealRFC8291(plaintext, uaPub, asPub, authSecret, shared, salt []byte) ([]byte, error) {
	keyInfo := make([]byte, 0, len("WebPush: info\x00")+len(uaPub)+len(asPub))
	keyInfo = append(keyInfo, "WebPush: info\x00"...)
	keyInfo = append(keyInfo, uaPub...)
	keyInfo = append(keyInfo, asPub...)
	ikm := hkdfExpandSHA256(hkdfExtractSHA256(authSecret, shared), keyInfo, 32)
	prk := hkdfExtractSHA256(salt, ikm)
	cek := hkdfExpandSHA256(prk, []byte("Content-Encoding: aes128gcm\x00"), 16)
	nonce := hkdfExpandSHA256(prk, []byte("Content-Encoding: nonce\x00"), 12)

	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, err
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, err
	}
	record := append(append([]byte{}, plaintext...), 0x02)
	ciphertext := gcm.Seal(nil, nonce, record, nil)

	out := make([]byte, 0, 16+4+1+len(asPub)+len(ciphertext))
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, 4096)
	out = append(out, byte(len(asPub)))
	out = append(out, asPub...)
	out = append(out, ciphertext...)
	return out, nil
}

func hkdfExtractSHA256(salt, ikm []byte) []byte {
	mac := hmac.New(sha256.New, salt)
	mac.Write(ikm)
	return mac.Sum(nil)
}

func hkdfExpandSHA256(prk, info []byte, length int) []byte {
	mac := hmac.New(sha256.New, prk)
	mac.Write(info)
	mac.Write([]byte{0x01})
	return mac.Sum(nil)[:length]
}

func signES256JWT(key *ecdsa.PrivateKey, header, claims map[string]any) (string, error) {
	signingInput, err := encodeJWTInput(header, claims)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(signingInput))
	r, s, err := ecdsa.Sign(rand.Reader, key, digest[:])
	if err != nil {
		return "", err
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func signRS256JWT(key *rsa.PrivateKey, header, claims map[string]any) (string, error) {
	signingInput, err := encodeJWTInput(header, claims)
	if err != nil {
		return "", err
	}
	digest := sha256.Sum256([]byte(signingInput))
	sig, err := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(sig), nil
}

func encodeJWTInput(header, claims map[string]any) (string, error) {
	hdrBytes, err := json.Marshal(header)
	if err != nil {
		return "", err
	}
	clmBytes, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(hdrBytes) + "." + base64.RawURLEncoding.EncodeToString(clmBytes), nil
}

func parseP256PrivateKey(pemBytes []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("invalid ec private key pem")
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		ecKey, ok := key.(*ecdsa.PrivateKey)
		if !ok || ecKey.Curve != elliptic.P256() {
			return nil, errors.New("expected P-256 EC private key")
		}
		return ecKey, nil
	}
	ecKey, err := x509.ParseECPrivateKey(block.Bytes)
	if err != nil || ecKey.Curve != elliptic.P256() {
		return nil, errors.New("expected P-256 EC private key")
	}
	return ecKey, nil
}

func parseVAPIDPrivateKey(raw string) (*ecdsa.PrivateKey, error) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "-----BEGIN") {
		return parseP256PrivateKey([]byte(trimmed))
	}
	scalar, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(trimmed, "="))
	if err != nil || len(scalar) != 32 {
		return nil, errors.New("invalid raw vapid private key")
	}
	ecdhKey, err := ecdh.P256().NewPrivateKey(scalar)
	if err != nil {
		return nil, err
	}
	pub := ecdhKey.PublicKey().Bytes()
	return &ecdsa.PrivateKey{
		PublicKey: ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(pub[1:33]),
			Y:     new(big.Int).SetBytes(pub[33:65]),
		},
		D: new(big.Int).SetBytes(scalar),
	}, nil
}

func parseRSAPrivateKey(pemBytes []byte) (*rsa.PrivateKey, error) {
	block, _ := pem.Decode(pemBytes)
	if block == nil {
		return nil, errors.New("invalid rsa private key pem")
	}
	if key, err := x509.ParsePKCS8PrivateKey(block.Bytes); err == nil {
		rsaKey, ok := key.(*rsa.PrivateKey)
		if !ok {
			return nil, errors.New("expected RSA private key")
		}
		return rsaKey, nil
	}
	return x509.ParsePKCS1PrivateKey(block.Bytes)
}

func readEnvOrFile(valueEnv, pathEnv string) []byte {
	if raw := strings.TrimSpace(os.Getenv(valueEnv)); raw != "" {
		return []byte(raw)
	}
	if path := strings.TrimSpace(os.Getenv(pathEnv)); path != "" {
		if data, err := os.ReadFile(path); err == nil {
			return data
		}
	}
	return nil
}
