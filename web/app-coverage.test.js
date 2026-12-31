"use strict";

const test = require("node:test");
const incarnationFixture = require("./test/incarnation-fixture.js");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const official = require("./test/official-core-fixture.js");
const workspaceFixture = require("./test/p222-completion-fixture.js");

function baseState(overrides = {}) {
  return {
    actionLocked: false, authenticated: false, autoStartBreaks: false,
    bootstrapBlocked: false, bootstrapGatePersisted: false, bootstrapPending: null,
    clockOffset: 0, csrfToken: "", deviceId: "device-1", durationsMs: { focus: 1_500_000 },
    hlcCounter: 0, hlcWallMs: 0, history: [], localOwnerId: incarnationFixture.ownerId("user-1"), pending: [],
    pendingAutoStartOperations: [], pendingDurationOperations: [], pendingSelectedTaskOperations: [],
    pendingTaskOperations: [], ready: true, workspaceBlocked: false, revision: 2, selectedPhase: "focus",
    selectedTaskId: null, sessionIdentityValidated: true, tasks: [], user: incarnationFixture.accountUser("user-1"),
    ...overrides
  };
}

function actionFixture(overrides = {}) {
  const notices = [];
  const calls = [];
  const state = baseState();
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    controlsBlocked: () => false,
    persistDurationOperation: async (phase, durationMs) => ({ pendingDurationOperations: [{ phase, durationMs }] }),
    persistAutoStartOperation: async (enabled) => ({ id: `auto-${enabled}` }),
    persistSelectedTaskOperation: async (taskId) => ({ id: `selected-${taskId}` }),
    persistTaskOperation: async (type, task) => ({ id: `${type}-${task.id}` }),
    persistCommand: async (type) => ({ id: `command-${type}` }),
    persistRetargetOperation: async (timerId, taskId) => ({ id: `retarget-${timerId}`, timerId, taskId }),
    rebuildOptimisticState: () => calls.push("rebuild"), render: () => calls.push("render"),
    renderDurations: () => calls.push("durations"), renderTaskSelector: () => calls.push("selector"),
    renderSyncStatus: () => calls.push("status"), scheduleSync: (delay) => calls.push(`sync:${delay}`),
    showNotice: (message) => notices.push(message), tr: (_key, _args, fallback) => fallback,
    sharedTaskIdentity: async (title) => ({ id: title.toLowerCase(), title }),
    ...overrides
  };
  const host = { setTimeout, clearTimeout };
  const syncStorage = {};
  const actions = require("./app-actions.js").create({ state, external: { host, syncStorage, syncCore: incarnationFixture.sync }, use });
  return { actions, calls, notices, state, use };
}

test("action persistence serializes writes, updates queues, and unlocks after failures", async (t) => {
  const { client } = await workspaceFixture.fixture(t);
  const scheduled = [];
  client.use.scheduleSync = (delay) => scheduled.push(delay);
  assert.equal(await client.use.issueDurationOperation("focus", 1_800_000), true);
  assert.equal(client.state.pendingDurationOperations[0].durationMs, 1800000);
  assert.equal(client.state.actionLocked, false);
  assert.deepEqual(scheduled, [0]);
  const before = await workspaceFixture.dump(client.use.database());
  client.use.persistWorkspaceIntent = async () => { throw new Error("disk full"); };
  assert.equal(await client.use.issueDurationOperation("focus", 2_100_000), false);
  // UX round 2 (A2): the notice never repeats the raw error text.
  assert.equal(client.notices.at(-1), "Duration change could not be saved. Try again.");
  assert.deepEqual(await workspaceFixture.dump(client.use.database()), before);
  assert.equal(client.state.actionLocked, false);
  // UX round 2 (B4): a command made while the lock is held waits for it
  // instead of being dropped. Pause without a running timer is then refused,
  // because core no longer offers it. The wait timer stays referenced: on
  // Node 22 an unreferenced timer is the only pending work, so the event loop
  // ends and the runner cancels the rest of the file.
  client.external.host.setTimeout = (callback, delay) => setTimeout(callback, delay);
  client.state.actionLocked = true;
  const waiting = client.use.issueCommand("pause");
  client.state.actionLocked = false;
  assert.equal(await waiting, false);
});

test("task actions select existing identities and reject invalid printable names", async (t) => {
  const { client, core } = await workspaceFixture.fixture(t);
  client.external.sharedCoreHost.SharedCore = { load: async () => core };
  await workspaceFixture.seedMeta(client.use.database(), { canonicalHead: { wallMs: workspaceFixture.nowMs, counter: 2 } });
  assert.equal(await client.use.addTask("Existing"), true);
  const before = await workspaceFixture.dump(client.use.database());
  assert.equal(await client.use.addTask("Existing"), true);
  assert.deepEqual((await workspaceFixture.dump(client.use.database())).pendingTasks, before.pendingTasks);
  await assert.rejects(() => client.use.addTask("\n"), /printable task name/i);
  await assert.rejects(() => client.use.addTask("x".repeat(513)), /too long/i);
});

function syncFixture(overrides = {}) {
  let listener;
  const timers = [];
  const calls = [];
  const state = baseState(overrides.state);
  const host = {
    navigator: { onLine: true }, console: { warn: (...args) => calls.push(["warn", ...args]) },
    clearTimeout: () => {}, setTimeout: (callback, delay) => { timers.push({ callback, delay }); return timers.length; }
  };
  const syncCore = { ...incarnationFixture.sync,
    trustedNow: () => 100, requiresBootstrapResolution: () => false,
    serverClockOffset: () => 17, compareTimerCommands: () => 0, buildSyncBatch: (queues) => queues
  };
  class AccountOwnershipError extends Error {}
  const syncStorage = {
    AccountOwnershipError, readBootstrapState: async () => ({ gate: null, resolution: null }),
    normalizeLegacyDurationOperations: async () => {}, readQueues: async () => ({})
  };
  const database = {};
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    renderSyncStatus: () => calls.push("status"), rebuildOptimisticState: () => calls.push("rebuild"),
    database: () => database, compareDurationOperations: () => 0,
    restoreSessionAndSync: () => calls.push("restore"), stopCompletionAlert: () => calls.push("stop"),
    closeRevisionStream: () => calls.push("close"), quarantineOwnerState: () => calls.push("quarantine"),
    render: () => calls.push("render"), ...overrides.use
  };
  const actions = require("./app-sync.js").create({
    state, external: { host, syncCore, syncStorage }, use,
    listen: (_event, callback) => { listener = callback; }
  });
  return { actions, calls, host, listener: () => listener, state, syncStorage, timers };
}

test("sync retry backs off, stays offline, and revision hints force a scheduled sync", () => {
  const fixture = syncFixture();
  fixture.actions.scheduleRetry();
  assert.equal(fixture.timers[0].delay, 1000);
  assert.equal(fixture.actions.retryDelayMsForTest(), 2000);
  fixture.timers[0].callback();
  assert.ok(fixture.calls.includes("restore"));

  fixture.host.navigator.onLine = false;
  fixture.actions.scheduleRetry();
  assert.equal(fixture.timers.length, 1);
  fixture.listener()({ revision: 3 });
  assert.equal(fixture.timers[1].delay, 0);
  fixture.actions.resetSyncRetry();
  assert.equal(fixture.actions.retryDelayMsForTest(), 1000);
});

test("sync preflight blocks on persisted bootstrap state and retries storage failures", async () => {
  const fixture = syncFixture({ state: { authenticated: true, csrfToken: "csrf" } });
  fixture.syncStorage.readBootstrapState = async () => ({ gate: { token: "other" }, resolution: { id: "r" } });
  assert.equal(await fixture.actions.syncPreflight(true), false);
  assert.equal(fixture.state.bootstrapBlocked, true);
  assert.equal(fixture.state.sessionIdentityValidated, false);
  assert.ok(fixture.calls.includes("quarantine"));

  const failure = syncFixture({ state: { authenticated: true, csrfToken: "csrf" } });
  failure.syncStorage.readBootstrapState = async () => { throw new Error("indexeddb unavailable"); };
  assert.equal(await failure.actions.syncPreflight(true), false);
  assert.equal(failure.state.retrying, true);
  assert.equal(failure.timers[0].delay, 1000);
  assert.ok(failure.calls.some((call) => Array.isArray(call) && call[0] === "warn"));
});

function bootstrapFixture() {
  const calls = [];
  const state = baseState({ bootstrapPreview: { revision: 8 }, quarantinedLocal: null });
  class BootstrapGateError extends Error {}
  class ResolutionLimitError extends Error {}
  const syncStorage = {
    BootstrapGateError, ResolutionLimitError, sampleClock: () => 23,
    allocateClockRequestSequence: async () => 4,
    saveClockOffset: async (_db, offset) => offset,
    captureResolution: async (_db, payload) => payload
  };
  const host = {
    crypto: { randomUUID: () => "request-1" }, console: { warn: () => {} }, setTimeout,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ revision: 8, serverTime: "now", accountIncarnation: state.user.accountIncarnation }) })
  };
  const syncCore = { ...incarnationFixture.sync, validateCanonicalResponse: () => {}, serverClockOffset: () => 23, isResolutionStrategy: (v) => v === "keep_remote" };
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    database: () => ({}), tabId: () => "tab-1", acquireBootstrapGate: async () => ({ acquired: true }),
    validatePersistedDisplayContext: async () => {},
    refreshMigratedPreferences: async () => {}, defaultDurationsMs: () => ({}), render: () => calls.push("render"),
    redirectToLogin: () => calls.push("login"), tr: (_key, _args, fallback) => fallback
  };
  const elements = { bootstrapChoiceButtons: [{ dataset: { bootstrapStrategy: "keep_remote" } }] };
  const actions = require("./app-bootstrap.js").create({ state, external: { host, syncCore, syncStorage, elements }, use });
  return { actions, calls, host, state, syncStorage, use };
}

test("bootstrap preview handles authentication, transport failure, and clock persistence", async () => {
  const fixture = bootstrapFixture();
  assert.deepEqual(await fixture.actions.loadBootstrapPreview(), { revision: 8, serverTime: "now", accountIncarnation: fixture.state.user.accountIncarnation });
  assert.equal(fixture.state.clockOffset, 23);

  fixture.host.fetch = async () => ({ ok: false, status: 401 });
  assert.equal(await fixture.actions.loadBootstrapPreview(), undefined);
  assert.ok(fixture.calls.includes("login"));
  fixture.host.fetch = async () => ({ ok: false, status: 503 });
  await assert.rejects(() => fixture.actions.loadBootstrapPreview(), /503/);
});

test("bootstrap resolution fails closed on invalid strategies and unavailable leases", async () => {
  const fixture = bootstrapFixture();
  await assert.rejects(() => fixture.actions.persistBootstrapResolution("invented"), fixture.syncStorage.BootstrapGateError);
  fixture.use.acquireBootstrapGate = async () => ({ acquired: false });
  await assert.rejects(() => fixture.actions.persistBootstrapResolution("keep_remote"), /Another tab owns/);

  fixture.use.acquireBootstrapGate = async () => ({ acquired: true });
  const pending = await fixture.actions.persistBootstrapResolution("keep_remote");
  assert.equal(pending.requestId, "request-1");
  assert.equal(fixture.state.bootstrapGateOwned, true);

  const handled = fixture.actions.handleResolutionLimit(new fixture.syncStorage.ResolutionLimitError("too many commands"));
  assert.equal(handled, true);
  assert.equal(fixture.state.bootstrapLimitError, "too many commands");
  assert.equal(fixture.actions.handleResolutionLimit(new Error("other")), false);
});

test("bootstrap conflict classification accepts replay-safe outcomes and reports rejections", () => {
  const fixture = bootstrapFixture();
  const group = (outcome) => ({ acknowledgements: [{ outcome }] });
  const validated = {
    commands: group("accepted"), tasks: group("ignored"), durations: group("duplicate"),
    autoStart: group("rejected"), selectedTask: group("")
  };
  assert.deepEqual(fixture.actions.bootstrapConflicts(validated), [{ outcome: "rejected" }]);
});

function fakeElement() {
  return {
    children: [], dataset: {}, style: {},
    append(child) { this.children.push(child); },
    replaceChildren(...children) { this.children = children; },
    setAttribute(name, value) { this[name] = value; }
  };
}

function viewFixture(overrides = {}) {
  const elements = {
    taskSelector: fakeElement(), timerToggle: fakeElement(), timerInstruction: fakeElement(),
    skipButton: fakeElement(), finishButton: fakeElement(), cancelButton: fakeElement(),
    clearButton: fakeElement(), completionLimit: fakeElement(),
    ...overrides.elements
  };
  const state = baseState({
    timer: { status: "idle" }, tasks: [], selectedTaskId: null,
    ...overrides.state
  });
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    controlsBlocked: () => false, tr: (_key, _args, fallback) => fallback,
    phaseLabel: (phase) => phase, activeCompletionAlertTimerId: () => null,
    updateTimerCompletion: () => {}, ...overrides.use
  };
  const view = require("./app-view.js").create({
    state, external: {
      host: { document: { createElement: () => fakeElement() }, ...overrides.host },
      syncCore: {}, syncStorage: {}, elements
    }, use
  });
  return { elements, state, use, view };
}

test("view task selector preserves an unavailable selection without enabling it", () => {
  const fixture = viewFixture({
    state: { selectedTaskId: "deleted", tasks: [{ id: "live", title: "Live task" }] }
  });
  fixture.view.renderTaskSelector();
  assert.equal(fixture.elements.taskSelector.children.length, 4);
  assert.equal(fixture.elements.taskSelector.children[0].textContent, "No task");
  assert.equal(fixture.elements.taskSelector.children[1].value, "deleted");
  assert.equal(fixture.elements.taskSelector.children[1].disabled, true);
  assert.equal(fixture.elements.taskSelector.children[2].textContent, "Live task");
  assert.equal(fixture.elements.taskSelector.value, "deleted");

  fixture.state.selectedPhase = "short_break";
  fixture.view.renderTaskSelector();
  assert.equal(fixture.elements.taskSelector.disabled, false);
});

test("view timer instructions and controls distinguish active and terminal states", () => {
  const updates = [];
  const fixture = viewFixture({ use: {
    updateTimerCompletion: (...args) => updates.push(args), activeCompletionAlertTimerId: () => "ringing"
  } });
  const timer = { phase: "focus" };
  fixture.view.renderTimerInstruction(timer, "running");
  assert.equal(fixture.elements.timerToggle.textContent, "Pause");
  fixture.view.renderTimerInstruction(timer, "paused");
  assert.equal(fixture.elements.timerToggle.textContent, "Resume");
  fixture.view.renderTimerInstruction(timer, "completed");
  assert.equal(fixture.elements.timerInstruction.textContent, "Run complete. Stop the sound or start another.");

  fixture.state.timer = { ...timer, id: "render-timer", status: "running", plannedDurationMs: 60000 };
  fixture.state.readModel = official.renderModel(fixture.state);
  fixture.view.renderTimerControls(timer, { status: "running", remaining: 25 });
  assert.equal(fixture.elements.finishButton.disabled, false);
  fixture.state.timer.status = "completed";
  fixture.state.readModel = official.renderModel(fixture.state);
  fixture.view.renderTimerControls(timer, { status: "completed", remaining: 0 });
  assert.equal(fixture.elements.finishButton.disabled, true);
  assert.equal(fixture.elements.clearButton.disabled, false);
  assert.deepEqual(updates.at(-1), [fixture.state.timer, "completed", 0, false, 60000]);

  fixture.view.renderTimerInstruction(timer, "cancelled");
  assert.equal(fixture.elements.timerInstruction.textContent, "Run cancelled. Start another.");
});

test("view clear control is stop-sound only and never dismisses terminal timers", () => {
  const ringing = viewFixture({ use: { activeCompletionAlertTimerId: () => "ringing" } });
  ringing.view.renderTimerControls({ phase: "focus" }, { status: "completed", remaining: 0 });
  assert.equal(ringing.elements.clearButton.disabled, false);

  const silent = viewFixture();
  for (const status of ["idle", "running", "paused", "completed", "cancelled", "superseded"]) {
    silent.view.renderTimerControls({ phase: "focus" }, { status, remaining: 0 });
    assert.equal(silent.elements.clearButton.disabled, true, status);
    assert.equal(silent.elements.clearButton.hidden, true, `${status} hides Stop sound while silent`);
  }
  assert.equal(ringing.elements.clearButton.hidden, false);
});

function bankVisibility(elements) {
  return Object.fromEntries(["skipButton", "finishButton", "cancelButton", "clearButton"].map((name) =>
    [name, { hidden: elements[name].hidden, disabled: elements[name].disabled }]));
}

test("view idle bank offers Start and Skip while an underway bank offers Finish and Cancel", () => {
  const fixture = viewFixture();
  const timer = { id: "bank", phase: "focus", plannedDurationMs: 60000 };
  const render = (status) => {
    fixture.state.timer = { ...timer, status };
    fixture.state.readModel = official.renderModel(fixture.state);
    fixture.view.renderTimerControls(fixture.state.timer, { status, remaining: 0 });
    return bankVisibility(fixture.elements);
  };
  assert.deepEqual(render("idle"), {
    skipButton: { hidden: false, disabled: false }, finishButton: { hidden: true, disabled: true },
    cancelButton: { hidden: true, disabled: true }, clearButton: { hidden: true, disabled: true }
  });
  assert.equal(fixture.elements.skipButton.textContent, "Skip to short_break");
  for (const status of ["running", "paused"]) {
    assert.deepEqual(render(status), {
      skipButton: { hidden: true, disabled: false }, finishButton: { hidden: false, disabled: false },
      cancelButton: { hidden: false, disabled: false }, clearButton: { hidden: true, disabled: true }
    }, status);
  }
  assert.equal(render("completed").skipButton.hidden, false, "terminal timers offer Skip beside Start");
  assert.equal(fixture.elements.finishButton.hidden, true);
});

test("view skip label follows the core skip destination and hides without one", () => {
  const fixture = viewFixture({ use: { phaseLabel: (phase) => ({ long_break: "Long break", focus: "Focus" })[phase] } });
  fixture.state.readModel = { availableIntents: ["start"], canonical: { remainingMs: 0 },
    cadence: { skipDestination: "long_break" } };
  fixture.view.renderTimerControls({ phase: "focus" }, { status: "idle", remaining: 0 });
  assert.equal(fixture.elements.skipButton.textContent, "Skip to long break");
  fixture.state.readModel = { availableIntents: ["start"], canonical: { remainingMs: 0 },
    cadence: { skipDestination: "focus" } };
  fixture.view.renderTimerControls({ phase: "short_break" }, { status: "idle", remaining: 0 });
  assert.equal(fixture.elements.skipButton.textContent, "Skip to focus");
  fixture.state.readModel = { availableIntents: ["start"], canonical: { remainingMs: 0 } };
  fixture.view.renderTimerControls({ phase: "focus" }, { status: "idle", remaining: 0 });
  assert.equal(fixture.elements.skipButton.hidden, true, "no core destination hides Skip");
  assert.equal(fixture.elements.skipButton.disabled, true);
});

test("view completion note hides only when alerts are granted inside an installed app", () => {
  const cases = [
    { name: "browser tab without permission", host: {}, hidden: false },
    { name: "granted in a browser tab", host: { Notification: { permission: "granted" },
      matchMedia: () => ({ matches: false }) }, hidden: false },
    { name: "denied in an installed app", host: { Notification: { permission: "denied" },
      matchMedia: () => ({ matches: true }) }, hidden: false },
    { name: "granted in a standalone display", host: { Notification: { permission: "granted" },
      matchMedia: (query) => ({ matches: query === "(display-mode: standalone)" }) }, hidden: true },
    { name: "granted on an iOS home-screen app", host: { Notification: { permission: "granted" },
      matchMedia: () => ({ matches: false }), navigator: { standalone: true } }, hidden: true }
  ];
  for (const item of cases) {
    const fixture = viewFixture({ host: item.host });
    fixture.view.renderCompletionLimit();
    assert.equal(fixture.elements.completionLimit.hidden, item.hidden, item.name);
  }
});

test("view completion note says notifications arrive while closed only once push is active", () => {
  const host = { Notification: { permission: "granted" }, matchMedia: () => ({ matches: false }) };
  const fixture = viewFixture({ host });
  fixture.view.renderCompletionLimit();
  assert.match(fixture.elements.completionLimit.textContent, /^Completion sound and notifications require/);
  fixture.state.browserPushActive = true;
  fixture.view.renderCompletionLimit();
  assert.match(fixture.elements.completionLimit.textContent, /^Notifications also arrive while Pomodorough is closed/);
  host.Notification.permission = "denied";
  fixture.view.renderCompletionLimit();
  assert.match(fixture.elements.completionLimit.textContent, /^Completion sound and notifications require/);
});

function dialFixture(sky = {}, reducedMotion = false) {
  const lines = [];
  const dialTicks = {
    children: [],
    replaceChildren(...children) { this.children = children; },
    append(fragment) { this.children.push(...fragment.children); }
  };
  const document = {
    createDocumentFragment() {
      return { children: [], append(line) { this.children.push(line); } };
    },
    createElementNS: () => ({
      attributes: {},
      classList: { add() {} },
      setAttribute(name, value) { this.attributes[name] = value; }
    }),
    createElement: () => fakeElement()
  };
  const elements = {
    taskSelector: fakeElement(), timerToggle: fakeElement(), timerInstruction: fakeElement(),
    skipButton: fakeElement(), finishButton: fakeElement(), cancelButton: fakeElement(),
    clearButton: fakeElement(), completionLimit: fakeElement(),
    dialTicks, dialProgress: { style: {} }, dial: { dataset: {}, querySelector: (selector) => sky[selector] },
    phaseLabel: fakeElement(), timerDisplay: fakeElement(), timerDetail: fakeElement(),
    longBreakProgress: fakeElement()
  };
  const state = baseState({
    timer: { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 1_500_000 },
    tasks: [], selectedTaskId: null
  });
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, {}),
    controlsBlocked: () => false, tr: (_key, _args, fallback) => fallback,
    phaseLabel: (phase) => phase, phaseShortLabel: (phase) => phase,
    timerStatusLabel: (status) => status,
    activeCompletionAlertTimerId: () => null, updateTimerCompletion: () => {},
    elapsedFor: () => 0, emptyTimer: (phase, plannedDurationMs) => ({ phase, plannedDurationMs }),
    selectedDurationMs: () => 1_500_000, completedFocusCountForDay: () => 0,
    longBreakProgress: () => 0, positiveNumber: (value, fallback) => Number(value) || fallback,
    startCompletionAlert: () => {}, getWorkspaceReadModel: () => (state.readModel = official.renderModel(state))
  };
  const view = require("./app-view.js").create({
    state, external: { host: { document, matchMedia: () => ({ matches: reducedMotion }) }, syncCore: {}, syncStorage: {}, elements }, use
  });
  return { elements, state, use, view, lines };
}

test("view dial renders one tick per minute of the displayed timer", () => {
  const fixture = dialFixture();
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 1_500_000 }), 25);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 90_000 }), 2);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 60_000 }), 1);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 0 }), 1);

  fixture.view.createDialTicks(25);
  assert.equal(fixture.elements.dialTicks.children.length, 25);
  fixture.view.createDialTicks(5);
  assert.equal(fixture.elements.dialTicks.children.length, 5);

  fixture.view.renderTimer();
  assert.equal(fixture.elements.dialTicks.children.length, 25);

  fixture.state.timer = { id: null, phase: "short_break", status: "idle", plannedDurationMs: 300_000 };
  fixture.state.selectedPhase = "short_break";
  fixture.use.selectedDurationMs = () => 300_000;
  fixture.view.renderTimer();
  assert.equal(fixture.elements.dialTicks.children.length, 5);
});

test("startup sizes the first dial paint instead of flashing the 60-tick default", () => {
  const composition = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
  assert.doesNotMatch(composition, /call\(application, "createDialTicks"\)/);
  assert.match(composition, /call\(application, "createDialTicks", call\(application, "dialTickCountFor"/);
  assert.match(composition, /const initialDialTimer = call\(application, "displayTimer"\)/);
  assert.match(composition, /dialTickCountFor", initialDialTimer/);
});

test("dial tick sizing stays bounded for edge durations and render clamps", () => {
  const fixture = dialFixture();
  assert.equal(fixture.view.dialTickCountFor(undefined), 1);
  assert.equal(fixture.view.dialTickCountFor(null), 1);
  assert.equal(fixture.view.dialTickCountFor({}), 1);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: -60_000 }), 1);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: Number.NaN }), 1);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 90_001 }), 2);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 14_400_000 }), 240);
  assert.equal(fixture.view.dialTickCountFor({ plannedDurationMs: 15_000_000 }), 250);

  fixture.view.createDialTicks(0);
  assert.equal(fixture.elements.dialTicks.children.length, 1);
  fixture.view.createDialTicks(-5);
  assert.equal(fixture.elements.dialTicks.children.length, 1);
  fixture.view.createDialTicks(Number.NaN);
  assert.equal(fixture.elements.dialTicks.children.length, 1);
  fixture.view.createDialTicks(1000);
  assert.equal(fixture.elements.dialTicks.children.length, 240);
  fixture.view.createDialTicks();
  assert.equal(fixture.elements.dialTicks.children.length, 60);
});

test("immutable retarget failure keeps the selection and reports statically", async (t) => {
  const fixture = actionFixture();
  fixture.state.tasks = [{ id: "task-new", title: "New" }];
  fixture.state.selectedTaskId = "task-old";
  fixture.state.timer = { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 1_500_000 };
  fixture.state.pending = [];
  fixture.state.pendingSelectedTaskOperations = [];
  fixture.use.persistWorkspaceIntent = async () => { throw new Error("retarget offline"); };
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push([error, operation]) };
  t.after(() => {
    if (previous === undefined) delete globalThis.PomodoroughSentryClient;
    else globalThis.PomodoroughSentryClient = previous;
  });
  assert.equal(await fixture.actions.issueSelectedTaskOperation("task-new"), false);
  assert.deepEqual(fixture.state.pendingSelectedTaskOperations, []);
  assert.deepEqual(fixture.state.pending.filter((command) => command.type === "retarget"), []);
  assert.equal(fixture.state.actionLocked, false);
  assert.equal(fixture.calls.includes("rebuild"), false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.selected-task.save-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.match(String(reports[0][0]?.message || reports[0][0]), /retarget offline/);
});

test("view timer projection clamps elapsed time and formats accessible clock text", () => {
  const state = baseState({ timer: { id: "render-timer", phase: "focus", status: "running", plannedDurationMs: 125000, elapsedAtAnchorMs: 61001 } });
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    elapsedFor: () => 61_001, emptyTimer: (phase, plannedDurationMs) => ({ phase, plannedDurationMs }),
    selectedDurationMs: () => 90_000, getWorkspaceReadModel: () => (state.readModel = official.renderModel(state))
  };
  const view = require("./app-view.js").create({
    state, external: { host: { document: {} }, syncCore: {}, syncStorage: {}, elements: {} }, use
  });
  assert.deepEqual(view.timerDisplayView({ plannedDurationMs: 125_000 }, "running"), {
    remaining: 63_999, progress: 61_001 / 125_000, totalSeconds: 64,
    minutes: 1, seconds: 4, timeText: "01:04", status: "running",
    elapsedMs: 61_001, inFlow: false, overtimeMs: 0
  });
  state.readModel = null;
  state.timer = { phase: "focus", status: "paused", id: "paused", plannedDurationMs: 60000, elapsedAtAnchorMs: 500 };
  state.readModel = use.getWorkspaceReadModel();
  assert.equal(view.timerDisplayView({ plannedDurationMs: 0 }, "paused").progress, 500 / 60000);
  state.timer = { status: "idle" };
  state.durationsMs.focus = 120000;
  assert.equal(view.displayTimer().plannedDurationMs, 120000);
});

function immutableRetargetStorageFixture(allocateMutation) {
  const state = baseState();
  const host = { setTimeout, clearTimeout, crypto: { randomUUID: () => "retarget-uuid" } };
  const syncStorage = { planWorkspaceMutation: allocateMutation };
  const quarantines = [];
  const compareTimerCommands = (left, right) => String(left.id).localeCompare(String(right.id));
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host, () => use.database()),
    quarantineAccountMismatch: () => quarantines.push("quarantine"),
    assertExpectedAccount: () => {},
    trustedNow: () => 1000, tabId: () => "tab-1", monotonicNow: () => null, clockContinuityId: () => "unit-clock",
    elapsedFor: () => 0, clampNumber: (value) => value,
    emptyTimer: (phase) => ({ phase, status: "idle" }),
    normalizeTimer: (timer) => timer, phaseConfig: () => ({ focus: {} }),
    compareTimerCommands,
    tr: (_key, _args, fallback) => fallback
  };
  const storage = require("./app-storage.js").create({
    state, external: { host, syncCore: incarnationFixture.sync, syncStorage }, use
  });
  use.database = storage.database;
  return { host, quarantines, state, storage, use };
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

function allocateStorageFixture({ allocateMutation, readSyncState, assertAccountOwnership } = {}) {
  const state = baseState();
  const host = { setTimeout, clearTimeout, crypto: require("node:crypto").webcrypto };
  const quarantines = [];
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host, () => use.database()),
    trustedNow: () => 1000, tabId: () => "tab-1", monotonicNow: () => null, clockContinuityId: () => "unit-clock",
    compareDurationOperations: (left, right) => (left.hlcWallMs - right.hlcWallMs) || (left.hlcCounter - right.hlcCounter),
    assertExpectedAccount: () => {},
    quarantineAccountMismatch: () => quarantines.push("quarantine")
  };
  const syncStorage = {
    planWorkspaceMutation: async (...argumentsList) => {
      await allocateMutation(...argumentsList);
      return official.plannedWorkspace();
    }, readSyncState: readSyncState || (async () => ({})),
    assertAccountOwnership: assertAccountOwnership || (() => {})
  };
  const storage = require("./app-storage.js").create({
    state, external: { host, syncCore: incarnationFixture.sync, syncStorage }, use
  });
  use.database = storage.database;
  storage.setDatabaseForTest({});
  return { host, quarantines, state, storage, use };
}

function completionFixture(hostOverrides = {}) {
  const warnings = [];
  const state = baseState();
  const host = {
    console: { warn: (...args) => warnings.push(args) },
    Notification: undefined, AudioContext: undefined,
    clearTimeout: () => {}, setTimeout: () => 0,
    clearInterval: () => {}, setInterval: () => 0,
    ...hostOverrides
  };
  const use = {
    captureAccountContext: () => incarnationFixture.captureAccountContext(state, host),
    tr: (_key, _args, fallback) => fallback,
    phaseLabel: (phase) => phase, phaseConfig: () => ({ focus: {} })
  };
  const actions = require("./app-actions.js").create({
    state, external: { host, syncCore: incarnationFixture.sync, syncStorage: {} }, use
  });
  return { actions, host, state, warnings };
}

test("S50 persistRetargetOperation rethrows without an inner Sentry report", async (t) => {
  const failing = immutableRetargetStorageFixture(async () => { throw new Error("retarget offline"); });
  Object.assign(failing.state, {
    tasks: [{ id: "task-new", title: "New" }],
    timer: { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 1_500_000 }
  });
  failing.storage.setDatabaseForTest({});
  const reports = withSentryCapture(t);
  await assert.rejects(() => failing.storage.persistRetargetOperation("timer-1", "task-new"), /retarget offline/);
  assert.equal(reports.length, 0);
  assert.deepEqual(failing.quarantines, []);
  const owned = immutableRetargetStorageFixture(async () => {
    throw new incarnationFixture.storage.AccountOwnershipError("stale owner");
  });
  Object.assign(owned.state, {
    tasks: [{ id: "task-new", title: "New" }],
    timer: { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 1_500_000 }
  });
  owned.storage.setDatabaseForTest({});
  await assert.rejects(() => owned.storage.persistRetargetOperation("timer-1", "task-new"), /stale owner/);
  assert.equal(reports.length, 0);
  assert.deepEqual(owned.quarantines, ["quarantine"]);
});

test("S50 immutable retarget failure surfaces a single operation tag end to end", async (t) => {
  const allocateMutation = async () => { throw new Error("retarget offline"); };
  const storageFixture = immutableRetargetStorageFixture(allocateMutation);
  const state = storageFixture.state;
  Object.assign(state, {
    tasks: [{ id: "task-new", title: "New" }], selectedTaskId: "task-old",
    timer: { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 1_500_000 },
    pending: [], pendingSelectedTaskOperations: []
  });
  const calls = [];
  const actions = require("./app-actions.js").create({
    state,
    external: { host: storageFixture.host, syncCore: incarnationFixture.sync, syncStorage: {} },
    use: {
      ...storageFixture.use,
      controlsBlocked: () => false,
      persistWorkspaceIntent: (...args) => storageFixture.storage.persistWorkspaceIntent(...args),
      rebuildOptimisticState: () => calls.push("rebuild"),
      renderTaskSelector: () => calls.push("selector"),
      renderSyncStatus: () => calls.push("status"),
      scheduleSync: () => calls.push("sync"), tr: (_key, _args, fallback) => fallback,
      showNotice: (message) => calls.push(["notice", message])
    }
  });
  storageFixture.storage.setDatabaseForTest({});
  const reports = withSentryCapture(t);
  assert.equal(await actions.issueSelectedTaskOperation("task-new"), false);
  assert.deepEqual(state.pending.filter((command) => command.type === "retarget"), []);
  assert.deepEqual(state.pendingSelectedTaskOperations, []);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.selected-task.save-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
});

test("S51 allocateOperation rethrows without an inner Sentry report", async (t) => {
  const fixture = allocateStorageFixture({ allocateMutation: async () => { throw new Error("idb offline"); } });
  const reports = withSentryCapture(t);
  const task = { id: "task-1", title: "One" };
  await assert.rejects(() => fixture.storage.persistTaskOperation("upsert", task), /idb offline/);
  assert.equal(reports.length, 0);
  assert.deepEqual(fixture.quarantines, []);

  const owned = allocateStorageFixture({ allocateMutation: async () => {
    throw new incarnationFixture.storage.AccountOwnershipError("stale owner");
  } });
  await assert.rejects(() => owned.storage.persistTaskOperation("upsert", task), /stale owner/);
  assert.equal(reports.length, 0);
  assert.deepEqual(owned.quarantines, ["quarantine"]);

  const drifted = allocateStorageFixture({ allocateMutation: async () => { drifted.storage.setDatabaseForTest({}); } });
  await assert.rejects(() => drifted.storage.persistTaskOperation("upsert", task), { name: "AccountOwnershipError" });
  assert.equal(reports.length, 0);
  assert.deepEqual(drifted.quarantines, ["quarantine"]);
});

test("S51 mutation failure surfaces a single operation tag end to end", async (t) => {
  const storageFixture = allocateStorageFixture({
    allocateMutation: async () => { throw new Error("idb offline"); }
  });
  const fixture = actionFixture({
    captureAccountContext: storageFixture.use.captureAccountContext,
    persistWorkspaceIntent: (...args) => storageFixture.storage.persistWorkspaceIntent(...args)
  });
  const reports = withSentryCapture(t);
  assert.equal(await fixture.actions.issueDurationOperation("focus", 1_800_000), false);
  assert.deepEqual(fixture.notices, ["Duration change could not be saved. Try again."]);
  assert.equal(fixture.state.actionLocked, false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.duration.save-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.deepEqual(storageFixture.quarantines, []);
});

test("S52 persistDurationOperation fails closed on post-write ownership drift", async (t) => {
  const operation = { id: "op-1", hlcWallMs: 1000, hlcCounter: 1 };
  const fixture = allocateStorageFixture({
    allocateMutation: async () => operation,
    readSyncState: async () => ({ snapshot: { user: incarnationFixture.accountUser("user-2") } }),
    assertAccountOwnership: () => {
      throw new incarnationFixture.storage.AccountOwnershipError("stale owner");
    }
  });
  const reports = withSentryCapture(t);
  await assert.rejects(
    () => fixture.storage.persistDurationOperation("focus", 1_800_000), /stale owner/
  );
  assert.equal(reports.length, 0);
  assert.deepEqual(fixture.quarantines, ["quarantine"]);
});

test("S52 post-write drift surfaces a single operation tag end to end", async (t) => {
  const operation = { id: "op-1", hlcWallMs: 1000, hlcCounter: 1 };
  const storageFixture = allocateStorageFixture({
    allocateMutation: async () => operation,
    readSyncState: async () => ({ snapshot: { user: incarnationFixture.accountUser("user-2") } }),
    assertAccountOwnership: () => {
      throw new incarnationFixture.storage.AccountOwnershipError("stale owner");
    }
  });
  const fixture = actionFixture({
    captureAccountContext: storageFixture.use.captureAccountContext,
    persistWorkspaceIntent: (...args) => storageFixture.storage.persistWorkspaceIntent(...args)
  });
  const reports = withSentryCapture(t);
  assert.equal(await fixture.actions.issueDurationOperation("focus", 1_800_000), false);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.duration.save-failed");
  assert.deepEqual(storageFixture.quarantines, ["quarantine"]);
});

test("S52 generic post-write failure surfaces a single operation tag end to end", async (t) => {
  const operation = { id: "op-1", hlcWallMs: 1000, hlcCounter: 1 };
  const storageFixture = allocateStorageFixture({
    allocateMutation: async () => operation,
    readSyncState: async () => ({ snapshot: {} }),
    assertAccountOwnership: () => { throw new Error("post-write conflict"); }
  });
  const fixture = actionFixture({
    captureAccountContext: storageFixture.use.captureAccountContext,
    persistWorkspaceIntent: (...args) => storageFixture.storage.persistWorkspaceIntent(...args)
  });
  const reports = withSentryCapture(t);
  assert.equal(await fixture.actions.issueDurationOperation("focus", 1_800_000), false);
  assert.deepEqual(fixture.notices, ["Duration change could not be saved. Try again."]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.duration.save-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.deepEqual(storageFixture.quarantines, []);
});

test("S53 completion notification failure warns and reports once", async (t) => {
  class BrokenNotification {
    static permission = "granted";
    constructor() { throw new Error("notification denied"); }
  }
  const fixture = completionFixture({ Notification: BrokenNotification });
  const reports = withSentryCapture(t);
  assert.equal(fixture.actions.startCompletionAlert({ id: "timer-1", phase: "focus" }), true);
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.completion.notification-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.equal(fixture.warnings.length, 1);
  assert.match(String(fixture.warnings[0][0]), /completion notification unavailable/);
  assert.match(String(reports[0][0]?.message || reports[0][0]), /notification denied/);
  fixture.actions.stopCompletionAlert();
});

function workerNotificationFixture({ controller = {}, showNotification = async () => {}, state = {} } = {}) {
  const calls = { page: [], worker: [], closed: [] };
  class PageNotification {
    static permission = "granted";
    constructor(title, options) { calls.page.push({ title, options }); }
    close() { calls.closed.push("page"); }
  }
  const registration = {
    showNotification: async (title, options) => { calls.worker.push({ title, options }); await showNotification(); },
    getNotifications: async ({ tag }) => [{ close: () => calls.closed.push(tag) }]
  };
  const serviceWorker = { controller, ready: Promise.resolve(registration), getRegistration: async () => registration };
  const fixture = completionFixture({ Notification: PageNotification, navigator: { serviceWorker } });
  Object.assign(fixture.state, state);
  return { ...fixture, calls };
}

for (const [name, options] of [
  ["a controlled page", {}], ["a page with push on", { controller: null, state: { browserPushActive: true } }]
]) {
  test(`${name} alerts through the worker so a push replaces the notification`, async () => {
    const { actions, calls, warnings } = workerNotificationFixture(options);
    actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
    await actions.primeCompletionAlerts();
    await new Promise(setImmediate);
    assert.deepEqual(calls.page, [], "Chromium would show a page notification beside the pushed one");
    assert.equal(calls.worker.length, 1);
    const { body, ...shown } = calls.worker[0].options;
    assert.ok(body);
    assert.deepEqual(shown, {
      tag: "pomodorough-timer-1", requireInteraction: true, icon: "/icon.svg", data: { timerId: "timer-1" }
    });
    assert.deepEqual(calls.closed, []);
    actions.stopCompletionAlert();
    await new Promise(setImmediate);
    assert.deepEqual(calls.closed, ["pomodorough-timer-1"]);
    assert.deepEqual(warnings, []);
  });
}

test("a page without a worker keeps its own notification", async () => {
  const { actions, calls } = workerNotificationFixture({ controller: null });
  actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
  await new Promise(setImmediate);
  assert.equal(calls.page.length, 1);
  assert.deepEqual(calls.worker, []);
});

test("an alert that stops before its worker notification is up closes it afterwards", async () => {
  let show;
  const { actions, calls } = workerNotificationFixture({ showNotification: () => new Promise((resolve) => { show = resolve; }) });
  actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
  await new Promise(setImmediate);
  actions.stopCompletionAlert();
  await new Promise(setImmediate);
  calls.closed.length = 0;
  show();
  await new Promise(setImmediate);
  assert.deepEqual(calls.closed, ["pomodorough-timer-1"]);
});

test("a refused worker notification warns, reports and can be shown again", async (t) => {
  let refuse = true;
  const { actions, calls, warnings } = workerNotificationFixture({
    showNotification: async () => { if (refuse) throw new Error("worker denied"); }
  });
  const reports = withSentryCapture(t);
  actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
  await new Promise(setImmediate);
  assert.deepEqual(reports.map((report) => report[1]), ["actions.completion.notification-failed"]);
  assert.equal(warnings.length, 1);
  refuse = false;
  await actions.primeCompletionAlerts();
  await new Promise(setImmediate);
  assert.equal(calls.worker.length, 2);
  assert.equal(reports.length, 1);
});

test("stopping the completion alert closes the notification the service worker showed", async () => {
  const closed = [];
  const shown = (tag) => ({ tag, close: () => closed.push(tag) });
  const registration = { getNotifications: async ({ tag }) => [shown("pomodorough-timer-1"), shown("pomodorough-other")]
    .filter((notification) => notification.tag === tag) };
  const fixture = completionFixture({ navigator: { serviceWorker: { getRegistration: async () => registration } } });
  fixture.actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
  fixture.actions.stopCompletionAlert();
  await new Promise(setImmediate);
  assert.deepEqual(closed, ["pomodorough-timer-1"]);
  assert.deepEqual(fixture.warnings, []);
});

test("a clicked push stops its own timer's alert and a late push of a dismissed one closes", async () => {
  const closed = [];
  const registration = { getNotifications: async ({ tag }) => [{ close: () => closed.push(tag) }] };
  const fixture = completionFixture({ navigator: { serviceWorker: { getRegistration: async () => registration } } });
  const { actions } = fixture;
  actions.startCompletionAlert({ id: "timer-1", phase: "focus" });
  actions.receivePushMessage(undefined);
  actions.receivePushMessage({ type: "phase-end-shown", timerId: "timer-1" });
  actions.receivePushMessage({ type: "phase-end-clicked", timerId: "timer-0" });
  await new Promise(setImmediate);
  assert.equal(actions.completionAlertTimerIDTest(), "timer-1");
  assert.deepEqual(closed, [], "the notification of a running alert stays");
  actions.receivePushMessage({ type: "phase-end-clicked", timerId: "timer-1" });
  await new Promise(setImmediate);
  assert.equal(actions.completionAlertTimerIDTest(), null);
  assert.deepEqual(closed, ["pomodorough-timer-1"]);
  actions.receivePushMessage({ type: "phase-end-shown", timerId: "timer-1" });
  actions.receivePushMessage({ type: "phase-end-shown", timerId: "timer-2" });
  await new Promise(setImmediate);
  assert.deepEqual(closed, ["pomodorough-timer-1", "pomodorough-timer-1"]);
});

test("S54 completion audio init failure warns and reports once", async (t) => {
  class BrokenAudioContext { constructor() { throw new Error("audio denied"); } }
  const fixture = completionFixture({ AudioContext: BrokenAudioContext });
  const reports = withSentryCapture(t);
  await fixture.actions.primeCompletionAlerts();
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.completion.audio-init-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.equal(fixture.warnings.length, 1);
  assert.match(String(fixture.warnings[0][0]), /completion audio unavailable/);
});

test("S54 completion audio resume failure warns and reports once", async (t) => {
  class SuspendedAudioContext {
    constructor() { this.state = "suspended"; }
    async resume() { throw new Error("resume blocked"); }
  }
  const fixture = completionFixture({ AudioContext: SuspendedAudioContext });
  const reports = withSentryCapture(t);
  await fixture.actions.primeCompletionAlerts();
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.completion.audio-resume-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.equal(fixture.warnings.length, 1);
  assert.match(String(fixture.warnings[0][0]), /completion audio resume failed/);
});

test("S60 completion permission failure warns and reports once", async (t) => {
  class DeniedPermissionNotification {
    static permission = "default";
    static async requestPermission() { throw new Error("permission denied"); }
  }
  const fixture = completionFixture({ Notification: DeniedPermissionNotification });
  const reports = withSentryCapture(t);
  await fixture.actions.primeCompletionAlerts();
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.completion.permission-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  assert.equal(fixture.warnings.length, 1);
  assert.match(String(fixture.warnings[0][0]), /completion permission unavailable/);
  assert.match(String(reports[0][0]?.message || reports[0][0]), /permission denied/);
});

test("view detail line names the next phase length after a completed run", () => {
  const fixture = dialFixture();
  const clock = { timeText: "05:00", totalSeconds: 300, seconds: 0, minutes: 5, progress: 0 };
  const nextBreak = { phase: "short_break", plannedDurationMs: 300_000 };
  fixture.view.renderTimerClock(nextBreak, { ...clock, status: "completed" });
  assert.equal(fixture.elements.timerDetail.textContent, "Next / 5 min");
  fixture.view.renderTimerClock(nextBreak, { ...clock, status: "idle" });
  assert.equal(fixture.elements.timerDetail.textContent, "idle / 5 min");
  const focus = { phase: "focus", plannedDurationMs: 1_500_000 };
  fixture.view.renderTimerClock(focus, { ...clock, status: "paused" });
  assert.equal(fixture.elements.phaseLabel.textContent, "FOCUS ⏸︎");
  assert.equal(fixture.elements.timerDetail.textContent, "25 min");
  fixture.view.renderTimerClock(focus, { ...clock, status: "running" });
  assert.equal(fixture.elements.phaseLabel.textContent, "FOCUS ▶︎");
  assert.equal(fixture.elements.timerDetail.textContent, "25 min");
});

function skyFixture(reducedMotion = false) {
  const { JSDOM } = require("jsdom");
  const { document } = new JSDOM(fs.readFileSync(path.join(__dirname, "app.html"), "utf8")).window;
  // The view draws the face itself, so the stars below come from the dial spec.
  const parts = [".dial-face", ".sun", ".moon", ".daylight", ".stars"];
  const sky = Object.fromEntries(parts.map((name) => [name, document.querySelector(name)]));
  const fixture = dialFixture(sky, reducedMotion);
  const animations = [];
  for (const symbol of [sky[".sun"], sky[".moon"]]) {
    symbol.animate = (frames, timing) => animations.push({ name: symbol.getAttribute("class"), frames, timing });
  }
  const render = (status, progress, phase = "focus") => {
    const clock = { timeText: "12:30", totalSeconds: 750, seconds: 30, minutes: 12, status, progress };
    fixture.view.renderTimerClock({ phase, plannedDurationMs: 1_500_000 }, clock);
  };
  return { sun: sky[".sun"], moon: sky[".moon"], stars: sky[".stars"], daylight: sky[".daylight"], render, animations };
}

test("sunlight stays visible during focus, both breaks show stars and pauses hold the sky still", () => {
  const { render, sun, stars, daylight, moon, animations } = skyFixture();
  // Dial spec arc: x = reachX * p, y = sideDrop * p * p - topRise, p = 2 * progress - 1.
  for (const [status, progress, transform] of [
    ["running", 0, "translate(-16.00 -31.00)"],
    ["running", 0.5, "translate(0.00 -34.00)"],
    ["paused", 0.5, "translate(0.00 -34.00)"],
    ["running", 0.8, "translate(9.60 -32.92)"],
    ["running", 1, "translate(16.00 -31.00)"],
    ["idle", 0, "translate(0.00 -34.00)"]
  ]) {
    render(status, progress);
    assert.equal(sun.getAttribute("transform"), transform);
    assert.equal(stars.getAttribute("opacity"), "0");
    assert.equal(daylight.getAttribute("opacity"), "1");
  }
  assert.equal(animations.length, 0, "ticks never start a transition");
  for (const phase of ["short_break", "long_break"]) {
    render("running", 0.5, phase);
    assert.ok(Number(stars.firstElementChild.getAttribute("opacity")) > 0);
    assert.equal(stars.getAttribute("opacity"), "1");
    assert.equal(daylight.getAttribute("opacity"), "0");
    assert.equal(moon.getAttribute("transform"), "translate(0.00 -34.00)");
  }
  assert.equal(animations.length, 2, "changing break length does not restart the orbit");
  const reduced = skyFixture(true);
  reduced.render("running", 1);
  reduced.render("running", 0, "short_break");
  assert.equal(reduced.sun.getAttribute("transform"), "translate(0.00 -34.00)");
  assert.equal(reduced.moon.getAttribute("transform"), "translate(0.00 -34.00)");
  assert.equal(reduced.animations.length, 0);
});

test("the old light leaves its last position and the next light lands on its own timer arc", () => {
  for (const rest of ["short_break", "long_break"]) {
    for (const [from, to] of [["focus", rest], [rest, "focus"]]) {
      const { render, animations } = skyFixture();
      render("running", 1, from);
      render("running", 0, to);
      render("running", 0.02, to);
      assert.equal(animations.length, 2);
      for (const [index, { name, frames, timing }] of animations.entries()) {
        const sign = index === 0 ? 1 : -1;
        assert.equal(name, [from, to][index] === "focus" ? "sun" : "moon");
        assert.equal(timing.direction, index === 0 ? "normal" : "reverse");
        assert.equal(timing.duration, 1200);
        assert.ok(frames[0].transform.startsWith(`rotate(${Math.atan2(sign * 16, 31)}rad)`));
        assert.ok(frames.at(-1).transform.startsWith(`rotate(${sign * 70 * Math.PI / 180}rad)`));
        assert.equal(frames[0].opacity, 1);
        assert.equal(frames.at(-1).opacity, 0);
      }
    }
  }
});

test("duration settings preview reflects saved durations and respects native summary toggle", () => {
  const { JSDOM } = require("jsdom");
  const { document } = new JSDOM(fs.readFileSync(path.join(__dirname, "app.html"), "utf8")).window;
  const panel = document.querySelector(".durations");
  const elements = {
    durationForm: document.getElementById("durationForm"), dial: document.getElementById("dial"),
    durationInputs: [...document.querySelectorAll(".stepper input")],
    phaseButtons: [], stepButtons: [], autoStartBreaks: fakeElement()
  };
  const { view, state } = viewFixture({
    elements, host: { document },
    state: { ready: false, durationsMs: { focus: 1_500_000, short_break: 300_000, long_break: 900_000 } }
  });
  function render(status) {
    state.timer.status = status;
    view.renderDurations();
    return panel.open;
  }
  assert.equal(render("idle"), true);
  assert.equal(panel.querySelector(".duration-preview").textContent, "25 · 5 · 15");
  panel.querySelector("summary").click();
  assert.equal(panel.open, false);
  assert.equal(render("running"), false);
  elements.dial.click();
  assert.equal(render("running"), false);
  panel.querySelector("summary").click();
  assert.equal(render("paused"), true);
});
