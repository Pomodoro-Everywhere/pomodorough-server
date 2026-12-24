"use strict";

// Quiet sync (DESIGN 4): a healthy app says nothing about sync. Only six
// cases reach the page, one at a time, each with one action. Sync details
// live in Settings, and the Settings button shows a dot while a case shows.

const test = require("node:test");
const assert = require("node:assert/strict");
const attention = require("./sync-attention.js");
const { viewFixture, settle } = require("./test/ux-view-fixture.js");

const DAY_MS = 24 * 60 * 60 * 1000;

test("the six cases rank in the design's order and only the highest shows", () => {
  assert.deepEqual(attention.ATTENTION_ORDER, [
    "signInExpired", "bootstrapChoice", "changeRefused", "storageFailed", "versionTooOld", "changesWaiting"
  ]);
  const all = { signInExpired: true, bootstrapChoice: true, changeRefused: true, storageFailed: true,
    versionTooOld: true, oldestQueuedAtMs: 1, nowMs: 1 + DAY_MS + 1 };
  for (const kind of attention.ATTENTION_ORDER) {
    assert.equal(attention.attentionFor(all), kind);
    if (kind === "changesWaiting") all.oldestQueuedAtMs = null;
    else all[kind] = false;
  }
  assert.equal(attention.attentionFor(all), null);
  assert.equal(attention.attentionFor(), null);
});

test("a flag must be exactly true, so a truthy string never interrupts", () => {
  assert.equal(attention.attentionFor({ changeRefused: "rejected" }), null);
  assert.equal(attention.attentionFor({ storageFailed: 1 }), null);
});

test("changes waiting starts strictly after 24 hours", () => {
  const facts = (age) => ({ oldestQueuedAtMs: 1_000, nowMs: 1_000 + age });
  assert.equal(attention.QUEUE_WAIT_LIMIT_MS, DAY_MS);
  assert.equal(attention.attentionFor(facts(DAY_MS)), null);
  assert.equal(attention.attentionFor(facts(DAY_MS + 1)), "changesWaiting");
  assert.equal(attention.attentionFor({ oldestQueuedAtMs: 1_000, nowMs: Number.NaN }), null);
});

test("the oldest queued change is read across all five queues and skips bad clocks", () => {
  const state = {
    pending: [{ hlcWallMs: 900 }, { hlcWallMs: "not a time" }],
    pendingTaskOperations: [{ hlcWallMs: 0 }, { hlcWallMs: -5 }],
    pendingDurationOperations: [{ hlcWallMs: 700 }],
    pendingAutoStartOperations: [null, {}],
    pendingSelectedTaskOperations: [{ hlcWallMs: 800 }]
  };
  assert.equal(attention.oldestQueuedAtMs(state), 700);
  state.pendingAutoStartOperations = [{ hlcWallMs: "650" }];
  assert.equal(attention.oldestQueuedAtMs(state), 650);
  assert.equal(attention.oldestQueuedAtMs({}), null);
  assert.equal(attention.oldestQueuedAtMs(null), null);
});

function pageParts(current) {
  const pick = ["syncAttention", "syncAttentionText", "syncAttentionAction", "settingsDot",
    "syncSettings", "syncStatus", "syncLastSync", "syncQueue", "durationForm", "conflictDismiss"];
  return Object.fromEntries(pick.map((id) => [id, current.document.getElementById(id)]));
}

async function openView(t) {
  const current = await viewFixture(t);
  current.view.setupSettingsEvents();
  current.state.activeScreen = "timer";
  current.view.render();
  await settle();
  return { current, page: pageParts(current) };
}

test("a healthy app shows no sync message and no dot, and Settings holds the details", async (t) => {
  const { current, page } = await openView(t);
  current.state.lastSyncAt = Date.UTC(2026, 11, 20, 9, 30);
  current.view.renderSyncStatus();
  assert.equal(page.syncAttention.hidden, true);
  assert.equal(page.settingsDot.hidden, true);
  assert.equal(page.syncSettings.contains(page.syncStatus), true);
  assert.equal(page.durationForm.contains(page.syncSettings), true);
  assert.match(page.syncLastSync.textContent, /^Last sync: /);
  assert.match(page.syncQueue.textContent, /^Changes waiting: \d+$/);
});

test("a change queued for over a day asks to sync now, and the action syncs at once", async (t) => {
  const { current, page } = await openView(t);
  const calls = [];
  current.use.scheduleSync = (...args) => calls.push(args);
  current.state.pending = [{ id: "old", hlcWallMs: Date.now() - DAY_MS - 60_000 }];
  current.view.renderSyncStatus();
  assert.equal(page.syncAttention.hidden, false);
  assert.equal(page.syncAttention.dataset.kind, "changesWaiting");
  assert.equal(page.syncAttentionAction.textContent, "Sync now");
  assert.equal(page.settingsDot.hidden, false);
  page.syncAttentionAction.click();
  assert.deepEqual(calls, [[0, true]]);
});

test("a recent queue stays quiet even offline", async (t) => {
  const { current, page } = await openView(t);
  current.host.navigator.onLine = false;
  current.state.pending = [{ id: "fresh", hlcWallMs: Date.now() - 60_000 }];
  current.view.renderSyncStatus();
  assert.equal(page.syncAttention.hidden, true);
  assert.equal(page.settingsDot.hidden, true);
});

test("a refused change outranks waiting changes and its action goes to the conflict", async (t) => {
  const { current, page } = await openView(t);
  current.state.pending = [{ id: "old", hlcWallMs: Date.now() - 2 * DAY_MS }];
  current.state.conflict = "The server refused this change.";
  current.view.renderConflict();
  current.view.renderSyncStatus();
  assert.equal(page.syncAttention.dataset.kind, "changeRefused");
  page.syncAttentionAction.click();
  assert.equal(current.document.activeElement, page.conflictDismiss);
});

test("Settings opens on the Sync section while a sync message shows", async (t) => {
  const { current, page } = await openView(t);
  current.state.storageFailure = "Storage on this device is unavailable.";
  current.view.renderSyncStatus();
  assert.equal(page.syncAttention.dataset.kind, "storageFailed");
  assert.equal(page.syncAttentionText.textContent, "Storage on this device is unavailable.");
  page.syncSettings.open = false;
  current.document.getElementById("settingsButton").click();
  assert.equal(page.syncSettings.open, true);
  assert.equal(current.document.activeElement, page.syncSettings.querySelector("summary"));
});

test("Settings goes to the timer settings when sync is healthy", async (t) => {
  const { current, page } = await openView(t);
  current.view.renderSyncStatus();
  current.document.getElementById("settingsButton").click();
  assert.equal(current.document.activeElement, page.durationForm.querySelector("summary"));
});

test("Settings brings back the hidden controls during a running focus before it moves focus", async (t) => {
  const current = await viewFixture(t, "running");
  current.view.setupSettingsEvents();
  current.state.activeScreen = "timer";
  current.view.render();
  await settle();
  const { body } = current.document;
  assert.equal(body.classList.contains("immersive"), true);
  let immersiveWhenHandled = null;
  const button = current.document.getElementById("settingsButton");
  button.addEventListener("click", () => { immersiveWhenHandled = body.classList.contains("immersive"); });
  button.click();
  assert.equal(immersiveWhenHandled, false);
  assert.equal(body.classList.contains("immersive"), false);
  assert.equal(current.document.activeElement, current.document.querySelector("#durationForm summary"));
});
