"use strict";

// Real breaks (DESIGN 5): a running break turns the page to night and shows
// one rest suggestion. When the break ends nothing starts by itself; the app
// asks "Back to it?" and each answer is one explicit command.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { viewFixture, settle, waitFor } = require("./test/ux-view-fixture.js");

// The suggestion is a pure function of the timer ID, so every device shows
// the same one for the same break.
const SUGGESTIONS = ["Stand up. Stretch.", "Drink some water.", "Look at something far away."];
function expectedSuggestion(timerId) {
  const sum = [...new TextEncoder().encode(timerId)].reduce((total, byte) => total + byte, 0);
  return SUGGESTIONS[sum % SUGGESTIONS.length];
}

async function command(current, type) {
  if (type === "finish") assert.equal(await current.use.finishTimer(false), true);
  else await current.use.issueCommand(type);
  await settle();
  current.view.renderTimer();
}

async function timerView(t) {
  const current = await viewFixture(t);
  current.state.activeScreen = "timer";
  current.view.render();
  return current;
}

// The fixture workspace starts breaks by itself, so finishing a focus leaves
// a running short break.
async function runBreak(current) {
  await command(current, "start");
  assert.equal(current.document.documentElement.dataset.dialTheme, undefined, "focus is not night");
  await command(current, "finish");
  assert.deepEqual([current.state.timer.phase, current.state.timer.status], ["short_break", "running"]);
}

async function endBreak(current) {
  await runBreak(current);
  await command(current, "finish");
  assert.deepEqual([current.state.timer.phase, current.state.timer.status], ["short_break", "completed"]);
}

test("a running break turns the page to night and shows one suggestion", async (t) => {
  const current = await timerView(t);
  const root = current.document.documentElement;
  await runBreak(current);
  assert.equal(root.dataset.dialTheme, "short_break");
  const note = current.elements.breakSuggestion;
  assert.equal(note.hidden, false);
  assert.equal(note.textContent, expectedSuggestion(current.state.timer.id));
  await command(current, "finish");
  assert.equal(root.dataset.dialTheme, undefined);
  assert.equal(note.hidden, true);
});

test("the suggestion is fixed by the timer ID", () => {
  assert.equal(expectedSuggestion("a"), SUGGESTIONS[97 % 3]);
  const picks = new Set(["a", "b", "c"].map(expectedSuggestion));
  assert.equal(picks.size, 3, "neighbouring IDs reach every suggestion");
});

test("a finished break asks before the next focus and starts nothing by itself", async (t) => {
  const current = await timerView(t);
  await endBreak(current);
  const { elements } = current;
  assert.equal(elements.backToIt.hidden, false);
  assert.equal(elements.timerToggle.hidden, true, "the question replaces the start button");
  assert.equal(elements.backToItContinue.textContent, "Continue");
  await settle(20);
  assert.equal(current.state.timer.status, "completed", "no focus starts on its own");
});

test("Continue starts the next focus", async (t) => {
  const current = await timerView(t);
  await endBreak(current);
  current.elements.backToItContinue.click();
  await waitFor(() => current.state.timer.status === "running", "focus start");
  current.view.renderTimer();
  assert.equal(current.state.timer.phase, "focus");
  assert.equal(current.elements.backToIt.hidden, true);
  assert.equal(current.elements.timerToggle.hidden, false);
});

test("Stop for now clears the ended break without starting a focus", async (t) => {
  const current = await timerView(t);
  await endBreak(current);
  const ended = current.state.timer.id;
  current.elements.backToItStop.click();
  await waitFor(() => current.state.timer.id !== ended || current.state.timer.status !== "completed", "clear");
  current.view.renderTimer();
  assert.notEqual(current.state.timer.status, "running");
  assert.equal(current.elements.backToIt.hidden, true);
});

function runDeferred(current) {
  const due = current.callbacks.filter((entry) => !entry.delay && !entry.ran);
  for (const entry of due) {
    entry.ran = true;
    entry.callback();
  }
}

async function viewWithTasks(t) {
  const current = await timerView(t);
  current.view.setupPreferenceEvents();
  assert.equal(await current.use.addTask("Write report"), true);
  assert.equal(await current.use.addTask("Plan day"), true);
  await settle();
  current.view.render();
  return current;
}

test("Continue names the selected task", async (t) => {
  const current = await viewWithTasks(t);
  await endBreak(current);
  assert.equal(current.elements.backToItContinue.textContent, "Continue Plan day");
});

test("Switch task starts the focus only after another task is chosen", async (t) => {
  const current = await viewWithTasks(t);
  await endBreak(current);
  const { elements, state, window } = current;
  elements.backToItSwitch.click();
  assert.equal(current.document.activeElement, elements.taskSelector);
  current.view.renderTimer();
  await settle(20);
  assert.equal(state.timer.status, "completed", "an unchanged choice starts nothing");
  const other = state.tasks.find((task) => task.title === "Write report");
  elements.taskSelector.value = other.id;
  elements.taskSelector.dispatchEvent(new window.Event("change"));
  // The selection renders while it still holds the action lock, so the
  // start waits for the lock on the fixture's deferred timers.
  await waitFor(() => { runDeferred(current); return state.timer.status === "running"; }, "focus start after the switch");
  assert.equal(state.timer.phase, "focus");
  assert.equal(state.selectedTaskId, other.id);
});

test("Back to it hides the docked start button and redirects dock focus", async (t) => {
  const current = await timerView(t);
  const { elements, document } = current;
  await runBreak(current);
  current.view.watchTimerDock();
  assert.equal(elements.timerDock.hidden, false, "dock shows before break ends when originals report off-screen");
  elements.timerDockToggle.focus();
  assert.equal(document.activeElement, elements.timerDockToggle);
  await command(current, "finish");
  assert.equal(elements.backToIt.hidden, false);
  assert.equal(elements.timerDock.hidden, true, "dock stays hidden while Back to it is active");
  assert.equal(document.activeElement, elements.backToItContinue, "focus moves to Continue when the dock hides");
});

test("Back to it buttons use the rounded brand button styling", () => {
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  assert.match(css, /\.back-to-it-choices button\s*\{[^}]*border-radius:\s*0\.7rem/);
  assert.match(css, /\.back-to-it-choices button\s*\{[^}]*padding:/);
  assert.match(css, /\.back-to-it-choices \.action-primary\s*\{[^}]*color:\s*var\(--platform-deep\)[^}]*background:\s*var\(--ticket\)/s);
  assert.match(css, /\.back-to-it-choices \.action-key\s*\{[^}]*color:\s*var\(--platform-deep\)[^}]*background:\s*var\(--sky\)/s);
});

test("notices set their own dark text, because their light card stays during breaks", () => {
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  assert.match(css, /\n\.notice\s*\{[^}]*color:\s*var\(--track\);[^}]*background:\s*var\(--porcelain\)/);
});

test("clock mode hides Switch task and ignores chooseTask so hidden picker cannot throw", async (t) => {
  const current = await timerView(t);
  const { elements, document, window } = current;
  await endBreak(current);
  elements.taskSelector.showPicker = () => {
    const error = new Error("Not supported on hidden select");
    error.name = "NotSupportedError";
    throw error;
  };
  const dialInput = document.querySelector('input[name="deviceRole"][value="dial"]');
  dialInput.checked = true;
  dialInput.dispatchEvent(new window.Event("change"));
  assert.equal(document.body.dataset.deviceRole, "dial");
  assert.equal(elements.backToItSwitch.hidden, true);
  assert.doesNotThrow(() => elements.backToItSwitch.click());
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  assert.match(css, /body\[data-device-role="dial"\][^{]*#backToItSwitch[^{]*\{\s*display:\s*none;/s);
  elements.roleExit.click();
  assert.equal(document.body.dataset.deviceRole, "full");
  assert.equal(elements.backToItSwitch.hidden, false);
});
