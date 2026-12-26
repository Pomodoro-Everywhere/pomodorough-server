"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./test/account-ownership-fixture.js");
const { viewFixture, settle, waitFor, spy, rowFor, answerMergeQuestions } = require("./test/ux-view-fixture.js");

// R55-W03 and R55-W09: the failure paths of a rename that the editor sends.
// A rename first asks Core for the identity of the new title. A failure there
// that is not a title refusal stops the rename before it is sent; a failure
// of the rename intent itself rejects after it was sent. Either way the
// failure is reported once, the task keeps its name, and the rename leaves
// nothing behind that could move focus later.

const THREE = ["Alpha", "Mid task", "Zulu"];
const SAVE_FAILED = "Task change could not be saved. Try again.";

async function renameFixture(t) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  current.core = core;
  for (const title of THREE) assert.equal(await current.use.addTask(title), true);
  current.renames = spy(current.use, "renameTask", []);
  return current;
}

// Keeps the value each report carries, so a test can check that the failure
// itself reached error reporting, even when it is not an Error.
function failureReports(t) {
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push({ error, operation }) };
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
const warnings = (current) => current.calls.filter((call) => call[0] === "warn" && call[1] === "Pomodorough task rename failed:");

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

async function failedRename(current, reports, draft, commit = pressEnter) {
  commit(current, beginRename(current, "Mid task", draft));
  await waitFor(() => reports.length > 0, "the failure report");
  await settle(20);
}

function assertReportedOnce(current, reports, rejections, failure) {
  assert.equal(reports.length, 1, "the failure is reported once");
  assert.equal(reports[0].operation, "actions.task.save-failed");
  assert.equal(reports[0].error, failure, "the failure itself is reported");
  assert.deepEqual(rejections, [], "no rejection escapes the editor");
  assert.equal(warnings(current).length, 1);
  assert.equal(warnings(current)[0][2], failure, "the console gets the same failure");
  assert.equal(current.elements.notice.hidden, false);
  assert.equal(current.elements.noticeText.textContent, SAVE_FAILED);
  assert.deepEqual(titles(current), THREE, "the task keeps its name");
}

// ---- Identity failures that are not title refusals ----

// Each value is not an Error with a refusal message, so none of them is a
// title refusal. A null or undefined rejection has no message at all.
const IDENTITY_FAILURES = [
  { name: "rejects with null", failure: null, identity: async () => { throw null; } },
  { name: "rejects with undefined", failure: undefined, identity: async () => { throw undefined; } },
  { name: "rejects with a plain string", failure: "offline", identity: async () => { throw "offline"; } },
  { name: "throws before it returns a promise", failure: new Error("test: identity threw"), sync: true },
];

for (const { name, failure, identity, sync } of IDENTITY_FAILURES) {
  test(`R55-W03 an identity lookup that ${name} is reported once and sends no rename`, async (t) => {
    const current = await renameFixture(t);
    const { reports, rejections } = failureReports(t);
    current.use.sharedTaskIdentity = sync ? () => { throw failure; } : identity;
    await failedRename(current, reports, "Mid task two");
    assertReportedOnce(current, reports, rejections, failure);
    assert.deepEqual(current.renames, [], "no rename is sent without its identity");
  });
}

test("R55-W03 an identity lookup that resolves without an identity is reported and sends no rename", async (t) => {
  const current = await renameFixture(t);
  const { reports, rejections } = failureReports(t);
  current.use.sharedTaskIdentity = async () => null;
  await failedRename(current, reports, "Mid task two", clickSave);
  assert.equal(reports.length, 1);
  assert.ok(reports[0].error instanceof TypeError, "reading the identity of nothing fails");
  assert.equal(warnings(current)[0][2], reports[0].error);
  assert.deepEqual(rejections, []);
  assert.deepEqual(current.renames, []);
  assert.equal(current.elements.noticeText.textContent, SAVE_FAILED);
  assert.deepEqual(titles(current), THREE);
});

// ---- The failure notice belongs to the task notices ----

// R55-W18: the rename failure notice belongs to the task and the rename it
// describes. Adding another task leaves it; the saved rename of that task
// clears it.
test("R55-W03 a rename failure notice stays after an add and clears when that rename saves", async (t) => {
  const current = await renameFixture(t);
  current.use.clearNotice = current.view.clearNotice;
  const { reports, rejections } = failureReports(t);
  const failure = new Error("Shared core is unavailable.");
  const lookup = current.use.sharedTaskIdentity;
  current.use.sharedTaskIdentity = async () => { throw failure; };
  await failedRename(current, reports, "Mid task two");
  assertReportedOnce(current, reports, rejections, failure);
  current.use.sharedTaskIdentity = lookup;
  current.elements.typedStartInput.value = "+ Bravo";
  current.elements.typedStartForm.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  await waitFor(() => titles(current).includes("Bravo") && current.elements.typedStartInput.value === "", "the added task");
  await settle();
  assert.equal(current.elements.noticeText.textContent, SAVE_FAILED, "an add of another task keeps the notice");
  assert.equal(current.elements.notice.hidden, false);
  assert.equal(current.elements.typedStartInput.value, "");
  pressEnter(current, beginRename(current, "Mid task", "Mid task two"));
  await waitFor(() => current.renames.length === 1, "the retried rename");
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.equal(current.elements.notice.hidden, true, "the saved rename of that task clears the notice");
});

// The lookalike that must keep working: after a failed identity lookup the
// editor is usable again, and the next rename lands with focus on its row.
test("R55-W03 a rename after a failed identity lookup is sent and focus follows the task", async (t) => {
  const current = await renameFixture(t);
  const { reports, rejections } = failureReports(t);
  const lookup = current.use.sharedTaskIdentity;
  current.use.sharedTaskIdentity = async () => { throw new Error("Shared core is unavailable."); };
  await failedRename(current, reports, "Mid task two");
  assert.deepEqual(current.renames, []);
  current.use.sharedTaskIdentity = lookup;
  pressEnter(current, beginRename(current, "Mid task", "Mid task two"));
  await waitFor(() => current.renames.length === 1, "the second rename");
  assert.equal(await current.renames[0].result, true);
  assert.deepEqual(titles(current), ["Alpha", "Mid task two", "Zulu"]);
  assert.equal(focused(current), "task-rename: Rename Mid task two");
  assert.equal(reports.length, 1, "the second rename reports nothing");
  assert.deepEqual(rejections, []);
});

// ---- A rename intent that throws leaves nothing behind ----

// R55-W09: the entry that moves focus to the renamed row is removed when the
// rename settles. A rename intent that throws before it returns a promise
// settles too. Afterwards deleting the task moves focus to the next task,
// not to Alpha, the row the rename would have merged into. The person
// answers R55-W02's merge question with Merge, so the rename is sent.
for (const [commitName, commit] of [["Enter", pressEnter], ["Save", clickSave]]) {
  test(`R55-W09 a rename intent that throws at once after ${commitName} is reported and leaves nothing behind`, async (t) => {
    const current = await renameFixture(t);
    const { reports, rejections } = failureReports(t);
    const asked = answerMergeQuestions(current);
    const failure = new Error("test: rename threw");
    current.use.renameTask = () => { throw failure; };
    await failedRename(current, reports, "Alpha", commit);
    assertReportedOnce(current, reports, rejections, failure);
    assert.equal(asked.length, 1, "the merge question was asked once");
    current.view.render();
    assert.equal(focused(current), "task-rename: Rename Mid task");
    const remove = control(current, "Mid task", "delete");
    remove.focus();
    remove.click();
    await settle();
    const shownRows = [...current.document.querySelectorAll(".task-row .task-name")].map((row) => row.textContent);
    assert.deepEqual(shownRows, ["Alpha", "Zulu"], "the deleted row is gone");
    assert.equal(focused(current), "task-delete: Delete Zulu", "focus moves to the next task, not to the rename's target");
  });
}
