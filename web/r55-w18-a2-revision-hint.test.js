"use strict";

// A revision hint echoed over /api/v1/stream while the client's own sync is in
// flight must not trigger a second empty sync once that in-flight sync advances
// state.revision to the hinted revision. A hint for a higher revision, an
// unparsed (null) hint, or a hint still ahead when the sync settles must still
// pull.
const test = require("node:test");
const assert = require("node:assert/strict");
const incarnationFixture = require("./test/incarnation-fixture.js");
const syncModule = require("./app-sync.js");

function createDeferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function makeFixture({ revision = 10, onSync, onRetryState } = {}) {
  const state = {
    actionLocked: false, authenticated: true, bootstrapBlocked: false,
    bootstrapGatePersisted: false, bootstrapGateOwned: false, bootstrapPending: null,
    conflict: null, csrfToken: "csrf", deliveryProof: null, deviceId: "device-1",
    durationsMs: { focus: 1_500_000 }, hlcCounter: 0, hlcWallMs: 0,
    localOwnerId: incarnationFixture.ownerId("user-1"), outgoingSync: null,
    pending: [], pendingAutoStartOperations: [], pendingDurationOperations: [],
    pendingSelectedTaskOperations: [], pendingTaskOperations: [], ready: true,
    retrying: false, revision, selectedPhase: "focus", sessionIdentityValidated: true,
    syncing: false, timerDependencies: [], user: incarnationFixture.accountUser("user-1")
  };
  const timers = [];
  const listeners = new Map();
  let syncCalls = 0;
  const host = {
    navigator: { onLine: true }, console: { warn: (...args) => { throw new Error(`unexpected warn: ${args.join(" ")}`); } },
    clearTimeout: (id) => { const entry = timers[id - 1]; if (entry) entry.cancelled = true; },
    setTimeout: (callback, delay) => {
      const entry = { callback, delay, cancelled: false };
      timers.push(entry);
      return timers.length;
    }
  };
  const syncCore = {
    ...incarnationFixture.sync,
    requiresBootstrapResolution: () => false, compareTimerCommands: () => 0,
    assertResponseAccount: () => {},
    mergeHlc: () => ({ wallMs: 1, counter: 0 }),
    validateCanonicalResponse: () => {
      const empty = { acknowledgedIds: [], acknowledgements: [] };
      return { commands: empty, tasks: empty, durations: empty, autoStart: empty, selectedTask: empty };
    },
    responseCanonicalHead: () => null,
    neverSentForQueues: () => ({ commands: [], taskOperations: [], durationOperations: [], autoStartOperations: [], selectedTaskOperations: [] })
  };
  const syncStorage = {
    AccountOwnershipError: incarnationFixture.storage.AccountOwnershipError,
    assertAccountOwnership: () => {},
    observeClock: () => ({ trustedNowMs: 1, offsetMs: 0 }),
    sampleClock: () => ({ clockOffset: 0 }),
    callWorkspaceCore: () => ({ wallMs: 1, counter: 0 }),
    readBootstrapState: async () => ({ gate: null, resolution: null }),
    readSyncState: async () => ({ snapshot: { user: state.user }, commands: state.pending }),
    normalizeLegacyDurationOperations: async () => {},
    claimWorkspaceBatch: async () => {
      syncCalls += 1;
      const sent = { commands: [...state.pending], taskOperations: [], durationOperations: [], autoStartOperations: [], selectedTaskOperations: [] };
      const response = await onSync(syncCalls, state);
      return { plan: { status: "planned" }, claim: { body: "{}", sent, response }, proof: null };
    },
    captureSyncClaim: (claim) => claim,
    reconcileState: () => ({ revision: state.revision, queues: {}, droppedTimerOperationIds: [], droppedTimerIds: [], baseHistory: [], baseTasks: [], baseDurationsMs: state.durationsMs, baseAutoStartBreaks: false, baseSelectedTaskId: null }),
    applySyncResponse: async () => ({ applied: true })
  };
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    database: () => ({}), compareDurationOperations: () => 0,
    clone: (value) => JSON.parse(JSON.stringify(value)),
    snapshotValue: (value) => value, settingsValue: (value) => value,
    tabId: () => "tab-1", setInFlightDurationOperationIds: () => {},
    rebuildOptimisticState: () => {}, stopCompletionAlert: () => {},
    closeRevisionStream: () => {}, quarantineOwnerState: () => {},
    render: () => {}, renderSyncStatus: () => {}, tr: (_k, _v, fallback) => fallback,
    redirectToLogin: () => {}, queueSessionRevalidation: () => {},
    restoreSessionAndSync: () => {}, settleDeferredSession: () => {},
    reloadPersistedState: async () => {},
    postMutation: async () => {
      if (onRetryState) return onRetryState(state);
      return {
        response: { ok: true, status: 200, json: async () => ({ revision: state.revision, serverTime: "2026-07-20T12:00:00Z", serverHlcWallMs: 1, serverHlcCounter: 0 }) },
        timing: { startedAtMs: 0, finishedAtMs: 1 }
      };
    }
  };
  const actions = syncModule.create({
    state, external: { host, syncCore, syncStorage }, use,
    listen: (name, callback) => listeners.set(name, callback)
  });
  return {
    actions, state, timers,
    emitHint: (hint) => listeners.get("revision-hint")(hint),
    get syncCalls() { return syncCalls; },
    flushTimers: async ({ awaitCallbacks = true } = {}) => {
      let guard = 0;
      while (timers.some((entry) => !entry.cancelled && !entry.ran)) {
        guard += 1;
        assert.ok(guard <= 20, "timer flush exceeded bound");
        const next = timers.find((entry) => !entry.cancelled && !entry.ran);
        next.ran = true;
        const result = next.callback();
        if (awaitCallbacks) await result;
      }
    }
  };
}

test("SSE echo of own in-flight sync revision does not schedule a redundant pull", async () => {
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        await gate.promise;
        state.revision = 11;
      }
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await Promise.resolve();
  // Server publishes revision 11 over SSE before the sync finishes updating state.revision.
  fx.emitHint({ revision: 11 });
  await fx.flushTimers({ awaitCallbacks: false });
  gate.resolve();
  await inFlight;
  fx.state.pending = [];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 1, "self-echoed revision must not trigger a second empty sync");
});

test("SSE hint for a higher remote revision during in-flight sync still triggers one pull", async () => {
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        await gate.promise;
        state.revision = 11;
      } else {
        state.revision = 12;
      }
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await Promise.resolve();
  fx.emitHint({ revision: 11 });
  fx.emitHint({ revision: 12 });
  await fx.flushTimers({ awaitCallbacks: false });
  gate.resolve();
  await inFlight;
  fx.state.pending = [];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 2, "unseen remote revision 12 must trigger one follow-up pull");
});

test("SSE null revision hint during in-flight sync still triggers a follow-up pull", async () => {
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        await gate.promise;
        state.revision = 11;
      }
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await Promise.resolve();
  fx.emitHint({ revision: null });
  await fx.flushTimers({ awaitCallbacks: false });
  gate.resolve();
  await inFlight;
  fx.state.pending = [];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 2, "null revision hint must keep pulling");
});

test("SSE hint still ahead after in-flight sync settles without advancing revision triggers a pull", async () => {
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        await gate.promise;
      } else {
        state.revision = 11;
      }
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await Promise.resolve();
  fx.emitHint({ revision: 11 });
  await fx.flushTimers({ awaitCallbacks: false });
  gate.resolve();
  await inFlight;
  fx.state.pending = [];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 2, "unreached hinted revision must trigger a follow-up pull");
});

test("SSE hint when idle still schedules a pull immediately", async () => {
  const fx = makeFixture({
    revision: 10,
    onSync: async (_call, state) => { state.revision = 11; }
  });
  fx.emitHint({ revision: 11 });
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 1, "idle revision hint must pull");
});

test("user mutation queued alongside self-echo hint still runs follow-up sync", async () => {
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        await gate.promise;
        state.revision = 11;
      } else {
        state.revision = 12;
        state.pending = [];
      }
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await Promise.resolve();
  fx.emitHint({ revision: 11 });
  fx.actions.syncNow(false);
  gate.resolve();
  await inFlight;
  fx.state.pending = [{ id: "cmd-2", type: "pause" }];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 2, "explicit follow-up syncNow must not be swallowed by self-echo hint");
});

test("self-echo hint from an old account context does not pull after switching accounts", async () => {
  const started = createDeferred();
  const gate = createDeferred();
  const fx = makeFixture({
    revision: 10,
    onSync: async (call, state) => {
      if (call === 1) {
        started.resolve();
        await gate.promise;
      }
      state.revision = 10;
    }
  });
  fx.state.pending = [{ id: "cmd-1", type: "start" }];
  const inFlight = fx.actions.syncNow(false);
  await started.promise;
  fx.emitHint({ revision: 12 });
  fx.state.user = incarnationFixture.accountUser("user-2");
  fx.state.localOwnerId = incarnationFixture.ownerId("user-2");
  gate.resolve();
  await inFlight;
  fx.state.pending = [];
  await fx.flushTimers();
  assert.equal(fx.syncCalls, 1, "stale account revision hint must not trigger a pull for the new account");
});
