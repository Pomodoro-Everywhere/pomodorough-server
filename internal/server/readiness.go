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
	readinessCoreVersion   = "0.63.0"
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
	{"index.html", "2c56dd8f698dd2f2b57a9077550908bfcc7b849d71230ac8467c5db6593c4a2a", false},
	{"privacy.html", "e936a5e4f7a6d2f743811229a8d0b20a7aafb43e87a8e3e8ce41dc7258baa0a9", false},
	{"signed-out.html", "c1fca8b5e82429919a5b90f4ffb4dbd5387b569ff5f1b13ce8c09740893416ec", false},
	{"not-found.html", "9a7ce217f962a9be63f9083200491f498c1662c987750672c65c232ec8849880", false},
	{"landing.css", "dd501ab7b7462bfdaee08b11118901dd3b79aab6a23baeb182574b900d33c909", false},
	{"platform-selector.js", "e53063090e5bbcdb8aa771c251c8226a023414154e1f4b22c2d4f510188e3e7d", false},
	{"landing.js", "7c830868b98815a58d9c3aee09257f57a0dd267aa1bf7134ea0dc65c9eae2960", false},
	{"landing-dial.js", "c98429d9d994bb4b8873f1cb82ea4d29636506d89ccd17fb11fb217273d784fb", false},
	{"sentry-client.js", "236759321bf8525140e846b56f52fa2a7be54c1c7298874cb0719fca48df5e78", false},
	{"app.html", "b2a0d9c3c202f415d2722d5356b86e91729c78826e2b5ae957e5a2bbd836d493", false},
	{"dial-spec.css", "1fe8fca1dba26080a8a36be7efd94058eaf3f89e1bd027cc7dfa6b9e44fc3042", false},
	{"dial.css", "fe66a9e7ca6e665fc14a25cad7549a5c09f919e3a035f0772421cf97214f8d15", false},
	{"app.css", "ca3a541ca3d03c7c95ed2a73cc3a884c04a92e9583b6851136cb1221fd3d74aa", false},
	{"shared-core-metadata.js", readinessSharedCoreMetadataDigest, true},
	{"shared-core.js", "162ec9c37166569fa79b6f15da58a794f73f33721a9893837dda94c4807af497", false},
	{"pomodorough_core.wasm", "3f6688d510fe896c4b16dc4f7873b28c5a704c9baf747597b54f1d19553c5f21", true},
	{"sync-core.js", "b8dff83f63e44a404e2dd61a7612be8a351c9c2f8839e2ab895b7477b2ab9712", false},
	{"sync-authority.js", "56c505663ec47ad1980976b65164da73c7d127be0272dc55bb4d35127af515d4", false},
	{"sync-storage-uuid.js", "be52474ddd6ccb52b9e67d56c4a92da49e42e178eb24e19838fac2a0209a4b51", false},
	{"workspace-core.js", "a3e0281f194b3f761ac0b2726352902a80f36c7a2b3e4ac63a011a5603d040bb", false},
	{"workspace-transaction.js", "654823dacd7df5026a3220b5ff762fc4c5941ddb9947f6c130a29e404b4c7074", false},
	{"sync-storage.js", "a0d833cc584d11ac2a99c8792d974954ac23441e3de414ec9cfb70fe2dea56d9", false},
	{"event-log-sync.js", "295c7a49bc5cf55dd760b2c4797cf66a874752505e56b823c8cd0a50c106c93d", false},
	{"event-log-exchange.js", "be78e7e246ebeaea7affd184b32c58083d2e3539624ba0bea91ff42f93325cd6", false},
	{"i18n.js", "76f384d094e9dad9bfc3615470b5e339aad51eccbe97c14c147de1faa3d4dfcd", false},
	{"locales/en.json", "c80061488cc51ac3e2fb9a5077ac1e6307357cff32deed2ea6f070a8023bc2d8", false},
	{"locales/ar-XB.json", "314a4acd433230bc0e99ece81216717c9d207e2ac2a372b074832f8bfead6164", false},
	{"app-runtime.js", "8193392c8dd148a709935a3fa76f020fe84afcb93a6ae0aa5a195d978377b351", false},
	{"account-operation.js", "10b7912df48b013b5ea0adc5dd71ac889f00f50a85c27039a15c6b065ec4ab33", false},
	{"app-state.js", "d944324140c8cfb9fd9cafa29583932a3ddefdec1e5d45eeeef81ac4db8fbc35", false},
	{"app-storage.js", "759785091e857f741dd86b4919f757078f2a6b0225e65f8bf265980ac54a2e4e", false},
	{"task-planning.js", "09cc41c3161473da89a989c9a99a4fc4e18da3f5a418c875186e89b672fa291c", false},
	{"timer-preferences.js", "3986014dcff374b09fefd510a62506bfb330eabf6a9204e737b263840ee06142", false},
	{"dial-spec.js", "7e6751a2b4f2e69772f6851b2d75993e30670de474018fb8e00855e6e2a5c4fb", false},
	{"dial-face.js", "c64d2dce5f56135a90cedb7bb6caba729d361179b7dfb87ff87662ab4bbb21e1", false},
	{"sync-attention.js", "3d5364a4b1d5bb673cbd72a42394d2d9860518046a29a26eabd151d8f4ced6cc", false},
	{"device-role.js", "ffd84a0c24080a44b32027a1df79d1fdbaa9592384d23289554fba249267d089", false},
	{"typed-start.js", "ecb71cc64558f514eb45496f6abf48172c8cb24290e8708b41b2241e4a94a0a1", false},
	{"today-view.js", "cce2bab3753f2a55392165237d7fecd6c9561fc729d2925260bc128816974430", false},
	{"mountains-view.js", "314a383d0324023aabe5a0f13a1710562020c2a6fb031b15915f93dfffb1aeee", false},
	{"history-view.js", "fad632417c506165b828d507ab534cb255ac43ca6572c393b0e303229c66f776", false},
	{"app-actions.js", "05e526d660bc442a4bb9f522014e52f586dbe09db02932f512949d0dfdba62c9", false},
	{"app-sync.js", "657d8b1891c48879e2712cf52f6cdcf6569f6aca8392b7cd9b2dee1d2b64a40b", false},
	{"app-bootstrap.js", "9e1600457f7dbb14c256b47a99da2581cda43428504be07bb8159334bea7fb36", false},
	{"app-session.js", "94dc83c0f191aca1684d1db4da7248e80d13fe87a8f7ef50724ea8472ef5dcbb", false},
	{"app-view.js", "b6dcad2924f1b5936c869f89605fc928650524ebbb67d7aae1192c484e0782d3", false},
	{"app.js", "467c0d069e07e2cff8d87fb3993d84bf484df1d30277a160b5d3b5fa3cc12bad", false},
	{"manifest.webmanifest", "83a332ee832b3d2a5e993b8fddf2c9348f17c1a57838c71f91a2653a4fe170cf", false},
	{"icon.svg", "f4d3a9573b419a4cf75567f787da865a9bfcaa4dcc8f31e205df80b9991e8270", false},
	{"sw.js", "580867f45a3b4c076eaec00648d42b66a08f7a3c93f5293a7dd7436ddd914712", false},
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
