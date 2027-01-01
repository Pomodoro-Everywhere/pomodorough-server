"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const nodeCrypto = require("node:crypto");
const { indexedDB, IDBKeyRange, IDBObjectStore } = require("fake-indexeddb");

const { SharedCore } = require("./shared-core.js");
const incarnationFixture = require("./test/incarnation-fixture.js");
const appStateModule = require("./app-state.js");
const appStorageModule = require("./app-storage.js");
const appSyncModule = require("./app-sync.js");
const appSessionModule = require("./app-session.js");
const appActionsModule = require("./app-actions.js");
const runtimeModule = require("./app-runtime.js");
const syncCore = require("./sync-core.js");
const syncStorage = require("./sync-storage.js");
const eventLogExchange = require("./event-log-exchange.js");
const taskPlanning = require("./task-planning.js");
const { sealedHistory } = require("./test/sealed-history-fixture.js");

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function transactionDone(transaction) {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

async function deleteTestDb() {
  await requestResult(indexedDB.deleteDatabase(appStorageModule.DB_NAME));
}

function createFakeEventSourceClass(opened) {
  return class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.listeners = new Map();
      this.closed = false;
      opened.push(this);
    }
    addEventListener(type, fn) { this.listeners.set(type, fn); }
    emit(type, data) {
      const fn = this.listeners.get(type);
      if (fn) fn({ data: typeof data === "string" ? data : JSON.stringify(data) });
    }
    close() { this.closed = true; }
  };
}

let cachedCore = null;
function loadWasmCore() {
  if (!cachedCore) {
    const bytes = fs.readFileSync(path.resolve(__dirname, "./pomodorough_core.wasm"));
    cachedCore = new SharedCore(new WebAssembly.Instance(new WebAssembly.Module(bytes), {}));
  }
  return cachedCore;
}

async function buildRuntime({ openedStreams }) {
  const core = loadWasmCore();
  syncStorage.setSharedCore(core);
  let seq = 0;
  const timers = [];
  const host = {
    indexedDB, IDBKeyRange,
    crypto: { randomUUID: () => nodeCrypto.randomUUID() },
    navigator: { onLine: true },
    location: { search: "", pathname: "/app", assign() {} },
    sessionStorage: { getItem: () => "tab-1", setItem() {}, removeItem() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    performance: { now: () => 1000 },
    console: { warn() {}, error() {} },
    EventSource: createFakeEventSourceClass(openedStreams),
    fetch: async () => { throw new Error("unexpected fetch"); },
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length; },
    clearTimeout() {}, setInterval: () => 1, clearInterval() {}
  };
  const state = appStateModule.createState(host);
  const externals = {
    host, elements: {}, syncCore, syncStorage,
    sharedCoreHost: { SharedCore: { load: async () => core } }
  };
  const builder = runtimeModule.createRuntime({ state, externals });
  builder.install(appStateModule);
  builder.install(appStorageModule);
  builder.install(appSyncModule);
  builder.install(appSessionModule);
  builder.install({
    manifest: {
      name: "test-stubs",
      provides: [
        "render", "renderSyncStatus", "renderProfile", "showNotice", "deleteTask",
        "stopCompletionAlert", "activeCompletionAlertTimerId", "selectedPhaseAfterCommandAcknowledgements",
        "prepareBootstrap", "restartBootstrapForCurrentAccount", "resumeStartup"
      ]
    },
    create: () => ({
      render() {}, renderSyncStatus() {}, renderProfile() {}, showNotice() {},
      deleteTask: async () => false, stopCompletionAlert() {}, activeCompletionAlertTimerId: () => null,
      selectedPhaseAfterCommandAcknowledgements: () => null,
      prepareBootstrap: async () => {}, restartBootstrapForCurrentAccount: async () => {},
      resumeStartup: async () => {}
    })
  });
  const runtime = builder.finalize();
  return { core, state, host, runtime, timers };
}

async function seedV1Account(db, user, revision = 4, extraMeta = {}) {
  const tx = db.transaction(["meta"], "readwrite");
  const meta = tx.objectStore("meta");
  meta.put({ key: "deviceId", value: "web-dev-1" });
  meta.put({ key: "deviceSequence", value: 1 });
  meta.put({ key: "hlc", value: { wallMs: 1_766_728_800_000, counter: 0 } });
  meta.put({
    key: "settings",
    value: {
      selectedPhase: "focus",
      durationSyncBootstrapped: true,
      autoStartSyncBootstrapped: true,
      selectedTaskSyncBootstrapped: true
    }
  });
  meta.put({
    key: "snapshot",
    value: {
      revision,
      canonicalTimer: null,
      history: [],
      tasks: [],
      durationsMs: { focus: 1_500_000, short_break: 300_000, long_break: 900_000 },
      autoStartBreaks: false,
      selectedTaskId: null,
      user
    }
  });
  for (const [key, value] of Object.entries(extraMeta)) meta.put({ key, value });
  await transactionDone(tx);
}

test("web client adopts sync v2 on 409 sync v2 required, switches to /api/v2/stream, and reloads cleanly", async (t) => {
  await deleteTestDb();
  t.after(deleteTestDb);
  const openedStreams = [];
  const user = incarnationFixture.accountUser("user-v2");
  const { core, state, host, runtime, timers } = await buildRuntime({ openedStreams });
  const db = await runtime.call("openDatabase");
  await seedV1Account(db, user, 4);
  db.close();

  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(runtime.call("database"), state.tabId);
  state.ready = true;
  state.authenticated = true;
  state.sessionIdentityValidated = true;
  state.bootstrapBlocked = false;
  state.bootstrapGatePersisted = false;
  state.csrfToken = "csrf-1";
  state.user = user;
  state.localOwnerId = syncCore.accountOwnerId(user);
  runtime.call("openRevisionStream");
  assert.equal(openedStreams.length, 1);
  assert.equal(openedStreams[0].url, "/api/v1/stream");

  const taskId = core.call("task.identity.v1", { title: "Ship v2" }).id;
  const now = 1_766_728_800_000;
  const v2Events = [
    { seq: 1, id: "ev-task-1", deviceId: "peer-1", originSeq: 1, atMs: now, action: { type: "task.upsert", taskId, title: "Ship v2" } },
    { seq: 2, id: "ev-pref-1", deviceId: "peer-1", originSeq: 2, atMs: now + 1, action: { type: "pref.autoStart", enabled: true } }
  ];
  const requests = [];
  host.fetch = async (url, init) => {
    requests.push({ url, body: JSON.parse(init.body) });
    if (url === "/api/v1/sync") {
      return { ok: false, status: 409, headers: new Headers(), json: async () => ({ error: "sync v2 required" }) };
    }
    if (url === "/api/v2/sync") {
      const req = JSON.parse(init.body);
      const pageEvents = req.afterSeq === 0 ? [v2Events[0]] : req.afterSeq === 1 ? [v2Events[1]] : [];
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          accountIncarnation: user.accountIncarnation,
          serverTimeMs: now + 10,
          logEpoch: 1,
          reset: false,
          baseSeq: req.afterSeq,
          headSeq: 2,
          hasMore: req.afterSeq === 0,
          snapshot: null,
          acks: [],
          events: pageEvents
        })
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  await runtime.call("syncNow", true);

  assert.deepEqual(requests.map((r) => r.url), ["/api/v1/sync", "/api/v2/sync", "/api/v2/sync"]);
  assert.equal(requests[1].body.cutoverRevision, 4);
  assert.equal(requests[2].body.cutoverRevision, 4);
  assert.equal(state.eventLogCutover?.active, true);
  await runtime.call("syncNow", true);
  assert.equal(requests.length, 4);
  assert.equal(requests[3].url, "/api/v2/sync");
  assert.equal(requests[3].body.cutoverRevision, undefined);
  assert.equal(requests[3].body.afterSeq, 2);
  assert.equal(state.eventLogLastSeq, 2);
  assert.equal(state.eventLogLogEpoch, 1);
  assert.equal(state.baseAutoStartBreaks, true);
  assert.deepEqual(state.baseTasks.map((item) => item.title), ["Ship v2"]);
  assert.equal(openedStreams[0].closed, true);
  assert.equal(openedStreams.length, 2);
  assert.equal(openedStreams[1].url, "/api/v2/stream");

  // Stale or already-seen head hints must not schedule redundant syncs; newer headSeq / epoch do.
  const beforeTimers = timers.length;
  openedStreams[1].emit("head", { logEpoch: 1, headSeq: 2 });
  assert.equal(timers.length, beforeTimers);
  openedStreams[1].emit("head", { logEpoch: 1, headSeq: 3 });
  assert.equal(timers.length, beforeTimers + 1);
  openedStreams[1].emit("head", { logEpoch: 2, headSeq: 1 });
  assert.equal(timers.length, beforeTimers + 2);

  // Cold restart must skip legacy migrations and restore the projected v2 state cleanly.
  runtime.call("database").close();
  const restartedStreams = [];
  const restarted = await buildRuntime({ openedStreams: restartedStreams });
  await restarted.runtime.call("loadLocalState");
  if (restarted.state.quarantinedLocal) {
    restarted.runtime.call("restoreOwnerState", restarted.state.quarantinedLocal);
  }
  assert.equal(restarted.state.eventLogCutover?.active, true);
  assert.equal(restarted.state.eventLogLastSeq, 2);
  assert.equal(restarted.state.baseAutoStartBreaks, true);
  assert.deepEqual(restarted.state.baseTasks.map((item) => item.title), ["Ship v2"]);
  restarted.runtime.call("database").close();
});

test("409 sync v2 required fails closed when a non-empty v1 claim is retained", async (t) => {
  await deleteTestDb();
  t.after(deleteTestDb);
  const openedStreams = [];
  const user = incarnationFixture.accountUser("user-v2-pending");
  const { state, host, runtime } = await buildRuntime({ openedStreams });
  const db = await runtime.call("openDatabase");
  await seedV1Account(db, user, 4);
  const tx = db.transaction(["pending"], "readwrite");
  tx.objectStore("pending").put({
    id: "cmd-unsent-1",
    deviceId: "web-dev-1",
    deviceSequence: 2,
    hlcWallMs: 1_766_728_800_001,
    hlcCounter: 0,
    type: "start",
    timerId: "tm-1",
    phase: "focus",
    plannedDurationMs: 1_500_000,
    observedElapsedMs: 0,
    occurredAt: "2026-12-26T12:00:00.000Z"
  });
  await transactionDone(tx);
  db.close();

  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(runtime.call("database"), state.tabId);
  state.ready = true;
  state.authenticated = true;
  state.sessionIdentityValidated = true;
  state.bootstrapBlocked = false;
  state.bootstrapGatePersisted = false;
  state.csrfToken = "csrf-1";
  state.user = user;
  state.localOwnerId = syncCore.accountOwnerId(user);

  const urls = [];
  host.fetch = async (url) => {
    urls.push(url);
    return { ok: false, status: 409, headers: new Headers(), json: async () => ({ error: "sync v2 required" }) };
  };

  await runtime.call("syncNow", true);

  assert.deepEqual(urls, ["/api/v1/sync"]);
  assert.equal(state.eventLogCutover, null);
  assert.equal(state.retrying, true);
  assert.equal(state.pending.length, 1);
  const persisted = await syncStorage.readSyncState(runtime.call("database"));
  assert.ok(persisted.outgoing?.sent?.commands?.length === 1);
  runtime.call("database").close();
});

test("active Sync v2 routes workspace and task-planning mutations exclusively to eventLog", async (t) => {
  await deleteTestDb();
  t.after(deleteTestDb);
  const taskPlanning = require("./task-planning.js");
  const openedStreams = [];
  const user = incarnationFixture.accountUser("user-v2-mutations");
  const { state, host, runtime } = await buildRuntime({ openedStreams });
  const db = await runtime.call("openDatabase");
  await seedV1Account(db, user, 0);
  db.close();

  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(runtime.call("database"), state.tabId);
  state.ready = true;
  state.authenticated = true;
  state.sessionIdentityValidated = true;
  state.bootstrapBlocked = false;
  state.bootstrapGatePersisted = false;
  state.csrfToken = "csrf-1";
  state.user = user;
  state.localOwnerId = syncCore.accountOwnerId(user);

  let serverSeq = 0;
  const pushedEvents = [];
  const requestedUrls = [];
  host.fetch = async (url, init) => {
    requestedUrls.push(url);
    const body = JSON.parse(init?.body || "{}");
    if (url === "/api/v1/sync") {
      return { ok: false, status: 409, headers: new Headers(), json: async () => ({ error: "sync v2 required" }) };
    }
    if (url === "/api/v2/sync") {
      const acks = [];
      const events = [];
      for (const ev of body.push || []) {
        serverSeq += 1;
        pushedEvents.push(ev);
        acks.push({ id: ev.id, status: "accepted", seq: serverSeq });
        events.push({ ...ev, seq: serverSeq });
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          accountIncarnation: user.accountIncarnation,
          logEpoch: 1,
          baseSeq: body.afterSeq,
          headSeq: serverSeq,
          serverTimeMs: 1_766_728_900_000,
          hasMore: false,
          reset: false,
          acks,
          events
        })
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  // Adopt Sync v2.
  await runtime.call("syncNow", true);
  assert.equal(state.eventLogCutover?.active, true);

  // Task upsert, rename, preferences, timer lifecycle, and selectPhase.
  const ctx = () => runtime.call("captureAccountContext");
  await runtime.call("persistWorkspaceIntent", { kind: "addAndSelectTask", title: "Draft spec" }, { preference: true, context: ctx() });
  assert.deepEqual(state.tasks.map((task) => task.title), ["Draft spec"]);
  const firstTask = state.tasks[0];

  await runtime.call("persistWorkspaceIntent", { kind: "renameTask", taskId: firstTask.id, title: "Review spec" }, { preference: true, context: ctx() });
  assert.deepEqual(state.tasks.map((task) => task.title), ["Review spec"]);
  const renamedTask = state.tasks[0];

  await runtime.call("persistWorkspaceIntent", { kind: "setDuration", phase: "focus", minutes: 30 }, { preference: true, context: ctx() });
  await runtime.call("persistWorkspaceIntent", { kind: "setAutoStart", enabled: true }, { preference: true, context: ctx() });
  assert.equal(state.durationsMs.focus, 30 * 60_000);
  assert.equal(state.autoStartBreaks, true);

  await runtime.call("persistWorkspaceIntent", { kind: "start" }, { context: ctx() });
  assert.equal(state.timer.status, "running");
  await runtime.call("persistWorkspaceIntent", { kind: "pause" }, { context: ctx() });
  assert.equal(state.timer.status, "paused");
  await runtime.call("persistWorkspaceIntent", { kind: "resume" }, { context: ctx() });
  assert.equal(state.timer.status, "running");
  await runtime.call("persistWorkspaceCompletion", "finishCommit", state.timer, ctx());
  assert.equal(state.timer.status, "running");
  assert.equal(state.timer.phase, "short_break");
  assert.equal(state.history.length, 1);
  await runtime.call("persistWorkspaceIntent", { kind: "cancelAndClear" }, { requestedTimer: state.timer, context: ctx() });
  assert.equal(state.timer.id, null);
  await runtime.call("persistWorkspaceIntent", { kind: "selectPhase", phase: "short_break" }, { context: ctx() });
  assert.equal(state.selectedPhase, "short_break");

  // Task completion and day plan mutations route to eventLog too.
  const planningClient = {
    state,
    syncStorage,
    host,
    use: {
      database: () => runtime.call("database"),
      scheduleSync: () => {},
      postMutation: () => { throw new Error("legacy v1 task-planning endpoint must not be called"); }
    }
  };
  await taskPlanning.update(planningClient, ctx(), (board) => {
    taskPlanning.changeCompletion(board, renamedTask.id, true, host.crypto.randomUUID(), 1_766_728_905_000);
  });
  await taskPlanning.mutatePlan(planningClient, ctx(), { type: "plan", taskId: renamedTask.id, position: "last", anchorTaskId: null }, "2026-12-29");
  assert.equal(await taskPlanning.synchronize(planningClient, ctx()), false);
  assert.equal(await taskPlanning.synchronizePlans(planningClient, ctx()), false);

  // Zero rows in any legacy queue!
  const beforeSync = await syncStorage.readSyncState(runtime.call("database"));
  assert.equal(beforeSync.commands.length, 0);
  assert.equal(beforeSync.taskOperations.length, 0);
  assert.equal(beforeSync.durationOperations.length, 0);
  assert.equal(beforeSync.autoStartOperations.length, 0);
  assert.equal(beforeSync.selectedTaskOperations.length, 0);
  assert.ok(Object.keys(beforeSync.eventLog.state.pendingEvents).length >= 10);

  // Pushing via /api/v2/sync drains all pending events and keeps legacy routes unused.
  await runtime.call("syncNow", true);
  assert.equal(state.eventLogPendingCount, 0);
  const actionTypes = pushedEvents.map((ev) => ev.action.type);
  for (const expected of [
    "task.upsert", "pref.selectedTask", "task.rename", "pref.duration", "pref.autoStart",
    "timer.start", "timer.pause", "timer.resume", "timer.finish", "timer.clear",
    "task.complete", "task.plan"
  ]) {
    assert.ok(actionTypes.includes(expected), `missing ${expected} in ${JSON.stringify(actionTypes)}`);
  }
  assert.ok(!requestedUrls.includes("/api/v1/task-completions"));
  assert.ok(!requestedUrls.includes("/api/v1/task-plans"));
  runtime.call("database").close();
});

test("active Sync v2 plans local pause and rename against peer-pulled eventLog state", async (t) => {
  await deleteTestDb();
  t.after(deleteTestDb);
  const openedStreams = [];
  const user = incarnationFixture.accountUser("user-v2-peer");
  const { state, host, runtime } = await buildRuntime({ openedStreams });
  const db = await runtime.call("openDatabase");
  await seedV1Account(db, user, 0);
  db.close();

  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(runtime.call("database"), state.tabId);
  state.ready = true;
  state.authenticated = true;
  state.sessionIdentityValidated = true;
  state.bootstrapBlocked = false;
  state.bootstrapGatePersisted = false;
  state.csrfToken = "csrf-1";
  state.user = user;
  state.localOwnerId = syncCore.accountOwnerId(user);

  const core = loadWasmCore();
  const peerTask = core.taskIdentity({ title: "Peer task" });
  const peerTimerId = nodeCrypto.randomUUID();
  const peerStartMs = Date.now() - 5_000;
  let syncCount = 0;
  const pushed = [];
  host.fetch = async (url, init) => {
    const body = JSON.parse(init?.body || "{}");
    if (url === "/api/v1/sync") {
      return { ok: false, status: 409, headers: new Headers(), json: async () => ({ error: "sync v2 required" }) };
    }
    if (url === "/api/v2/sync") {
      syncCount += 1;
      if (syncCount === 1) {
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          json: async () => ({
            accountIncarnation: user.accountIncarnation,
            logEpoch: 1,
            baseSeq: 0,
            headSeq: 2,
            serverTimeMs: peerStartMs + 5_000,
            hasMore: false,
            reset: false,
            acks: [],
            events: [
              {
                seq: 1,
                id: nodeCrypto.randomUUID(),
                deviceId: "peer-dev-1",
                originSeq: 1,
                atMs: peerStartMs - 1_000,
                action: { type: "task.upsert", taskId: peerTask.id, title: peerTask.title }
              },
              {
                seq: 2,
                id: nodeCrypto.randomUUID(),
                deviceId: "peer-dev-1",
                originSeq: 2,
                atMs: peerStartMs,
                action: {
                  type: "timer.start",
                  timerId: peerTimerId,
                  phase: "focus",
                  plannedDurationMs: 1_500_000,
                  taskId: peerTask.id
                }
              }
            ]
          })
        };
      }
      const acks = [];
      const events = [];
      let seq = 2;
      for (const ev of body.push || []) {
        seq += 1;
        pushed.push(ev);
        acks.push({ id: ev.id, status: "accepted", seq });
        events.push({ ...ev, seq });
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => ({
          accountIncarnation: user.accountIncarnation,
          logEpoch: 1,
          baseSeq: body.afterSeq,
          headSeq: seq,
          serverTimeMs: Date.now(),
          hasMore: false,
          reset: false,
          acks,
          events
        })
      };
    }
    throw new Error(`unexpected url: ${url}`);
  };

  await runtime.call("syncNow", true);
  assert.equal(state.timer.id, peerTimerId);
  assert.equal(state.timer.status, "running");
  assert.deepEqual(state.tasks.map((task) => task.title), ["Peer task"]);

  // Local pause and rename must plan against the peer-pulled eventLog state, not stale meta.snapshot.
  const ctx = () => runtime.call("captureAccountContext");
  const pausePlan = await runtime.call("persistWorkspaceIntent", { kind: "pause" }, { context: ctx() });
  assert.equal(pausePlan.outcome, "planned");
  assert.equal(state.timer.status, "paused");

  const renamePlan = await runtime.call(
    "persistWorkspaceIntent",
    { kind: "renameTask", taskId: peerTask.id, title: "Renamed peer task" },
    { preference: true, context: ctx() }
  );
  assert.equal(renamePlan.outcome, "planned");
  assert.deepEqual(state.tasks.map((task) => task.title), ["Renamed peer task"]);

  await runtime.call("syncNow", true);
  assert.deepEqual(pushed.map((ev) => ev.action.type), ["timer.pause", "task.rename"]);
  runtime.call("database").close();
});

test("projectToSnapshot normalizes backfilled legacy:plan editIds to UUIDv4 for task.planDay.v1", async () => {
  const core = loadWasmCore();
  syncStorage.setSharedCore(core);
  const taskId = core.call("task.identity.v1", { title: "Migrated Web Plan" }).id;
  const entry = {
    ownerId: "user-1",
    state: {
      deviceId: "dev-1",
      logEpoch: 1,
      lastSeq: 2,
      nextOriginSeq: 1,
      maxAtMs: 1_750_000_002_000,
      snapshot: null,
      syncedEvents: {
        [`legacy:task:${taskId}`]: {
          id: `legacy:task:${taskId}`,
          seq: 1,
          deviceId: "legacy-backfill",
          originSeq: 1,
          atMs: 1_750_000_001_000,
          action: { type: "task.upsert", taskId, title: "Migrated Web Plan" }
        },
        [`legacy:plan:${taskId}:legacy-edit-1`]: {
          id: `legacy:plan:${taskId}:legacy-edit-1`,
          seq: 2,
          deviceId: "legacy-backfill",
          originSeq: 2,
          atMs: 1_750_000_002_000,
          action: { type: "task.plan", taskId, day: "2026-12-29", rank: 1000, estimate: 2 }
        }
      },
      pendingEvents: {},
      peerCursors: {}
    }
  };
  const projected = eventLogExchange.projectToSnapshot(
    (op, input) => syncStorage.callCore(op, input),
    entry,
    1_750_000_010_000,
    null
  );
  const plan = projected.taskPlanning.plans[taskId];
  assert.match(plan.editId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  const dayList = taskPlanning.dayPlanList(
    syncStorage,
    projected.taskPlanning,
    projected.snapshot.tasks,
    "2026-12-29"
  );
  assert.equal(dayList.today.length, 1);
  assert.equal(dayList.today[0].taskId, taskId);
});

test("bootstrap 409 sync v2 required adopts cleanly on empty workspace and rejects dirty local state", async () => {
  await deleteTestDb();
  const openedStreams = [];
  const { runtime } = await buildRuntime({ openedStreams });
  const db = await runtime.call("openDatabase");
  const user = incarnationFixture.accountUser("user-v2");
  const ownerId = syncCore.accountOwnerId(user);
  try {
    // Seed a guest taskPlanning board (ownerId: null) as rendered before sign-in.
    const guestTx = db.transaction(["meta"], "readwrite");
    guestTx.objectStore("meta").put({
      key: "taskPlanning",
      value: { ownerId: null, version: 1, edits: {}, pending: {}, plans: {}, pendingPlans: {} }
    });
    await transactionDone(guestTx);

    await syncStorage.acquireBootstrapGate(db, {
      token: "tab-1", nowMs: Date.now(), leaseMs: 60_000, currentUserId: ownerId
    });
    const ok = await syncStorage.adoptBootstrapForEventLog(db, "tab-1", user, {
      defaultDurationsMs: { focus: 1_500_000, short_break: 300_000, long_break: 900_000 }
    });
    assert.equal(ok, true);
    const synced = await syncStorage.readSyncState(db);
    assert.equal(syncCore.accountOwnerId(synced.snapshot.user), ownerId);
    assert.deepEqual(synced.eventLogCutover, { ownerId, revision: 0, active: false });
    assert.equal(synced.taskPlanning, null);
    const gate = await syncStorage.readBootstrapState(db);
    assert.equal(gate.gate, null);

    // Dirty local workspace (existing local task) must fail closed.
    const tx = db.transaction(["meta"], "readwrite");
    tx.objectStore("meta").delete("eventLogCutover");
    tx.objectStore("meta").put({
      key: "snapshot",
      value: { ...synced.snapshot, user: null, tasks: [{ id: "t1", title: "Local" }] }
    });
    await transactionDone(tx);
    await syncStorage.acquireBootstrapGate(db, {
      token: "tab-1", nowMs: Date.now(), leaseMs: 60_000, currentUserId: ownerId
    });
    await assert.rejects(
      syncStorage.adoptBootstrapForEventLog(db, "tab-1", user, {
        defaultDurationsMs: { focus: 1_500_000, short_break: 300_000, long_break: 900_000 }
      }),
      /Drain pending changes before cutover/
    );
  } finally {
    db.close();
  }
});

const FOCUS_MS = 60_000;

/** A signed-in client whose server requires Sync v2. `answer` adds the fields of one sync page. */
async function startSyncV2Client(t, now, answer) {
  await deleteTestDb();
  t.after(deleteTestDb);
  t.mock.timers.enable({ apis: ["Date"], now });
  const user = incarnationFixture.accountUser("user-own-focus");
  const { core, state, host, runtime } = await buildRuntime({ openedStreams: [] });
  const startedAt = Date.now();
  host.performance = { now: () => 1000 + Date.now() - startedAt };
  const db = await runtime.call("openDatabase");
  await seedV1Account(db, user, 0);
  db.close();
  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(runtime.call("database"), state.tabId);
  Object.assign(state, {
    ready: true, authenticated: true, sessionIdentityValidated: true, bootstrapBlocked: false,
    bootstrapGatePersisted: false, csrfToken: "csrf-1", user, localOwnerId: syncCore.accountOwnerId(user)
  });
  host.fetch = async (url, init) => {
    if (url === "/api/v1/sync") {
      return { ok: false, status: 409, headers: new Headers(), json: async () => ({ error: "sync v2 required" }) };
    }
    const body = JSON.parse(init.body);
    return {
      ok: true, status: 200, headers: new Headers(),
      json: async () => ({
        accountIncarnation: user.accountIncarnation, logEpoch: 1, baseSeq: body.afterSeq,
        serverTimeMs: Date.now(), hasMore: false, reset: false, ...answer(body)
      })
    };
  };
  t.after(() => runtime.call("database").close());
  return { core, state, host, runtime };
}

/** Accepts pushed events after `headSeq`. `server` adds edits of another device and folds the log. */
function acceptPushes(headSeq = 0, server = {}) {
  return (body) => {
    const pushed = (body.push || []).map((event) => ({ ...event, seq: headSeq += 1 }));
    const edits = (server.edits || []).splice(0).map((event) => ({ ...event, seq: headSeq += 1 }));
    return {
      headSeq, acks: pushed.map(({ id, seq }) => ({ id, status: "accepted", seq })), events: [...pushed, ...edits],
      compactedSeq: server.compacts ? headSeq : 0
    };
  };
}

/** A signed-in client on Sync v2 whose own one-minute focus runs, with automatic breaks. */
async function startOwnFocus(t) {
  const server = {};
  const { state, host, runtime } = await startSyncV2Client(t, 1_766_728_900_000, acceptPushes(0, server));
  await runtime.call("syncNow", true);
  const context = () => runtime.call("captureAccountContext");
  const change = (intent) => runtime.call("persistWorkspaceIntent", intent, { preference: true, context: context() });
  await change({ kind: "setDuration", phase: "focus", minutes: FOCUS_MS / 60_000 });
  await change({ kind: "setAutoStart", enabled: true });
  await runtime.call("persistWorkspaceIntent", { kind: "start" }, { context: context() });
  await runtime.call("syncNow", true);
  assert.equal(state.timer.status, "running");
  assert.equal(state.eventLogPendingCount, 0);
  return {
    state, host, runtime, change, server,
    finish: () => runtime.call("persistWorkspaceCompletion", "automaticFinishCommit", state.timer, context())
  };
}

/** The real alarm code of a client whose screen does nothing but report the shown timer to it. */
function completionAlarms({ state, runtime, host }) {
  const showTimer = () => alarms.updateTimerCompletion(state.timer, state.timer.status, 1, false, 0);
  const use = new Proxy({ render: showTimer, renderTimer: showTimer, phaseConfig: () => ({}), tr: (key, values, text) => text }, {
    get: (own, name) => own[name] ?? ((...args) => runtime.call(name, ...args))
  });
  const alarms = appActionsModule.create({
    state, use, external: { host, elements: {}, syncCore, syncStorage, taskPlanning }
  });
  return { ...alarms, showTimer };
}

function assertAutomaticBreak(state) {
  assert.equal(state.timer.phase, "short_break");
  assert.equal(state.timer.status, "running");
  assert.equal(state.history.length, 1);
}

test("an own focus that ran out starts the automatic break", async (t) => {
  const { state, finish } = await startOwnFocus(t);
  t.mock.timers.setTime(Date.now() + FOCUS_MS + 500);
  await finish();
  assertAutomaticBreak(state);
});

test("an own focus that ran out long ago ends, with its automatic break, when they ran out", async (t) => {
  const { state, runtime, finish } = await startOwnFocus(t);
  const endedAt = Date.parse(state.timer.anchorAt) + FOCUS_MS;
  t.mock.timers.setTime(endedAt + 60 * 60_000);
  await finish();
  assert.equal(state.selectedPhase, "focus");
  await runtime.call("syncNow", true);
  const sessions = state.history.map((row) => [row.phase, Date.parse(row.endedAt) - endedAt]).sort();
  assert.deepEqual(sessions, [["focus", 0], ["short_break", 1 + 5 * 60_000]]);
  assert.notEqual(state.timer?.status, "running");
});

test("a log the server compacted after an ended late break keeps the break ended", async (t) => {
  const { state, runtime, finish, server } = await startOwnFocus(t);
  t.mock.timers.setTime(Date.now() + 60 * 60_000);
  await finish();
  await runtime.call("syncNow", true);
  const shown = state.timer;
  assert.deepEqual([shown.phase, shown.status], ["short_break", "completed"]);

  server.compacts = true;
  await runtime.call("syncNow", true);
  assert.deepEqual(state.timer, shown);
  assert.equal(state.history.length, 2);
  assert.equal(state.eventLogPendingCount, 0);
});

test("a log the server compacted after the end of an own focus leaves the end to this device", async (t) => {
  const { state, runtime, finish, server } = await startOwnFocus(t);
  t.mock.timers.setTime(Date.now() + FOCUS_MS + 500);
  server.edits = [{
    id: "edit", deviceId: "another-device", originSeq: 1, atMs: Date.now(),
    action: { type: "pref.selectedTask", taskId: null }
  }];
  server.compacts = true;
  await runtime.call("syncNow", true);
  assert.equal(state.timer.status, "running");
  await finish();
  assertAutomaticBreak(state);
});

test("only the focus alarm sounds when its automatic break ran out as well", async (t) => {
  const client = await startOwnFocus(t);
  const focusId = client.state.timer.id;
  t.mock.timers.setTime(Date.now() + 60 * 60_000);
  const alarms = completionAlarms(client);
  await alarms.finishTimer(true);
  assert.deepEqual([client.state.timer.phase, client.state.timer.status], ["short_break", "completed"]);
  assert.equal(alarms.activeCompletionAlertTimerId(), focusId);
  alarms.stopCompletionAlert();
  alarms.showTimer();
  assert.equal(alarms.activeCompletionAlertTimerId(), null);
  await client.runtime.call("syncNow", true);

  const reopened = await buildRuntime({ openedStreams: [] });
  t.after(() => reopened.runtime.call("database").close());
  await reopened.runtime.call("openDatabase");
  await reopened.runtime.call("loadLocalState");
  if (reopened.state.quarantinedLocal) reopened.runtime.call("restoreOwnerState", reopened.state.quarantinedLocal);
  assert.equal(reopened.state.timer.status, "completed");
  const later = completionAlarms(reopened);
  later.showTimer();
  assert.equal(later.activeCompletionAlertTimerId(), null);
});

test("a sync after the end of an own focus leaves the end to this device", async (t) => {
  const { state, runtime, finish } = await startOwnFocus(t);
  t.mock.timers.setTime(Date.now() + FOCUS_MS + 500);
  await runtime.call("syncNow", true);
  assert.equal(state.timer.status, "running");
  await finish();
  assertAutomaticBreak(state);
});

test("an edit after the end of an own focus leaves the end to this device", async (t) => {
  const { state, change, finish } = await startOwnFocus(t);
  t.mock.timers.setTime(Date.now() + FOCUS_MS + 500);
  await change({ kind: "upsertTask", title: "Written at the end" });
  assert.equal(state.timer.status, "running");
  await finish();
  assertAutomaticBreak(state);
});

// The switch first saves an inactive marker, then activates it in a later transaction.
for (const active of [false, true]) test(`a task board load that began before the Sync v2 switch (active: ${active}) finishes without an error`, async (t) => {
  await deleteTestDb();
  t.after(deleteTestDb);
  const user = incarnationFixture.accountUser("user-v2-board-load");
  const { state, host, runtime } = await buildRuntime({ openedStreams: [] });
  const db = await runtime.call("openDatabase");
  t.after(() => db.close());
  const ownerId = syncCore.accountOwnerId(user);
  await seedV1Account(db, user, 0);
  await runtime.call("loadLocalState");
  if (state.quarantinedLocal) runtime.call("restoreOwnerState", state.quarantinedLocal);
  await syncStorage.clearBootstrapGate(db, state.tabId);
  state.localOwnerId = ownerId;
  state.user = user;
  assert.equal(state.eventLogCutover, null);

  const deviceId = state.deviceId;
  await new Promise((resolve, reject) => {
    const tx = db.transaction("meta", "readwrite");
    tx.objectStore("meta").put({ key: "eventLogCutover", value: { ownerId, revision: 0, active } });
    tx.objectStore("meta").put({
      key: "eventLog",
      value: { ownerId, state: require("./event-log-sync.js").createEmptyState(deviceId), rejected: [] }
    });
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
  });

  const client = { state, syncStorage, host, use: { database: () => db, scheduleSync: () => {} } };
  const context = runtime.call("captureAccountContext");
  const board = await taskPlanning.update(client, context);
  assert.equal(board.ownerId, ownerId);
  assert.equal(state.taskPlanning.ownerId, ownerId);

  // The switch may also show the account's board before the load ends. The load must not replace it.
  const taskId = "d1b7b0a4-8a4e-4c52-9a53-2f5a0d1c6e01";
  const projected = { ...board, version: 1, edits: { [taskId]: { taskId, done: true, updatedAtMs: 1 } } };
  state.eventLogCutover = { ownerId, revision: 0, active: true };
  state.taskPlanning = projected;
  await taskPlanning.update(client, context);
  assert.deepEqual(state.taskPlanning.edits, projected.edits);
  state.eventLogCutover = null;

  // An edit from this stale page would bypass the projected workspace, so it stays refused.
  await assert.rejects(
    taskPlanning.update(client, context, (value) => { value.order = []; }),
    /Workspace switched to the event log|Event log cutover incomplete/
  );
});

/** A client whose first pull gets a snapshot with sealed months. `reply` answers each segment read. */
async function startSealedClient(t, reply = (body) => new Response(body)) {
  const sealed = sealedHistory((operation, input) => loadWasmCore().call(operation, input));
  const accept = acceptPushes(sealed.headSeq);
  const pulls = [];
  const client = await startSyncV2Client(t, sealed.nowMs + 1000, (body) => {
    pulls.push(body.afterSeq);
    const page = accept(body);
    return body.afterSeq < sealed.headSeq ? { ...page, baseSeq: sealed.headSeq, snapshot: sealed.snapshot } : page;
  });
  const reads = [];
  const sync = client.host.fetch;
  client.host.fetch = async (url, init) => {
    const [, id] = url.match(/^\/api\/v2\/sync\/segments\/(.+)$/) ?? [];
    if (!id) return sync(url, init);
    reads.push(decodeURIComponent(id));
    return reply(sealed.segments[decodeURIComponent(id)], reads.length);
  };
  return { ...client, sealed, pulls, reads };
}

const SEALED_TIMERS = ["sealed-timer-1", "sealed-timer-2", "sealed-timer-3", "sealed-timer-4"];
const historyTimers = ({ history }) => history.map((row) => row.timerId).sort();

test("a sealed history is downloaded once and stays complete offline", async (t) => {
  const { state, host, runtime, sealed, reads } = await startSealedClient(t);
  const put = t.mock.method(IDBObjectStore.prototype, "put");
  await runtime.call("syncNow", true);
  assert.deepEqual(historyTimers(state), SEALED_TIMERS);
  assert.deepEqual(reads.toSorted(), Object.keys(sealed.segments).sort());

  await runtime.call("syncNow", true);
  host.fetch = async () => { throw new TypeError("offline"); };
  const context = runtime.call("captureAccountContext");
  await runtime.call("persistWorkspaceIntent", { kind: "upsertTask", title: "Written offline" }, { preference: true, context });
  assert.deepEqual(historyTimers(state), SEALED_TIMERS);
  assert.equal(reads.length, 2);
  const meta = runtime.call("database").transaction(["meta"]).objectStore("meta");
  assert.deepEqual(historyTimers((await requestResult(meta.get("snapshot"))).value), SEALED_TIMERS);
  assert.equal(put.mock.calls.filter(({ arguments: [row] }) => row?.key === "eventLogSegments").length, 1);

  const restarted = await buildRuntime({ openedStreams: [] });
  await restarted.runtime.call("loadLocalState");
  t.after(() => restarted.runtime.call("database").close());
  if (restarted.state.quarantinedLocal) restarted.runtime.call("restoreOwnerState", restarted.state.quarantinedLocal);
  assert.deepEqual(historyTimers(restarted.state), SEALED_TIMERS);
});

for (const [name, reply] of [
  ["missing", () => new Response("{}", { status: 404 })],
  ["altered", (body) => new Response(body.replace("sealed-timer-", "forged-timer-"))]
]) test(`a page is not applied while a sealed month is ${name}`, async (t) => {
  const { state, runtime, pulls } = await startSealedClient(t, (body, read) => (
    read === 1 ? reply(body) : new Response(body)
  ));
  await runtime.call("syncNow", true);
  assert.deepEqual(historyTimers(state), []);
  assert.equal(state.eventLogLastSeq ?? 0, 0);

  await runtime.call("syncNow", true);
  assert.deepEqual(historyTimers(state), SEALED_TIMERS);
  assert.deepEqual(pulls.slice(0, 2), [0, 0]);
});

test("one account never reads the sealed months of another", () => {
  const stored = { ownerId: "one", segments: { "2025-01:0000000000000000": "{}" } };
  assert.deepEqual(syncStorage.ownedSegments(stored, "one"), stored.segments);
  assert.deepEqual(syncStorage.ownedSegments(stored, "two"), {});
  assert.deepEqual(syncStorage.ownedSegments(undefined, "one"), {});
});

test("a sealed snapshot stored by an older client gets its months with the next sync", async (t) => {
  const { state, runtime, reads } = await startSealedClient(t);
  await runtime.call("syncNow", true);
  const transaction = runtime.call("database").transaction(["meta"], "readwrite");
  transaction.objectStore("meta").delete("eventLogSegments");
  await transactionDone(transaction);

  await runtime.call("reloadPersistedState");
  assert.deepEqual(historyTimers(state), ["sealed-timer-4"]);
  await runtime.call("syncNow", true);
  assert.deepEqual(historyTimers(state), SEALED_TIMERS);
  assert.equal(reads.length, 4);
});
