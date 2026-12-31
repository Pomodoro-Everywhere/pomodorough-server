package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"

	"pomodorough/internal/authn"
	"pomodorough/internal/store"
)

const (
	readinessCheckTimeout  = 2 * time.Second
	readinessAssetMaxBytes = 8 << 20
	readinessCoreVersion   = "0.65.0"
)

type readinessAsset struct {
	name       string
	digest     string
	provenance bool
}

type readinessCore interface {
	Call(context.Context, string, []byte) ([]byte, error)
}

type readinessFailure struct {
	code string
	err  error
}

func (failure *readinessFailure) Error() string { return failure.err.Error() }
func (failure *readinessFailure) Unwrap() error { return failure.err }

var readinessAssets = []readinessAsset{
	{"index.html", "ec500c3e0d7534952877acdbc65a4c248c3a078bffd75dce54d561901a5b6473", false},
	{"privacy.html", "e936a5e4f7a6d2f743811229a8d0b20a7aafb43e87a8e3e8ce41dc7258baa0a9", false},
	{"signed-out.html", "6f1f6e73b9086cd9fc6012def7f63c81274840c05bc7d31453af9854cc56f62f", false},
	{"not-found.html", "54699f00ea01c807df455ef86157ad62c1799b45b576984c5074cdfd31d6d8f4", false},
	{"landing.css", "dd501ab7b7462bfdaee08b11118901dd3b79aab6a23baeb182574b900d33c909", false},
	{"platform-selector.js", "e53063090e5bbcdb8aa771c251c8226a023414154e1f4b22c2d4f510188e3e7d", false},
	{"landing.js", "7c830868b98815a58d9c3aee09257f57a0dd267aa1bf7134ea0dc65c9eae2960", false},
	{"landing-dial.js", "c98429d9d994bb4b8873f1cb82ea4d29636506d89ccd17fb11fb217273d784fb", false},
	{"sentry-client.js", "236759321bf8525140e846b56f52fa2a7be54c1c7298874cb0719fca48df5e78", false},
	{"app.html", "d908698b0f6ad6cefbeabaf33df0b7e157bd7d87f5c70b53a75c5f8db9849a50", false},
	{"dial-spec.css", "1fe8fca1dba26080a8a36be7efd94058eaf3f89e1bd027cc7dfa6b9e44fc3042", false},
	{"dial.css", "fe66a9e7ca6e665fc14a25cad7549a5c09f919e3a035f0772421cf97214f8d15", false},
	{"app.css", "ca3a541ca3d03c7c95ed2a73cc3a884c04a92e9583b6851136cb1221fd3d74aa", false},
	{"shared-core-metadata.js", readinessSharedCoreMetadataDigest, true},
	{"shared-core.js", "162ec9c37166569fa79b6f15da58a794f73f33721a9893837dda94c4807af497", false},
	{"pomodorough_core.wasm", "2f2c1fb2d8ce47cdb0ac7d587afd07d22b4bea5d48c45a442d758670c6eddc70", true},
	{"sync-core.js", "b8dff83f63e44a404e2dd61a7612be8a351c9c2f8839e2ab895b7477b2ab9712", false},
	{"sync-authority.js", "56c505663ec47ad1980976b65164da73c7d127be0272dc55bb4d35127af515d4", false},
	{"sync-storage-uuid.js", "be52474ddd6ccb52b9e67d56c4a92da49e42e178eb24e19838fac2a0209a4b51", false},
	{"workspace-core.js", "a3e0281f194b3f761ac0b2726352902a80f36c7a2b3e4ac63a011a5603d040bb", false},
	{"workspace-transaction.js", "a65e0c093a8e6ef156ac965c70740bc62949962d63c377884a7386ffd5482875", false},
	{"sync-storage.js", "d825afa8a2138066d179fd27144e10bc130c13f6da88f862bbfc0df92889d218", false},
	{"event-log-sync.js", "76829bcf04620666c24c0e5405dd04ab8979eb043ce7b1b03a3d25dac4e0111f", false},
	{"event-log-exchange.js", "2680357cf6d684b27b91d1d8e144af6e1257e3913698cbe4df9ccf5c9edd3ffd", false},
	{"i18n.js", "27935663e79e85ead2ba8a27acfc5ec8391c35f9ff68b07c5539369900d4c1b8", false},
	{"locales/en.json", "5dcdabb685d8abc8168f7d7a7d474e34d745a82103e95a28af6a14c4394d1720", false},
	{"locales/ar-XB.json", "764f7867e5bae2c2e74bcfb050fd53e217064c71bdaf6f09e444beb3e04419ac", false},
	{"app-runtime.js", "8193392c8dd148a709935a3fa76f020fe84afcb93a6ae0aa5a195d978377b351", false},
	{"account-operation.js", "10b7912df48b013b5ea0adc5dd71ac889f00f50a85c27039a15c6b065ec4ab33", false},
	{"browser-push.js", "67d64d6c6690a567f0fb51b0d89c0dd3ded01ddc062957c79ab8f5da2f33d1e8", false},
	{"app-state.js", "0b18f0640c9d8d05764105283080799409369ee4413d04c21ad27ea02dff6564", false},
	{"app-storage.js", "903f3b4f853d94cf5dd97e0ca29e7e3f12649db9c76917df9edeb29d32e6a1e9", false},
	{"task-planning.js", "547a2d96f907622ef038a69b2cc4fc0eae2c145b5e3156f2bf5175602f3edb53", false},
	{"timer-preferences.js", "3986014dcff374b09fefd510a62506bfb330eabf6a9204e737b263840ee06142", false},
	{"dial-spec.js", "7e6751a2b4f2e69772f6851b2d75993e30670de474018fb8e00855e6e2a5c4fb", false},
	{"dial-face.js", "c64d2dce5f56135a90cedb7bb6caba729d361179b7dfb87ff87662ab4bbb21e1", false},
	{"sync-attention.js", "3d5364a4b1d5bb673cbd72a42394d2d9860518046a29a26eabd151d8f4ced6cc", false},
	{"device-role.js", "ffd84a0c24080a44b32027a1df79d1fdbaa9592384d23289554fba249267d089", false},
	{"typed-start.js", "ecb71cc64558f514eb45496f6abf48172c8cb24290e8708b41b2241e4a94a0a1", false},
	{"today-view.js", "cce2bab3753f2a55392165237d7fecd6c9561fc729d2925260bc128816974430", false},
	{"mountains-view.js", "314a383d0324023aabe5a0f13a1710562020c2a6fb031b15915f93dfffb1aeee", false},
	{"history-view.js", "fad632417c506165b828d507ab534cb255ac43ca6572c393b0e303229c66f776", false},
	{"app-actions.js", "57e69475b07ad6091f4ad39fb8dc62598c6e9abf9fa8f7947285aa1bdf0fc216", false},
	{"app-sync.js", "d0c9f9da23df0eea4a2e4024c7ed24df23f78a5c1d2dfcf4bcbe47a18f3a0848", false},
	{"app-bootstrap.js", "fd8ad5cd72d838296b4449492e1c317d12c0b0131d1e1ea6d4b7b80a1724da56", false},
	{"app-session.js", "a7e283c72d4fb167008b5b311f5d59f904fa983c648e0b575d46d9e994884bbd", false},
	{"app-view.js", "01f553b0835b735d3f4fc0c308dc67b116e91ef83c8e0d4aa474148dc6e70de9", false},
	{"app.js", "467c0d069e07e2cff8d87fb3993d84bf484df1d30277a160b5d3b5fa3cc12bad", false},
	{"manifest.webmanifest", "83a332ee832b3d2a5e993b8fddf2c9348f17c1a57838c71f91a2653a4fe170cf", false},
	{"icon.svg", "f4d3a9573b419a4cf75567f787da865a9bfcaa4dcc8f31e205df80b9991e8270", false},
	{"sw.js", "5d4f9558b16ec228bd6869a370f7cf1eb3b64cce4b0a0df64a14c1dd29a92dd8", false},
	{"openapi.yaml", "ad3339c0646d99310f5772ff5cf5a76c58e2e1ae749bfa630c13f86e2e68a490", false},
}

func readinessKeyDigest(secret []byte) [sha256.Size]byte {
	return sha256.Sum256(secret)
}

func (s *Server) handleReady(w http.ResponseWriter, request *http.Request) {
	timeout := s.readinessTimeout
	if timeout <= 0 {
		timeout = readinessCheckTimeout
	}
	ctx, cancel := context.WithTimeout(request.Context(), timeout)
	defer cancel()
	if err := s.readiness(ctx); err != nil {
		code := readinessErrorCode(ctx, err)
		s.logger.Warn("readiness check failed", "code", code)
		// Report only the bounded code: raw readiness errors can carry paths.
		reportInternalErrorToErrorMonitoring(err, request, "readiness check "+code)
		writeJSON(w, request, http.StatusServiceUnavailable, readinessResponse{Status: "not_ready", Error: code})
		return
	}
	writeJSON(w, request, http.StatusOK, readinessResponse{Status: "ready"})
}

type readinessResponse struct {
	Status string `json:"status"`
	Error  string `json:"error,omitempty"`
}

func (s *Server) readiness(ctx context.Context) error {
	digest := readinessKeyDigest(s.cfg.AppSecret)
	if len(s.cfg.AppSecret) < 32 || s.codec == nil || !authn.EqualHash(digest[:], s.appSecretDigest[:]) {
		return readinessError("key_unavailable", errors.New("application key material is unavailable"))
	}
	if s.store == nil {
		return readinessError("storage_unavailable", errors.New("account storage is unavailable"))
	}
	if err := s.store.Ready(ctx); err != nil {
		return err
	}
	if err := s.validateReadinessAssets(ctx); err != nil {
		return err
	}
	return s.validateReadinessCore(ctx)
}

func (s *Server) validateReadinessAssets(ctx context.Context) error {
	info, err := os.Lstat(s.cfg.WebRoot)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return readinessError("web_unavailable", errors.New("web root is unavailable"))
	}
	root, err := os.OpenRoot(s.cfg.WebRoot)
	if err != nil {
		return readinessError("web_unavailable", errors.New("web root is unavailable"))
	}
	defer root.Close()
	for _, asset := range readinessAssets {
		if err := validateReadinessAsset(ctx, root, asset); err != nil {
			code := "web_unavailable"
			if asset.provenance {
				code = "core_provenance_invalid"
			}
			return readinessError(code, err)
		}
	}
	return nil
}

func validateReadinessAsset(ctx context.Context, root *os.Root, asset readinessAsset) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	info, err := root.Lstat(asset.name)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o444 == 0 ||
		info.Size() <= 0 || info.Size() > readinessAssetMaxBytes {
		return fmt.Errorf("required asset %s has invalid metadata", asset.name)
	}
	file, err := root.Open(asset.name)
	if err != nil {
		return fmt.Errorf("open required asset %s: %w", asset.name, err)
	}
	digest, readErr := readinessFileDigest(ctx, file)
	closeErr := file.Close()
	if readErr != nil || closeErr != nil {
		return fmt.Errorf("read required asset %s", asset.name)
	}
	if hex.EncodeToString(digest[:]) != asset.digest {
		return fmt.Errorf("required asset %s has invalid digest", asset.name)
	}
	return nil
}

func readinessFileDigest(ctx context.Context, reader io.Reader) ([sha256.Size]byte, error) {
	hash := sha256.New()
	buffer := make([]byte, 64*1024)
	limited := io.LimitReader(reader, readinessAssetMaxBytes+1)
	for {
		if err := ctx.Err(); err != nil {
			return [sha256.Size]byte{}, err
		}
		count, err := limited.Read(buffer)
		if count > 0 {
			if _, writeErr := hash.Write(buffer[:count]); writeErr != nil {
				return [sha256.Size]byte{}, writeErr
			}
		}
		if errors.Is(err, io.EOF) {
			var digest [sha256.Size]byte
			copy(digest[:], hash.Sum(nil))
			return digest, nil
		}
		if err != nil {
			return [sha256.Size]byte{}, err
		}
	}
}

func (s *Server) validateReadinessCore(ctx context.Context) error {
	if s.readinessCore == nil {
		return readinessError("core_unavailable", errors.New("shared core runtime is unavailable"))
	}
	result, err := s.readinessCore.Call(ctx, "core.version", []byte(`{}`))
	if err != nil || len(result) > 4096 {
		return readinessError("core_unavailable", errors.New("shared core runtime probe failed"))
	}
	var envelope struct {
		OK    bool `json:"ok"`
		Value struct {
			SchemaVersion int    `json:"schemaVersion"`
			CoreVersion   string `json:"coreVersion"`
		} `json:"value"`
	}
	decoder := json.NewDecoder(bytes.NewReader(result))
	decoder.DisallowUnknownFields()
	if decoder.Decode(&envelope) != nil || decoder.Decode(&struct{}{}) != io.EOF || !envelope.OK ||
		envelope.Value.SchemaVersion != 1 || envelope.Value.CoreVersion != readinessCoreVersion {
		return readinessError("core_unavailable", errors.New("shared core runtime identity is invalid"))
	}
	return nil
}

func readinessError(code string, err error) error {
	return &readinessFailure{code: code, err: err}
}

func readinessErrorCode(ctx context.Context, err error) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) {
		return "check_timeout"
	}
	if errors.Is(ctx.Err(), context.Canceled) || errors.Is(err, context.Canceled) {
		return "check_canceled"
	}
	var failure *readinessFailure
	if errors.As(err, &failure) {
		return failure.code
	}
	return store.ReadinessErrorCode(err)
}
