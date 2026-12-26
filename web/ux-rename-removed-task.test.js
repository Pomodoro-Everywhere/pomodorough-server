"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createI18n } = require("./i18n.js");
const { settle, waitFor } = require("./test/ux-view-fixture.js");
const {
  THREE, mergeFixture, taskTitled, titles, rowOf, questionOpen, shownNotice, focused,
  beginRename, pressEnter, renameByEnter, pressMerge, pressCancel
} = require("./test/rename-merge-fixture.js");

// R55-W12: with the R55-W01 fix an open rename editor keeps its row when
// another device deletes or renames the task (a rename gives the task a new
// identity, so the edited one is gone either way). Save then sends the rename
// and Core refuses it: "task rename requires an active task". Before the fix
// the PWA treated that as a defect: the generic "Try again" notice, a Sentry
// report, and focus on a neighbouring task's Delete button. The merge
// question's Merge and Cancel ended silently with focus on <body> (R55-W02
// Low L4). Each now says that the task is gone, reports nothing, and puts
// focus in the task field.

const catalogs = Object.fromEntries(["en", "ar-XB"].map((locale) => [locale,
  JSON.parse(fs.readFileSync(path.join(__dirname, "locales", `${locale}.json`), "utf8"))]));
const REMOVED = (title) => `Task “${title}” was deleted or renamed elsewhere, for example on another device, so the new name was not saved.`;
const SAVE_FAILED = "Task change could not be saved. Try again.";
const RENAME_REFUSAL = "invalid shared-core input: task rename requires an active task";

// The Sentry client seam the page reports through, and every rejection that
// nothing handled.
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

// What another device does to the task, as this tab learns it from a
// synchronization cycle: the change is in the workspace, then the list is
// rendered again.
const ELSEWHERE = {
  deleted: (current, task) => current.use.deleteTask(task),
  renamed: (current, task) => current.use.renameTask(task, "Elsewhere")
};

async function removeElsewhere(current, title, how) {
  assert.equal(await ELSEWHERE[how](current, taskTitled(current, title)), true);
  current.view.render();
  assert.equal(titles(current).includes(title), false);
}

// jsdom does not move focus to a clicked button as a browser does.
const COMMITS = {
  Enter: (current, input) => pressEnter(current, input),
  Save(current, input) {
    const save = input.closest(".task-row").querySelector(".task-rename-save");
    save.focus();
    save.click();
  }
};

// Save or Enter on the kept editor, then waits until Core has answered.
async function commitRemovedTask(current, input, commit) {
  const sent = current.renames.length;
  COMMITS[commit](current, input);
  await waitFor(() => current.renames.length === sent + 1, "the rename intent");
  await Promise.allSettled([current.renames[sent].result]);
  await settle();
}

// The notice is the page's assertive alert, so it is announced when shown.
function assertAnnouncedRemoval(current, title, reports) {
  const { notice } = current.elements;
  assert.equal(shownNotice(current), REMOVED(title));
  assert.equal(notice.getAttribute("role"), "alert");
  assert.equal(notice.getAttribute("aria-live"), "assertive");
  assert.deepEqual(reports.reports, [], "nothing is reported to Sentry");
  assert.deepEqual(reports.rejections, [], "no rejection is left unhandled");
}

// Space or Enter in the task entry control starts nothing that deletes.
function assertFocusInTaskField(current) {
  assert.equal(current.document.activeElement, current.elements.typedStartToggle, `focus is on ${focused(current)}`);
}

for (const how of Object.keys(ELSEWHERE)) {
  for (const commit of Object.keys(COMMITS)) {
    test(`R55-W12 ${commit} on a task ${how} elsewhere says so and reports nothing`, async (t) => {
      const current = await mergeFixture(t);
      const reports = failureReports(t);
      const input = beginRename(current, "Mid task", "Mid draft");
      await removeElsewhere(current, "Mid task", how);
      assert.equal(current.document.activeElement, input, "the kept editor still has focus");
      await commitRemovedTask(current, input, commit);
      assertAnnouncedRemoval(current, "Mid task", reports);
      assertFocusInTaskField(current);
      assert.equal(current.document.querySelector(".task-rename-input"), null, "the edit ended");
      assert.equal(rowOf(current, "Alpha").querySelector(".task-rename-input"), null);
    });
  }
}

const ANSWERS = { Merge: pressMerge, Cancel: pressCancel };

for (const how of Object.keys(ELSEWHERE)) {
  for (const answer of Object.keys(ANSWERS)) {
    test(`R55-W12 ${answer} on the merge question of a task ${how} elsewhere says so`, async (t) => {
      const current = await mergeFixture(t);
      const reports = failureReports(t);
      await renameByEnter(current, "Mid task", "Alpha");
      assert.equal(questionOpen(current), true);
      await removeElsewhere(current, "Mid task", how);
      const sent = current.renames.length;
      ANSWERS[answer](current);
      await waitFor(() => !current.elements.notice.hidden, "the notice");
      await settle();
      assert.equal(current.renames.length, sent, "no rename is sent");
      assert.equal(questionOpen(current), false);
      assertAnnouncedRemoval(current, "Mid task", reports);
      assertFocusInTaskField(current);
      assert.equal(current.document.querySelector(".task-rename-input"), null, "no edit is reopened");
    });
  }
}

// Focus that the person moved while the rename waited is theirs.
test("R55-W12 a refused rename leaves focus where the person moved it meanwhile", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  current.state.actionLocked = true;
  const sent = current.renames.length;
  pressEnter(current, input);
  await waitFor(() => current.renames.length === sent + 1, "the waiting rename");
  const zulu = rowOf(current, "Zulu").querySelector(".task-rename");
  zulu.focus();
  current.state.actionLocked = false;
  await Promise.allSettled([current.renames[sent].result]);
  await settle();
  assertAnnouncedRemoval(current, "Mid task", reports);
  assert.equal(current.document.activeElement, zulu);
});

// A refusal that arrives after the workspace changed (sign-out, another
// account) belongs to the old workspace, so the page says nothing about it.
test("R55-W12 a refused rename whose workspace changed meanwhile presents nothing", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  current.state.actionLocked = true;
  const sent = current.renames.length;
  pressEnter(current, input);
  await waitFor(() => current.renames.length === sent + 1, "the waiting rename");
  current.use.workspaceOwnerId = () => "another-owner";
  current.state.actionLocked = false;
  await Promise.allSettled([current.renames[sent].result]);
  await settle();
  assert.equal(shownNotice(current), null);
  assert.deepEqual(reports.reports, []);
  assert.deepEqual(reports.rejections, []);
});

// Only that refusal, as Core words it in full, is news for the person. A
// failure that shares its start or only quotes it is a defect.
const UNEXPECTED = [
  "invalid shared-core input: task rename requires a printable title",
  "invalid shared-core input: task rename requires an active task and a workspace",
  `IndexedDB write failed: ${RENAME_REFUSAL}`,
  "invalid shared-core input: workspace intent is malformed"
];

// The fixture's actions show their notices through a recording stand-in.
const actionNotices = (current) => current.calls.filter((call) => call[0] === "notice").map((call) => call[1]);

function failIntent(current, kind, message) {
  const persist = current.use.persistWorkspaceIntent;
  current.use.persistWorkspaceIntent = (intent, ...rest) => {
    if (intent.kind === kind) return Promise.reject(new Error(message));
    return persist(intent, ...rest);
  };
}

for (const message of UNEXPECTED) {
  test(`R55-W12 Save that fails otherwise is still reported: ${message}`, async (t) => {
    const current = await mergeFixture(t);
    const reports = failureReports(t);
    const warn = current.host.console.warn;
    current.host.console.warn = () => {};
    t.after(() => { current.host.console.warn = warn; });
    failIntent(current, "renameTask", message);
    const input = beginRename(current, "Mid task", "Mid draft");
    COMMITS.Save(current, input);
    await waitFor(() => current.renames.length === 1, "the rename intent");
    assert.equal(await current.renames[0].result, false);
    await settle();
    assert.deepEqual(actionNotices(current), [SAVE_FAILED], "the actions show the generic notice");
    assert.equal(shownNotice(current), null, "the view adds no notice of its own");
    assert.deepEqual(reports.reports.map((report) => [report.operation, report.error.message]),
      [["actions.task.save-failed", message]]);
    assert.deepEqual(reports.rejections, []);
    assert.deepEqual(titles(current), THREE);
  });
}

// The refusal names a rename; the same words from another intent are a defect.
test("R55-W12 a delete that fails with the rename refusal is still reported", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  failIntent(current, "deleteTask", RENAME_REFUSAL);
  assert.equal(await current.use.deleteTask(taskTitled(current, "Zulu")), false);
  assert.deepEqual(reports.reports.map((report) => report.error.message), [RENAME_REFUSAL]);
  assert.deepEqual(actionNotices(current), ["Task could not be deleted. Try again."]);
});

test("R55-W12 ar-XB names the removed task in its own notice", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  current.use.setI18nForTest(createI18n({ catalogs, locale: "ar-XB" }));
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  await commitRemovedTask(current, input, "Save");
  const sentence = catalogs["ar-XB"]["notice.taskRemovedElsewhere"];
  assert.match(sentence, /^‏⟦.*\{title\}.*⟧‏$/u, "the pseudo-locale wraps the sentence");
  assert.equal(shownNotice(current), sentence.replace("{title}", "Mid task"));
  assert.deepEqual(reports.reports, []);
  assertFocusInTaskField(current);
});

// The English catalog says what the fallback sentence says.
test("R55-W12 the English catalog names the removed task", async (t) => {
  const current = await mergeFixture(t);
  failureReports(t);
  current.use.setI18nForTest(createI18n({ catalogs, locale: "en" }));
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "renamed");
  await commitRemovedTask(current, input, "Enter");
  assert.equal(catalogs.en["notice.taskRemovedElsewhere"], REMOVED("{title}"));
  assert.equal(shownNotice(current), REMOVED("Mid task"));
});

// ---- R55-W11: the R55-W12 follow-ups V1, V2, T1 and T2 ----

// R55-W12 V1: the rows are rebuilt between the end of the edit and Core's
// refusal, so the neighbour's Delete that the end of the edit focused is a new
// node by then. It is still the control the end of the edit chose, not the
// person, so focus still moves to the task field. P1: Enter flushes a delete
// that waits for Undo, and the delete renders. P2: a synchronization cycle
// renders while the rename waits for the action lock. A render keeps a row
// that shows nothing new (R55-W04), so in both the neighbour's counts change
// first (focusCompletedElsewhere) and the render rebuilds its row.
const REBUILDS = {
  "a flushed delete": {
    beforeEdit: (current) => rowOf(current, "Alpha").querySelector(".task-delete").click(),
    beforeEnter: () => {},
    whileWaiting: () => {}
  },
  "a render while the rename waits": {
    beforeEdit: () => {},
    beforeEnter: (current) => { current.state.actionLocked = true; },
    whileWaiting: (current) => { current.view.render(); current.state.actionLocked = false; }
  }
};

// Another device completed a focus session on the task today: the next render
// shows new counts in its row.
function focusCompletedElsewhere(current, title) {
  const taskId = taskTitled(current, title).id;
  const readModel = current.use.getWorkspaceReadModel;
  current.use.getWorkspaceReadModel = () => {
    const model = readModel();
    const byTask = { ...model.tasks.completedFocusTodayByTask, [taskId]: { count: 1, elapsedMs: 1_500_000 } };
    return { ...model, tasks: { ...model.tasks, completedFocusTodayByTask: byTask } };
  };
}

for (const [name, rebuild] of Object.entries(REBUILDS)) {
  test(`R55-W12 V1 a refused rename moves focus off a neighbour's Delete rebuilt by ${name}`, async (t) => {
    const current = await mergeFixture(t);
    const reports = failureReports(t);
    rebuild.beforeEdit(current);
    await settle();
    const input = beginRename(current, "Mid task", "Mid draft");
    await removeElsewhere(current, "Mid task", "deleted");
    rebuild.beforeEnter(current);
    const sent = current.renames.length;
    pressEnter(current, input);
    const endFocus = current.document.activeElement;
    assert.equal(focused(current), "task-delete: Delete Zulu", "the end of the edit put focus on the neighbour");
    focusCompletedElsewhere(current, "Zulu");
    await waitFor(() => current.renames.length === sent + 1, "the rename intent");
    rebuild.whileWaiting(current);
    await Promise.allSettled([current.renames[sent].result]);
    await settle();
    assert.notEqual(rowOf(current, "Zulu").querySelector(".task-delete"), endFocus, "the row was rebuilt");
    assertAnnouncedRemoval(current, "Mid task", reports);
    assertFocusInTaskField(current);
  });
}

// The same control of another task is a choice the person made.
test("R55-W12 V1 a refused rename leaves focus on another task's Delete the person moved to", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  current.state.actionLocked = true;
  const sent = current.renames.length;
  pressEnter(current, input);
  await waitFor(() => current.renames.length === sent + 1, "the waiting rename");
  assert.equal(focused(current), "task-delete: Delete Zulu");
  rowOf(current, "Alpha").querySelector(".task-delete").focus();
  current.view.render();
  current.state.actionLocked = false;
  await Promise.allSettled([current.renames[sent].result]);
  await settle();
  assertAnnouncedRemoval(current, "Mid task", reports);
  assert.equal(focused(current), "task-delete: Delete Alpha");
});

// R55-W12 V2: the store already says the task is gone when Enter commits a
// title that names another task, so there is nothing to merge and nothing to
// ask. The page says so at once and sends nothing.
test("R55-W12 V2 a task already gone at Enter is not asked about merging", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Alpha");
  await removeElsewhere(current, "Mid task", "deleted");
  pressEnter(current, input);
  await waitFor(() => !current.elements.notice.hidden, "the notice");
  await settle();
  assert.equal(questionOpen(current), false, "no merge question");
  assert.equal(current.renames.length, 0, "no rename is sent");
  assertAnnouncedRemoval(current, "Mid task", reports);
  assertFocusInTaskField(current);
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
});

// R55-W12 T1: the notice points to the task field, and adding the task again
// there answers it.
test("R55-W12 adding the task again from the task field clears the removed notice", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  await commitRemovedTask(current, input, "Enter");
  assertAnnouncedRemoval(current, "Mid task", reports);
  assertFocusInTaskField(current);
  current.elements.typedStartInput.value = "+ Mid draft";
  current.elements.typedStartForm.requestSubmit();
  await waitFor(() => titles(current).includes("Mid draft"), "the task added again");
  await settle();
  assert.equal(shownNotice(current), null);
});

// R55-W12 T2: another edit that is open when the refusal arrives keeps the
// page as it is, also when focus was lost meanwhile.
test("R55-W12 a refused rename leaves another open edit and its focus alone", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const input = beginRename(current, "Mid task", "Mid draft");
  await removeElsewhere(current, "Mid task", "deleted");
  current.state.actionLocked = true;
  const sent = current.renames.length;
  pressEnter(current, input);
  await waitFor(() => current.renames.length === sent + 1, "the waiting rename");
  const zulu = beginRename(current, "Zulu", "Zulu draft");
  zulu.blur();
  assert.equal(focused(current), "BODY");
  current.state.actionLocked = false;
  await Promise.allSettled([current.renames[sent].result]);
  await settle();
  assertAnnouncedRemoval(current, "Mid task", reports);
  assert.equal(current.document.querySelector(".task-rename-input"), zulu, "the other edit stays open");
  assert.equal(zulu.value, "Zulu draft");
  assert.notEqual(current.document.activeElement, current.elements.typedStartInput, "focus does not leave the edit's page state");
});

// ---- R55-W11 verifier Lows T2, T3 and T5 ----

// Holds Core's identity answer for the next rename until `answer` runs.
function holdCoreIdentity(current) {
  const held = { answer: null };
  const ask = current.use.sharedTaskIdentity;
  current.use.sharedTaskIdentity = (title) => new Promise((resolve) => { held.answer = resolve; }).then(() => ask(title));
  return held;
}

// Holds every delete the page sends until `release` runs; `deleteTask` is
// the action itself, for what another device deletes meanwhile.
function holdDeletes(current) {
  const deleteTask = current.use.deleteTask;
  const held = { deleteTask, sent: [], release: null };
  const gate = new Promise((resolve) => { held.release = resolve; });
  current.use.deleteTask = (task) => { held.sent.push(task.title); return gate.then(() => deleteTask(task)); };
  return held;
}

// T2 (the R55-W11 fixer's M12): only a rename that was sent gives its task a
// new row. Merge flushes a delete that waits for Undo before the rename is
// sent; while that delete is sent, another device deletes the task. The
// render moves focus to the neighbour, not to the merge target of a rename
// that has not been sent, and Core's refusal leaves it there.
test("R55-W12 a merge rename not sent yet does not pull focus to its merge target", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  assert.equal(await current.use.addTask("Omega"), true);
  current.view.render();
  rowOf(current, "Omega").querySelector(".task-delete").click();
  const deletes = holdDeletes(current);
  await renameByEnter(current, "Mid task", "Alpha");
  pressMerge(current);
  await waitFor(() => deletes.sent.length === 1, "the flushed delete");
  assert.deepEqual(deletes.sent, ["Omega"]);
  assert.equal(focused(current), "task-rename: Rename Mid task", "Merge puts focus on the task's Rename");
  assert.equal(await deletes.deleteTask(taskTitled(current, "Mid task")), true);
  current.view.render();
  assert.equal(focused(current), "task-rename: Rename Zulu", "focus goes to the neighbour, not to Alpha");
  deletes.release();
  await waitFor(() => current.renames.length === 1, "the rename intent");
  await Promise.allSettled([current.renames[0].result]);
  await settle();
  assertAnnouncedRemoval(current, "Mid task", reports);
  assert.equal(focused(current), "task-rename: Rename Zulu");
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
});

// T3: the edit kept its row to the end (the task was removed only while Core
// answered), so the end of the edit chose no control for the refusal to move
// focus off. Focus the person took out of the list stays there.
test("R55-W12 a refused rename leaves focus the person moved out of the list after the edit ended", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const core = holdCoreIdentity(current);
  pressEnter(current, beginRename(current, "Mid task", "Mid draft"));
  await waitFor(() => typeof core.answer === "function", "the identity request");
  assert.equal(focused(current), "task-rename: Rename Mid task", "the row stayed for the end of the edit");
  await removeElsewhere(current, "Mid task", "deleted");
  current.elements.settingsButton.focus();
  core.answer();
  await waitFor(() => current.renames.length === 1, "the rename intent");
  await Promise.allSettled([current.renames[0].result]);
  await settle();
  assertAnnouncedRemoval(current, "Mid task", reports);
  assert.equal(current.document.activeElement, current.elements.settingsButton, `focus is on ${focused(current)}`);
});

// T5 (R55-W10 path): another device deletes the task while Core answers a
// title it refuses. There is no row to open the edit in again, so nothing
// opens, nothing is sent and nothing is reported.
test("R55-W12 a refused title of a task removed while Core answers opens no edit and reports nothing", async (t) => {
  const current = await mergeFixture(t);
  const reports = failureReports(t);
  const core = holdCoreIdentity(current);
  pressEnter(current, beginRename(current, "Mid task", "\u200B"));
  await waitFor(() => typeof core.answer === "function", "the identity request");
  await removeElsewhere(current, "Mid task", "deleted");
  assert.equal(focused(current), "task-rename: Rename Zulu", "focus moved to the neighbour, not to the body");
  core.answer();
  await waitFor(() => current.identities.length === 1 && !current.elements.notice.hidden, "the refusal");
  await Promise.allSettled([current.identities[0].result]);
  await settle();
  assert.equal(current.document.querySelector(".task-rename-input"), null, "no edit opens");
  assert.deepEqual(current.renames, [], "nothing is sent");
  assert.deepEqual(reports.reports, [], "nothing is reported to Sentry");
  assert.deepEqual(reports.rejections, []);
  assert.equal(focused(current), "task-rename: Rename Zulu");
  assert.deepEqual(titles(current), ["Alpha", "Zulu"]);
});
