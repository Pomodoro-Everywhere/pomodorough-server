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
	{"index.html", "1e5bfc59d56dcd7177256513b0a8c66de3fbc8c6ecdf4b865e82d2d3c2a7c3dc", false},
	{"privacy.html", "e936a5e4f7a6d2f743811229a8d0b20a7aafb43e87a8e3e8ce41dc7258baa0a9", false},
	{"signed-out.html", "d3328b37ea8a2c0add985541a8a8af92d655b809e04cfcf56de565f788c445c2", false},
	{"not-found.html", "76b360390874d3ebb79ae4971ce32c8fdf42e2aef41d7a057eaab1bbcb5c00e9", false},
	{"landing.css", "dd501ab7b7462bfdaee08b11118901dd3b79aab6a23baeb182574b900d33c909", false},
	{"platform-selector.js", "e53063090e5bbcdb8aa771c251c8226a023414154e1f4b22c2d4f510188e3e7d", false},
	{"landing.js", "7c830868b98815a58d9c3aee09257f57a0dd267aa1bf7134ea0dc65c9eae2960", false},
	{"landing-dial.js", "c98429d9d994bb4b8873f1cb82ea4d29636506d89ccd17fb11fb217273d784fb", false},
	{"sentry-client.js", "6c204bf4a57a5b35941d07e6dce05b326c0f7b1f2c2bdc82f391c092890f2be5", false},
	{"app.html", "e78648c6f7580d6c840cedf5e97f130dd92760a98ba92c2310598d0383ab3f53", false},
	{"dial-spec.css", "1fe8fca1dba26080a8a36be7efd94058eaf3f89e1bd027cc7dfa6b9e44fc3042", false},
	{"dial.css", "fe66a9e7ca6e665fc14a25cad7549a5c09f919e3a035f0772421cf97214f8d15", false},
	{"app.css", "3511db6410f68f0e6b5f1d862b1228a268f17c647ba0541f4cc6b0caad67a4f9", false},
	{"shared-core-metadata.js", readinessSharedCoreMetadataDigest, true},
	{"shared-core.js", "e1b8d39438db73d4793d4e396fe5545b8964ad0426e70d85e68a4e19171e3615", false},
	{"pomodorough_core.wasm", "b748f96fd0c8c8b30f9494321776bff95ec11315b939678c9791ede95f82829e", true},
	{"sync-core.js", "b8dff83f63e44a404e2dd61a7612be8a351c9c2f8839e2ab895b7477b2ab9712", false},
	{"sync-authority.js", "56c505663ec47ad1980976b65164da73c7d127be0272dc55bb4d35127af515d4", false},
	{"sync-storage-uuid.js", "be52474ddd6ccb52b9e67d56c4a92da49e42e178eb24e19838fac2a0209a4b51", false},
	{"workspace-core.js", "a3e0281f194b3f761ac0b2726352902a80f36c7a2b3e4ac63a011a5603d040bb", false},
	{"workspace-transaction.js", "ef38040371afe408691d8e6d485dc233ed581a6eb53bdbafbfa037236c73d574", false},
	{"sync-storage.js", "07cbcc232eebbf499505cc968f1c8f0b0e1875dec11dce2c5dc6dc06a3bddba8", false},
	{"i18n.js", "a064ec9ae1c221f765a7a1b40aac0e09d2eb6484e72d016e078db504efd14ae5", false},
	{"locales/en.json", "6250e5cce9918fca8f7de884346aca9a346275fa2555dce44efc0234600bedf8", false},
	{"locales/ar-XB.json", "bc41b5305c83887fa341546b3e6ac1beb8976904c211195ccc65ef73719fdd26", false},
	{"app-runtime.js", "8193392c8dd148a709935a3fa76f020fe84afcb93a6ae0aa5a195d978377b351", false},
	{"account-operation.js", "10b7912df48b013b5ea0adc5dd71ac889f00f50a85c27039a15c6b065ec4ab33", false},
	{"app-state.js", "339e8f457950a184f6eba786661a3a50757b94dcea3a2826a59d1c39985c89c3", false},
	{"app-storage.js", "759785091e857f741dd86b4919f757078f2a6b0225e65f8bf265980ac54a2e4e", false},
	{"task-planning.js", "219db5fd67b4b19f5dd291dd080423feb5c7749292cfe3093fb5e016223453a0", false},
	{"timer-preferences.js", "3986014dcff374b09fefd510a62506bfb330eabf6a9204e737b263840ee06142", false},
	{"dial-spec.js", "7e6751a2b4f2e69772f6851b2d75993e30670de474018fb8e00855e6e2a5c4fb", false},
	{"dial-face.js", "c64d2dce5f56135a90cedb7bb6caba729d361179b7dfb87ff87662ab4bbb21e1", false},
	{"sync-attention.js", "3d5364a4b1d5bb673cbd72a42394d2d9860518046a29a26eabd151d8f4ced6cc", false},
	{"device-role.js", "ffd84a0c24080a44b32027a1df79d1fdbaa9592384d23289554fba249267d089", false},
	{"typed-start.js", "e5a6bb15d8caf38fc8e7149bd9fcc79c5de7ea62604fe9e57dd60263e79ba627", false},
	{"history-view.js", "fad632417c506165b828d507ab534cb255ac43ca6572c393b0e303229c66f776", false},
	{"app-actions.js", "05e526d660bc442a4bb9f522014e52f586dbe09db02932f512949d0dfdba62c9", false},
	{"app-sync.js", "739e1fbfeb69fd2f8cb7b5a1c6255d573b15d2309e2f8799951f86a43681be95", false},
	{"app-bootstrap.js", "9e1600457f7dbb14c256b47a99da2581cda43428504be07bb8159334bea7fb36", false},
	{"app-session.js", "0c9ca06fbcd6b285b95f9efe7ab95f05128926401f442a5a7d901f9820a896a6", false},
	{"app-view.js", "c9fa8676c7d5b31b7e8074e49efc2d74ced09c84f61a7818d384df81d8e24dbc", false},
	{"app.js", "580d75ec84f9576b4474a94d48475236993945c8a58f923ec880baa84cd017f3", false},
	{"manifest.webmanifest", "83a332ee832b3d2a5e993b8fddf2c9348f17c1a57838c71f91a2653a4fe170cf", false},
	{"icon.svg", "f4d3a9573b419a4cf75567f787da865a9bfcaa4dcc8f31e205df80b9991e8270", false},
	{"sw.js", "be13798ef756c9bed5103871c4285a00c2fb611ff2c561764c76d7ddbc38e556", false},
	{"openapi.yaml", "83f323be8f089285b434691817bd05eeea2f4caf20bacc31183ae37e3833897a", false},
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
