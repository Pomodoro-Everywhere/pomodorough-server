"use strict";

const assert = require("node:assert/strict");
const { randomUUID, webcrypto } = require("node:crypto");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { fixture, seedMeta, snapshot, storage, switchOwner } = require("./test/account-ownership-fixture.js");
const { viewFixture, waitFor, setVisibility } = require("./test/ux-view-fixture.js");
const planning = require("./task-planning.js");
const history = require("./history-view.js");
const preferences = require("./timer-preferences.js");

const taskId = "a5c13f48-1c2f-8b12-9621-583881f641a3";
const otherTask = "de44954b-a525-8d81-a571-9797ef659af8";

function legacyBoard() {
  const host = { crypto: webcrypto, localStorage: {
    getItem: () => JSON.stringify({ order: [taskId], done: [taskId, taskId, "invalid", randomUUID()] })
  } };
  return planning.migrate(host, null);
}

test("only legacy UUIDv8 completions migrate, once, below edits from other devices", () => {
  const board = legacyBoard();
  assert.deepEqual(board.order, [taskId]);
  assert.deepEqual(Object.keys(board.pending), [taskId]);
  assert.equal(board.edits[taskId].updatedAtMs, 0);
  assert.match(board.edits[taskId].editId, /^[\da-f]{8}-[\da-f]{4}-4/);
  const sent = planning.batch(board, [{ id: taskId }]).changes;
  const reopened = { taskId, editId: randomUUID(), done: false, updatedAtMs: 51 };
  planning.accept(board, sent, [reopened]);
  assert.deepEqual(board.pending, {});
  assert.deepEqual(board.edits[taskId], reopened);
  planning.accept(board, [], []);
  assert.deepEqual(board.edits, {}, "a replaced account snapshot removes acknowledged rows");
});

test("completion submissions are bounded and omit local tasks outside the account snapshot", () => {
  const board = legacyBoard();
  const tasks = Array.from({ length: 257 }, (_, i) => ({ id: taskId.slice(0, -4) + i.toString(16).padStart(4, "0") }));
  for (const { id } of tasks) planning.changeCompletion(board, id, true, randomUUID());
  const first = planning.batch(board, tasks);
  assert.equal(first.changes.length, 256);
  assert.equal(first.more, true);
  assert.ok(first.changes.every((row) => row.taskId !== taskId));
  planning.accept(board, first.changes, first.changes);
  const last = planning.batch(board, tasks);
  assert.equal(last.changes.length, 1);
  assert.equal(last.more, false);
  assert.ok(board.pending[taskId]);
});

test("malformed or incomplete replies leave pending edits intact", () => {
  const board = legacyBoard();
  const sent = Object.values(board.edits);
  const original = structuredClone(board);
  for (const reply of [[], null, sent.concat(sent), [{ ...sent[0], done: "yes" }], [{ ...sent[0], editId: taskId }]]) {
    assert.throws(() => planning.accept(board, sent, reply), /completion/);
    assert.deepEqual(board, original);
  }
});

test("completion winners must acknowledge edits without changing their identity", () => {
  const board = legacyBoard();
  const editId = "ba757abe-31d0-4df8-8af5-8fea58ea2964";
  planning.changeCompletion(board, taskId, true, editId, 100);
  const sent = Object.values(board.edits);
  const original = structuredClone(board);
  for (const invalid of [
    { updatedAtMs: 99, editId: randomUUID() },
    { updatedAtMs: 100, editId: "a" + editId.slice(1) },
    { updatedAtMs: 101 },
    { done: false, editId: editId.toUpperCase() },
    { done: false, updatedAtMs: 0, editId: randomUUID() }
  ]) {
    assert.throws(() => planning.accept(board, sent, [{ ...sent[0], ...invalid }]), /completion/);
    assert.deepEqual(board, original);
  }
  assert.throws(() => planning.accept(board, [], [{ ...sent[0], updatedAtMs: 101 }]), /completion/);
  assert.throws(() => planning.accept(board, [], [{ ...sent[0], taskId: otherTask }]), /completion/);
  assert.throws(() => planning.accept(board, [], [{ ...sent[0], done: false, updatedAtMs: 0, editId: randomUUID() }]), /completion/);
  const winner = { ...sent[0], done: false, editId: "c" + editId.slice(1) };
  planning.accept(board, sent, [winner]);
  assert.deepEqual(board.edits[taskId], winner);
  assert.deepEqual(board.pending, {});
});

function clientFor(app) {
  return { state: app.state, use: app.use, host: app.external.host, syncStorage: storage };
}

test("offline completion survives reload and a 404, and a concurrent reopen survives a stale response", async (t) => {
  const { stale, open } = await fixture(t);
  const client = clientFor(stale);
  const context = client.use.captureAccountContext();
  client.state.baseTasks = [{ id: taskId }];
  await planning.update(client, context, (board) => planning.changeCompletion(board, taskId, true, randomUUID()));
  const other = clientFor(await open("account-A"));
  const nextContext = other.use.captureAccountContext();
  const persisted = await planning.update(other, nextContext);
  assert.equal(persisted.edits[taskId].done, true);
  client.use.postMutation = async () => ({ response: { status: 404, ok: false } });
  assert.equal(await planning.synchronize(client, context), false);
  assert.deepEqual(client.state.taskPlanning.pending, persisted.pending);
  client.use.postMutation = async (url, body, owner, bound) => {
    assert.equal(url, "/api/v1/task-completions");
    assert.equal(owner, context.ownerId);
    assert.equal(bound, context);
    const { changes } = JSON.parse(body);
    assert.deepEqual(changes, [persisted.edits[taskId]]);
    await planning.update(other, nextContext, (board) => planning.changeCompletion(board, taskId, false, randomUUID()));
    return { response: { ok: true, json: async () => ({ completions: changes }) } };
  };
  await planning.synchronize(client, context);
  const saved = client.state.taskPlanning;
  assert.equal(saved.edits[taskId].done, false);
  assert.equal(saved.pending[taskId], saved.edits[taskId].editId);
  assert.ok(saved.edits[taskId].updatedAtMs > persisted.edits[taskId].updatedAtMs);
});

test("a task snapshot from a previous account cannot be published after ownership changes", async (t) => {
  const { stale, peer } = await fixture(t);
  const client = clientFor(stale);
  const context = client.use.captureAccountContext();
  client.use.postMutation = async () => {
    await switchOwner(peer);
    return { response: { ok: true, json: async () => ({ completions: Object.values(legacyBoard().edits) }) } };
  };
  await assert.rejects(planning.synchronize(client, context), storage.AccountOwnershipError);
  const current = clientFor(peer);
  const clean = await planning.update(current, current.use.captureAccountContext());
  assert.deepEqual(clean.edits, {});
});

test("day intervals clip at local midnight and weekly totals count only completed focus time", () => {
  const day = "2026-10-25";
  const range = history.dayRange(day);
  const end = range.start + 300000;
  const completed = { taskId, phase: "focus", status: "completed", completedAt: new Date(end).toISOString(),
    plannedDurationMs: 1_500_000, elapsedMs: 600000 };
  const rows = [completed, { ...completed, phase: "short_break" }, { ...completed, status: "cancelled" },
    { ...completed, status: "superseded" }, { ...completed, completedAt: new Date(range.start).toISOString() }];
  const blocks = history.intervals(rows, day);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0].left, 0);
  assert.equal(blocks[0].right, 300000 / (range.end - range.start));
  assert.equal(blocks[0].start, end - 600000);
  assert.equal(blocks[0].approximate, true);
  const recorded = { ...completed, startedAt: new Date(end - 300000).toISOString() };
  assert.equal(history.intervals([recorded], day)[0].approximate, false);
  const totals = history.focusSummary(rows.slice(0, 4), history.dayRange(day, 7));
  assert.equal(totals.count, 1);
  assert.equal(totals.durationMs, 600000);
  assert.deepEqual(totals.tasks.get(taskId), { count: 1, durationMs: 600000 });
});

async function taskPage(t, timerStatus = null) {
  const current = await viewFixture(t, timerStatus);
  const tasks = ["Station", "Harbor"].map((title) => current.core.taskIdentity({ title }));
  await seedMeta(current.use.database(), { snapshot: { ...snapshot("account-A", timerStatus), tasks } });
  await current.use.reloadPersistedState();
  current.view.render();
  await waitFor(() => current.document.querySelector(".task-pin"), "task planning controls");
  return current;
}

test("today survives backlog collapse and search still finds the other task", async (t) => {
  const { document, elements, state } = await taskPage(t);
  const row = () => document.querySelector(".task-name").closest("[data-task-id]");
  const id = row().dataset.taskId;
  const other = state.tasks.find((task) => task.id !== id);
  assert.equal(row().querySelector(".task-extra").hidden, true);
  row().querySelector(".task-more").click();
  row().querySelector(".task-pin").click();
  await waitFor(() => state.taskPlanning.pins[id], "pinned task");
  elements.toggleBacklog.click();
  assert.equal(document.querySelectorAll(".task-name").length, 1);
  assert.equal(row().dataset.taskId, id);
  row().querySelector(".task-estimate").click();
  assert.equal(document.activeElement, elements.estimateInput);
  elements.estimateInput.value = "2.5";
  elements.estimateForm.requestSubmit();
  assert.equal(elements.estimateError.hidden, false);
  elements.estimateInput.value = "4";
  elements.estimateForm.requestSubmit();
  await waitFor(() => row().textContent.includes("0 of 4"), "task estimate");
  elements.taskSearch.value = other.title;
  elements.taskSearch.dispatchEvent(new document.defaultView.Event("input"));
  assert.equal(row().dataset.taskId, other.id);
  row().querySelector(".task-complete").click();
  await waitFor(() => state.taskPlanning.pending[other.id], "completion saved");
  assert.equal(state.taskPlanning.edits[other.id].done, true);
});

test("paused focus reassignment asks first and ignores an answer for a replaced timer", async (t) => {
  const { document, elements, use, state } = await taskPage(t, "paused");
  const dialog = elements.assignmentDialog;
  dialog.showModal = () => { dialog.open = true; };
  const calls = [];
  use.issueSelectedTaskOperation = (id, owner, choice) => calls.push([id, choice.next]);
  const target = document.querySelector(".task-focus");
  const id = target.closest("[data-task-id]").dataset.taskId;
  for (const decision of ["next", "current", ""]) {
    target.click();
    assert.ok(dialog.open);
    dialog.open = false;
    dialog.returnValue = decision;
    dialog.onclose();
  }
  target.click();
  state.timer = { ...state.timer, id: "another" };
  dialog.returnValue = "current";
  dialog.onclose();
  assert.deepEqual(calls, [[id, true], [id, false]]);
});

test("history keeps deleted tasks readable but disables repeat and shows interruption detail", async (t) => {
  const { view, state, elements, document } = await taskPage(t);
  state.history = [{ phase: "focus", status: "cancelled", taskId: otherTask,
    endedAt: new Date().toISOString(), elapsedMs: 120000, plannedDurationMs: 1_500_000 }];
  view.renderHistory();
  const repeat = document.querySelector(".repeat-session");
  assert.ok(repeat.disabled);
  assert.equal(repeat.textContent, "Task unavailable");
  const block = document.querySelector(".session-block");
  block.click();
  assert.match(elements.sessionDetail.textContent, /Cancelled/);
  assert.match(elements.sessionDetail.textContent, /≈/);
  assert.match(elements.sessionDetail.textContent, /Deleted task/);
  assert.equal(block.getAttribute("aria-pressed"), "true");
});

test("cycle progress has one visual cue and a spoken count", async (t) => {
  const { document, elements, state, view } = await taskPage(t, "paused");
  const timer = view.displayTimer();
  const display = view.timerDisplayView(timer, "paused");
  state.readModel = { ...state.readModel, cadence: { ...state.readModel?.cadence, longBreakProgress: 3 } };
  view.renderTimerClock(timer, display);
  const progress = elements.longBreakProgress;
  assert.deepEqual([...progress.children].map((dot) => dot.classList.contains("earned")), [true, true, true, false]);
  assert.equal(progress.querySelector(".firework"), null);
  assert.match(progress.getAttribute("aria-label"), /3 of 4/);
  assert.equal(progress.hasAttribute("data-count"), false);
  assert.equal(document.getElementById("breakCountdown"), null);
});

function renderCadence({ state, view }, count) {
  state.readModel = { ...state.readModel, cadence: { ...state.readModel.cadence, longBreakProgress: count } };
  view.renderTimerClock(state.timer, view.timerDisplayView(state.timer, state.timer.status));
}

test("a completed focus lights just its own dot, with a second fan on four before rollover", async (t) => {
  const page = await taskPage(t, "paused");
  const { document, state, window, elements } = page;
  state.activeScreen = "timer";
  setVisibility(document, "visible");
  const progress = elements.longBreakProgress;
  const dots = [...progress.children];
  let previous = 0;
  for (const count of [1, 2, 3, 4, 1]) {
    const timerId = randomUUID();
    state.timer = { ...state.timer, id: timerId, phase: "focus", status: "paused" };
    renderCadence(page, previous);
    state.timer = { ...state.timer, status: "completed" };
    state.history = [finishedSession(new Date(), { timerId }), ...state.history];
    renderCadence(page, count);
    const burst = progress.querySelector(".firework");
    assert.equal(burst.parentElement, dots[count - 1]);
    assert.equal(progress.querySelectorAll(".firework").length, 1);
    assert.equal(burst.querySelectorAll("path.fan").length, count === 4 ? 24 : 0);
    assert.equal(burst.querySelectorAll("path:not(.fan)").length, 16);
    assert.deepEqual(dots.map((dot) => dot.classList.contains("earned")), dots.map((_, i) => i < count));
    renderCadence(page, count);
    assert.equal(progress.querySelector(".firework"), burst);
    burst.dispatchEvent(new window.Event("animationend"));
    renderCadence(page, count);
    assert.equal(progress.querySelector(".firework"), null);
    previous = count;
  }
});

test("restored, cancelled and background timers never replay a firework", async (t) => {
  const page = await taskPage(t, "completed");
  const { document, state, elements } = page;
  state.activeScreen = "timer";
  setVisibility(document, "visible");
  state.history = [finishedSession(new Date(), { timerId: state.timer.id })];
  renderCadence(page, 2);
  const burst = () => elements.longBreakProgress.querySelector(".firework");
  assert.equal(burst(), null);
  for (const status of ["cancelled", "completed"]) {
    state.timer = { ...state.timer, id: randomUUID(), status: "running" };
    renderCadence(page, 2);
    if (status === "completed") setVisibility(document, "hidden");
    state.timer = { ...state.timer, status };
    state.history = [finishedSession(new Date(), { timerId: state.timer.id, status })];
    renderCadence(page, 3);
    setVisibility(document, "visible");
    renderCadence(page, 3);
    assert.equal(burst(), null);
  }
});

test("picture-in-picture mirrors the existing timer control and closes with its owner", async (t) => {
  const { host, elements, state, view } = await taskPage(t, "paused");
  const popup = new JSDOM("<!doctype html>").window;
  t.after(() => popup.close());
  let closed = false;
  const original = popup.close.bind(popup);
  popup.close = () => { closed = true; original(); };
  assert.equal(elements.popOut.hidden, true);
  host.documentPictureInPicture = { requestWindow: async () => popup };
  view.renderTimer();
  assert.equal(elements.popOut.hidden, false);
  elements.popOut.click();
  await waitFor(() => popup.document?.querySelector("time")?.textContent, "floating countdown");
  let presses = 0;
  elements.timerToggle.addEventListener("click", () => presses++);
  const toggle = popup.document.querySelector("button");
  assert.equal(toggle.textContent, elements.timerToggle.textContent);
  toggle.click();
  assert.equal(presses, 1);
  state.bootstrapBlocked = true;
  view.renderTimer();
  assert.equal(closed, true);
});

function finishedSession(date, overrides = {}) {
  return { id: randomUUID(), timerId: randomUUID(), phase: "focus", status: "completed",
    completedAt: date.toISOString(), plannedDurationMs: 1_500_000, elapsedMs: 35_000, ...overrides };
}

test("History fits short sessions, switches to full day and filters by a week bar", async (t) => {
  const { state, elements, view } = await taskPage(t);
  const today = new Date();
  today.setHours(12, 15, 0, 0);
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  state.history = [finishedSession(today), finishedSession(yesterday, { elapsedMs: 300_000 }),
    finishedSession(yesterday, { status: "cancelled" })];
  view.setupScreenNavigation();
  elements.historyTab.click();
  view.renderHistory();
  assert.equal(elements.historyScreen.hidden, false);
  assert.equal(elements.tasksScreen.hidden, true);
  assert.equal(elements.timerScreen.hidden, true);
  assert.equal(elements.historyCount.textContent, "003");
  assert.match(elements.dailySummary.textContent, /35 s.*1/);
  assert.equal(elements.dayChart.querySelector("button").style.inlineSize, "100%");
  assert.notEqual(elements.dayAxis.firstChild.textContent, elements.dayAxis.lastChild.textContent);
  elements.fullDay.click();
  assert.equal(elements.dayAxis.lastChild.textContent, "24:00");
  assert.ok(parseFloat(elements.dayChart.querySelector("button").style.inlineSize) < 1);
  const days = elements.weekTrend.querySelectorAll("button");
  assert.equal(days.length, 7);
  assert.equal(days[5].querySelector("meter").value, 300_000);
  days[5].click();
  assert.equal(elements.historyDay.value, history.dayKey(yesterday));
  assert.equal(days[5].getAttribute("aria-pressed"), "true");
  assert.equal(elements.historyCount.textContent, "002");
  assert.match(elements.dailySummary.textContent, /5 min.*1/);
  elements.allSessions.click();
  assert.equal(elements.historyCount.textContent, "003");
});

test("Use next keeps the paused session and task completion unchanged", async (t) => {
  const { document, elements, state } = await taskPage(t, "paused");
  const next = document.querySelector(".task-next");
  const id = next.closest(".task-row").dataset.taskId;
  const current = state.timer.taskId;
  next.click();
  await waitFor(() => state.selectedTaskId === id, "saved next task");
  assert.equal(state.timer.taskId, current);
  assert.equal(state.timer.status, "paused");
  assert.equal(elements.assignmentDialog.open, false);
  assert.equal(state.taskPlanning.edits[id], undefined);
  assert.equal(document.querySelector(".task-next[aria-pressed=true]").closest(".task-row").dataset.taskId, id);
});

test("receipt shows logged time and progress from completed focus only", async (t) => {
  const { view, elements, state } = await taskPage(t, "completed");
  const task = state.tasks[0];
  state.taskPlanning.estimates[task.id] = 4;
  state.history = [finishedSession(new Date(), { timerId: "shared-timer", taskId: task.id }),
    finishedSession(new Date(), { taskId: task.id, phase: "short_break" }),
    finishedSession(new Date(), { taskId: task.id, status: "cancelled" })];
  view.renderTimer();
  assert.equal(elements.sessionReceipt.hidden, false);
  assert.ok(elements.sessionReceipt.textContent.includes(task.title));
  assert.match(elements.sessionReceipt.textContent, /35 s logged.*1 of 4.*Next:/);
  state.history = [];
  view.renderTimer();
  assert.equal(elements.sessionReceipt.hidden, true);
  assert.equal(elements.sessionReceipt.textContent, "");
});

test("an automatic break shows late focus credit only for the previous timer", async (t) => {
  const page = await taskPage(t, "running");
  const { view, elements, state, document } = page;
  state.activeScreen = "timer";
  setVisibility(document, "visible");
  const timerId = state.timer.id;
  view.renderTimer();
  state.timer = { ...state.timer, id: randomUUID(), phase: "short_break" };
  view.renderTimer();
  assert.equal(elements.sessionReceipt.hidden, true);
  assert.equal(elements.longBreakProgress.querySelector(".firework"), null);
  state.history = [finishedSession(new Date(), { timerId })];
  renderCadence(page, 4);
  assert.ok(elements.longBreakProgress.lastElementChild.querySelector(".firework.finale"));
  assert.match(elements.sessionReceipt.textContent, /35 s logged/);
  state.timer = { ...state.timer, id: randomUUID() };
  view.renderTimer();
  assert.equal(elements.sessionReceipt.hidden, true);
});

test("Dusk and presets stay local, while applying a saved duration uses Core settings", async (t) => {
  const { elements, host, state, use } = await taskPage(t);
  elements.dialTheme.value = "dusk";
  elements.dialTheme.onchange();
  assert.equal(elements.dial.dataset.theme, "dusk");
  elements.savePreset.click();
  elements.savePreset.click();
  assert.deepEqual(preferences.read(host), { theme: "dusk", rain: false, presets: [[25, 5, 15]] });
  assert.equal(await use.issueDurationOperation("focus", 1_800_000), true);
  assert.equal(state.durationsMs.focus, 1_800_000);
  await elements.applyPreset.onclick();
  assert.equal(state.durationsMs.focus, 1_500_000);
  assert.match(elements.presetStatus.textContent, /applied/);
  elements.removePreset.click();
  assert.deepEqual(preferences.read(host).presets, []);
  assert.ok(elements.savedPresets.hidden);
});

test("preset writes stop at an invalid value or when controls become blocked", async (t) => {
  const current = await taskPage(t);
  const changes = [];
  current.use.issueDurationOperation = async (phase) => {
    changes.push(phase);
    current.state.bootstrapBlocked = true;
    return true;
  };
  assert.equal(await preferences.applyPreset(current, [30, -1, 20]), false);
  assert.deepEqual(changes, []);
  assert.equal(await preferences.applyPreset(current, [30, 10, 20]), false);
  assert.deepEqual(changes, ["focus"]);
});

test("presets cannot change an active timer", async (t) => {
  const paused = await taskPage(t, "paused");
  assert.equal(paused.elements.savePreset.disabled, true);
  assert.equal(await preferences.applyPreset(paused, [30, 10, 20]), false);
});

test("changing accounts midway through a preset prevents subsequent writes", async (t) => {
  const current = await taskPage(t);
  const changes = [];
  current.use.issueDurationOperation = async (phase) => {
    changes.push(phase);
    current.state.localOwnerId = "other-account";
    return true;
  };
  await assert.rejects(preferences.applyPreset(current, [30, 10, 20]), storage.AccountOwnershipError);
  assert.deepEqual(changes, ["focus"]);
});

function audioRecorder(events) {
  const connect = (destination) => destination;
  return class {
    sampleRate = 16;
    createBuffer() { return { getChannelData: () => new Float32Array(96) }; }
    createGain() { return { gain: {}, connect }; }
    createBiquadFilter() { return { frequency: {}, connect }; }
    createBufferSource() {
      return { connect, start: () => events.push("start"), stop: () => events.push("stop"), disconnect() {} };
    }
  };
}

test("rain requires a gesture and running focus, and stops when hidden or disabled", async (t) => {
  const current = await taskPage(t);
  const { elements, document, host } = current;
  const events = [];
  host.AudioContext = audioRecorder(events);
  const sound = preferences.install(current);
  setVisibility(document, "visible");
  sound.playFor("focus", "running", 10_000);
  assert.deepEqual(events, []);
  elements.focusRain.click();
  assert.equal(preferences.read(host).rain, true);
  sound.playFor("focus", "running", 9_000);
  assert.deepEqual(events, ["start"]);
  setVisibility(document, "hidden");
  setVisibility(document, "visible");
  sound.playFor("focus", "paused", 8_000);
  sound.playFor("short_break", "running", 10_000);
  assert.deepEqual(events, ["start", "stop", "start", "stop"]);
  sound.playFor("focus", "running", 8_000);
  sound.playFor("focus", "running", 0);
  sound.playFor("focus", "completed", 0);
  sound.playFor("focus", "running", 5_000);
  elements.focusRain.click();
  assert.equal(preferences.read(host).rain, false);
  assert.deepEqual(events.slice(4), ["start", "stop", "start", "stop"]);
});
