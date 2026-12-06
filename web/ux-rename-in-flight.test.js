"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { settle, waitFor, spy } = require("./test/ux-view-fixture.js");
const {
  mergeFixture, titles, rowOf, questionOpen, shownNotice, focused, beginRename, pressEnter, renameByEnter,
  pressMerge, pressCancel
} = require("./test/rename-merge-fixture.js");

// R55-W11: a rename waits for the action lock before it is sent. Before the
// fix the task's Rename and Delete buttons stayed live meanwhile, so the
// person could open a second edit of the task, send a second rename, or
// delete it, and the waiting rename overtook or undid what they did next:
// focus on the Rename of a task they did not end up in (1), an edit closed
// with its draft lost and focus on Delete (2), and a delete of a task whose
// merge still landed, with focus on the merge target's Delete (3). From
// Enter or Save until the rename settles, the task and the task it merges
// into are now held: their Rename and Delete stay focusable, are announced as
// unavailable (aria-disabled), and do nothing.

async function inFlightFixture(t) {
  const current = await mergeFixture(t);
  current.deletes = spy(current.use, "deleteTask", []);
  const rejections = [];
  const onRejection = (error) => rejections.push(error);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  current.rejections = rejections;
  return current;
}

// Commits `draft` over `title` while the action lock is held, answers Merge
// if the rename merges two tasks, and returns once the rename waits for the
// lock. `result` is the rename intent's result.
async function waitingRename(current, title, draft) {
  current.state.actionLocked = true;
  const sent = current.renames.length;
  pressEnter(current, beginRename(current, title, draft));
  await waitFor(() => questionOpen(current) || current.renames.length > sent, "the merge question or the rename");
  if (questionOpen(current)) pressMerge(current);
  await waitFor(() => current.renames.length === sent + 1, "the waiting rename");
  await settle();
  assert.deepEqual(titles(current).includes(title), true, "the rename waits for the lock");
  return { result: current.renames[sent].result };
}

const taskButtons = (current, title) => ["rename", "delete"].map((name) => rowOf(current, title).querySelector(`.task-${name}`));

// A held button keeps focus (it is not disabled) and says it is unavailable.
function assertHeld(current, title, held = true) {
  for (const button of taskButtons(current, title)) {
    const label = button.getAttribute("aria-label");
    assert.equal(button.disabled, false, `${label} stays focusable`);
    assert.equal(button.getAttribute("aria-disabled"), held ? "true" : null, `${label} ${held ? "is" : "is not"} announced unavailable`);
  }
}

// jsdom does not move focus to a clicked button as a browser does.
function press(current, title, name) {
  const button = rowOf(current, title).querySelector(`.task-${name}`);
  button.focus();
  button.click();
}

const openEditor = (current) => current.elements.taskList.querySelector(".task-rename-input");

async function release(current, result, expected = true) {
  current.state.actionLocked = false;
  assert.equal(await result, expected);
  await settle();
}

test("R55-W11 a task whose merge rename waits opens no second edit, and focus ends on the merged task", async (t) => {
  const current = await inFlightFixture(t);
  const { result } = await waitingRename(current, "Mid task", "Alpha");
  assertHeld(current, "Mid task");
  assertHeld(current, "Alpha");
  assertHeld(current, "Zulu", false);
  press(current, "Mid task", "rename");
  await settle();
  assert.equal(openEditor(current), null, "no second edit opens");
  assert.equal(focused(current), "task-rename: Rename Mid task");
  await release(current, result);
  assert.equal(current.renames.length, 1, "no second rename is sent");
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assert.equal(focused(current), "task-rename: Rename Alpha", "the task the person ended up in");
  // R55-W12 note C: no second rename finds the task gone.
  assert.equal(shownNotice(current), null);
  assertHeld(current, "Alpha", false);
  assert.deepEqual(current.rejections, []);
});

test("R55-W11 Rename on a task whose rename waits loses no draft, and the renamed task opens for the next edit", async (t) => {
  const current = await inFlightFixture(t);
  const { result } = await waitingRename(current, "Mid task", "Mid task two");
  assertHeld(current, "Mid task");
  press(current, "Mid task", "rename");
  current.view.render();
  assert.equal(openEditor(current), null, "no edit opens that the rename would close");
  assert.equal(focused(current), "task-rename: Rename Mid task", "a render keeps focus on the held button");
  await release(current, result);
  assert.deepEqual(titles(current), ["Alpha", "Mid task two", "Zulu"]);
  assert.equal(focused(current), "task-rename: Rename Mid task two", "not a Delete button");
  assertHeld(current, "Mid task two", false);
  const input = beginRename(current, "Mid task two", "Mid task three");
  current.view.render();
  assert.equal(openEditor(current), input, "the next edit opens and keeps its row");
  assert.equal(input.value, "Mid task three");
  assert.equal(current.document.activeElement, input);
});

test("R55-W11 Delete on a task or its merge target while the merge waits deletes nothing", async (t) => {
  const current = await inFlightFixture(t);
  const { result } = await waitingRename(current, "Mid task", "Alpha");
  for (const title of ["Mid task", "Alpha"]) {
    press(current, title, "delete");
    await settle();
    assert.ok(rowOf(current, title), `${title} keeps its row`);
    assert.equal(current.elements.undoToast.hidden, true, `no delete of ${title} waits for Undo`);
  }
  assert.equal(focused(current), "task-delete: Delete Alpha");
  await release(current, result);
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assert.deepEqual(current.deletes, [], "nothing was deleted");
  assert.equal(focused(current), "task-delete: Delete Alpha", "focus stays where the person put it");
  assertHeld(current, "Alpha", false);
  press(current, "Alpha", "delete");
  await settle();
  assert.equal(current.elements.undoToast.hidden, false, "Delete works once the rename landed");
  assert.equal(current.elements.taskList.textContent.includes("Alpha"), false);
});

// The fixture's actions show their notices through a recording stand-in.
const actionNotices = (current) => current.calls.filter((call) => call[0] === "notice").map((call) => call[1]);

test("R55-W11 a rename that fails opens the task's controls again", async (t) => {
  const current = await inFlightFixture(t);
  const warn = current.host.console.warn;
  current.host.console.warn = () => {};
  t.after(() => { current.host.console.warn = warn; });
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error) => reports.push(error.message) };
  t.after(() => { globalThis.PomodoroughSentryClient = previous; });
  const persist = current.use.persistWorkspaceIntent;
  current.use.persistWorkspaceIntent = (intent, ...rest) => (intent.kind === "renameTask"
    ? Promise.reject(new Error("test: storage is full")) : persist(intent, ...rest));
  const { result } = await waitingRename(current, "Mid task", "Mid task two");
  assertHeld(current, "Mid task");
  await release(current, result, false);
  assert.deepEqual(actionNotices(current), ["Task change could not be saved. Try again."]);
  assert.deepEqual(reports, ["test: storage is full"]);
  assertHeld(current, "Mid task", false);
  assert.equal(focused(current), "task-rename: Rename Mid task");
  press(current, "Mid task", "rename");
  assert.ok(openEditor(current), "the task can be renamed again");
});

// The commit holds the task from Enter, also while it asks; Cancel ends the
// commit and opens the edit again, and Escape leaves nothing held.
test("R55-W11 Cancel on the merge question leaves neither task held", async (t) => {
  const current = await inFlightFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  assert.equal(questionOpen(current), true);
  assertHeld(current, "Alpha");
  pressCancel(current);
  await settle();
  const input = openEditor(current);
  assert.equal(input?.value, "Alpha", "the edit is back with the typed title");
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await settle();
  assertHeld(current, "Mid task", false);
  assertHeld(current, "Alpha", false);
  assert.deepEqual(current.renames, []);
});

// ---- R55-W11 verifier Lows T1 and T4 ----

// T1: the task a waiting rename merges into is held as well, so Rename on it
// opens no edit that the landing merge would leave on a merged row.
test("R55-W11 Rename on the merge target while the merge waits opens no edit", async (t) => {
  const current = await inFlightFixture(t);
  const { result } = await waitingRename(current, "Mid task", "Alpha");
  assertHeld(current, "Alpha");
  press(current, "Alpha", "rename");
  current.view.render();
  assertHeld(current, "Alpha");
  assert.equal(openEditor(current), null, "no edit opens on the merge target");
  assert.equal(focused(current), "task-rename: Rename Alpha", "focus stays on the held button");
  await release(current, result);
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assert.equal(openEditor(current), null, "no edit is left on the merged row");
  assert.equal(focused(current), "task-rename: Rename Alpha");
  assertHeld(current, "Alpha", false);
  assert.equal(current.renames.length, 1, "only the merge was sent");
  assert.deepEqual(current.rejections, []);
});

// A commit that ends without a rename opens the edit again while the commit
// still holds the task. The edited row still offers Save and Cancel, live.
const REOPENED_EDITS = {
  "Cancel on the merge question": { draft: "Alpha", answer: (current) => pressCancel(current) },
  "a title Core refuses": { draft: "\u200B", answer: () => {} }
};

function assertEditActions(current, title) {
  const buttons = [...rowOf(current, title).querySelectorAll("button")];
  assert.deepEqual(buttons.map((button) => button.className), ["task-rename-save", "task-rename-cancel"]);
  for (const button of buttons) {
    assert.equal(button.disabled, false, `${button.className} is enabled`);
    assert.equal(button.getAttribute("aria-disabled"), null, `${button.className} is not announced unavailable`);
  }
}

// T4: the reopened edit can be finished from its own Save button.
for (const [name, reopen] of Object.entries(REOPENED_EDITS)) {
  test(`R55-W11 the edit that ${name} opens again keeps Save and Cancel`, async (t) => {
    const current = await inFlightFixture(t);
    await renameByEnter(current, "Mid task", reopen.draft);
    reopen.answer(current);
    await waitFor(() => openEditor(current), "the reopened edit");
    await settle();
    assert.equal(openEditor(current).value, reopen.draft, "the edit is back with the typed title");
    assertEditActions(current, "Mid task");
    const input = openEditor(current);
    input.value = "Mid task two";
    input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
    rowOf(current, "Mid task").querySelector(".task-rename-save").click();
    await waitFor(() => current.renames.length === 1, "the rename from Save");
    assert.equal(await current.renames[0].result, true);
    await settle();
    assert.deepEqual(titles(current), ["Alpha", "Mid task two", "Zulu"]);
    assert.deepEqual(current.rejections, []);
  });
}
