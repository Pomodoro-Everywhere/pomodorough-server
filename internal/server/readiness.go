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
	readinessAssetMaxBytes = 4 << 20
	readinessCoreVersion   = "0.61.0"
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
	{"index.html", "59c0283ea02c2434097fe7f6d235834fcbd54cadb0bb5ffb31204d9ee1f0cf59", false},
	{"privacy.html", "e936a5e4f7a6d2f743811229a8d0b20a7aafb43e87a8e3e8ce41dc7258baa0a9", false},
	{"signed-out.html", "1a771095ff991e2a9a15fa86e301ad90a5de207e634e2213484a6ccf26beaacd", false},
	{"not-found.html", "6b196743aa6aceab277b6d7387444304c3b41167153cace8435f850e83941add", false},
	{"landing.css", "dd501ab7b7462bfdaee08b11118901dd3b79aab6a23baeb182574b900d33c909", false},
	{"platform-selector.js", "e53063090e5bbcdb8aa771c251c8226a023414154e1f4b22c2d4f510188e3e7d", false},
	{"landing.js", "7c830868b98815a58d9c3aee09257f57a0dd267aa1bf7134ea0dc65c9eae2960", false},
	{"landing-dial.js", "c98429d9d994bb4b8873f1cb82ea4d29636506d89ccd17fb11fb217273d784fb", false},
	{"sentry-client.js", "6c204bf4a57a5b35941d07e6dce05b326c0f7b1f2c2bdc82f391c092890f2be5", false},
	{"app.html", "3b47e2d37d9f6ae813f6e738ea5b05dda5fb9740120c7e0f30fca850c4788388", false},
	{"dial-spec.css", "1fe8fca1dba26080a8a36be7efd94058eaf3f89e1bd027cc7dfa6b9e44fc3042", false},
	{"dial.css", "73cde59db96a1f9d99ab1f1085368c1a3bee93ed71006729fcbe4de218179d9e", false},
	{"app.css", "e5aa3050514c8fe0f19fa9bb98550cc8b8097ad6fee931cc7440c5377d9373df", false},
	{"shared-core-metadata.js", readinessSharedCoreMetadataDigest, true},
	{"shared-core.js", "1217749ded7521a9be4a3e635d6b10fab32fca48dd5a033ffc0b5e255ece7e50", false},
	{"pomodorough_core.wasm", "4335c5002e2371e6ce7ccd459dc64382240a95157cf69a08fbe7bf9aa55cdf2a", true},
	{"sync-core.js", "cccad7bd197472019d9c62d8d6c3bb7b25f30ad2aa9f8205c7324cd029baaa89", false},
	{"sync-authority.js", "56c505663ec47ad1980976b65164da73c7d127be0272dc55bb4d35127af515d4", false},
	{"sync-storage-uuid.js", "be52474ddd6ccb52b9e67d56c4a92da49e42e178eb24e19838fac2a0209a4b51", false},
	{"workspace-core.js", "a3e0281f194b3f761ac0b2726352902a80f36c7a2b3e4ac63a011a5603d040bb", false},
	{"workspace-transaction.js", "ef38040371afe408691d8e6d485dc233ed581a6eb53bdbafbfa037236c73d574", false},
	{"sync-storage.js", "9e1fa6b20b8115b036fc42b4d7cc8040eaa59195cbe8d88c49523ef80ba5237f", false},
	{"i18n.js", "56fa8cae4bf8e77a666759d804ac4dfdd6facfda7afa48af521713178affa6d2", false},
	{"locales/en.json", "469ed3978c5a10f3287b81a1aba068ab00499f248d9cd22abfcacba6c32c75d1", false},
	{"locales/ar-XB.json", "be802582e3f5a99d9dacd2d3e3721987f6c6c481ee6b8fd747cd3100b3f5378f", false},
	{"app-runtime.js", "8193392c8dd148a709935a3fa76f020fe84afcb93a6ae0aa5a195d978377b351", false},
	{"account-operation.js", "10b7912df48b013b5ea0adc5dd71ac889f00f50a85c27039a15c6b065ec4ab33", false},
	{"app-state.js", "339e8f457950a184f6eba786661a3a50757b94dcea3a2826a59d1c39985c89c3", false},
	{"app-storage.js", "759785091e857f741dd86b4919f757078f2a6b0225e65f8bf265980ac54a2e4e", false},
	{"task-planning.js", "219db5fd67b4b19f5dd291dd080423feb5c7749292cfe3093fb5e016223453a0", false},
	{"timer-preferences.js", "a165d7cd76c4c3a682d20a38874bc16b6db0d7e6741cbae6584d96c7fa53b4ea", false},
	{"dial-spec.js", "7e6751a2b4f2e69772f6851b2d75993e30670de474018fb8e00855e6e2a5c4fb", false},
	{"dial-face.js", "07666408a4951c0cf99d8fa03eb78650c80a388ba4631c7e33fc800c5a8fb3d0", false},
	{"sync-attention.js", "3d5364a4b1d5bb673cbd72a42394d2d9860518046a29a26eabd151d8f4ced6cc", false},
	{"device-role.js", "ffd84a0c24080a44b32027a1df79d1fdbaa9592384d23289554fba249267d089", false},
	{"history-view.js", "9b3581debe0813345d004b918b3aaab3029d0b40784c15f935e74c450e781048", false},
	{"app-actions.js", "857a8d045272dd6a083718bc92fa7b6adaeed8c632d3ac4ea0123f7d583f5a92", false},
	{"app-sync.js", "739e1fbfeb69fd2f8cb7b5a1c6255d573b15d2309e2f8799951f86a43681be95", false},
	{"app-bootstrap.js", "9e1600457f7dbb14c256b47a99da2581cda43428504be07bb8159334bea7fb36", false},
	{"app-session.js", "0c9ca06fbcd6b285b95f9efe7ab95f05128926401f442a5a7d901f9820a896a6", false},
	{"app-view.js", "65693c7d654227afd964052f9b4ced78b7a60dd7d9d6f19527f7654e52dcb961", false},
	{"app.js", "580d75ec84f9576b4474a94d48475236993945c8a58f923ec880baa84cd017f3", false},
	{"manifest.webmanifest", "83a332ee832b3d2a5e993b8fddf2c9348f17c1a57838c71f91a2653a4fe170cf", false},
	{"icon.svg", "f4d3a9573b419a4cf75567f787da865a9bfcaa4dcc8f31e205df80b9991e8270", false},
	{"sw.js", "fee1886c67950fe4a5b9f055debbba23228d9f8f51e34e15aa26d69bc87b38c5", false},
	{"openapi.yaml", "c06f51c8511cbfda1acb91455567c4f785f7b2a7732b47e8415f0d6fbcb08f30", false},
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
