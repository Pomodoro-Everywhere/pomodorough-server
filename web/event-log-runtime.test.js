"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { indexedDB, IDBKeyRange } = require("fake-indexeddb");

const { SharedCore } = require("./shared-core.js");
const incarnationFixture = require("./test/incarnation-fixture.js");
const appStateModule = require("./app-state.js");
const appStorageModule = require("./app-storage.js");
const appSyncModule = require("./app-sync.js");
const appSessionModule = require("./app-session.js");
const runtimeModule = require("./app-runtime.js");
const syncCore = require("./sync-core.js");
const syncStorage = require("./sync-storage.js");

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
    crypto: { randomUUID: () => `rt-uuid-${++seq}` },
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
