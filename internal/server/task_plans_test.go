package server

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"testing"
	"time"

	"pomodorough/internal/store"
)

const planRoute = "/api/v1/task-plans"

func exchangePlans(t *testing.T, fixture serverFixture, incarnation string, changes ...store.TaskPlan) []store.TaskPlan {
	t.Helper()
	if changes == nil {
		changes = []store.TaskPlan{}
	}
	response := p221Request(t, fixture, http.MethodPost, planRoute, map[string]any{"changes": changes}, incarnation)
	var result store.TaskPlanResult
	if err := json.Unmarshal(response.Body.Bytes(), &result); err != nil || response.Code != 200 || result.Plans == nil {
		t.Fatalf("exchange error %v, status %d: %s", err, response.Code, response.Body.String())
	}
	return result.Plans
}

func dayPlan(taskID, day string, rank, updatedAtMs int64) store.TaskPlan {
	estimate := int64(3)
	return store.TaskPlan{
		TaskID: taskID, Day: &day, Rank: rank, Estimate: &estimate,
		EditID: fmt.Sprintf("10000000-0000-4000-8000-%012d", updatedAtMs%1_000_000), UpdatedAtMs: updatedAtMs,
	}
}

func requirePlans(t *testing.T, got []store.TaskPlan, want ...store.TaskPlan) {
	t.Helper()
	encode := func(plan store.TaskPlan) string {
		raw, err := json.Marshal(plan)
		if err != nil {
			t.Fatal(err)
		}
		return string(raw)
	}
	if !slices.EqualFunc(got, want, func(a, b store.TaskPlan) bool { return encode(a) == encode(b) }) {
		t.Fatalf("plans %v, want %v", got, want)
	}
}

func TestTaskPlansKeepTheLatestEditAndItsClearing(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	revisions, unsubscribe := fixture.application.hub.subscribe(fixture.userID, 1)
	defer unsubscribe()
	first := dayPlan(id, "2026-12-24", 1048576, 42)
	requirePlans(t, exchangePlans(t, fixture, incarnation, first), first)
	receiveRevision(t, revisions, 2)
	requirePlans(t, exchangePlans(t, fixture, incarnation, first), first)
	assertNoRevision(t, revisions)
	cleared := dayPlan(id, "", 0, 44)
	cleared.Day, cleared.Estimate = nil, nil
	requirePlans(t, exchangePlans(t, fixture, incarnation, cleared), cleared)
	receiveRevision(t, revisions, 3)
	delayed := dayPlan(id, "2026-12-23", 5, 43)
	requirePlans(t, exchangePlans(t, fixture, incarnation, delayed), cleared)
	assertNoRevision(t, revisions)
	requirePlans(t, exchangePlans(t, fixture, incarnation), cleared)
}

func TestTaskPlansRejectInvalidBatchesAndStaleAccount(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	plan := dayPlan(id, "2026-12-24", 1, 42)
	late := dayPlan(id, "2026-12-24", 1, time.Now().Add(time.Hour).UnixMilli())
	for _, changes := range []any{nil, []any{plan, plan}, []any{late}, []any{plan, map[string]any{"day": nil}}, make([]any, 257)} {
		if response := p221Request(t, fixture, http.MethodPost, planRoute, map[string]any{"changes": changes}, incarnation); response.Code != 400 {
			t.Fatalf("bad batch status %d: %s", response.Code, response.Body.String())
		}
	}
	requirePlans(t, exchangePlans(t, fixture, incarnation))
	body := map[string]any{"changes": []store.TaskPlan{plan}}
	request, response := newJSONRequest(t, http.MethodPost, "https://review.invalid"+planRoute, body)
	addWebAuthentication(request, fixture)
	request.Header.Set(accountIncarnationHeader, incarnation)
	fixture.handler.ServeHTTP(response, request)
	if response.Code != 403 {
		t.Fatalf("missing CSRF status %d", response.Code)
	}
	for _, fence := range []string{"", strings.Repeat("0", 64)} {
		if res := p221Request(t, fixture, http.MethodPost, planRoute, body, fence); res.Code != 409 {
			t.Fatalf("stale fence status %d", res.Code)
		}
	}
}

func TestTaskPlansFollowTheirTasks(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	exchangePlans(t, fixture, incarnation, dayPlan(id, "2026-12-24", 1, 42))
	remove := validTaskOperationJSON(time.Now().UTC().Add(time.Second), "Shared task")
	remove.Type, remove.Title, remove.ID = "delete", "", "task-operation-0002"
	recreate := validTaskOperationJSON(time.Now().UTC().Add(2*time.Second), "Shared task")
	recreate.ID = "task-operation-0003"
	for i, op := range []syncTaskOperationJSON{remove, recreate} {
		payload := syncRequestJSON{DeviceID: fixture.deviceID, LastRevision: int64Pointer(int64(i + 2)), Commands: []syncCommandJSON{}, TaskOperations: []syncTaskOperationJSON{op}}
		response := p221Request(t, fixture, http.MethodPost, "/api/v1/sync", payload, "")
		if response.Header().Get("X-Pomodorough-Task-Plans") != "1" || p221Decode(t, response)["plans"] != nil {
			t.Fatalf("plan discovery changed the sync response: %s", response.Body.String())
		}
	}
	requirePlans(t, exchangePlans(t, fixture, incarnation))
}

func TestTaskPlansBelongToTheChosenHistory(t *testing.T) {
	t.Parallel()
	fixture := newServerFixture(t)
	id, incarnation := seedCompletionTask(t, fixture)
	exchangePlans(t, fixture, incarnation, dayPlan(id, "2026-12-24", 1, 42))
	payload := emptyBootstrapResolutionJSON("resolution-http-replace-0002", fixture.deviceID, 2, store.BootstrapReplaceRemote)
	payload.TaskOperations = []syncTaskOperationJSON{validTaskOperationJSON(time.Now().UTC(), "Shared task")}
	p221Decode(t, p221Request(t, fixture, http.MethodPost, "/api/v1/bootstrap/resolve", payload, incarnation))
	requirePlans(t, exchangePlans(t, fixture, incarnation))
}
