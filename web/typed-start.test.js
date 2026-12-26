"use strict";

// Typed start (DESIGN 8, START_TEXT.md): backed strictly by Core start.parse.v1.
const test = require("node:test");
const assert = require("node:assert/strict");
const typedStart = require("./typed-start.js");
const taskPlanning = require("./task-planning.js");
const { viewFixture, settle, waitFor } = require("./test/ux-view-fixture.js");

test("typed start never guesses while Core is not ready", async (t) => {
  const current = await viewFixture(t);
  current.state.ready = false;
  assert.equal(typedStart.parse(current.stale.external.syncStorage, current.state, current.use, "50 taxes"), null);
  const input = current.document.getElementById("typedStartInput");
  const preview = current.document.getElementById("typedStartPreview");
  input.value = "50 taxes";
  input.dispatchEvent(new current.window.Event("input"));
  assert.equal(preview.textContent, "");
  assert.equal(input.disabled, true);
});

test("typed start previews and executes duration, flow, and Core-cleaned task title", async (t) => {
  const current = await viewFixture(t);
  const input = current.document.getElementById("typedStartInput");
  const preview = current.document.getElementById("typedStartPreview");
  const form = current.document.getElementById("typedStartForm");
  input.value = "flow 50 \u200bTaxes\u200c";
  input.dispatchEvent(new current.window.Event("input"));
  assert.equal(preview.textContent, "Flow 50 min, Taxes");
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => current.state.timer.status === "running", "typed start running");
  assert.equal(current.state.timer.phase, "focus");
  assert.equal(current.state.timer.plannedDurationMs, 3_000_000);
  assert.equal(current.state.timer.openEnded, true);
  const task = current.state.tasks.find((item) => item.id === current.state.timer.taskId);
  assert.equal(task.title, "Taxes", "uses Core-cleaned title");
  assert.equal(current.state.taskPlanning?.plans?.[task.id]?.day, require("./history-view.js").dayKey(), "started task is planned for Today");
  await waitFor(() => input.value === "", "input cleared after submit");
});

test("typing a focus while a timer runs previews Next and queues first without interrupting", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Taxes"), true);
  assert.equal(await current.use.addTask("Landlord"), true);
  assert.equal(await current.use.issueCommand("start"), true);
  await settle();
  const runningId = current.state.timer.id;
  current.view.renderTimer();
  const input = current.document.getElementById("typedStartInput");
  const preview = current.document.getElementById("typedStartPreview");
  const form = current.document.getElementById("typedStartForm");
  input.value = "tax";
  input.dispatchEvent(new current.window.Event("input"));
  assert.equal(preview.textContent, "Next: Taxes");
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  const taxes = current.state.tasks.find((item) => item.title === "Taxes");
  await waitFor(() => Boolean(current.state.taskPlanning?.plans?.[taxes.id]?.day), "planned first");
  const plan = taskPlanning.dayPlanList(
    current.stale.external.syncStorage, current.state.taskPlanning, current.state.tasks,
    require("./history-view.js").dayKey()
  );
  assert.equal(plan.today[0].taskId, taxes.id, "Core places queued task first");
  assert.equal(current.state.timer.id, runningId, "running timer is not interrupted");
  assert.equal(current.state.timer.status, "running");
});

test("starting a done task via typed start reopens it before starting focus", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Garden"), true);
  const garden = current.state.tasks.find((item) => item.title === "Garden");
  const context = current.use.captureAccountContext();
  await taskPlanning.update(
    { state: current.state, syncStorage: current.stale.external.syncStorage, use: current.use, host: current.host },
    context,
    (board) => taskPlanning.changeCompletion(board, garden.id, true, current.host.crypto.randomUUID(), Date.now())
  );
  assert.equal(current.state.taskPlanning.edits[garden.id].done, true);
  const input = current.document.getElementById("typedStartInput");
  const form = current.document.getElementById("typedStartForm");
  input.value = "Garden";
  input.dispatchEvent(new current.window.Event("input"));
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => current.state.timer.status === "running", "reopened focus started");
  assert.equal(current.state.taskPlanning.edits[garden.id].done, false, "done task reopened before start");
  assert.equal(current.state.timer.taskId, garden.id);
});

test("typed start supports break length, scaled default break preview, and timer control commands", async (t) => {
  const current = await viewFixture(t);
  const input = current.document.getElementById("typedStartInput");
  const preview = current.document.getElementById("typedStartPreview");
  const form = current.document.getElementById("typedStartForm");
  input.value = "break 10";
  input.dispatchEvent(new current.window.Event("input"));
  assert.equal(preview.textContent, "Short break, 10 min");
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => current.state.timer.phase === "short_break" && current.state.timer.status === "running", "break running");
  assert.equal(current.state.timer.plannedDurationMs, 600_000);
  current.view.renderTimer();
  input.value = "pause";
  input.dispatchEvent(new current.window.Event("input"));
  assert.equal(preview.textContent, "Pause");
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => current.state.timer.status === "paused", "break paused");
});

test("periodic renderTimer ticks keep typed-start match buttons and focus intact", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Taxes"), true);
  assert.equal(await current.use.addTask("Tax return"), true);
  const input = current.document.getElementById("typedStartInput");
  const matches = current.document.getElementById("typedStartMatches");
  input.value = "tax";
  input.dispatchEvent(new current.window.Event("input"));
  const firstButton = matches.querySelector(".typed-start-match");
  assert.ok(firstButton, "match button rendered");
  firstButton.focus();
  assert.equal(current.document.activeElement, firstButton);

  current.view.renderTimer();
  current.view.renderTimer();
  assert.equal(matches.querySelector(".typed-start-match"), firstButton, "button DOM node reused across ticks");
  assert.equal(current.document.activeElement, firstButton, "keyboard focus preserved across ticks");
});

test("typed start starts collapsed behind trigger button, opens/focuses on click, and collapses on Escape, close, or valid submit", async (t) => {
  const current = await viewFixture(t);
  const toggle = current.document.getElementById("typedStartToggle");
  const form = current.document.getElementById("typedStartForm");
  const input = current.document.getElementById("typedStartInput");
  const close = current.document.getElementById("typedStartClose");
  const preview = current.document.getElementById("typedStartPreview");

  assert.equal(form.hidden, true, "starts collapsed");
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(toggle.textContent, "Type to start");

  toggle.click();
  assert.equal(form.hidden, false);
  assert.equal(toggle.hidden, true);
  assert.equal(toggle.getAttribute("aria-expanded"), "true");
  assert.equal(current.document.activeElement, input, "opening focuses input");

  input.value = "pause";
  input.dispatchEvent(new current.window.Event("input"));
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  assert.equal(form.hidden, false, "invalid command stays open to show error");
  assert.equal(preview.textContent, "No timer is running.");

  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(form.hidden, true, "Escape collapses form");
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  assert.equal(input.value, "");
  assert.equal(current.document.activeElement, toggle, "Escape returns focus to trigger");

  toggle.click();
  close.click();
  assert.equal(form.hidden, true, "close button collapses form");
  assert.equal(current.document.activeElement, toggle);

  toggle.click();
  input.value = "+ Draft report";
  input.dispatchEvent(new current.window.Event("input"));
  form.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => form.hidden === true, "valid submit collapses form");
  assert.equal(toggle.hidden, false);
  assert.equal(input.value, "");
});
