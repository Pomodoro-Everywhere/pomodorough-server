"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { settle, waitFor, rowFor } = require("./test/ux-view-fixture.js");
const {
  THREE, QUESTION_ID, mergeFixture, taskTitled, titles, rowOf, question, questionOpen, shownNotice,
  pressEnter, renameByEnter, pressMerge, pressCancel, pressEscape, questionTexts, assertNothingBehind
} = require("./test/rename-merge-fixture.js");

// R55-W02: a task's identity comes from its title, so renaming a task onto
// another task's identity merges the two in Core, with their focus history
// summed, and they cannot be split again. The PWA asks first, as Desktop does
// (DSK-16), with Cancel as the default. Core decides what merges: every test
// here runs on the bundled Core, whose identity ignores invisible characters
// and canonical Unicode forms but not letter case.

test("R55-W02 a rename onto another task's title asks first and names both tasks", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  assert.equal(questionOpen(current), true, "the merge question is open");
  assert.equal(current.renames.length, 0, "nothing is sent before the answer");
  assert.deepEqual(current.intents, []);
  assert.deepEqual(questionTexts(current), {
    title: "Merge tasks?",
    message: "A task named “Alpha” already exists. Rename “Mid task” to it?",
    detail: "The two tasks become one task named “Alpha”, and it keeps the finished focus history of both. They cannot be split again.",
    merge: "Merge",
    cancel: "Cancel"
  });
  const dialog = question(current);
  assert.equal(dialog.getAttribute("aria-labelledby"), `${QUESTION_ID}Title`);
  assert.equal(dialog.getAttribute("aria-describedby"), `${QUESTION_ID}Message ${QUESTION_ID}Detail`);
  assert.equal(current.elements.taskList.contains(dialog), false, "the dialog lives outside the rendered list");
});

test("R55-W02 Cancel is the default: it has focus when the question opens", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  assert.equal(current.document.activeElement, question(current).querySelector(".confirmation-cancel"));
  assert.equal(question(current).querySelector(".confirmation-cancel").autofocus, true);
});

for (const [name, answer] of [
  ["Cancel", pressCancel],
  ["Escape", pressEscape],
  ["the dialog's cancel event", (current) => question(current).dispatchEvent(new current.window.Event("cancel", { cancelable: true }))]
]) {
  test(`R55-W02 ${name} sends nothing and opens the edit again with the typed title`, async (t) => {
    const current = await mergeFixture(t);
    await renameByEnter(current, "Mid task", "Alpha");
    answer(current);
    await settle();
    assert.equal(questionOpen(current), false, "the question is closed");
    const input = rowOf(current, "Mid task").querySelector(".task-rename-input");
    assert.ok(input, "the edit is open again on the same task");
    assert.equal(input.value, "Alpha", "the typed title is kept");
    assert.equal(current.document.activeElement, input, "focus is back in the input");
    assert.equal(input.getAttribute("aria-invalid"), null, "a declined merge is not an invalid title");
    assert.equal(shownNotice(current), null, "no notice");
    input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await settle();
    await assertNothingBehind(current);
  });
}

test("R55-W02 Merge sends one rename as before and focus lands on the merged row", async (t) => {
  const current = await mergeFixture(t);
  const midTask = taskTitled(current, "Mid task");
  const alpha = taskTitled(current, "Alpha");
  await renameByEnter(current, "Mid task", "Alpha");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.equal(current.renames[0].args[0].id, midTask.id);
  assert.equal(current.renames[0].args[1], "Alpha");
  assert.deepEqual(current.intents.map((intent) => [intent.kind, intent.taskId, intent.title]),
    [["renameTask", midTask.id, "Alpha"]], "the intent is the rename the PWA sent before the question");
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assert.equal(questionOpen(current), false);
  assert.equal(current.document.activeElement, rowFor(current.elements, alpha.id).querySelector(".task-rename"),
    "focus is on the merged task's Rename button (R55-W09)");
});

test("R55-W02 the bundled Core decides: an invisible character still merges", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha​");
  assert.equal(current.core.taskIdentity({ title: "Alpha​" }).id, taskTitled(current, "Alpha").id);
  assert.equal(questionOpen(current), true, "the titles differ, but Core gives the same identity");
  assert.match(questionTexts(current).message, /“Alpha” already exists/);
});

test("R55-W02 the bundled Core decides: a case-only change is a new task and does not ask", async (t) => {
  const current = await mergeFixture(t);
  const before = taskTitled(current, "Mid task");
  assert.notEqual(current.core.taskIdentity({ title: "MID TASK" }).id, before.id, "Core keeps letter case");
  await renameByEnter(current, "Mid task", "MID TASK");
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
  assert.equal(question(current)?.open ?? false, false, "no question");
  assert.deepEqual(titles(current), ["Alpha", "MID TASK", "Zulu"]);
});

test("R55-W02 a title with the task's own identity does not ask and sends nothing", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "​Mid task");
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, false, "Core plans nothing for the same identity");
  assert.equal(question(current)?.open ?? false, false, "no question");
  assert.deepEqual(titles(current), THREE);
});

test("R55-W02 a new title does not ask", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Brand new");
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
  assert.equal(question(current)?.open ?? false, false, "no question");
});

test("R55-W02 a refused title does not ask (R55-W10 path)", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "€".repeat(171));
  assert.equal(question(current)?.open ?? false, false, "no question");
  assert.equal(current.renames.length, 0);
  assert.equal(rowOf(current, "Mid task").querySelector(".task-rename-input").getAttribute("aria-invalid"), "true");
});

test("R55-W02 a background render while the question is open keeps it and the typed title", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  const dialog = question(current);
  for (let render = 0; render < 3; render += 1) current.view.render();
  await settle();
  assert.equal(question(current), dialog, "the same dialog");
  assert.equal(dialog.open, true, "still open");
  assert.equal(current.document.activeElement, dialog.querySelector(".confirmation-cancel"), "focus stays on Cancel");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(current.renames[0].args[1], "Alpha", "the pending title survived the renders");
  assert.equal(await current.renames[0].result, true);
});

test("R55-W02 a workspace whose owner changed while the question was open renames nothing", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  current.use.workspaceOwnerId = () => "another-owner";
  pressMerge(current);
  await settle();
  assert.equal(current.renames.length, 0);
  assert.equal(rowOf(current, "Mid task").querySelector(".task-rename-input"), null, "no edit is reopened");
});

// The question can stay open for a long time. A rename of a task that is gone
// would fail in Core and be reported as an error, so Merge sends nothing.
test("R55-W02 Merge on a task that another device deleted meanwhile sends nothing", async (t) => {
  const current = await mergeFixture(t);
  const midTask = taskTitled(current, "Mid task");
  await renameByEnter(current, "Mid task", "Alpha");
  assert.equal(await current.use.deleteTask(midTask), true);
  current.view.render();
  pressMerge(current);
  await settle();
  assert.equal(current.renames.length, 0, "no rename was sent");
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assert.equal(questionOpen(current), false);
});

// The list no longer shows a task whose delete waits for Undo, so "a task
// named ... already exists" would not be true for the person. The rename
// flushes that delete first, as adding the title again would.
test("R55-W02 a task whose delete waits for Undo is not asked about", async (t) => {
  const current = await mergeFixture(t);
  rowOf(current, "Alpha").querySelector(".task-delete").click();
  await settle();
  await renameByEnter(current, "Mid task", "Alpha");
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
  assert.equal(question(current)?.open ?? false, false, "no question");
});

// Chromium fires "close" a task after close(). A person who presses Enter in
// the reopened edit before that task runs asks again, and the late event must
// not answer the new question.
test("R55-W02 the late close event of a cancelled question does not answer the next one", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  pressCancel(current);
  await Promise.resolve();
  const input = rowOf(current, "Mid task").querySelector(".task-rename-input");
  assert.equal(current.document.activeElement, input, "the edit is back before the close event");
  pressEnter(current, input);
  await waitFor(() => current.identities.length === 2, "the second question to Core");
  await current.identities[1].result;
  await settle();
  assert.equal(questionOpen(current), true, "the second question stays open");
  assert.equal(current.renames.length, 0);
});
