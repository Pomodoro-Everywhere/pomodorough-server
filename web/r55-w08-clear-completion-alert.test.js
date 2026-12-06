"use strict";

// R55-W08: Core answers a `clear` intent for a finished timer with the
// `clearCompletionAlert` effect. The actions module runs the effect, and the
// action that stops the alert lives in the same module, so the runtime does
// not hand it over through `use`. The PWA sends `cancelAndClear`, never
// `clear`, so these tests turn that intent into `clear` at the storage
// boundary. Everything else is the real page: every production script, the
// real runtime wiring and the bundled Core.

const test = require("node:test");
const assert = require("node:assert/strict");
const { openApp, settle, waitFor, shownNotice } = require("./test/ux-round2-app-fixture.js");
const { snapshot } = require("./test/account-ownership-fixture.js");

// The account's history holds a focus timer that finished on another device.
function serveFinishedTimer(window) {
  const serve = window.fetch;
  window.fetch = async (url, input) => {
    const response = await serve(url, input);
    if (!response.ok || !["/api/v1/bootstrap", "/api/v1/bootstrap/resolve"].includes(url)) return response;
    const history = await response.json();
    return { ...response, json: async () => ({ ...history, canonicalTimer: snapshot("account-A", "completed").canonicalTimer }) };
  };
}

// Sends `cancelAndClear` to Core as `clear` and records each planned intent
// with the kinds of its `effectsAfterCommit`.
function planCancelAsClear(window, planned) {
  const storage = window.PomodoroughStorage;
  window.PomodoroughStorage = { ...storage, planWorkspaceMutation: async (database, input) => {
    const intent = input.intent?.kind === "cancelAndClear" ? { ...input.intent, kind: "clear" } : input.intent;
    const plan = await storage.planWorkspaceMutation(database, { ...input, intent });
    planned.push({ intent: intent?.kind ?? null, effects: (plan.effectsAfterCommit || []).map((effect) => effect.kind) });
    return plan;
  } };
}

// Keeps the page's finalized runtime so a test can call a module action that
// no button reaches for a finished timer.
function keepRuntime(window, kept) {
  const host = window.PomodoroughAppRuntime;
  window.PomodoroughAppRuntime = { ...host, createRuntime: (input) => {
    const builder = host.createRuntime(input);
    return { ...builder, finalize: () => { kept.runtime = builder.finalize(); return kept.runtime; } };
  } };
}

// `prepare(window)` installs a test's own browser API or storage wrapper
// after the shared ones.
async function ringingFinishedTimer(t, prepare = () => {}) {
  const planned = [];
  const kept = {};
  const current = await openApp(t, { historyResolveStatus: 200, prepare: (window) => {
    serveFinishedTimer(window);
    planCancelAsClear(window, planned);
    keepRuntime(window, kept);
    prepare(window);
  } });
  await waitFor(() => !current.state.bootstrapBlocked && !current.state.actionLocked, "the workspace to open");
  const timerId = current.state.timer.id;
  assert.equal(current.state.timer.status, "completed");
  assert.equal(current.app.completionAlertTimerIDTest(), timerId, "the finished timer rings");
  return { current, planned, runtime: kept.runtime, timerId };
}

async function clearFinishedTimer({ current, planned, runtime }) {
  const requestsBefore = current.control.requests.length;
  const cleared = await runtime.call("cancelAndClearTimer");
  await settle();
  const clear = planned.find((plan) => plan.intent === "clear");
  assert.ok(clear?.effects.includes("clearCompletionAlert"), `Core plans the effect: ${clear?.effects}`);
  return { cleared, clear, requests: () => current.control.requests.slice(requestsBefore) };
}

// A granted Notification API. The ringing alert opens one notification and
// stopping the alert closes it, so `close(window)` runs inside the stop.
function grantNotifications(window, close) {
  window.Notification = class {
    static permission = "granted";
    close() { close(window); }
  };
}

// Gives every clearCompletionAlert effect that Core plans another timer's id.
function retargetClearEffects(window, timerId) {
  const storage = window.PomodoroughStorage;
  window.PomodoroughStorage = { ...storage, planWorkspaceMutation: async (database, input) => {
    const plan = await storage.planWorkspaceMutation(database, input);
    const effects = (plan.effectsAfterCommit || []).map((effect) => (effect.kind === "clearCompletionAlert"
      ? { ...effect, timerId } : effect));
    return { ...plan, effectsAfterCommit: effects };
  } };
}

function clearFailures(current) {
  return current.control.reports.filter(([, operation]) => operation === "actions.timer.clear-failed");
}

test("a clearCompletionAlert effect from Core stops the alert and the clear is not reported as failed", async (t) => {
  const page = await ringingFinishedTimer(t);
  const { current, timerId } = page;
  const { cleared } = await clearFinishedTimer(page);

  assert.deepEqual(clearFailures(current).map(([error]) => error.message), []);
  assert.equal(shownNotice(current), null);
  assert.equal(cleared, true, "the clear resolves as saved");
  assert.equal(current.app.completionAlertTimerIDTest(), null, "the alert stops");
  assert.equal(current.app.completionAlertDismissedTimerIDTest(), timerId, "the stopped alert stays dismissed");
  assert.notEqual(current.state.timer.status, "completed", "the finished timer is cleared");
  current.app.renderTimer();
  assert.equal(current.app.completionAlertTimerIDTest(), null, "a later render does not ring again");
});

test("the other effects of the clear still run next to clearCompletionAlert", async (t) => {
  const page = await ringingFinishedTimer(t);
  // The stub server refuses the startup synchronization. Wait for that, then
  // drop its retry, so only the clear's launchSync effect can ask for the next one.
  await waitFor(() => page.current.control.reports.some(([, operation]) => operation === "sync.deferred"),
    "the refused startup synchronization");
  await settle();
  page.runtime.call("resetSyncRetry");
  const { clear, requests } = await clearFinishedTimer(page);
  assert.ok(clear.effects.includes("launchSync"), `Core plans a sync: ${clear.effects}`);
  await waitFor(() => requests().some(({ url }) => url === "/api/v1/sync"), "the synchronization after the clear");
});

test("an intent without clearCompletionAlert leaves the alert ringing", async (t) => {
  const page = await ringingFinishedTimer(t);
  const { current, planned, runtime, timerId } = page;
  assert.equal(await runtime.call("issueAutoStartOperation", false), true);
  await settle();
  const change = planned.find((plan) => plan.intent === "setAutoStart");
  assert.ok(change && !change.effects.includes("clearCompletionAlert"), `Core plans no alert effect: ${change?.effects}`);
  assert.equal(current.app.completionAlertTimerIDTest(), timerId, "the alert still rings");
});

test("an error from stopping the alert during the clear is reported as a failed clear", async (t) => {
  const failure = new Error("notification close failed");
  const armed = { value: false };
  const page = await ringingFinishedTimer(t, (window) => grantNotifications(window, () => {
    if (armed.value) throw failure;
  }));
  const { current } = page;
  armed.value = true;
  const { cleared } = await clearFinishedTimer(page);

  assert.equal(cleared, false, "the clear resolves as failed");
  assert.deepEqual(clearFailures(current).map(([error]) => error), [failure]);
  assert.notEqual(shownNotice(current), null, "the failure is shown");
});

// Core names the cleared timer in the effect. The page has one alert, and a
// clear stops it without comparing ids, so a stale or foreign id cannot
// leave the alert ringing after the person cleared the timer.
test("the clear stops the ringing alert whatever timer id the effect carries", async (t) => {
  const otherTimerId = "00000000-0000-4000-8000-000000000558";
  const page = await ringingFinishedTimer(t, (window) => retargetClearEffects(window, otherTimerId));
  const { current, timerId } = page;
  assert.notEqual(otherTimerId, timerId);
  const { cleared } = await clearFinishedTimer(page);

  assert.equal(cleared, true, "the clear resolves as saved");
  assert.equal(current.app.completionAlertTimerIDTest(), null, "the alert stops");
  assert.equal(current.app.completionAlertDismissedTimerIDTest(), timerId, "the ringing timer stays dismissed");
});

test("the alert stops inside the clear's effect loop, before the action lock is released", async (t) => {
  const stops = [];
  const page = await ringingFinishedTimer(t, (window) => grantNotifications(window, () => {
    stops.push({ actionLocked: window.PomodoroughAppTest.state.actionLocked });
  }));
  const { cleared } = await clearFinishedTimer(page);

  assert.equal(cleared, true, "the clear resolves as saved");
  assert.deepEqual(stops, [{ actionLocked: true }], "one stop, while the clear still holds the lock");
});
