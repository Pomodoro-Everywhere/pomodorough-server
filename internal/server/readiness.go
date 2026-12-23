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
	{"index.html", "d0cab7470b401b186e436e0b17ba4d0a6d0493fd1a9498a3a92cf98b6781c0ce", false},
	{"privacy.html", "df45c35c8bd90eee0183d54d084399fc2065c1f4cd7f01c9133918f451378f5a", false},
	{"signed-out.html", "d108704881154bdce55b1e104cfb866ec10b6acc38d225652565cbf48ff27cc6", false},
	{"not-found.html", "18712e337811e64057bfb3cfd8171e65b9ab97d792e3f865fe4c4bfb8f77f86b", false},
	{"landing.css", "ece3c066ab13508793e8790a169132f54a2807a5d96ef7d21733f6babe8be9b1", false},
	{"platform-selector.js", "e53063090e5bbcdb8aa771c251c8226a023414154e1f4b22c2d4f510188e3e7d", false},
	{"landing.js", "ab72f95f879d25b6a45dc6c1f4e8fe1d9091ce3bd42ff272b233fa12a41ab3dc", false},
	{"sentry-client.js", "6c204bf4a57a5b35941d07e6dce05b326c0f7b1f2c2bdc82f391c092890f2be5", false},
	{"app.html", "87418ec99f01c0d4bff1ab175e40eddf89bbad3532659ac069fcb596ee0b33d5", false},
	{"dial-spec.css", "1fe8fca1dba26080a8a36be7efd94058eaf3f89e1bd027cc7dfa6b9e44fc3042", false},
	{"app.css", "dccd1eb514f2acf885fc1f56d020755de229bbbd261691919befdc20796b46da", false},
	{"shared-core-metadata.js", readinessSharedCoreMetadataDigest, true},
	{"shared-core.js", "1217749ded7521a9be4a3e635d6b10fab32fca48dd5a033ffc0b5e255ece7e50", false},
	{"pomodorough_core.wasm", "4335c5002e2371e6ce7ccd459dc64382240a95157cf69a08fbe7bf9aa55cdf2a", true},
	{"sync-core.js", "cccad7bd197472019d9c62d8d6c3bb7b25f30ad2aa9f8205c7324cd029baaa89", false},
	{"sync-authority.js", "56c505663ec47ad1980976b65164da73c7d127be0272dc55bb4d35127af515d4", false},
	{"sync-storage-uuid.js", "be52474ddd6ccb52b9e67d56c4a92da49e42e178eb24e19838fac2a0209a4b51", false},
	{"workspace-core.js", "a3e0281f194b3f761ac0b2726352902a80f36c7a2b3e4ac63a011a5603d040bb", false},
	{"workspace-transaction.js", "ef38040371afe408691d8e6d485dc233ed581a6eb53bdbafbfa037236c73d574", false},
	{"sync-storage.js", "9e1fa6b20b8115b036fc42b4d7cc8040eaa59195cbe8d88c49523ef80ba5237f", false},
	{"i18n.js", "464ddf4b9a49677296b7818bfb3e3a41e622caf3f28cddd47a6122702b010bf3", false},
	{"locales/en.json", "cf2692226957ab1b650e8a7758e9d7bdea7ba83e0878511e0e522e46b873036b", false},
	{"locales/ar-XB.json", "85a0076ab2543efde289c430b242f97388033b0a7a7386dde6044c45be0bc84a", false},
	{"app-runtime.js", "8193392c8dd148a709935a3fa76f020fe84afcb93a6ae0aa5a195d978377b351", false},
	{"account-operation.js", "10b7912df48b013b5ea0adc5dd71ac889f00f50a85c27039a15c6b065ec4ab33", false},
	{"app-state.js", "1e615faf1047991fd375ef39cddce5a02beaddde02df32139500f7cb717e5858", false},
	{"app-storage.js", "759785091e857f741dd86b4919f757078f2a6b0225e65f8bf265980ac54a2e4e", false},
	{"task-planning.js", "219db5fd67b4b19f5dd291dd080423feb5c7749292cfe3093fb5e016223453a0", false},
	{"timer-preferences.js", "a165d7cd76c4c3a682d20a38874bc16b6db0d7e6741cbae6584d96c7fa53b4ea", false},
	{"dial-spec.js", "7e6751a2b4f2e69772f6851b2d75993e30670de474018fb8e00855e6e2a5c4fb", false},
	{"dial-face.js", "07666408a4951c0cf99d8fa03eb78650c80a388ba4631c7e33fc800c5a8fb3d0", false},
	{"history-view.js", "9b3581debe0813345d004b918b3aaab3029d0b40784c15f935e74c450e781048", false},
	{"app-actions.js", "857a8d045272dd6a083718bc92fa7b6adaeed8c632d3ac4ea0123f7d583f5a92", false},
	{"app-sync.js", "739e1fbfeb69fd2f8cb7b5a1c6255d573b15d2309e2f8799951f86a43681be95", false},
	{"app-bootstrap.js", "9e1600457f7dbb14c256b47a99da2581cda43428504be07bb8159334bea7fb36", false},
	{"app-session.js", "0c9ca06fbcd6b285b95f9efe7ab95f05128926401f442a5a7d901f9820a896a6", false},
	{"app-view.js", "f89e81c453e8bd36e66fe3b3eb3bdfb0c0c0ae7a4903daa6288a899eaf460d16", false},
	{"app.js", "21a857f435e35ab092bdb6de8e87c6a90c58a6bcda16485e685ca42798f0d13a", false},
	{"manifest.webmanifest", "56212a7cac1484e2bf9f48cfef67113577290a15dcb3ad082c7eedec6993cef2", false},
	{"icon.svg", "d04344ef9affa400fb6bbf287599dc479d14bdd6dfc907a80342d9b29be0333a", false},
	{"sw.js", "480ad4239b07f59a6cc760d887da7a4a2ff368c2af4c96f68e338bab06d1512f", false},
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
