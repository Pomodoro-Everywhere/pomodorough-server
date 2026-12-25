"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { settle, waitFor } = require("./test/ux-view-fixture.js");
const {
  mergeFixture, taskTitled, titles, rowOf, shownNotice, beginRename, pressEnter, renameByEnter, pressMerge
} = require("./test/rename-merge-fixture.js");

// R55-W06: a blank rename draft shows "Enter a printable task name.". Before
// the fix a later rename that landed left that notice on screen, and only an
// added task cleared it. A rename that lands now answers it; a rename that is
// refused or fails does not, and no other notice is touched.

const BLANK = "Enter a printable task name.";
const TOO_LONG = "Task name is too long.";
const REMOVED = (title) => `Task “${title}” was deleted or renamed elsewhere, for example on another device, so the new name was not saved.`;

// The Sentry client seam the page reports through.
function failureReports(t) {
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push({ error, operation }) };
  t.after(() => { globalThis.PomodoroughSentryClient = previous; });
  return reports;
}

// Enter on a blank draft ends the edit at once and shows the notice.
async function renameBlank(current, title) {
  pressEnter(current, beginRename(current, title, "   "));
  await settle();
  assert.equal(shownNotice(current), BLANK);
  assert.equal(current.document.querySelector(".task-rename-input"), null, "the blank edit ended");
}

// Enter on `draft`, then waits until the rename intent was sent.
async function sendRename(current, title, draft) {
  const sent = current.renames.length;
  pressEnter(current, beginRename(current, title, draft));
  await waitFor(() => current.renames.length === sent + 1, "the rename intent");
  return current.renames[sent].result;
}

async function landRename(current, title, draft) {
  assert.equal(await sendRename(current, title, draft), true);
  await settle();
  assert.equal(titles(current).includes(draft), true, "the rename landed");
}

// The notice is the page's assertive alert. Hidden, it announces nothing and
// its old sentence is out of the accessibility tree.
function assertNoticeCleared(current) {
  const { notice } = current.elements;
  assert.equal(shownNotice(current), null);
  assert.equal(notice.hidden, true, "the alert region is hidden");
  assert.equal(notice.closest("[hidden]"), notice);
}

test("R55-W06 a rename that lands after a blank rename of the same task clears the notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  await landRename(current, "Mid task", "Mid renamed");
  assertNoticeCleared(current);
});

// The notice answers the attempt, not a task: a saved title of any task
// shows that a printable name is entered.
test("R55-W06 a rename of another task that lands clears the notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  await landRename(current, "Zulu", "Zulu renamed");
  assertNoticeCleared(current);
});

test("R55-W06 the notice stays while the rename waits and clears when it lands", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  current.state.actionLocked = true;
  const landed = sendRename(current, "Zulu", "Zulu renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await settle();
  assert.equal(shownNotice(current), BLANK, "nothing was saved yet");
  current.state.actionLocked = false;
  assert.equal(await landed, true);
  await settle();
  assertNoticeCleared(current);
});

// A refusal that shows no notice of its own (an account ownership failure is
// reported only) saved nothing, so the blank-title notice still holds.
test("R55-W06 a refused rename keeps the notice", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const persist = current.use.persistWorkspaceIntent;
  current.use.persistWorkspaceIntent = (intent, ...rest) => {
    if (intent.kind !== "renameTask") return persist(intent, ...rest);
    const error = new Error("probe: another account owns the workspace");
    error.name = "AccountOwnershipError";
    return Promise.reject(error);
  };
  await renameBlank(current, "Mid task");
  assert.equal(await sendRename(current, "Zulu", "Zulu renamed"), false);
  await settle();
  assert.equal(titles(current).includes("Zulu"), true, "the rename did not land");
  assert.equal(shownNotice(current), BLANK);
  assert.deepEqual(reports.map((report) => report.operation), ["actions.task.save-failed"]);
});

// The removed-task notice names another task, which the rename does not bring
// back.
test("R55-W06 a rename that lands keeps the removed-task notice of another task", async (t) => {
  const current = await mergeFixture(t);
  failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  assert.equal(await current.use.deleteTask(taskTitled(current, "Mid task")), true);
  current.view.render();
  pressEnter(current, input);
  await waitFor(() => current.renames.length === 1, "the refused rename");
  await Promise.allSettled([current.renames[0].result]);
  await settle();
  assert.equal(shownNotice(current), REMOVED("Mid task"));
  await landRename(current, "Zulu", "Zulu renamed");
  assert.equal(shownNotice(current), REMOVED("Mid task"));
});

// A blank rename made while another rename waits is a later attempt: the
// rename that was committed before it does not answer it, even when an
// earlier blank notice was on screen when that rename was committed.
test("R55-W06 a rename committed before the blank rename leaves its notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Alpha");
  current.state.actionLocked = true;
  sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await renameBlank(current, "Zulu");
  current.state.actionLocked = false;
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.equal(shownNotice(current), BLANK, "the later blank attempt is not answered");
  await landRename(current, "Zulu", "Zulu renamed");
  assertNoticeCleared(current);
});

// A title Core refused belongs to an edit that is open again; another
// rename that lands meanwhile leaves the edit and its notice.
test("R55-W06 a rename that lands keeps the refused-title notice of another open edit", async (t) => {
  const current = await mergeFixture(t);
  current.state.actionLocked = true;
  sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  const asked = current.identities.length;
  pressEnter(current, beginRename(current, "Zulu", "€".repeat(171)));
  await waitFor(() => current.identities.length > asked, "the identity question to Core");
  await Promise.allSettled([current.identities[asked].result]);
  await settle();
  assert.equal(shownNotice(current), TOO_LONG);
  current.state.actionLocked = false;
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.equal(shownNotice(current), TOO_LONG);
  assert.equal(rowOf(current, "Zulu").querySelector(".task-rename-input")?.value, "€".repeat(171), "the edit stays open");
});

// An added task via typed start clears the blank-rename notice too.
test("R55-W06 an added task still clears the blank-rename notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  current.elements.typedStartInput.value = "+ Fresh task";
  current.elements.typedStartForm.requestSubmit();
  await waitFor(() => titles(current).includes("Fresh task"), "the added task");
  await settle();
  assertNoticeCleared(current);
});

// An unchanged title sends nothing and shows nothing, so it is no new
// attempt: a rename that was waiting still answers the blank notice
// (R55-W06 L1, verifier probe P6).
test("R55-W06 an unchanged-title Enter while a rename waits leaves that rename's answer", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Alpha");
  current.state.actionLocked = true;
  const landed = sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  pressEnter(current, beginRename(current, "Zulu", "Zulu"));
  await settle();
  assert.equal(current.renames.length, 1, "the unchanged title sent nothing");
  assert.equal(shownNotice(current), BLANK);
  current.state.actionLocked = false;
  assert.equal(await landed, true);
  await settle();
  assertNoticeCleared(current);
});

// Only an added task answers the blank notice. An add that waits for its
// turn or is refused has saved nothing (R55-W06 L2).
test("R55-W06 the blank notice stays while an add waits", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  current.state.actionLocked = true;
  current.elements.typedStartInput.value = "+ Fresh task";
  current.elements.typedStartForm.requestSubmit();
  await settle();
  assert.equal(shownNotice(current), BLANK, "nothing was added yet");
  current.state.actionLocked = false;
  current.elements.typedStartForm.requestSubmit();
  await waitFor(() => titles(current).includes("Fresh task"), "the added task");
  await settle();
  assertNoticeCleared(current);
});

test("R55-W06 a refused add keeps the blank notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Mid task");
  current.state.logoutRecoveryRequired = true;
  current.elements.typedStartInput.value = "+ Fresh task";
  current.elements.typedStartForm.requestSubmit();
  await settle();
  assert.equal(titles(current).includes("Fresh task"), false, "the add was refused");
  assert.equal(shownNotice(current), BLANK);
});

// R55-W06 L3: the verifier's other order probes (P2, P5, P7, P9, P10).
test("R55-W06 a rename that lands after two blank renames clears the notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Alpha");
  await renameBlank(current, "Zulu");
  await landRename(current, "Mid task", "Mid renamed");
  assertNoticeCleared(current);
});

test("R55-W06 a merge rename that lands clears the notice", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Zulu");
  await renameByEnter(current, "Mid task", "Alpha");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the merge rename");
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
  assertNoticeCleared(current);
});

// The cleared region announces the next notice again.
test("R55-W06 a notice after the cleared blank notice is shown again", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Alpha");
  await landRename(current, "Mid task", "Mid renamed");
  assertNoticeCleared(current);
  await renameBlank(current, "Zulu");
  assert.equal(current.elements.notice.hidden, false, "the alert region is shown again");
});

// A dismissed blank notice is still answered by its rename, but a new blank
// notice shown while that rename waits is a later attempt.
test("R55-W06 a new blank notice after a dismissed one stays when the waiting rename lands", async (t) => {
  const current = await mergeFixture(t);
  await renameBlank(current, "Alpha");
  current.view.dismissNotice();
  current.state.actionLocked = true;
  const landed = sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  await renameBlank(current, "Zulu");
  current.state.actionLocked = false;
  assert.equal(await landed, true);
  await settle();
  assert.equal(shownNotice(current), BLANK);
});

test("R55-W06 a rename refused after its wait keeps the notice, and a later saved rename clears it", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const persist = current.use.persistWorkspaceIntent;
  let refuse = true;
  current.use.persistWorkspaceIntent = (intent, ...rest) => {
    if (!refuse || intent.kind !== "renameTask") return persist(intent, ...rest);
    const error = new Error("probe: another account owns the workspace");
    error.name = "AccountOwnershipError";
    return Promise.reject(error);
  };
  await renameBlank(current, "Alpha");
  current.state.actionLocked = true;
  const refused = sendRename(current, "Mid task", "Mid renamed");
  await waitFor(() => current.renames.length === 1, "the waiting rename");
  current.state.actionLocked = false;
  assert.equal(await refused, false);
  await settle();
  assert.equal(shownNotice(current), BLANK, "the refused rename saved nothing");
  assert.equal(reports.length, 1);
  refuse = false;
  await landRename(current, "Zulu", "Zulu renamed");
  assertNoticeCleared(current);
});
