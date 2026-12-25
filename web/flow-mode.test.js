"use strict";

// Flow mode & break length (DESIGN 7, OPEN_ENDED_FOCUS.md).
const test = require("node:test");
const assert = require("node:assert/strict");
const syncCore = require("./sync-core.js");
const timerPreferences = require("./timer-preferences.js");
const historyView = require("./history-view.js");
const { viewFixture, settle } = require("./test/ux-view-fixture.js");

function flowHost(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    localStorage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: (key) => store.delete(key)
    },
    console: { warn() {} }
  };
}

test("Keep counting after zero defaults to off and persists locally", async (t) => {
  const current = await viewFixture(t);
  assert.equal(timerPreferences.readFlow(current.host), false);
  const toggle = current.document.getElementById("flowMode");
  assert.ok(toggle, "#flowMode switch exists");
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  toggle.dispatchEvent(new current.window.Event("change"));
  assert.equal(timerPreferences.readFlow(current.host), true);
  assert.equal(current.state.pending.length, 0, "local preference never creates commands");
});

test("openEnded is sent only as true on focus start and never on breaks or other commands", () => {
  const base = {
    id: "cmd-1", deviceSequence: 1, timerId: "timer-1", plannedDurationMs: 1_500_000,
    occurredAt: "2026-12-23T10:00:00.000Z", hlcWallMs: 1798020000000, hlcCounter: 0, observedElapsedMs: 0
  };
  const focusStart = syncCore.timerRequestCommand({ ...base, type: "start", phase: "focus", openEnded: true });
  assert.equal(focusStart.openEnded, true);
  const ordinaryStart = syncCore.timerRequestCommand({ ...base, type: "start", phase: "focus", openEnded: false });
  assert.equal("openEnded" in ordinaryStart, false);
  const breakStart = syncCore.timerRequestCommand({ ...base, type: "start", phase: "short_break", openEnded: true });
  assert.equal("openEnded" in breakStart, false);
  const pause = syncCore.timerRequestCommand({ ...base, type: "pause", phase: "focus", openEnded: true });
  assert.equal("openEnded" in pause, false);
});

test("focus start respects local flow preference while break start omits openEnded", async (t) => {
  const current = await viewFixture(t);
  const toggle = current.document.getElementById("flowMode");
  toggle.checked = true;
  toggle.dispatchEvent(new current.window.Event("change"));
  assert.equal(await current.use.issueCommand("start"), true);
  await settle();
  const focusCmd = current.state.pending.find((cmd) => cmd.type === "start" && cmd.phase === "focus");
  assert.equal(focusCmd.openEnded, true);
  assert.equal(current.state.timer.openEnded, true);
  await current.use.finishTimer(false);
  await settle();
  const breakCmd = current.state.pending.find((cmd) => cmd.type === "start" && cmd.phase === "short_break");
  assert.ok(breakCmd, "auto break started");
  assert.equal("openEnded" in breakCmd, false);
});

test("open-ended focus never auto-finishes at zero, fires one soft alert, and auto-finishes at 4 hours", async (t) => {
  const current = await viewFixture(t);
  const notifications = [];
  current.host.Notification = class FakeNotification {
    static permission = "granted";
    constructor(title, options) { notifications.push({ title, ...options }); }
  };
  const stages = [];
  const original = current.use.persistWorkspaceCompletion;
  current.use.persistWorkspaceCompletion = async (stage, timer) => {
    stages.push([stage, timer.id]);
    return { outcome: "noop", reason: "test" };
  };
  const timer = { id: "flow-1", phase: "focus", status: "running", openEnded: true, plannedDurationMs: 1_500_000 };
  current.state.timer = timer;
  current.use.updateTimerCompletion(timer, "running", 0, false, 1_500_000);
  await settle();
  assert.equal(stages.length, 0, "does not auto-finish at planned zero");
  assert.equal(current.use.completionQueuedForTest(), null);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].body, "Planned time reached. Still counting.");
  // Repeated ticks and pause/resume do not re-fire the soft zero alert.
  current.use.updateTimerCompletion(timer, "running", 0, false, 1_940_000);
  current.use.updateTimerCompletion(timer, "paused", 0, false, 1_940_000);
  current.use.updateTimerCompletion(timer, "running", 0, false, 1_950_000);
  await settle();
  assert.equal(stages.length, 0);
  assert.equal(notifications.length, 1, "soft alert fires only once per timer");
  // At 4 hours (14,400,000 ms), automatic finish triggers.
  current.use.updateTimerCompletion(timer, "running", 0, false, 14_400_000);
  await settle();
  assert.deepEqual(stages, [["automaticFinishCommit", "flow-1"]], "auto-finishes at 4-hour limit");
  current.use.persistWorkspaceCompletion = original;
});

test("flow overtime renders dusk theme, +MM:SS readout, second-lap ring, Flow label, and Finish primary", async (t) => {
  const current = await viewFixture(t);
  const timer = {
    id: "flow-ui-1", phase: "focus", status: "running", openEnded: true,
    plannedDurationMs: 1_500_000, elapsedMs: 1_940_000, remainingMs: 0, progress: 1
  };
  current.state.timer = timer;
  current.state.readModel = {
    ...current.state.readModel,
    availableIntents: ["pause", "finish", "cancel", "cancelAndClear"],
    canonical: { ...timer, timerId: timer.id, remainingMs: 0, elapsedMs: 1_940_000, deadlineAt: "2026-12-23T10:25:00Z" },
    display: { ...timer, remainingMs: 0, remainingSecondsCeil: 0, elapsedMs: 1_940_000, progress: 1 }
  };
  const view = current.view.timerDisplayView(timer, "running");
  assert.equal(view.inFlow, true);
  assert.equal(view.timeText, "+07:20");
  assert.ok(view.progress > 0.29 && view.progress < 0.30, "second-lap ring wraps past zero");
  current.view.renderTimerClock(timer, view);
  current.view.renderTimerInstruction(timer, "running", view);
  assert.equal(current.elements.dial.dataset.dialTheme, "dusk");
  assert.equal(current.elements.dial.dataset.flow, "true");
  assert.match(current.elements.phaseLabel.textContent, /^FLOW/);
  assert.equal(current.elements.timerDisplay.textContent, "+07:20");
  assert.equal(current.elements.timerInstruction.textContent, "Planned time reached. Still counting.");
  assert.ok(current.elements.finishButton.classList.contains("action-primary"));
  assert.ok(!current.elements.timerToggle.classList.contains("action-primary"));
  assert.equal(current.elements.timerToggle.closest(".action-bank").dataset.flow, "true");
});

test("breakLengthMs asks Core timer.breakLength.v1 for scaled break length", async (t) => {
  const current = await viewFixture(t);
  const history = [{
    id: "h-1", timerId: "t-1", phase: "focus", status: "completed", openEnded: true,
    plannedDurationMs: 1_500_000, elapsedMs: 3_000_000,
    startedAt: "2026-12-23T09:10:00Z", completedAt: "2026-12-23T10:00:00Z", endedAt: "2026-12-23T10:00:00Z"
  }];
  assert.equal(current.use.breakLengthMs("short_break", history), 600_000);
});

test("startEstimated hides unknown start times in history intervals", () => {
  const day = "2026-12-23";
  const end = new Date(2026, 11, 23, 12, 0, 0).toISOString();
  const rows = [
    { id: "h1", phase: "focus", status: "completed", plannedDurationMs: 1_500_000, elapsedMs: 1_500_000,
      startedAt: end, startEstimated: true, completedAt: end, endedAt: end },
    { id: "h2", phase: "focus", status: "completed", plannedDurationMs: 1_500_000, elapsedMs: 1_500_000,
      startedAt: new Date(2026, 11, 23, 10, 0, 0).toISOString(),
      completedAt: new Date(2026, 11, 23, 10, 25, 0).toISOString(),
      endedAt: new Date(2026, 11, 23, 10, 25, 0).toISOString() }
  ];
  const blocks = historyView.intervals(rows, day);
  assert.equal(blocks.find((b) => b.row.id === "h1").approximate, true);
  assert.equal(blocks.find((b) => b.row.id === "h2").approximate, false);
});

test("localStorage error on flow preference warns and defaults to false", () => {
  const broken = flowHost();
  broken.localStorage.getItem = () => { throw new Error("denied"); };
  assert.equal(timerPreferences.readFlow(broken), false);
});
