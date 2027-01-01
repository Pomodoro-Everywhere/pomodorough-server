package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"pomodorough/internal/store"
)

// Clients compare this body exactly to learn that they must switch to Sync v2.
func TestSyncV1EndpointsNameTheUpgradeExactlyAfterCutover(t *testing.T) {
	fixture := newServerFixture(t)
	revision := int64(0)
	postSyncV2Bearer(t, fixture.handler, fixture.accessToken, "/api/v2/sync",
		store.SyncV2Request{DeviceID: fixture.deviceID, CutoverRevision: &revision, Push: []store.SyncV2Event{}})

	for _, endpoint := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/bootstrap", ""},
		{http.MethodPost, "/api/v1/sync", `{"deviceId":"` + fixture.deviceID + `","lastRevision":0,"commands":[]}`},
	} {
		t.Run(endpoint.path, func(t *testing.T) {
			request := httptest.NewRequest(endpoint.method, endpoint.path, strings.NewReader(endpoint.body))
			request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
			request.Header.Set("Content-Type", "application/json")
			response := httptest.NewRecorder()
			fixture.handler.ServeHTTP(response, request)
			if body := strings.TrimSpace(response.Body.String()); response.Code != http.StatusConflict || body != `{"error":"sync v2 required"}` {
				t.Fatalf("response = %d %s", response.Code, body)
			}
		})
	}
}
