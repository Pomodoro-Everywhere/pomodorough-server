"use strict";

// Day plan storage & sync (DESIGN 9, DAY_PLAN.md).
const test = require("node:test");
const assert = require("node:assert/strict");
const taskPlanning = require("./task-planning.js");
const historyView = require("./history-view.js");
const { viewFixture, settle, waitFor } = require("./test/ux-view-fixture.js");

function clientFor(current) {
  return {
    state: current.state,
    syncStorage: current.stale.external.syncStorage,
    use: current.use,
    host: current.host
  };
}

test("task.planDay.v1 plans, reorders, estimates, unplans keeping cleared day:null, and renames with 2 edits", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Taxes"), true);
  assert.equal(await current.use.addTask("Landlord"), true);
  const taxes = current.state.tasks.find((item) => item.title === "Taxes");
  const landlord = current.state.tasks.find((item) => item.title === "Landlord");
  const client = clientFor(current);
  const context = current.use.captureAccountContext();
  const today = "2026-12-23";

  await taskPlanning.mutatePlan(client, context,
    { type: "plan", taskId: taxes.id, position: "last", anchorTaskId: null }, today);
  await taskPlanning.mutatePlan(client, context,
    { type: "plan", taskId: landlord.id, position: "before", anchorTaskId: taxes.id }, today);
  await taskPlanning.mutatePlan(client, context,
    { type: "estimate", taskId: landlord.id, estimate: 3 }, today);
  const list1 = taskPlanning.dayPlanList(client.syncStorage, current.state.taskPlanning, current.state.tasks, today);
  assert.deepEqual(list1.today.map((row) => [row.taskId, row.estimate]), [[landlord.id, 3], [taxes.id, null]]);

  // Unplan keeps cleared plan stored with day: null so delayed edits cannot revive it.
  await taskPlanning.mutatePlan(client, context, { type: "unplan", taskId: taxes.id }, today);
  assert.equal(current.state.taskPlanning.plans[taxes.id].day, null);
  assert.ok(current.state.taskPlanning.pendingPlans[taxes.id]);

  // Rename moves plan to new ID and clears old ID with 2 queued edits.
  assert.equal(await current.use.renameTask(landlord, "Reply to landlord"), true);
  const renamed = current.state.tasks.find((item) => item.title === "Reply to landlord");
  const renameRes = await taskPlanning.mutatePlan(client, context,
    { type: "rename", taskId: landlord.id, newTaskId: renamed.id }, today);
  assert.equal(renameRes.edits.length, 2, "rename produces 2 edits");
  assert.equal(current.state.taskPlanning.plans[landlord.id].day, null);
  assert.equal(current.state.taskPlanning.plans[renamed.id].day, today);
  assert.equal(current.state.taskPlanning.plans[renamed.id].estimate, 3);
  assert.ok(current.state.taskPlanning.pendingPlans[landlord.id]);
  assert.ok(current.state.taskPlanning.pendingPlans[renamed.id]);
});

test("one-time adopt moves legacy local pins/order/estimates and lets shared plans win", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("First"), true);
  assert.equal(await current.use.addTask("Second"), true);
  const first = current.state.tasks.find((item) => item.title === "First");
  const second = current.state.tasks.find((item) => item.title === "Second");
  const client = clientFor(current);
  const context = current.use.captureAccountContext();
  const today = "2026-12-23";

  await taskPlanning.update(client, context, (board) => {
    board.planAdopted = false;
    board.pins = { [first.id]: today, [second.id]: today };
    board.order = [second.id, first.id];
    board.estimates = { [first.id]: 4, [second.id]: 2 };
    // Pre-existing shared plan on first wins over legacy adopt.
    board.plans = {
      [first.id]: {
        taskId: first.id, day: "2026-12-22", rank: 0, estimate: 1,
        editId: "11111111-1111-4111-8111-111111111111", updatedAtMs: 1_800_000_000_000
      }
    };
  });
  await taskPlanning.adopt(client, context, today);
  assert.equal(current.state.taskPlanning.planAdopted, true);
  assert.equal(current.state.taskPlanning.plans[first.id].estimate, 1, "shared plan wins");
  assert.equal(current.state.taskPlanning.plans[first.id].day, "2026-12-22");
  assert.equal(current.state.taskPlanning.plans[second.id].day, today);
  assert.equal(current.state.taskPlanning.plans[second.id].estimate, 2);
  // Running adopt a second time is a no-op.
  assert.equal(await taskPlanning.adopt(client, context, today), null);
});

test("planBatch limits to 256 edits and sends only server-known tasks", () => {
  const mkId = (i) => `00000000-0000-8000-8000-${String(i).padStart(12, "0")}`;
  const board = { plans: {}, pendingPlans: {} };
  const baseTasks = [];
  for (let i = 1; i <= 260; i++) {
    const id = mkId(i);
    baseTasks.push({ id, title: `T${i}` });
    board.plans[id] = { taskId: id, day: "2026-12-23", rank: i, estimate: null, editId: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, updatedAtMs: 100 };
    board.pendingPlans[id] = board.plans[id].editId;
  }
  const localOnlyId = mkId(999);
  board.plans[localOnlyId] = { taskId: localOnlyId, day: "2026-12-23", rank: 0, estimate: null, editId: "10000000-0000-4000-8000-000000000999", updatedAtMs: 100 };
  board.pendingPlans[localOnlyId] = board.plans[localOnlyId].editId;
  const orphanId = mkId(888);
  board.pendingPlans[orphanId] = "10000000-0000-4000-8000-000000000888";

  const { changes, more } = taskPlanning.planBatch(board, baseTasks, [...baseTasks, { id: localOnlyId, title: "Local" }]);
  assert.equal(changes.length, 256);
  assert.equal(more, true);
  assert.ok(!changes.some((edit) => edit.taskId === localOnlyId), "local-only task omitted from server batch");
  assert.ok(board.pendingPlans[localOnlyId], "local-only task edit stays queued");
  assert.equal(board.pendingPlans[orphanId], undefined, "orphan task edit dropped");
});

test("POST /api/v1/task-plans merges with task.plans.v1 and preserves concurrent edits", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Taxes"), true);
  const taxes = current.state.tasks.find((item) => item.title === "Taxes");
  current.state.baseTasks = [{ ...taxes }];
  const client = clientFor(current);
  const context = current.use.captureAccountContext();
  const today = historyView.dayKey();

  await taskPlanning.mutatePlan(client, context,
    { type: "plan", taskId: taxes.id, position: "last", anchorTaskId: null }, today);
  const firstEdit = current.state.taskPlanning.plans[taxes.id];

  const requests = [];
  client.use = {
    ...current.use,
    postMutation: async (url, body) => {
      requests.push({ url, body: JSON.parse(body) });
      // Concurrent local edit arrives while the POST is in flight!
      await taskPlanning.mutatePlan(client, context,
        { type: "estimate", taskId: taxes.id, estimate: 4 }, today);
      return {
        response: {
          ok: true, status: 200,
          json: async () => ({ plans: [firstEdit], revision: 2 })
        }
      };
    }
  };
  await taskPlanning.synchronizePlans(client, context);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, "/api/v1/task-plans");
  assert.equal(requests[0].body.changes.length, 1);
  // Concurrent estimate=4 edit must survive stale response and remain queued!
  assert.equal(current.state.taskPlanning.plans[taxes.id].estimate, 4);
  assert.ok(current.state.taskPlanning.pendingPlans[taxes.id]);
});

test("sync gates /api/v1/task-plans strictly on X-Pomodorough-Task-Plans: 1", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Taxes"), true);
  const taxes = current.state.tasks.find((item) => item.title === "Taxes");
  current.state.baseTasks = [{ ...taxes }];
  const client = clientFor(current);
  const context = current.use.captureAccountContext();
  await taskPlanning.mutatePlan(client, context,
    { type: "plan", taskId: taxes.id, position: "last", anchorTaskId: null }, "2026-12-23");

  // 404 leaves queue intact.
  client.use = {
    ...current.use,
    postMutation: async () => ({ response: { ok: false, status: 404, json: async () => ({}) } })
  };
  assert.equal(await taskPlanning.synchronizePlans(client, context), false);
  assert.ok(current.state.taskPlanning.pendingPlans[taxes.id], "404 preserves queued edit");

  // 409 account incarnation changed throws AccountOwnershipError.
  client.use = {
    ...current.use,
    postMutation: async () => ({
      response: { ok: false, status: 409, json: async () => ({ error: "account incarnation changed" }) }
    })
  };
  await assert.rejects(() => taskPlanning.synchronizePlans(client, context),
    (err) => err instanceof client.syncStorage.AccountOwnershipError);
});

test("app-sync only calls /api/v1/task-plans when X-Pomodorough-Task-Plans: 1 is advertised", async () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const src = fs.readFileSync(path.join(__dirname, "app-sync.js"), "utf8");
  assert.match(src, /X-Pomodorough-Task-Plans.*===.*"1"[\s\S]{0,120}synchronizePlans/);
});

test("acceptPlans prunes dead pendingPlans entries after rename or delete", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Landlord"), true);
  const landlord = current.state.tasks.find((item) => item.title === "Landlord");
  const client = clientFor(current);
  const context = current.use.captureAccountContext();
  const today = historyView.dayKey();

  await taskPlanning.mutatePlan(client, context,
    { type: "plan", taskId: landlord.id, position: "last", anchorTaskId: null }, today);
  assert.equal(await current.use.renameTask(landlord, "Reply to landlord"), true);
  const renamed = current.state.tasks.find((item) => item.title === "Reply to landlord");
  await taskPlanning.mutatePlan(client, context,
    { type: "rename", taskId: landlord.id, newTaskId: renamed.id }, today);
  assert.ok(current.state.taskPlanning.pendingPlans[landlord.id]);
  assert.ok(current.state.taskPlanning.pendingPlans[renamed.id]);

  // Simulate /api/v1/sync committing the rename so old ID leaves baseTasks and tasks.
  current.state.baseTasks = [{ ...renamed }];
  current.state.tasks = [{ ...renamed }];
  client.use = {
    ...current.use,
    postMutation: async (_url, body) => {
      const sent = JSON.parse(body).changes;
      assert.deepEqual(sent.map((row) => row.taskId), [renamed.id]);
      return {
        response: { ok: true, status: 200, json: async () => ({ plans: sent, revision: 3 }) }
      };
    }
  };
  await taskPlanning.synchronizePlans(client, context);
  assert.deepEqual(current.state.taskPlanning.pendingPlans, {}, "stale oldId pruned from pendingPlans");
  assert.equal(current.state.taskPlanning.plans[landlord.id], undefined, "stale oldId pruned from plans");
  assert.equal(current.state.taskPlanning.plans[renamed.id].day, today);
});

test("logout prompts before discarding unsynced pendingPlans edits", async () => {
  const incarnationFixture = require("./test/incarnation-fixture.js");
  const sessionModule = require("./app-session.js");
  const state = {
    authenticated: true, sessionIdentityValidated: true, csrfToken: "csrf",
    user: incarnationFixture.accountUser("user-1"),
    localOwnerId: incarnationFixture.ownerId("user-1"),
    bootstrapGateOwned: false, bootstrapPending: null, bootstrapBlocked: false,
    quarantinedLocal: null, ready: true, retrying: false, syncing: false,
    offlineOwnerMode: false, logoutRecoveryRequired: false, logoutRecoveryBusy: false,
    pending: [], pendingTaskOperations: [], pendingDurationOperations: [],
    pendingAutoStartOperations: [], pendingSelectedTaskOperations: [],
    taskPlanning: {
      pending: {},
      pendingPlans: { "00000000-0000-8000-8000-000000000001": "10000000-0000-4000-8000-000000000001" }
    }
  };
  let database = {};
  const calls = [];
  const host = {
    crypto: require("node:crypto").webcrypto,
    navigator: { onLine: true },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    location: { assign: () => {} },
    console: { warn: () => {} },
    fetch: async () => ({ ok: true, status: 200 }),
    setTimeout, clearTimeout,
    confirm: (message) => { calls.push(["confirm", message]); return false; },
    EventSource: class { addEventListener() {} close() {} }
  };
  const syncStorage = {
    AccountOwnershipError: incarnationFixture.storage.AccountOwnershipError,
    readAccountBinding: async () => ({ sourceOwnerId: state.localOwnerId, gateOwnerId: null }),
    guardedMutation: async () => {}
  };
  const session = sessionModule.create({
    state,
    external: { host, syncCore: incarnationFixture.sync, syncStorage, elements: { logoutButton: { disabled: false } } },
    use: {
      captureAccountContext: () => incarnationFixture.captureAccountContext(state, host, () => database),
      database: () => database,
      refreshAllPendingOperations: async () => {},
      clearLocalData: async () => { calls.push("clear"); },
      tr: (_key, _values, fallback) => fallback,
      render: () => {}, renderProfile: () => {}, renderSyncStatus: () => {}, showNotice: () => {}
    },
    emit: () => {}
  });
  await session.logout();
  assert.equal(calls.filter((entry) => entry[0] === "confirm").length, 1, "sign-out confirms unsynced plan edits");
  assert.equal(calls.includes("clear"), false, "cancelling sign-out keeps local data");
});
