"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./test/account-ownership-fixture.js");
const { viewFixture, settle, waitFor, spy, rowFor, answerMergeQuestions } = require("./test/ux-view-fixture.js");

// R55-W09: a rename gives the task a new identity, and the view moves focus
// from the old row to the new one. That move belongs to one rename: it lasts
// from the moment the rename is sent until it settles. Before the fix the
// view kept one hint that the first render consumed, so a render from another
// source used it up, and a rename that never rendered left it for a later
// render, which then moved focus to a different task by itself.

const THREE = ["Alpha", "Mid task", "Zulu"];

async function focusFixture(t, titles = THREE) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  current.core = core;
  // The wait for the action lock polls through the host timer. A macrotask
  // per poll lets a test drive the wait without real time.
  current.host.setTimeout = (callback) => { setImmediate(callback); return 0; };
  // A test that fails while it holds the lock must not leave the poll running.
  t.after(() => { current.state.actionLocked = false; });
  for (const title of titles) assert.equal(await current.use.addTask(title), true);
  current.renames = spy(current.use, "renameTask", []);
  // These tests are about focus after a rename is sent, so a rename that
  // merges two tasks is confirmed (R55-W02 asks first).
  current.mergeQuestions = answerMergeQuestions(current);
  return current;
}

function failureReports(t) {
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push([error.message, operation]) };
  t.after(() => { globalThis.PomodoroughSentryClient = previous; });
  const rejections = [];
  const onRejection = (error) => rejections.push(error);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  return { reports, rejections };
}

const taskTitled = (current, title) => current.state.tasks.find((task) => task.title === title);
const titles = (current) => current.state.tasks.map((task) => task.title);
const control = (current, title, name) => rowFor(current.elements, taskTitled(current, title).id).querySelector(`.task-${name}`);
const shownRows = (current) => [...current.elements.taskList.querySelectorAll(".task-row .task-name")]
  .map((name) => name.textContent).join(" > ");

function focused(current) {
  const active = current.document.activeElement;
  if (!active || active === current.document.body) return "BODY";
  return active.id ? `#${active.id}` : `${active.className}: ${active.getAttribute("aria-label")}`;
}

// jsdom does not move focus to a clicked button as a browser does, so the
// tests focus a button before they click it.
function beginRename(current, title, draft) {
  const button = control(current, title, "rename");
  button.focus();
  button.click();
  const input = rowFor(current.elements, taskTitled(current, title).id).querySelector(".task-rename-input");
  input.value = draft;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
  return input;
}

function pressEnter(current, input) {
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

function clickSave(current, input) {
  const save = input.closest(".task-row").querySelector(".task-rename-save");
  save.focus();
  save.click();
}

// Resolves with the result of the rename that `commit` sends.
async function sentRename(current, commit) {
  const sent = current.renames.length;
  commit();
  await waitFor(() => current.renames.length === sent + 1, "the rename intent");
  return current.renames[sent].result;
}

// A render that another source asks for: the end of a synchronization cycle,
// a storage event from another tab, a session change.
const renderFromAnotherSource = (current) => current.view.render();

// ---- The move survives renders that come before the rename's own render ----

test("R55-W09 a render while the rename waits for the action lock keeps focus for the renamed task", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Mid task two");
  current.state.actionLocked = true;
  const result = sentRename(current, () => pressEnter(current, input));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await settle();
  assert.deepEqual(titles(current), THREE, "the rename waits for the lock");
  for (let render = 0; render < 3; render += 1) {
    renderFromAnotherSource(current);
    assert.equal(focused(current), "task-rename: Rename Mid task", "focus stays on the task while its rename waits");
  }
  current.state.actionLocked = false;
  assert.equal(await result, true);
  assert.equal(focused(current), "task-rename: Rename Mid task two");
  assert.equal(current.document.activeElement, control(current, "Mid task two", "rename"));
});

test("R55-W09 a render while a merge rename waits keeps focus on the task until the rename lands", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Alpha");
  current.state.actionLocked = true;
  const result = sentRename(current, () => pressEnter(current, input));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  for (let render = 0; render < 3; render += 1) {
    renderFromAnotherSource(current);
    assert.equal(focused(current), "task-rename: Rename Mid task", "the row of the task is still there, so focus stays on it");
  }
  current.state.actionLocked = false;
  assert.equal(await result, true);
  assert.equal(shownRows(current), "Alpha > Zulu");
  assert.equal(focused(current), "task-rename: Rename Alpha");
});

// Round 0 is the control: a render in the task of Enter never lost the hint.
for (const round of [0, 1, 2, 3, 5, 8]) {
  test(`R55-W09 a render ${round} macrotasks after Enter keeps focus for the renamed task`, async (t) => {
    const current = await focusFixture(t);
    const input = beginRename(current, "Mid task", "Mid task two");
    pressEnter(current, input);
    await settle(round);
    assert.deepEqual(titles(current), THREE, "the render comes before the rename is saved");
    renderFromAnotherSource(current);
    assert.equal(focused(current), "task-rename: Rename Mid task");
    await waitFor(() => current.renames.length === 1, "the rename intent");
    assert.equal(await current.renames[0].result, true);
    assert.equal(focused(current), "task-rename: Rename Mid task two");
  });
}

test("R55-W09 a render in every macrotask until the rename lands keeps focus for the renamed task", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Zulu", "Aardvark");
  pressEnter(current, input);
  let renders = 0;
  while (titles(current).includes("Zulu")) {
    renderFromAnotherSource(current);
    renders += 1;
    await settle(1);
  }
  assert.ok(renders > 3, `several renders ran before the rename landed (${renders})`);
  assert.equal(await current.renames[0].result, true);
  assert.equal(shownRows(current), "Aardvark > Alpha > Mid task");
  assert.equal(focused(current), "task-rename: Rename Aardvark");
});

// ---- A rename that settled moves focus no more ----

// Every rename below ends without its own render, or with focus elsewhere.
// Afterwards the person puts focus on a control of another task, and renders
// from other sources follow. Focus must stay where the person put it.
function assertFocusStays(current, title, name, label) {
  const expected = `task-${name}: ${label} ${title}`;
  for (let render = 0; render < 3; render += 1) {
    control(current, title, name).focus();
    renderFromAnotherSource(current);
    assert.equal(focused(current), expected, `render ${render + 1} leaves focus on the control the person chose`);
    assert.equal(current.document.activeElement, control(current, title, name));
  }
}

// Deleting a task moves focus to the same control of the next task. A rename
// of that task that settled has no say in it.
async function assertDeleteMovesFocusToNextTask(current, title, next) {
  const button = control(current, title, "delete");
  button.focus();
  button.click();
  await settle();
  assert.ok(!shownRows(current).split(" > ").includes(title), "the row is gone");
  assert.equal(focused(current), `task-delete: Delete ${next}`, "focus moves to the next task, not to the rename's target");
}

test("R55-W09 (a) a merge rename that resolves false without a render leaves nothing behind", async (t) => {
  const current = await focusFixture(t);
  let settled = false;
  current.use.renameTask = async () => { settled = true; return false; };
  pressEnter(current, beginRename(current, "Mid task", "Alpha"));
  await waitFor(() => settled, "the refused rename");
  await settle();
  assert.equal(focused(current), "task-rename: Rename Mid task");
  renderFromAnotherSource(current);
  assert.equal(focused(current), "task-rename: Rename Mid task", "the next render keeps focus on the task that was not renamed");
  assertFocusStays(current, "Zulu", "rename", "Rename");
  assertFocusStays(current, "Zulu", "delete", "Delete");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
});

test("R55-W09 (b) a rename refused because controls are blocked leaves nothing behind", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Alpha");
  const controlsBlocked = current.use.controlsBlocked;
  current.use.controlsBlocked = () => true;
  assert.equal(await sentRename(current, () => pressEnter(current, input)), false);
  await settle();
  current.use.controlsBlocked = controlsBlocked;
  renderFromAnotherSource(current);
  assert.deepEqual(titles(current), THREE);
  assertFocusStays(current, "Zulu", "rename", "Rename");
  assertFocusStays(current, "Mid task", "delete", "Delete");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
});

test("R55-W09 (c) a rename to the same identity leaves nothing behind", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "​Mid task");
  assert.equal(await sentRename(current, () => pressEnter(current, input)), false, "Core plans nothing for the same identity");
  await settle();
  assert.equal(focused(current), "task-rename: Rename Mid task");
  assertFocusStays(current, "Zulu", "delete", "Delete");
  assertFocusStays(current, "Alpha", "rename", "Rename");
});

test("R55-W09 (d) a merge rename that fails to persist leaves nothing behind", async (t) => {
  const current = await focusFixture(t);
  const { reports, rejections } = failureReports(t);
  const persistWorkspaceIntent = current.use.persistWorkspaceIntent;
  current.use.persistWorkspaceIntent = async () => { throw new Error("test: storage failed"); };
  const input = beginRename(current, "Mid task", "Alpha");
  assert.equal(await sentRename(current, () => pressEnter(current, input)), false);
  await settle();
  current.use.persistWorkspaceIntent = persistWorkspaceIntent;
  assert.deepEqual(reports, [["test: storage failed", "actions.task.save-failed"]]);
  assert.deepEqual(rejections, []);
  assert.equal(focused(current), "task-rename: Rename Mid task");
  renderFromAnotherSource(current);
  assert.equal(focused(current), "task-rename: Rename Mid task", "the next render keeps focus on the task that was not renamed");
  assertFocusStays(current, "Zulu", "delete", "Delete");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
});

test("R55-W09 a rename intent that rejects is reported once and leaves nothing behind", async (t) => {
  const current = await focusFixture(t);
  const { reports, rejections } = failureReports(t);
  current.use.renameTask = async () => { throw new Error("test: rename rejected"); };
  pressEnter(current, beginRename(current, "Mid task", "Alpha"));
  await waitFor(() => reports.length > 0, "the failure report");
  await settle();
  assert.deepEqual(reports, [["test: rename rejected", "actions.task.save-failed"]]);
  assert.deepEqual(rejections, []);
  assert.equal(current.elements.noticeText.textContent, "Task change could not be saved. Try again.");
  renderFromAnotherSource(current);
  assert.equal(focused(current), "task-rename: Rename Mid task");
  assertFocusStays(current, "Zulu", "delete", "Delete");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
});

test("R55-W09 a rename that succeeded has no say when a task takes the old title again", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Aaa");
  assert.equal(await sentRename(current, () => pressEnter(current, input)), true);
  assert.equal(await current.use.addTask("Mid task"), true);
  await settle();
  assert.equal(shownRows(current), "Aaa > Alpha > Mid task > Zulu");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
});

test("R55-W09 (e) a rename that lands while focus is outside the task list never moves focus later", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Mid task two");
  const result = sentRename(current, () => pressEnter(current, input));
  current.elements.taskInput.focus();
  assert.equal(await result, true);
  await settle();
  assert.equal(shownRows(current), "Alpha > Mid task two > Zulu");
  assert.equal(focused(current), "#taskInput", "focus stays where the person put it");
  renderFromAnotherSource(current);
  assert.equal(focused(current), "#taskInput");
  assertFocusStays(current, "Zulu", "delete", "Delete");
  assertFocusStays(current, "Alpha", "rename", "Rename");
});

// ---- While a rename is in flight, only the renamed task's row is followed ----

test("R55-W09 a rename that lands while focus is on another task leaves focus on that task", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Mid task two");
  current.state.actionLocked = true;
  const result = sentRename(current, () => pressEnter(current, input));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  control(current, "Zulu", "delete").focus();
  renderFromAnotherSource(current);
  assert.equal(focused(current), "task-delete: Delete Zulu");
  current.state.actionLocked = false;
  assert.equal(await result, true);
  assert.equal(shownRows(current), "Alpha > Mid task two > Zulu");
  assert.equal(focused(current), "task-delete: Delete Zulu", "the rename of another task does not take focus");
  assert.equal(current.document.activeElement, control(current, "Zulu", "delete"));
});

test("R55-W09 focus on the Delete button of the task being renamed follows the task to its new row", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Zulu", "Aardvark");
  current.state.actionLocked = true;
  const result = sentRename(current, () => pressEnter(current, input));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  control(current, "Zulu", "delete").focus();
  renderFromAnotherSource(current);
  current.state.actionLocked = false;
  assert.equal(await result, true);
  assert.equal(shownRows(current), "Aardvark > Alpha > Mid task");
  assert.equal(focused(current), "task-delete: Delete Aardvark", "the same control of the same task");
});

test("R55-W09 a rename in flight has no say when another task is deleted", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Zulu", "Alpha");
  current.state.actionLocked = true;
  const result = sentRename(current, () => pressEnter(current, input));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await assertDeleteMovesFocusToNextTask(current, "Mid task", "Zulu");
  current.state.actionLocked = false;
  assert.equal(await result, true);
  assert.equal(shownRows(current), "Alpha");
  assert.equal(focused(current), "task-delete: Delete Alpha", "focus follows the renamed task to the row it merged into");
});

test("R55-W09 two renames in flight each move focus only for their own task", async (t) => {
  const current = await focusFixture(t);
  current.state.actionLocked = true;
  const first = sentRename(current, () => pressEnter(current, beginRename(current, "Alpha", "Yankee")));
  await waitFor(() => current.renames.length === 1, "the first waiting rename");
  const second = sentRename(current, () => pressEnter(current, beginRename(current, "Zulu", "Bravo")));
  await waitFor(() => current.renames.length === 2, "the second waiting rename");
  assert.equal(focused(current), "task-rename: Rename Zulu", "focus is on the task of the second rename");
  renderFromAnotherSource(current);
  current.state.actionLocked = false;
  assert.deepEqual([await first, await second], [true, true]);
  assert.equal(shownRows(current), "Bravo > Mid task > Yankee");
  assert.equal(focused(current), "task-rename: Rename Bravo", "not the target of the first rename");
  assertFocusStays(current, "Mid task", "delete", "Delete");
});

// A task whose rename waits takes no second rename (R55-W11): its Rename
// button stays focusable, is announced as unavailable and opens no edit, so
// focus follows the one rename that renames the task.
test("R55-W09 a task whose rename is in flight takes no second rename, and focus follows the one rename", async (t) => {
  const current = await focusFixture(t);
  current.state.actionLocked = true;
  const first = sentRename(current, () => pressEnter(current, beginRename(current, "Mid task", "Mid task two")));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  const rename = control(current, "Mid task", "rename");
  assert.equal(rename.getAttribute("aria-disabled"), "true");
  rename.focus();
  rename.click();
  assert.equal(current.elements.taskList.querySelector(".task-rename-input"), null, "no second edit opens");
  assert.equal(focused(current), "task-rename: Rename Mid task");
  current.state.actionLocked = false;
  assert.equal(await first, true);
  await settle();
  assert.equal(current.renames.length, 1);
  assert.equal(shownRows(current), "Alpha > Mid task two > Zulu");
  assert.equal(focused(current), "task-rename: Rename Mid task two");
  assertFocusStays(current, "Zulu", "delete", "Delete");
});

test("R55-W09 blocked controls while a rename waits leave the waiting rename its focus", async (t) => {
  const current = await focusFixture(t);
  current.state.actionLocked = true;
  const first = sentRename(current, () => pressEnter(current, beginRename(current, "Mid task", "Mid task two")));
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  const controlsBlocked = current.use.controlsBlocked;
  current.use.controlsBlocked = () => true;
  renderFromAnotherSource(current);
  current.use.controlsBlocked = controlsBlocked;
  // Blocked controls are disabled and lose focus; the person puts it back.
  renderFromAnotherSource(current);
  control(current, "Mid task", "rename").focus();
  current.state.actionLocked = false;
  assert.equal(await first, true);
  assert.equal(shownRows(current), "Alpha > Mid task two > Zulu");
  assert.equal(focused(current), "task-rename: Rename Mid task two");
});

// ---- Renames that must keep working ----

test("R55-W09 a second rename right after the first follows each task in turn", async (t) => {
  const current = await focusFixture(t);
  for (const [from, to] of [["Mid task", "Mid task two"], ["Mid task two", "Mid task three"]]) {
    const input = beginRename(current, from, to);
    assert.equal(await sentRename(current, () => pressEnter(current, input)), true);
    assert.equal(focused(current), `task-rename: Rename ${to}`);
  }
  assert.equal(shownRows(current), "Alpha > Mid task three > Zulu");
});

const E_ACUTE_NFD = "Café";
const E_ACUTE_NFC = "Café";
const FORTY = Array.from({ length: 40 }, (_, index) => `Task ${String(index).padStart(2, "0")}`);

// The focus cases of the R55-W03 verifier (Escape and Cancel follow below).
// `result` is the rename intent's result; null means that the view sends no
// intent. The two titles that Core refuses keep the editor open (R55-W10) and
// are covered in ux-rename-title-refusal.test.js.
const FOCUS_CASES = [
  { name: "plain, Enter", from: "Mid task", to: "Mid task two", result: true, rows: "Alpha > Mid task two > Zulu", focus: "Mid task two" },
  { name: "plain, Save", from: "Mid task", to: "Mid task two", commit: clickSave, result: true, rows: "Alpha > Mid task two > Zulu", focus: "Mid task two" },
  { name: "first to last", from: "Alpha", to: "Zz last", result: true, rows: "Mid task > Zulu > Zz last", focus: "Zz last" },
  { name: "last to first", from: "Zulu", to: "Aardvark", result: true, rows: "Aardvark > Alpha > Mid task", focus: "Aardvark" },
  { name: "middle to first", from: "Mid task", to: "Aaa", result: true, rows: "Aaa > Alpha > Zulu", focus: "Aaa" },
  { name: "middle to last", from: "Mid task", to: "Zzz", result: true, rows: "Alpha > Zulu > Zzz", focus: "Zzz" },
  { name: "merge onto the previous row", from: "Mid task", to: "Alpha", result: true, rows: "Alpha > Zulu", focus: "Alpha" },
  { name: "merge onto the next row", from: "Mid task", to: "Zulu", result: true, rows: "Alpha > Zulu", focus: "Zulu" },
  { name: "merge the first onto the last", from: "Alpha", to: "Zulu", result: true, rows: "Mid task > Zulu", focus: "Zulu" },
  { name: "merge by Save", from: "Mid task", to: "Alpha", commit: clickSave, result: true, rows: "Alpha > Zulu", focus: "Alpha" },
  { name: "same title", from: "Mid task", to: "Mid task", result: null, rows: "Alpha > Mid task > Zulu", focus: "Mid task" },
  { name: "letter case only", from: "Mid task", to: "mid task", result: true, rows: "Alpha > mid task > Zulu", focus: "mid task" },
  { name: "trailing space", from: "Mid task", to: "Mid task ", result: true, rows: "Alpha > Mid task  > Zulu", focus: "Mid task " },
  { name: "leading space", from: "Mid task", to: " Mid task", result: true, rows: " Mid task > Alpha > Zulu", focus: " Mid task" },
  { name: "leading zero-width space, same identity", from: "Mid task", to: "​Mid task", result: false, rows: "Alpha > Mid task > Zulu", focus: "Mid task" },
  // Adding a task stores the composed form, so the draft is the decomposed one.
  { name: "equivalent decomposed form, same identity", titles: ["Alpha", E_ACUTE_NFC, "Zulu"], from: E_ACUTE_NFC, to: E_ACUTE_NFD, result: false, rows: `Alpha > ${E_ACUTE_NFC} > Zulu`, focus: E_ACUTE_NFC },
  { name: "blank", from: "Mid task", to: "   ", result: null, rows: "Alpha > Mid task > Zulu", focus: "Mid task", notice: "Enter a printable task name." },
  { name: "single task", titles: ["Solo"], from: "Solo", to: "Solo two", result: true, rows: "Solo two", focus: "Solo two" },
  { name: "last row keeps its place", from: "Zulu", to: "Zulu two", result: true, rows: "Alpha > Mid task > Zulu two", focus: "Zulu two" },
  { name: "the 4th of 40 rows moves to the end", titles: FORTY, from: "Task 03", to: "Zz moved to the end", result: true, rows: [...FORTY.filter((title) => title !== "Task 03"), "Zz moved to the end"].join(" > "), focus: "Zz moved to the end" },
  { name: "another row's delete waits for Undo", pendingDelete: "Zulu", from: "Mid task", to: "Mid task two", result: true, rows: "Alpha > Mid task two", focus: "Mid task two" },
  { name: "merge onto a row whose delete waits for Undo", pendingDelete: "Alpha", from: "Mid task", to: "Alpha", result: true, rows: "Alpha > Zulu", focus: "Alpha" },
];

async function commitFocusCase(current, { from, to, commit = pressEnter, result }) {
  const input = beginRename(current, from, to);
  if (result !== null) return sentRename(current, () => commit(current, input));
  commit(current, input);
  await settle(40);
  assert.deepEqual(current.renames, [], "no rename intent is sent");
  return null;
}

for (const focusCase of FOCUS_CASES) {
  test(`R55-W09 focus after a rename: ${focusCase.name}`, async (t) => {
    const current = await focusFixture(t, focusCase.titles || THREE);
    const { rejections } = failureReports(t);
    if (focusCase.pendingDelete) control(current, focusCase.pendingDelete, "delete").click();
    assert.equal(await commitFocusCase(current, focusCase), focusCase.result);
    await settle(10);
    assert.equal(shownRows(current), focusCase.rows);
    assert.equal(focused(current), `task-rename: Rename ${focusCase.focus}`);
    const notice = current.elements.notice.hidden ? null : current.elements.noticeText.textContent;
    assert.equal(notice, focusCase.notice || null);
    assert.deepEqual(rejections, []);
    renderFromAnotherSource(current);
    assert.equal(focused(current), `task-rename: Rename ${focusCase.focus}`, "a later render keeps the focus");
  });
}

test("R55-W09 Escape and Cancel return focus to the task's own Rename button", async (t) => {
  const current = await focusFixture(t);
  const input = beginRename(current, "Mid task", "Other");
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(focused(current), "task-rename: Rename Mid task");
  const cancel = beginRename(current, "Mid task", "Other").closest(".task-row").querySelector(".task-rename-cancel");
  cancel.focus();
  cancel.click();
  await settle();
  assert.equal(focused(current), "task-rename: Rename Mid task");
  assert.equal(shownRows(current), "Alpha > Mid task > Zulu");
  assert.deepEqual(current.renames, []);
  renderFromAnotherSource(current);
  assert.equal(focused(current), "task-rename: Rename Mid task");
});

// ---- Only Core's whole refusal message counts as a title refusal ----

const NOT_A_TITLE_REFUSAL = [
  "test: database said task title is empty after normalization of the index",
  "test: invalid shared-core input: task title is empty after normalization",
  "invalid shared-core input: task title exceeds 512 UTF-8 bytes; and more",
  "invalid shared-core input: task title exceeds many UTF-8 bytes",
  "task title is empty after normalization",
];

for (const message of NOT_A_TITLE_REFUSAL) {
  test(`R55-W09 an identity failure that only resembles a title refusal is reported: ${message}`, async (t) => {
    const current = await focusFixture(t);
    const { reports, rejections } = failureReports(t);
    const failure = new Error(message);
    current.use.sharedTaskIdentity = async () => { throw failure; };
    pressEnter(current, beginRename(current, "Mid task", "Mid task two"));
    await waitFor(() => reports.length > 0, "the failure report");
    await settle(20);
    assert.deepEqual(reports, [[message, "actions.task.save-failed"]]);
    assert.deepEqual(rejections, []);
    assert.deepEqual(current.renames, [], "the rename is not sent");
    assert.ok(current.calls.some((call) => call[0] === "warn" && call[1] === "Pomodorough task rename failed:" && call[2] === failure));
    assert.equal(current.elements.noticeText.textContent, "Task change could not be saved. Try again.");
    assert.deepEqual(titles(current), THREE);
    assert.equal(focused(current), "task-rename: Rename Mid task");
  });
}
