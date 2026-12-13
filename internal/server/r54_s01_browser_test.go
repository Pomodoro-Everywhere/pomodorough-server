package server

import (
	"bytes"
	"encoding/json"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"pomodorough/internal/authn"
)

func TestBrowserR54S01MissingCSRF(t *testing.T) {
	if os.Getenv("POMODOROUGH_R54_S01_BROWSER") != "1" {
		t.Skip("set POMODOROUGH_R54_S01_BROWSER=1 to run Chromium sign-out recovery")
	}
	modes := []string{"transient", "offline"}
	output, err := runR54S01BrowserBatch(t, modes)
	t.Logf("%s", output)
	for _, mode := range modes {
		t.Run(mode, func(t *testing.T) {
			if err != nil {
				t.Fatal(err)
			}
			// Exit status alone passes a script that returns before its assertions.
			if !strings.Contains(output, "R54-S01-OK "+mode+"\n") {
				t.Fatalf("browser leg %s did not report success", mode)
			}
		})
	}
}

func startR54S01Case(t *testing.T, root, mode string) map[string]string {
	t.Helper()
	fixture := newServerFixture(t)
	fixture.application.cfg.WebRoot = root
	listener := httptest.NewTLSServer(fixture.application.Handler())
	t.Cleanup(func() {
		listener.CloseClientConnections()
		listener.Close()
	})
	fixture.application.cfg.PublicURL = listener.URL
	return map[string]string{
		"url": listener.URL, "mode": mode,
		"sessionCookie": authn.WebSessionCookie, "sessionToken": fixture.webToken,
		"csrfCookie": authn.CSRFCookie, "csrfToken": fixture.csrfToken,
	}
}

func runR54S01BrowserBatch(t *testing.T, modes []string) (string, error) {
	t.Helper()
	root, err := filepath.Abs("../../web")
	if err != nil {
		t.Fatal(err)
	}
	cases := make([]map[string]string, 0, len(modes))
	for _, mode := range modes {
		cases = append(cases, startR54S01Case(t, root, mode))
	}
	input, err := json.Marshal(map[string]any{"cases": cases})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := serverTestContext(t)
	defer cancel()
	command := exec.CommandContext(ctx, "node", "../../scripts/r54-s01-browser.test.cjs")
	command.Stdin = bytes.NewReader(input)
	output, err := command.CombinedOutput()
	return string(output), err
}
