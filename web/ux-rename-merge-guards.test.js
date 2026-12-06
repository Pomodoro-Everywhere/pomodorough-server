"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { deferred, dump, loadCore } = require("./test/account-ownership-fixture.js");
const { settle, waitFor, spy, rowFor } = require("./test/ux-view-fixture.js");
const {
  THREE, QUESTION_ID, mergeFixture, taskTitled, titles, rowOf, question, questionOpen,
  beginRename, pressEnter, renameByEnter, pressMerge, pressCancel
} = require("./test/rename-merge-fixture.js");
const { createI18n } = require("./i18n.js");

// R55-W02 hardening: the paths the merge question's first tests left open.
// Each test here runs on the bundled Core and answers through the dialog's
// own controls, as the person would.

const readCatalog = (locale) => JSON.parse(fs.readFileSync(path.join(__dirname, "locales", `${locale}.json`), "utf8"));
const CATALOGS = { en: readCatalog("en"), "ar-XB": readCatalog("ar-XB") };

const editorOf = (current, title) => rowOf(current, title).querySelector(".task-rename-input");

function deleteRow(current, title) {
  rowOf(current, title).querySelector(".task-delete").click();
  return settle();
}

// --- The undo window of another task's delete (verifier V1) ---

// The rename flushes a pending delete only once the person chose Merge.
// Cancel sends nothing, so it must leave the other task's Undo in place, in
// either reading direction.
for (const locale of ["en", "ar-XB"]) {
  test(`R55-W02 ${locale}: Cancel on the merge question keeps another task's delete undoable`, async (t) => {
    const current = await mergeFixture(t);
    useLocale(current, locale);
    const deletes = spy(current.use, "deleteTask", []);
    const zulu = taskTitled(current, "Zulu");
    await deleteRow(current, "Zulu");
    await renameByEnter(current, "Mid task", "Alpha");
    assert.equal(questionOpen(current), true);
    assert.equal(current.elements.undoToast.hidden, false, "Undo is offered while the question is open");
    pressCancel(current);
    await settle();
    assert.equal(deletes.length, 0, "Cancel deletes nothing");
    assert.equal(current.elements.undoToast.hidden, false, "Undo is still offered after Cancel");
    assert.equal(editorOf(current, "Mid task").value, "Alpha", "the edit is open again");
    current.elements.undoToastUndo.click();
    await settle();
    assert.ok(rowFor(current.elements, zulu.id), "Undo brings the deleted task back");
    assert.equal(deletes.length, 0);
    assert.equal(current.renames.length, 0);
    assert.deepEqual(titles(current), THREE);
  });
}

test("R55-W02 Merge sends the other task's pending delete first, then the rename", async (t) => {
  const current = await mergeFixture(t);
  const order = [];
  spy(current.use, "deleteTask", order);
  spy(current.use, "renameTask", order);
  const zulu = taskTitled(current, "Zulu");
  const midTask = taskTitled(current, "Mid task");
  await deleteRow(current, "Zulu");
  await renameByEnter(current, "Mid task", "Alpha");
  assert.deepEqual(order, [], "nothing is sent before the answer");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
  await settle();
  assert.deepEqual(order.map(({ name, args }) => [name, args[0].id]),
    [["deleteTask", zulu.id], ["renameTask", midTask.id]]);
  assert.equal(await order[0].result, true, "the delete was saved");
  assert.equal(current.elements.undoToast.hidden, true, "the undo window is over");
  assert.deepEqual(titles(current), ["Alpha"]);
});

// --- A close without an answer (verifier V8) ---

test("R55-W02 a question closed from outside without an answer is Cancel, never Merge", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  question(current).close();
  await settle();
  assert.equal(questionOpen(current), false);
  assert.equal(current.renames.length, 0, "no rename was sent");
  assert.deepEqual(current.intents, [], "no intent was written");
  assert.equal(editorOf(current, "Mid task").value, "Alpha", "the commit ended as Cancel: the edit is open again");
  assert.deepEqual(titles(current), THREE);
});

// --- A second question before the first one was answered (verifier V2) ---

// Core answers asynchronously; while it still loads at startup, two renames
// can wait for it at once. The second question takes the dialog, and the
// first commit must end as Cancel instead of waiting forever.
function holdCoreAnswers(current) {
  const gate = deferred();
  const identity = current.use.sharedTaskIdentity;
  current.use.sharedTaskIdentity = async (title) => {
    await gate.promise;
    return identity(title);
  };
  return gate.resolve;
}

test("R55-W02 a question asked while another is open ends the first one as Cancel", async (t) => {
  const current = await mergeFixture(t);
  const zulu = taskTitled(current, "Zulu");
  const releaseCore = holdCoreAnswers(current);
  pressEnter(current, beginRename(current, "Mid task", "Alpha"));
  pressEnter(current, beginRename(current, "Zulu", "Alpha"));
  releaseCore();
  await waitFor(() => current.identities.length === 2, "both questions to Core");
  await Promise.all(current.identities.map((call) => call.result));
  await settle();
  assert.equal(questionOpen(current), true);
  assert.match(question(current).querySelector(`#${QUESTION_ID}Message`).textContent, /Rename “Zulu”/,
    "the dialog asks the second question");
  assert.equal(editorOf(current, "Mid task")?.value, "Alpha", "the first commit ended as Cancel");
  assert.equal(current.renames.length, 0);
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the second rename");
  assert.equal(await current.renames[0].result, true);
  assert.equal(current.renames[0].args[0].id, zulu.id, "only the answered question renames");
});

// --- Core decides what merges ---

// Each case renames `source` to `draft` in a list of five tasks. The oracle
// is the bundled Core's identity of the draft: the question appears exactly
// when that identity is another task's. The titles themselves are never
// compared.
const IDENTITY_TASKS = ["Write", "Café"];
const IDENTITY_CASES = [
  ["letter case", "Mid task", "write"],
  ["letter case, all capitals", "Mid task", "WRITE"],
  ["letter case of an accented title", "Mid task", "CAFÉ"],
  ["letter case of the task's own title", "Mid task", "MID TASK"],
  ["a trailing ASCII space", "Mid task", "Write "],
  ["a leading ASCII space", "Mid task", " Write"],
  ["an edge tab", "Mid task", "Write\t"],
  ["an edge no-break space", "Mid task", "Write "],
  ["an edge zero-width space", "Mid task", "​Write"],
  ["an edge byte order mark", "Mid task", "Alpha﻿"],
  ["an edge zero-width joiner", "Mid task", "Zulu‍"],
  ["an edge word joiner on the task's own title", "Mid task", "Mid task⁠"],
  ["a leading soft hyphen", "Mid task", "­Write"],
  ["a trailing soft hyphen", "Mid task", "Write­"],
  ["a soft hyphen inside", "Mid task", "Wr­ite"],
  ["full-width letters", "Mid task", "Ｗｒｉｔｅ"],
  ["the decomposed (NFD) form of a composed (NFC) title", "Mid task", "Café"],
  ["the NFD form of the task's own NFC title", "Café", "Café"],
  ["a Greek capital alpha", "Mid task", "Αlpha"],
  ["a doubled inside space", "Mid task", "Mid  task"],
  ["letter case from another source", "Write", "write"],
  ["an edge tab on the task's own title", "Mid task", "Mid task\t"],
  ["an edge zero-width space on the task's own title", "Café", "Café\u200B"],
  ["an edge word joiner that merges into another task", "Alpha", "Mid task\u2060"]
];

function coreMergeTarget(current, source, draft) {
  const draftId = current.core.taskIdentity({ title: draft }).id;
  if (draftId === source.id) return null;
  return current.state.tasks.find((task) => task.id === draftId) || null;
}

test("R55-W02 the identity table holds both outcomes on the bundled Core", async () => {
  const { core } = await loadCore();
  const ids = new Set([...THREE, ...IDENTITY_TASKS].map((title) => core.taskIdentity({ title }).id));
  const merging = IDENTITY_CASES.filter(([, source, draft]) => {
    const draftId = core.taskIdentity({ title: draft }).id;
    return draftId !== core.taskIdentity({ title: source }).id && ids.has(draftId);
  });
  assert.ok(merging.length >= 5, `at least five cases merge, got ${merging.length}`);
  assert.ok(IDENTITY_CASES.length - merging.length >= 5, "at least five cases do not merge");
});

for (const [label, sourceTitle, draft] of IDENTITY_CASES) {
  test(`R55-W02 Core decides whether ${label} merges: ${JSON.stringify(draft)}`, async (t) => {
    const current = await mergeFixture(t);
    for (const title of IDENTITY_TASKS) assert.equal(await current.use.addTask(title), true);
    const source = taskTitled(current, sourceTitle);
    const target = coreMergeTarget(current, source, draft);
    await renameByEnter(current, sourceTitle, draft);
    assert.equal(questionOpen(current), Boolean(target), target ? "Core merges, so it asks" : "Core does not merge");
    if (target) {
      assert.equal(current.renames.length, 0, "nothing is sent before the answer");
      assert.match(question(current).querySelector(`#${QUESTION_ID}Message`).textContent,
        new RegExp(`“${target.title}” already exists`), "the question names the task Core merges into");
      return;
    }
    await waitFor(() => current.renames.length === 1, "the rename");
    assert.equal(current.renames[0].args[1], draft, "the draft is sent as typed");
  });
}

// --- The dialog in both shipped locales ---

function useLocale(current, locale) {
  const i18n = createI18n({ catalogs: CATALOGS, locale, document: current.document });
  i18n.applyDocument();
  current.use.setI18nForTest(i18n);
  current.view.render();
  return i18n;
}

const textOfIds = (document, ids) => ids.split(" ").map((id) => document.getElementById(id).textContent).join(" ");

function assertAccessibleQuestion(current, i18n) {
  const dialog = question(current);
  const names = { task: "Mid task", existing: "Alpha" };
  const name = textOfIds(current.document, dialog.getAttribute("aria-labelledby"));
  const description = textOfIds(current.document, dialog.getAttribute("aria-describedby"));
  assert.equal(name, i18n.t("tasks.merge.title"));
  assert.equal(description, `${i18n.t("tasks.merge.question", names)} ${i18n.t("tasks.merge.detail", names)}`,
    "the description is the question and the combined-history detail");
  for (const title of ["“Mid task”", "“Alpha”"]) assert.ok(description.includes(title), `it names ${title}`);
  assert.notEqual(i18n.t("tasks.merge.detail", names), CATALOGS.en["tasks.merge.detail"], "the detail is translated");
  const cancel = dialog.querySelector(".confirmation-cancel");
  assert.equal(current.document.activeElement, cancel, "Cancel has focus when the question opens");
  assert.equal(cancel.textContent, i18n.t("action.cancel"));
  assert.equal(dialog.querySelector(".confirmation-danger").textContent, i18n.t("tasks.merge.confirm"));
}

for (const locale of ["en", "ar-XB"]) {
  const direction = CATALOGS[locale].$meta.dir;

  test(`R55-W02 ${locale}: Cancel returns focus to the reopened editor input of the task`, async (t) => {
    const current = await mergeFixture(t);
    const i18n = useLocale(current, locale);
    assert.equal(current.document.documentElement.dir, direction);
    await renameByEnter(current, "Mid task", "Alpha");
    assertAccessibleQuestion(current, i18n);
    pressCancel(current);
    await settle();
    const input = editorOf(current, "Mid task");
    assert.equal(current.document.activeElement, input, "focus is in the editor input");
    assert.equal(input.isConnected, true);
    assert.equal(input.getAttribute("aria-label"), i18n.t("tasks.renameNamed", { title: "Mid task" }));
  });

  test(`R55-W02 ${locale}: Merge moves focus to the merged task's Rename button`, async (t) => {
    const current = await mergeFixture(t);
    const i18n = useLocale(current, locale);
    const alpha = taskTitled(current, "Alpha");
    await renameByEnter(current, "Mid task", "Alpha");
    assertAccessibleQuestion(current, i18n);
    pressMerge(current);
    await waitFor(() => current.renames.length === 1, "the rename");
    assert.equal(await current.renames[0].result, true);
    await settle();
    const rename = rowFor(current.elements, alpha.id).querySelector(".task-rename");
    assert.equal(current.document.activeElement, rename, "focus is on the merged row's Rename button (R55-W09)");
  });
}

// --- The account the question was asked in (verifier L5) ---

// After the question closed for another account, nothing of the rename may
// remain: no rename call, no intent, no reopened edit and no stored change.
async function assertClosedWithoutTrace(current, storedBefore) {
  await settle();
  assert.equal(questionOpen(current), false, "the question is closed");
  assert.equal(current.renames.length, 0, "no rename was sent for the old account");
  assert.deepEqual(current.intents, [], "no intent was written");
  assert.equal(rowOf(current, "Mid task")?.querySelector(".task-rename-input") ?? null, null, "no edit is reopened");
  if (storedBefore) assert.deepEqual(await dump(current.use.database()), storedBefore, "nothing stored changed");
}

// Sign-out in another tab writes the marker first (markPendingLogout); this
// tab learns of it from the storage event before its own cleanup starts.
function signOutInAnotherTab(current) {
  const storage = current.host.localStorage;
  const ownerId = current.use.captureAccountContext().ownerId;
  storage.setItem("pomodoroughPendingLogoutOwner", JSON.stringify({ userId: ownerId }));
  storage.setItem("pomodoroughPendingLogout", "1");
  current.window.dispatchEvent(new current.window.StorageEvent("storage",
    { key: "pomodoroughPendingLogout", oldValue: null, newValue: "1", storageArea: storage }));
}

test("R55-W02 a sign-out in another tab closes the open question and sends nothing", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  const stored = await dump(current.use.database());
  signOutInAnotherTab(current);
  await assertClosedWithoutTrace(current, stored);
});

// An account switch renders the page (applySessionPayload, loadSession).
test("R55-W02 an account switch closes the open question and sends nothing", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  const stored = await dump(current.use.database());
  Object.assign(current.state, { user: null, localOwnerId: "another-workspace-owner" });
  current.view.render();
  await assertClosedWithoutTrace(current, stored);
});

// Cleanup closes the workspace database without a render or a new owner.
// A Merge pressed after that is not a rename for anyone.
test("R55-W02 Merge after sign-out cleanup closed the workspace sends nothing", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  await current.use.clearLocalData(undefined, current.use.captureDatabaseContext());
  pressMerge(current);
  await assertClosedWithoutTrace(current, null);
});

test("R55-W02 a storage change of the same account leaves the question open", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  current.window.dispatchEvent(new current.window.StorageEvent("storage",
    { key: "pomodoroughLocale", oldValue: null, newValue: "en", storageArea: current.host.localStorage }));
  current.view.render();
  await settle();
  assert.equal(questionOpen(current), true, "the account is the same, so the question stays");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
});

// R3: the listener stays for the question's whole life. A harmless storage
// change first must not use it up before a sign-out arrives.
test("R55-W02 a sign-out after a same-account storage change still closes the question", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  const stored = await dump(current.use.database());
  current.window.dispatchEvent(new current.window.StorageEvent("storage",
    { key: "pomodoroughLocale", oldValue: null, newValue: "en", storageArea: current.host.localStorage }));
  await settle();
  assert.equal(questionOpen(current), true);
  signOutInAnotherTab(current);
  await assertClosedWithoutTrace(current, stored);
});

// R13: the question belongs to the account and its open database, not to
// the count of connections made. A connection count that moves for the same
// account and database keeps the question, and Merge still renames.
test("R55-W02 a connection change that keeps the account and database leaves the question open", async (t) => {
  const current = await mergeFixture(t);
  await renameByEnter(current, "Mid task", "Alpha");
  const database = current.use.database();
  current.use.setDatabaseForTest(null);
  current.use.setDatabaseForTest(database);
  current.view.render();
  await settle();
  assert.equal(questionOpen(current), true, "the account is the same, so the question stays");
  pressMerge(current);
  await waitFor(() => current.renames.length === 1, "the rename");
  assert.equal(await current.renames[0].result, true);
});

// --- Dialog and listener hygiene (TL1) ---

// Every question reuses one dialog and one storage listener; nothing piles up
// however often the person asks and cancels.
test("R55-W02 many questions leave one dialog and one storage listener", async (t) => {
  const current = await mergeFixture(t);
  const added = [];
  const addEventListener = current.host.addEventListener;
  current.host.addEventListener = (type, ...rest) => {
    added.push(type);
    return addEventListener(type, ...rest);
  };
  const dialogsBefore = current.document.querySelectorAll("dialog").length;
  await renameByEnter(current, "Mid task", "Alpha");
  for (let round = 0; round < 5; round += 1) {
    assert.equal(questionOpen(current), true, `question ${round + 1} is open`);
    pressCancel(current);
    await settle();
    const asked = current.identities.length;
    pressEnter(current, editorOf(current, "Mid task"));
    await waitFor(() => current.identities.length > asked, "the next identity question to Core");
    await current.identities[asked].result;
    await settle();
  }
  assert.equal(current.identities.length, 6);
  assert.equal(current.document.querySelectorAll(`#${QUESTION_ID}`).length, 1, "one merge dialog");
  assert.equal(current.document.querySelectorAll("dialog").length, dialogsBefore + 1, "no other dialog was added");
  assert.deepEqual(added.filter((type) => type === "storage"), ["storage"], "one storage listener");
});
