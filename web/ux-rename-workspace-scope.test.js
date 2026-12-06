"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { deferred, dump } = require("./test/account-ownership-fixture.js");
const { accountUser } = require("./test/incarnation-fixture.js");
const { settle, waitFor, answerMergeQuestions } = require("./test/ux-view-fixture.js");
const {
  THREE, mergeFixture, taskTitled, titles, rowOf, questionOpen, shownNotice,
  beginRename, pressEnter, renameByEnter, pressMerge, pressCancel
} = require("./test/rename-merge-fixture.js");

// R55-WREN: a rename waits up to three times after the person commits it:
// for Core's identity of the new title, for the answer to the merge question
// and for another task's pending delete. The workspace can end during any of
// them. The commit then sends nothing and opens no edit with the old draft,
// because the draft and the task belong to the old workspace and an editor
// opened now would count as the new workspace's (R55-W01 V1, R55-W10 L6,
// R55-W02 L3).

// The same account signed in again with a new incarnation (a reset on another
// device): the workspace owner changes while the page still shows the old
// tasks, before any render.
function changeWorkspaceOwner(current) {
  const before = current.use.workspaceOwnerId();
  current.state.user = accountUser(current.state.user.id, 2);
  assert.notEqual(current.use.workspaceOwnerId(), before, "the owner changed");
}

// Sign-out in another tab writes the marker first (markPendingLogout). The
// owner stays the same until this tab's own cleanup runs.
function markSignOutFromAnotherTab(current) {
  const storage = current.host.localStorage;
  storage.setItem("pomodoroughPendingLogoutOwner", JSON.stringify({ userId: current.use.workspaceOwnerId() }));
  storage.setItem("pomodoroughPendingLogout", "1");
}

// Holds every answer of Core's identity call until `answer` runs. `asked`
// counts the calls that wait; after `answer` they reach Core's own call
// (current.identities).
function holdCoreAnswers(current) {
  const gate = deferred();
  const identity = current.use.sharedTaskIdentity;
  const held = { asked: 0 };
  current.use.sharedTaskIdentity = async (title) => {
    held.asked += 1;
    await gate.promise;
    return identity(title);
  };
  held.answer = async () => {
    gate.resolve();
    await waitFor(() => current.identities.length === held.asked, "Core's answers");
    await Promise.allSettled(current.identities.map((call) => call.result));
  };
  return held;
}

// Commits `draft` over Mid task by Enter and returns once Core is asked.
async function commitWhileCoreWaits(current, draft) {
  const core = holdCoreAnswers(current);
  pressEnter(current, beginRename(current, "Mid task", draft));
  await waitFor(() => core.asked === 1, "the identity question to Core");
  return core;
}

const editors = (current) => current.elements.taskList.querySelectorAll(".task-rename-input");

// Nothing of the old workspace's rename remains, also after the next render.
async function assertEndedWithoutTrace(current, stored) {
  await settle(20);
  current.view.render();
  assert.equal(editors(current).length, 0, "no edit is opened in the new workspace");
  assert.equal(questionOpen(current), false, "no merge question is open");
  assert.equal(current.renames.length, 0, "no rename was sent");
  assert.deepEqual(current.intents, [], "no intent was written");
  assert.deepEqual(titles(current), THREE);
  assert.deepEqual(await dump(current.use.database()), stored, "nothing stored changed");
}

// ---- Core's identity call ----

const SCOPE_ENDINGS = [
  ["the workspace owner changes", changeWorkspaceOwner],
  ["another tab signs out", markSignOutFromAnotherTab]
];

for (const [ending, endScope] of SCOPE_ENDINGS) {
  test(`R55-WREN a refused title opens no edit when ${ending} while Core answers`, async (t) => {
    const current = await mergeFixture(t);
    const stored = await dump(current.use.database());
    const core = await commitWhileCoreWaits(current, "\u200B");
    endScope(current);
    await core.answer();
    await assertEndedWithoutTrace(current, stored);
    assert.equal(shownNotice(current), null, "the old workspace's refusal is not announced");
  });

  test(`R55-WREN a merging title asks nothing when ${ending} while Core answers`, async (t) => {
    const current = await mergeFixture(t);
    const asked = answerMergeQuestions(current);
    const stored = await dump(current.use.database());
    const core = await commitWhileCoreWaits(current, "Alpha");
    endScope(current);
    await core.answer();
    await assertEndedWithoutTrace(current, stored);
    assert.deepEqual(asked, [], "the question was never asked");
  });
}

// The lookalike that must keep working: a render or a storage change of the
// same account while Core answers ends nothing.
test("R55-WREN a refused title still opens its edit after a same-account render while Core answers", async (t) => {
  const current = await mergeFixture(t);
  const core = await commitWhileCoreWaits(current, "\u200B");
  current.view.render();
  await core.answer();
  await settle(20);
  const input = rowOf(current, "Mid task").querySelector(".task-rename-input");
  assert.equal(input?.value, "\u200B", "the edit opens again with the typed title");
  assert.equal(current.document.activeElement, input);
  assert.equal(shownNotice(current), "Enter a printable task name.");
});

// ---- The merge question ----

// No render runs here, so the question stays on screen until the person
// answers it. Cancel then must not open the old draft in the new workspace.
for (const [ending, endScope] of SCOPE_ENDINGS) {
  test(`R55-WREN Cancel opens no edit when ${ending} while the question is open`, async (t) => {
    const current = await mergeFixture(t);
    const stored = await dump(current.use.database());
    await renameByEnter(current, "Mid task", "Alpha");
    assert.equal(questionOpen(current), true);
    endScope(current);
    pressCancel(current);
    await assertEndedWithoutTrace(current, stored);
  });
}

// ---- Another task's pending delete ----

// Merge first sends the pending delete of another task. The workspace can end
// while that delete is saved; the rename that follows belongs to nobody.
test("R55-WREN a merge sends no rename when the owner changes while another task's delete is saved", async (t) => {
  const current = await mergeFixture(t);
  const zulu = taskTitled(current, "Zulu");
  const deleteTask = current.use.deleteTask;
  const deletes = [];
  current.use.deleteTask = async (task) => {
    const entry = { id: task.id, saved: null };
    deletes.push(entry);
    entry.saved = await deleteTask(task);
    changeWorkspaceOwner(current);
    return entry.saved;
  };
  rowOf(current, "Zulu").querySelector(".task-delete").click();
  await settle();
  await renameByEnter(current, "Mid task", "Alpha");
  pressMerge(current);
  await waitFor(() => deletes[0]?.saved !== null && deletes[0]?.saved !== undefined, "the saved delete");
  await settle(20);
  current.view.render();
  assert.deepEqual(deletes, [{ id: zulu.id, saved: true }], "the delete the person made is still saved");
  assert.equal(current.renames.length, 0, "no rename was sent");
  assert.equal(editors(current).length, 0, "no edit is opened");
});
