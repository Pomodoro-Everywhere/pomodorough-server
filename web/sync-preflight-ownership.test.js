"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const incarnationFixture = require("./test/incarnation-fixture.js");
const syncModule = require("./app-sync.js");

function state(overrides = {}) {
  return {
    actionLocked: false, authenticated: true, bootstrapBlocked: false,
    bootstrapGatePersisted: false, bootstrapGateOwned: false, bootstrapPending: null,
    csrfToken: "csrf", deviceId: "device-1", durationsMs: { focus: 1_500_000 },
    hlcCounter: 0, hlcWallMs: 0, localOwnerId: incarnationFixture.ownerId("user-1"),
    pending: [], pendingAutoStartOperations: [], pendingDurationOperations: [],
    pendingSelectedTaskOperations: [], pendingTaskOperations: [], ready: true,
    retrying: false, revision: 2, selectedPhase: "focus",
    sessionIdentityValidated: true, user: incarnationFixture.accountUser("user-1"),
    ...overrides
  };
}

function fixture(overrides = {}) {
  const current = state(overrides.state);
  const calls = [];
  const timers = [];
  const host = {
    navigator: { onLine: true }, console: { warn: (...args) => calls.push(["warn", ...args]) },
    clearTimeout: () => {}, setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; }
  };
  const syncCore = {
    ...incarnationFixture.sync,
    requiresBootstrapResolution: () => false, compareTimerCommands: () => 0,
    buildSyncBatch: (queues) => queues, ...overrides.syncCore
  };
  const syncStorage = {
    AccountOwnershipError: incarnationFixture.storage.AccountOwnershipError,
    readBootstrapState: async () => ({ gate: null, resolution: null }),
    readSyncState: async () => ({ snapshot: { user: current.user } }),
    normalizeLegacyDurationOperations: async () => {}, readQueues: async () => ({}),
    ...overrides.syncStorage
  };
  const database = {};
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(current, host),
    database: () => database, compareDurationOperations: () => 0,
    reapplyRetargetToPending: () => {}, rebuildOptimisticState: () => {},
    stopCompletionAlert: () => {}, closeRevisionStream: () => {},
    quarantineOwnerState: () => {}, render: () => {}, renderSyncStatus: () => calls.push("status"),
    queueSessionRevalidation: () => calls.push("revalidate"),
    restoreSessionAndSync: () => calls.push("restore"), ...overrides.use
  };
  const actions = syncModule.create({ state: current, external: { host, syncCore, syncStorage }, use, listen: () => {} });
  return { actions, calls, current, host, syncStorage, timers };
}

function withSentryCapture(t) {
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push([error, operation]) };
  t.after(() => {
    if (previous === undefined) delete globalThis.PomodoroughSentryClient;
    else globalThis.PomodoroughSentryClient = previous;
  });
  return reports;
}

test("S65 preflight bootstrap-gate ownership revalidates without a frontend report", async (t) => {
  const owned = fixture({ syncStorage: {
    readBootstrapState: async () => { throw new incarnationFixture.storage.AccountOwnershipError("stale owner"); }
  } });
  const reports = withSentryCapture(t);
  assert.equal(await owned.actions.syncPreflight(true), false);
  assert.ok(owned.calls.includes("revalidate"), "ownership must queue session revalidation");
  assert.equal(reports.length, 0, "ownership must not report a frontend error");
});

test("S65 preflight pending-queues ownership revalidates without a frontend report", async (t) => {
  const owned = fixture({ syncStorage: {
    readSyncState: async () => { throw new incarnationFixture.storage.AccountOwnershipError("stale owner"); }
  } });
  const reports = withSentryCapture(t);
  assert.equal(await owned.actions.syncPreflight(true), false);
  assert.ok(owned.calls.includes("revalidate"), "ownership must queue session revalidation");
  assert.equal(reports.length, 0, "ownership must not report a frontend error");
});

// R55-W21: a workspace that another account owns is a terminal answer, so a
// failure shown earlier as "Retrying sync" ends with it. Before the fix only
// the ownership error of the request itself ended the retry; the two
// preflight reads left "Retrying sync" behind the session check.
const OWNED_PREFLIGHT_READS = {
  "bootstrap-gate": "readBootstrapState",
  "pending-queues": "readSyncState"
};

for (const [name, read] of Object.entries(OWNED_PREFLIGHT_READS)) {
  test(`R55-W21 preflight ${name} ownership ends a shown retry`, async (t) => {
    const owned = fixture({ state: { retrying: true }, syncStorage: {
      [read]: async () => { throw new incarnationFixture.storage.AccountOwnershipError("stale owner"); }
    } });
    withSentryCapture(t);
    assert.equal(await owned.actions.syncPreflight(false), false);
    assert.equal(owned.current.retrying, false, "the retry ends with the terminal answer");
    assert.deepEqual(owned.calls, ["revalidate"]);
    assert.deepEqual(owned.timers, [], "nothing is retried");
  });
}

// With nothing to send and no pull asked for, preflight sends nothing, so it
// has no answer that could end a shown failure (R55-W21).
test("R55-W21 preflight with nothing to send keeps a shown retry", async () => {
  const idle = fixture({ state: { retrying: true }, syncStorage: { assertAccountOwnership: () => {} } });
  assert.equal(await idle.actions.syncPreflight(false), false);
  assert.equal(idle.current.retrying, true, "Retrying sync still holds");
  assert.deepEqual(idle.calls, ["status"]);
});
