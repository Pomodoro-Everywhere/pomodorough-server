"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./test/account-ownership-fixture.js");
const { viewFixture, settle, waitFor, spy, rowFor } = require("./test/ux-view-fixture.js");

// R55-W10: a rename to a title that Core refuses (empty after normalization,
// or longer than 512 UTF-8 bytes) is the person's input error. The view names
// the cause, reports nothing, sends no rename, and opens the editor again with
// the typed title so it can be corrected. The refusals come from the bundled
// Core, so a change of Core's wording breaks these tests.

const THREE = ["Alpha", "Mid task", "Zulu"];
const EMPTY_NOTICE = "Enter a printable task name.";
const TOO_LONG_NOTICE = "Task name is too long.";
const EMPTY_REFUSAL = "invalid shared-core input: task title is empty after normalization";
const TOO_LONG_REFUSAL = "invalid shared-core input: task title exceeds 512 UTF-8 bytes";
const SAVE_FAILED_NOTICE = "Task change could not be saved. Try again.";

// Each title passes JavaScript trim() and the input's 512 code-unit limit, so
// only Core can refuse it.
const REFUSED_TITLES = [
  { name: "a zero-width space", title: "​", refusal: EMPTY_REFUSAL, notice: EMPTY_NOTICE },
  { name: "only characters that normalization removes", title: "​⁠­‍", refusal: EMPTY_REFUSAL, notice: EMPTY_NOTICE },
  { name: "513 bytes of three-byte characters", title: "€".repeat(171), refusal: TOO_LONG_REFUSAL, notice: TOO_LONG_NOTICE },
  { name: "513 bytes of four-byte characters and one letter", title: "\u{1F600}".repeat(128) + "a", refusal: TOO_LONG_REFUSAL, notice: TOO_LONG_NOTICE },
];

async function refusalFixture(t) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  current.core = core;
  current.host.setTimeout = (callback) => { setImmediate(callback); return 0; };
  t.after(() => { current.state.actionLocked = false; });
  for (const title of THREE) assert.equal(await current.use.addTask(title), true);
  current.renames = spy(current.use, "renameTask", []);
  current.deletes = spy(current.use, "deleteTask", []);
  current.reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => current.reports.push([error.message, operation]) };
  t.after(() => { globalThis.PomodoroughSentryClient = previous; });
  current.rejections = [];
  const onRejection = (error) => current.rejections.push(error);
  process.on("unhandledRejection", onRejection);
  t.after(() => process.off("unhandledRejection", onRejection));
  return current;
}

const taskTitled = (current, title) => current.state.tasks.find((task) => task.title === title);
const titles = (current) => current.state.tasks.map((task) => task.title);
const rowOf = (current, title) => rowFor(current.elements, taskTitled(current, title).id);
const editorOf = (current, title) => rowOf(current, title).querySelector(".task-rename-input");
const shownNotice = (current) => (current.elements.notice.hidden ? null : current.elements.noticeText.textContent);

function beginRename(current, title, draft) {
  const button = rowOf(current, title).querySelector(".task-rename");
  button.focus();
  button.click();
  const input = editorOf(current, title);
  input.value = draft;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
  return input;
}

function retype(current, input, draft) {
  input.value = draft;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
}

function press(current, input, key) {
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

function clickSave(current, input) {
  const save = input.closest(".task-row").querySelector(".task-rename-save");
  save.focus();
  save.click();
}

// The view's answer to a refused title, as a person and a screen reader meet it.
function assertRefusalShown(current, { title, notice, from = "Mid task" }) {
  const input = editorOf(current, from);
  assert.ok(input, "the editor is open again");
  assert.equal(input.value, title, "the typed title is kept");
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.equal(current.document.activeElement, input, "focus is in the input");
  assert.equal(input.selectionStart, title.length, "the caret is at the end of the title");
  assert.equal(shownNotice(current), notice);
  assert.equal(current.elements.notice.getAttribute("role"), "alert");
  assert.equal(current.elements.notice.getAttribute("aria-live"), "assertive");
  assert.deepEqual(current.reports, [], "a refused title is not reported");
  assert.deepEqual(current.renames, [], "no rename is sent, so none is in flight");
  assert.deepEqual(current.rejections, []);
  assert.deepEqual(titles(current), THREE);
}

for (const { name, title, refusal, notice } of REFUSED_TITLES) {
  for (const [commitName, commit] of [["Enter", (current, input) => press(current, input, "Enter")], ["Save", clickSave]]) {
    test(`R55-W10 ${name} is refused by Core with its cause after ${commitName}, and the editor stays open`, async (t) => {
      const current = await refusalFixture(t);
      assert.throws(() => current.core.taskIdentity({ title }), { message: refusal });
      commit(current, beginRename(current, "Mid task", title));
      await settle(20);
      assertRefusalShown(current, { title, notice });
      current.view.render();
      assertRefusalShown(current, { title, notice });
    });
  }
}

test("R55-W10 a corrected title after a refusal renames the task", async (t) => {
  const current = await refusalFixture(t);
  press(current, beginRename(current, "Mid task", "€".repeat(171)), "Enter");
  await settle(20);
  const input = editorOf(current, "Mid task");
  // 512 bytes with three-byte characters is the most Core accepts.
  const corrected = "€".repeat(170) + "aa";
  retype(current, input, corrected);
  press(current, input, "Enter");
  await waitFor(() => current.renames.length === 1, "the rename intent");
  assert.equal(await current.renames[0].result, true);
  await settle(10);
  assert.deepEqual(titles(current), ["Alpha", "Zulu", corrected]);
  assert.equal(shownNotice(current), null, "the notice of the refused title is gone");
  assert.equal(current.elements.taskList.querySelector(".task-rename-input"), null);
  assert.equal(current.document.activeElement, rowOf(current, corrected).querySelector(".task-rename"));
  assert.deepEqual(current.reports, []);
});

test("R55-W10 a second refusal names its own cause", async (t) => {
  const current = await refusalFixture(t);
  press(current, beginRename(current, "Mid task", "​"), "Enter");
  await settle(20);
  assertRefusalShown(current, { title: "​", notice: EMPTY_NOTICE });
  const tooLong = "é".repeat(256) + "a";
  retype(current, editorOf(current, "Mid task"), tooLong);
  press(current, editorOf(current, "Mid task"), "Enter");
  await settle(20);
  assertRefusalShown(current, { title: tooLong, notice: TOO_LONG_NOTICE });
});

test("R55-W10 Escape after a refusal ends the edit without a rename", async (t) => {
  const current = await refusalFixture(t);
  press(current, beginRename(current, "Mid task", "​"), "Enter");
  await settle(20);
  press(current, editorOf(current, "Mid task"), "Escape");
  await settle(10);
  assert.equal(current.elements.taskList.querySelector(".task-rename-input"), null);
  assert.equal(current.document.activeElement, rowOf(current, "Mid task").querySelector(".task-rename"));
  assert.equal(shownNotice(current), null, "ending the edit answers the notice");
  assert.deepEqual(current.renames, []);
  assert.deepEqual(current.reports, []);
  assert.deepEqual(titles(current), THREE);
});

// The refused rename sends nothing, so it must not end the undo window of
// another task's delete either.
test("R55-W10 a refused title leaves another task's undo window open", async (t) => {
  const current = await refusalFixture(t);
  const zulu = rowOf(current, "Zulu").querySelector(".task-delete");
  zulu.focus();
  zulu.click();
  await settle(5);
  assert.equal(current.elements.undoToast.hidden, false);
  press(current, beginRename(current, "Mid task", "​"), "Enter");
  await settle(20);
  assert.equal(current.elements.undoToast.hidden, false, "Undo is still offered");
  assert.deepEqual(current.deletes, [], "the delete is not sent");
  assert.equal(editorOf(current, "Mid task").value, "​");
});

// Core answers after a macrotask here. Focus that the person moved out of the
// row meanwhile stays where it is; the editor still opens with the title.
test("R55-W10 a refusal does not take back focus that left the row", async (t) => {
  const current = await refusalFixture(t);
  let answer;
  current.use.sharedTaskIdentity = (title) => new Promise((resolve) => { answer = () => resolve(); })
    .then(() => current.core.taskIdentity({ title }));
  press(current, beginRename(current, "Mid task", "​"), "Enter");
  await waitFor(() => typeof answer === "function", "the identity request");
  current.elements.typedStartInput.focus();
  answer();
  await settle(20);
  assert.equal(current.document.activeElement, current.elements.typedStartInput);
  assert.equal(editorOf(current, "Mid task").value, "​");
  assert.equal(shownNotice(current), EMPTY_NOTICE);
  assert.deepEqual(current.reports, []);
  assert.deepEqual(current.renames, []);
});

// An edit opened on another task while Core answered is the person's current
// edit; the refused one does not replace it.
test("R55-W10 a refusal does not replace an edit opened meanwhile", async (t) => {
  const current = await refusalFixture(t);
  let answer;
  current.use.sharedTaskIdentity = (title) => new Promise((resolve) => { answer = () => resolve(); })
    .then(() => current.core.taskIdentity({ title }));
  press(current, beginRename(current, "Mid task", "​"), "Enter");
  await waitFor(() => typeof answer === "function", "the identity request");
  beginRename(current, "Alpha", "Alpha draft");
  answer();
  await settle(20);
  assert.equal(editorOf(current, "Mid task"), null);
  assert.equal(editorOf(current, "Alpha").value, "Alpha draft");
  assert.equal(current.document.activeElement, editorOf(current, "Alpha"));
  assert.equal(shownNotice(current), EMPTY_NOTICE);
  assert.deepEqual(current.reports, []);
});

// A refusal that this view does not know, as a newer Core could add, fails
// closed and visible: the generic notice and a report, as before R55-W10.
const UNKNOWN_FAILURES = [
  "invalid shared-core input: task title contains a reserved word",
  "invalid shared-core input: task title exceeds 512 UTF-8 bytes.",
  "Shared core is unavailable.",
];

for (const message of UNKNOWN_FAILURES) {
  test(`R55-W10 an identity failure that is not one of the two refusals is still reported: ${message}`, async (t) => {
    const current = await refusalFixture(t);
    const failure = new Error(message);
    current.use.sharedTaskIdentity = async () => { throw failure; };
    press(current, beginRename(current, "Mid task", "Mid task two"), "Enter");
    await waitFor(() => current.reports.length > 0, "the failure report");
    await settle(10);
    assert.deepEqual(current.reports, [[message, "actions.task.save-failed"]]);
    assert.equal(shownNotice(current), SAVE_FAILED_NOTICE);
    assert.equal(current.elements.taskList.querySelector(".task-rename-input"), null, "the editor is closed as before");
    assert.equal(current.document.activeElement, rowOf(current, "Mid task").querySelector(".task-rename"));
    assert.deepEqual(current.renames, []);
    assert.deepEqual(current.rejections, []);
  });
}

// ---- R55-WREN: the paths the first refusal tests left open (R55-W10 L1) ----

// Holds Core's answer for the next rename until `answer` runs.
function holdCoreAnswer(current) {
  const held = { answer: null };
  current.use.sharedTaskIdentity = (title) => new Promise((resolve) => { held.answer = () => resolve(); })
    .then(() => current.core.taskIdentity({ title }));
  return held;
}

// The person presses Delete while Core answers. The commit holds the task
// from Enter until it settles (R55-W11), so Delete does nothing, and the
// refusal opens the edit again with the typed title.
test("R55-W10 Delete while Core answers deletes nothing, and the refusal opens the edit again", async (t) => {
  const current = await refusalFixture(t);
  const core = holdCoreAnswer(current);
  const midTask = taskTitled(current, "Mid task");
  press(current, beginRename(current, "Mid task", "\u200B"), "Enter");
  await waitFor(() => typeof core.answer === "function", "the identity request");
  const remove = rowOf(current, "Mid task").querySelector(".task-delete");
  assert.equal(remove.getAttribute("aria-disabled"), "true", "Delete is announced unavailable");
  remove.click();
  await settle(5);
  assert.ok(rowFor(current.elements, midTask.id), "the row stays");
  assert.equal(current.elements.undoToast.hidden, true, "no delete waits for Undo");
  core.answer();
  await settle(20);
  assert.equal(shownNotice(current), EMPTY_NOTICE, "the refusal is named");
  assert.equal(editorOf(current, "Mid task").value, "\u200B", "the edit is back with the typed title");
  assert.equal(editorOf(current, "Mid task").getAttribute("aria-invalid"), "true");
  assert.deepEqual(current.renames, []);
  assert.deepEqual(current.deletes, []);
  assert.deepEqual(current.reports, []);
});

// Only a refused title is marked invalid, so a new edit starts unmarked, also
// right after an edit that was refused.
test("R55-W10 a new editor is not marked invalid, also after a refused edit ended", async (t) => {
  const current = await refusalFixture(t);
  const fresh = beginRename(current, "Mid task", "Mid task");
  assert.equal(fresh.hasAttribute("aria-invalid"), false, "a fresh editor is valid");
  press(current, fresh, "Enter");
  await settle(10);
  press(current, beginRename(current, "Mid task", "\u200B"), "Enter");
  await settle(20);
  assert.equal(editorOf(current, "Mid task").getAttribute("aria-invalid"), "true");
  press(current, editorOf(current, "Mid task"), "Escape");
  await settle(10);
  const again = beginRename(current, "Zulu", "Zulu");
  assert.equal(again.hasAttribute("aria-invalid"), false, "the next edit is valid again");
});

// Each cause has its own catalog key; the English fallback sentences hide a
// swapped key, so the pseudo-locale shows which key the view used.
const AR_XB = JSON.parse(require("node:fs").readFileSync(require("node:path").join(__dirname, "locales", "ar-XB.json"), "utf8"));
const AR_XB_REFUSALS = [
  { name: "an empty title", title: "\u200B", key: "notice.taskPrintable" },
  { name: "a title that is too long", title: "€".repeat(171), key: "notice.taskTooLong" }
];

for (const { name, title, key } of AR_XB_REFUSALS) {
  test(`R55-W10 ar-XB: ${name} is named with ${key}`, async (t) => {
    const current = await refusalFixture(t);
    const { createI18n } = require("./i18n.js");
    const i18n = createI18n({ catalogs: { "ar-XB": AR_XB }, locale: "ar-XB", document: current.document });
    i18n.applyDocument();
    current.use.setI18nForTest(i18n);
    current.view.render();
    press(current, beginRename(current, "Mid task", title), "Enter");
    await settle(20);
    assert.equal(shownNotice(current), AR_XB[key]);
    assert.equal(editorOf(current, "Mid task").value, title);
    assert.equal(editorOf(current, "Mid task").getAttribute("aria-invalid"), "true");
    assert.deepEqual(current.renames, []);
  });
}

// Saving moves focus to the row's Rename button. A render or a removed node
// can drop it to the body while Core answers; focus is then nowhere the
// person chose, so it goes to the reopened input.
test("R55-W10 focus that fell to the body while Core answers goes to the reopened input", async (t) => {
  const current = await refusalFixture(t);
  const core = holdCoreAnswer(current);
  press(current, beginRename(current, "Mid task", "\u200B"), "Enter");
  await waitFor(() => typeof core.answer === "function", "the identity request");
  current.document.activeElement.blur();
  assert.equal(current.document.activeElement, current.document.body);
  core.answer();
  await settle(20);
  assertRefusalShown(current, { title: "\u200B", notice: EMPTY_NOTICE });
});
