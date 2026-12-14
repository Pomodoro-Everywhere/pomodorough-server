"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { viewFixture } = require("./test/ux-view-fixture.js");
const { seedMeta, nowMs, snapshot } = require("./test/account-ownership-fixture.js");

function setClock(t, current, at) {
  t.mock.timers.setTime(at);
  current.use.trustedNow = () => at;
}

function endsAt(at) {
  return "Ends at " + new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(at);
}

// Start at local noon so a test runner near midnight still sees a same-day break.
async function runningAt(t, hour, minute, completed = 0) {
  const current = await viewFixture(t);
  const date = new Date(nowMs);
  date.setDate(date.getDate() + 1);
  const start = date.setHours(hour, minute, 0, 0);
  setClock(t, current, start);
  const saved = snapshot("account-A", "running");
  saved.canonicalTimer.anchorAt = date.toISOString();
  const completedAt = new Date(start - 1000).toISOString();
  saved.history = Array.from({ length: completed }, (_, index) => ({
    id: `history-${index}`, timerId: `timer-${index}`, phase: "focus", status: "completed",
    plannedDurationMs: 60000, completedAt, endedAt: completedAt
  }));
  await seedMeta(current.use.database(), { snapshot: saved });
  await current.use.reloadPersistedState();
  current.view.renderTimer();
  return { current, start };
}

test("running focus shows a stable local deadline and refreshes it after a pause", async (t) => {
  const { current, start } = await runningAt(t, 12, 0);
  const instruction = current.elements.timerInstruction;
  const first = endsAt(start + 25 * 60000) + " · Short break next";
  assert.equal(instruction.textContent, first);
  setClock(t, current, start + 60000);
  current.view.renderTimer();
  assert.equal(instruction.textContent, first);
  assert.equal(await current.use.issueCommand("pause"), true);
  current.view.renderTimer();
  assert.equal(instruction.textContent, "");
  setClock(t, current, start + 120000);
  assert.equal(await current.use.issueCommand("resume"), true);
  current.view.renderTimer();
  assert.equal(instruction.textContent, endsAt(start + 26 * 60000) + " · Short break next");
});

test("the fourth focus previews the long break from Core", async (t) => {
  const { current, start } = await runningAt(t, 12, 0, 3);
  assert.equal(current.elements.timerInstruction.textContent, endsAt(start + 25 * 60000) + " · Long break next");
});

test("a focus ending tomorrow omits today's cadence until midnight", async (t) => {
  const { current, start } = await runningAt(t, 23, 50, 3);
  const end = endsAt(start + 25 * 60000);
  assert.equal(current.elements.timerInstruction.textContent, end);
  setClock(t, current, start + 11 * 60000);
  current.view.renderTimer();
  assert.equal(current.elements.timerInstruction.textContent, end + " · Short break next");
});

test("breaks show only the end time and expired timers drop it", async (t) => {
  const current = await viewFixture(t);
  assert.equal(current.elements.timerInstruction.textContent, "");
  assert.equal(await current.use.issuePhaseSelection("short_break"), true);
  assert.equal(await current.use.issueCommand("start"), true);
  current.view.renderTimer();
  assert.equal(current.elements.timerInstruction.textContent, endsAt(nowMs + 5 * 60000));
  setClock(t, current, nowMs + 5 * 60000);
  current.view.renderTimer();
  assert.equal(current.elements.timerInstruction.textContent, "Run complete. Start another.");
});

test("an explicit next phase suppresses the automatic break hint", async (t) => {
  const { current, start } = await runningAt(t, 12, 0);
  assert.equal(await current.use.issuePhaseSelection("focus"), true);
  current.view.renderTimer();
  assert.equal(current.elements.timerInstruction.textContent, endsAt(start + 25 * 60000));
});
