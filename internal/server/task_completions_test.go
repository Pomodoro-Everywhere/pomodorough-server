package server

import (
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"pomodorough/internal/store"
)

const completionRoute = "/api/v1/task-completions"

func seedCompletionTask(t *testing.T, fixture serverFixture) (string, string) {
	t.Helper()
	op := validTaskOperationJSON(time.Now().UTC().Truncate(time.Millisecond), "Shared task")
	payload := syncRequestJSON{DeviceID: fixture.deviceID, LastRevision: int64Pointer(0), Commands: []syncCommandJSON{}, TaskOperations: []syncTaskOperationJSON{op}}
	response := p221Request(t, fixture, http.MethodPost, "/api/v1/sync", payload, "")
	snapshot := p221Decode(t, response)
	if response.Header().Get("X-Pomodorough-Task-Completions") != "1" || snapshot["completions"] != nil {
		t.Fatalf("completion discovery changed legacy response: %s", response.Body.String())
	}
	return op.TaskID, snapshot["accountIncarnation"].(string)
}

func exchangeCompletions(t *testing.T, fixture serverFixture, incarnation string, changes ...store.TaskCompletion) []store.TaskCompletion {
	t.Helper()
	if changes == nil {
		changes = []store.TaskCompletion{}
	}
	body := map[string]any{"changes": changes}
	response := p221Request(t, fixture, http.MethodPost, completionRoute, body, incarnation)
	var result store.TaskCompletionResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 200 || result.Completions == nil {
		t.Fatalf("exchange error %v, status %d: %s", err, response.Code, response.Body.String())
	}
	return result.Completions
}

func TestTaskCompletionsMigrateReopenAndReplayAcrossClients(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	legacy := store.TaskCompletion{TaskID: id, Done: true, EditID: "10000000-0000-4000-8000-000000000001"}
	offline := store.TaskCompletion{TaskID: id, Done: true, EditID: "20000000-0000-4000-8000-000000000002", UpdatedAtMs: 42}
	reopen := store.TaskCompletion{TaskID: id, Done: false, EditID: "30000000-0000-4000-8000-000000000003", UpdatedAtMs: 43}
	if got := exchangeCompletions(t, fixture, incarnation, legacy); len(got) != 1 || got[0] != legacy {
		t.Fatalf("legacy import %v", got)
	}
	request, response := newJSONRequest(t, http.MethodPost, "https://review.invalid"+completionRoute, map[string]any{"changes": []store.TaskCompletion{reopen}})
	request.Header.Set("Authorization", "Bearer "+fixture.accessToken)
	request.Header.Set(accountIncarnationHeader, incarnation)
	fixture.handler.ServeHTTP(response, request)
	p221Decode(t, response)
	for _, edit := range []store.TaskCompletion{offline, legacy, reopen} {
		if got := exchangeCompletions(t, fixture, incarnation, edit); len(got) != 1 || got[0] != reopen {
			t.Fatalf("stale/replayed edit %v produced %v", edit, got)
		}
	}
	legacyRead := syncRequestJSON{DeviceID: fixture.deviceID, LastRevision: int64Pointer(1), Commands: []syncCommandJSON{}}
	snapshot := p221Decode(t, p221Request(t, fixture, http.MethodPost, "/api/v1/sync", legacyRead, ""))
	if snapshot["revision"] != float64(3) || snapshot["completions"] != nil {
		t.Fatalf("unexpected legacy sync %v", snapshot)
	}
	if got := exchangeCompletions(t, fixture, incarnation); len(got) != 1 || got[0] != reopen {
		t.Fatalf("legacy client changed state %v", got)
	}
}

func TestTaskCompletionsRejectInvalidBatchesAndStaleAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	edit := store.TaskCompletion{TaskID: id, Done: true, EditID: "10000000-0000-4000-8000-000000000001"}
	for _, changes := range []any{nil, []any{edit, edit}, []any{edit, map[string]any{"done": false}}, make([]any, 257)} {
		if response := p221Request(t, fixture, http.MethodPost, completionRoute, map[string]any{"changes": changes}, incarnation); response.Code != 400 {
			t.Fatalf("bad batch status %d: %s", response.Code, response.Body.String())
		}
	}
	if got := exchangeCompletions(t, fixture, incarnation); len(got) != 0 {
		t.Fatal("partial write")
	}
	body := map[string]any{"changes": []store.TaskCompletion{edit}}
	request, response := newJSONRequest(t, http.MethodPost, "https://review.invalid"+completionRoute, body)
	addWebAuthentication(request, fixture)
	request.Header.Set(accountIncarnationHeader, incarnation)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != 403 {
		t.Fatalf("missing CSRF status %d", response.Code)
	}
	exchangeCompletions(t, fixture, incarnation, edit)
	fixture = p221Recreate(t, fixture)
	_, fresh := seedCompletionTask(t, fixture)
	for _, fence := range []string{"", incarnation} {
		if res := p221Request(t, fixture, http.MethodPost, completionRoute, body, fence); res.Code != 409 {
			t.Fatalf("stale fence status %d", res.Code)
		}
	}
	if got := exchangeCompletions(t, fixture, fresh); len(got) != 0 {
		t.Fatal("old completion leaked across account recreation")
	}
}

func TestTaskCompletionReplacement(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	revisions, unsubscribe := fixture.application.hub.subscribe(fixture.userID, 1)
	defer unsubscribe()
	edit := store.TaskCompletion{TaskID: id, Done: true, EditID: "10000000-0000-4000-8000-000000000001"}
	exchangeCompletions(t, fixture, incarnation, edit)
	receiveRevision(t, revisions, 2)
	exchangeCompletions(t, fixture, incarnation, edit)
	assertNoRevision(t, revisions)
	payload := emptyBootstrapResolutionJSON("resolution-http-replace-0001", fixture.deviceID, 2, store.BootstrapReplaceRemote)
	payload.TaskOperations = []syncTaskOperationJSON{validTaskOperationJSON(time.Now().UTC(), "Shared task")}
	p221Decode(t, p221Request(t, fixture, http.MethodPost, "/api/v1/bootstrap/resolve", payload, incarnation))
	receiveRevision(t, revisions, 3)
	if got := exchangeCompletions(t, fixture, incarnation); len(got) != 0 {
		t.Fatalf("completion survived account history replacement: %v", got)
	}
}

func TestCompletionBatchRequiresOneChangesKey(t *testing.T) {
	for _, raw := range []string{`{"changes":[],"changes":[]}`, `{"Changes":[]}`, `{"changes":[],"extra":true}`, `null`, `[]`, `{}`} {
		var batch completionBatch
		if err := json.Unmarshal([]byte(raw), &batch); err == nil {
			t.Errorf("accepted %s", raw)
		}
	}
}

func TestLegacyTaskRecreationStartsIncomplete(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	exchangeCompletions(t, fixture, incarnation, store.TaskCompletion{TaskID: id, Done: true, EditID: "10000000-0000-4000-8000-000000000001"})
	now := time.Now().UTC().Add(time.Second)
	remove := validTaskOperationJSON(now, "Shared task")
	remove.Type, remove.Title, remove.ID = "delete", "", "task-operation-0002"
	recreate := validTaskOperationJSON(now.Add(time.Second), "Shared task")
	recreate.ID = "task-operation-0003"
	for i, op := range []syncTaskOperationJSON{remove, recreate} {
		payload := syncRequestJSON{DeviceID: fixture.deviceID, LastRevision: int64Pointer(int64(i + 2)), Commands: []syncCommandJSON{}, TaskOperations: []syncTaskOperationJSON{op}}
		snapshot := p221Decode(t, p221Request(t, fixture, http.MethodPost, "/api/v1/sync", payload, ""))
		if len(snapshot["tasks"].([]any)) != i {
			t.Fatalf("unexpected legacy task snapshot %v", snapshot)
		}
	}
	if got := exchangeCompletions(t, fixture, incarnation); len(got) != 0 {
		t.Fatalf("recreated task inherited old completion: %v", got)
	}
}
