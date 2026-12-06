"use strict";

// R55-W18: a task change failure notice belongs to one task and the intent
// that failed on it, so only a later saved change of the same kind to that
// task clears it. R55-W19: a saved add clears only the composer and
// blank-name notices shown before it was submitted, never a newer one.
// Every test runs the real bundled Core; persistence is wrapped only to fail
// or hold chosen intents.

const test = require("node:test");
const assert = require("node:assert/strict");
const { viewFixture, settle, waitFor, spy, rowFor } = require("./test/ux-view-fixture.js");

const SAVE_FAILED = "Task change could not be saved. Try again.";
const DELETE_FAILED = "Task could not be deleted. Try again.";
const PRINTABLE = "Enter a printable task name.";

// `current.steer(intent)` returns "fail", a promise to wait for before the
// save goes on (resolving to "fail" makes it fail), or nothing to save.
function steerPersistence(current) {
  const persist = current.use.persistWorkspaceIntent;
  current.steer = () => null;
  current.use.persistWorkspaceIntent = async (intent, options) => {
    const step = await current.steer(intent);
    if (step === "fail") throw new Error("QuotaExceededError: injected");
    return persist(intent, options);
  };
}

// Counts live-region announcements: each shown notice writes the notice
// text, while a clear only hides the notice.
function countAnnouncements(current) {
  current.announcements = 0;
  const observer = new current.window.MutationObserver((records) => {
    current.announcements += records.filter((record) => record.type === "childList").length;
  });
  observer.observe(current.elements.noticeText, { childList: true });
  current.flushAnnouncements = () => {
    current.announcements += observer.takeRecords().filter((record) => record.type === "childList").length;
    return current.announcements;
  };
}

async function noticeFixture(t) {
  const current = await viewFixture(t);
  current.use.showNotice = current.view.showNotice;
  current.use.clearNotice = current.view.clearNotice;
  assert.equal(await current.use.addTask("Alpha"), true);
  assert.equal(await current.use.addTask("Beta"), true);
  steerPersistence(current);
  countAnnouncements(current);
  current.adds = spy(current.use, "addTask", []);
  return current;
}

function taskNamed(current, title) {
  return current.state.tasks.find((task) => task.title === title);
}

function shownNotice(current) {
  return current.elements.notice.hidden ? null : current.elements.noticeText.textContent;
}

function failWhen(current, matches) {
  current.steer = (intent) => (matches(intent) ? "fail" : null);
}

// Holds the next add until `release(outcome)`; other intents save at once.
function holdNextAdd(current) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let pending = true;
  current.steer = (intent) => {
    if (!pending || intent.kind !== "addAndSelectTask") return null;
    pending = false;
    return held;
  };
  return (outcome = null) => release(outcome);
}

function submitComposer(current, title) {
  const before = current.adds.length;
  current.elements.taskInput.value = title;
  current.elements.taskForm.dispatchEvent(new current.window.Event("submit", { cancelable: true }));
  return before;
}

async function composerSettled(current, before) {
  await waitFor(() => current.adds.length > before, "the add to start");
  await current.adds[before].result.catch(() => {});
  await settle();
}

async function blankRename(current, task) {
  await renameInRow(current, task, "   ");
}

async function renameInRow(current, task, title) {
  rowFor(current.elements, task.id).querySelector(".task-rename").click();
  const input = rowFor(current.elements, task.id).querySelector(".task-rename-input");
  input.value = title;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await settle();
}

test("a saved retry of a failed rename clears the failure notice", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  failWhen(current, (intent) => intent.kind === "renameTask");
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), false);
  assert.equal(shownNotice(current), SAVE_FAILED);
  current.steer = () => null;
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), true);
  assert.equal(shownNotice(current), null, "the retry saved, so its failure no longer holds");
  assert.equal(current.flushAnnouncements(), 1, "the clear is silent");
});

test("two tasks fail, then one retry saves: the other task's failure stays", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const beta = taskNamed(current, "Beta");
  failWhen(current, (intent) => intent.kind === "renameTask");
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), false);
  assert.equal(await current.use.renameTask(beta, "Beta 2"), false);
  assert.equal(shownNotice(current), SAVE_FAILED);
  current.steer = () => null;
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "Beta's change is still not saved");
  assert.equal(await current.use.renameTask(beta, "Beta 2"), true);
  assert.equal(shownNotice(current), null);
  assert.equal(current.flushAnnouncements(), 2, "one announcement per failure, none per clear");
});

test("a saved change of another task or another kind leaves a rename failure", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  failWhen(current, (intent) => intent.kind === "renameTask" && intent.taskId === alpha.id);
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), false);
  assert.equal(await current.use.renameTask(taskNamed(current, "Beta"), "Beta 2"), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "another task's rename");
  await composerSettled(current, submitComposer(current, "Gamma"));
  assert.equal(taskNamed(current, "Gamma")?.title, "Gamma");
  assert.equal(shownNotice(current), SAVE_FAILED, "a saved add");
  assert.equal(await current.use.deleteTask(taskNamed(current, "Gamma")), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "another task's delete");
  assert.equal(current.flushAnnouncements(), 1);
});

test("a failed delete is answered by a saved delete of the same task, not by its rename", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  failWhen(current, (intent) => intent.kind === "deleteTask");
  assert.equal(await current.use.deleteTask(alpha), false);
  assert.equal(shownNotice(current), DELETE_FAILED);
  current.steer = () => null;
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), true);
  assert.equal(shownNotice(current), DELETE_FAILED, "a rename does not settle a delete");
  assert.equal(await current.use.deleteTask(taskNamed(current, "Alpha 2")), true);
  assert.equal(shownNotice(current), DELETE_FAILED, "the renamed task has a new identity");
  failWhen(current, (intent) => intent.kind === "deleteTask");
  const beta = taskNamed(current, "Beta");
  assert.equal(await current.use.deleteTask(beta), false);
  current.steer = () => null;
  assert.equal(await current.use.deleteTask(beta), true);
  assert.equal(shownNotice(current), null);
});

test("a delete that rejects in the view is answered by a saved delete of that task", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const deleteTask = current.use.deleteTask;
  current.use.deleteTask = async () => { throw new Error("injected rejection"); };
  current.host.console.warn = () => {};
  current.view.flushTaskDeletion();
  rowFor(current.elements, alpha.id).querySelector(".task-delete").click();
  await current.view.flushTaskDeletion();
  await settle();
  assert.equal(shownNotice(current), DELETE_FAILED);
  current.use.deleteTask = deleteTask;
  assert.equal(await current.use.renameTask(taskNamed(current, "Beta"), "Beta 2"), true);
  assert.equal(shownNotice(current), DELETE_FAILED, "another task's change");
  assert.equal(await current.use.deleteTask(alpha), true);
  assert.equal(shownNotice(current), null);
});

test("a rename that rejects in the view is answered by a saved rename of that task", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const renameTask = current.use.renameTask;
  current.use.renameTask = async () => { throw new Error("injected rejection"); };
  current.host.console.warn = () => {};
  await renameInRow(current, alpha, "Alpha 2");
  await waitFor(() => shownNotice(current) === SAVE_FAILED, "the rejected rename notice");
  current.use.renameTask = renameTask;
  assert.equal(await current.use.renameTask(taskNamed(current, "Beta"), "Beta 2"), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "another task's rename");
  assert.equal(await current.use.deleteTask(taskNamed(current, "Beta 2")), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "another task's delete");
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), true);
  assert.equal(shownNotice(current), null);
  assert.equal(current.flushAnnouncements(), 1);
});

test("a refused delete is answered by a saved delete of the same task", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const controlsBlocked = current.use.controlsBlocked;
  current.use.controlsBlocked = () => true;
  assert.equal(await current.use.deleteTask(alpha), false);
  assert.equal(shownNotice(current), DELETE_FAILED);
  current.use.controlsBlocked = controlsBlocked;
  assert.equal(await current.use.renameTask(taskNamed(current, "Beta"), "Beta 2"), true);
  assert.equal(shownNotice(current), DELETE_FAILED, "another task's change");
  assert.equal(await current.use.deleteTask(alpha), true);
  assert.equal(shownNotice(current), null);
  assert.equal(current.flushAnnouncements(), 1);
});

for (const [name, blankEdit] of [
  ["a blank rename", (current) => blankRename(current, taskNamed(current, "Alpha"))],
  ["a blank composer entry", async (current) => { submitComposer(current, "   "); await settle(); }]
]) {
  test(`add submitted, ${name}, add resolves: the newer blank-name notice stays`, async (t) => {
    const current = await noticeFixture(t);
    const release = holdNextAdd(current);
    const before = submitComposer(current, "Gamma");
    await waitFor(() => current.adds.length > before, "the add to start");
    await blankEdit(current);
    assert.equal(shownNotice(current), PRINTABLE);
    release();
    await composerSettled(current, before);
    assert.equal(taskNamed(current, "Gamma")?.title, "Gamma", "the add saved");
    assert.equal(shownNotice(current), PRINTABLE, "the notice came after the add was submitted");
    assert.equal(current.flushAnnouncements(), 1);
  });
}

test("a saved add clears a blank-name notice shown before it was submitted", async (t) => {
  const current = await noticeFixture(t);
  await blankRename(current, taskNamed(current, "Alpha"));
  assert.equal(shownNotice(current), PRINTABLE);
  await composerSettled(current, submitComposer(current, "Gamma"));
  assert.equal(taskNamed(current, "Gamma")?.title, "Gamma");
  assert.equal(shownNotice(current), null);
  assert.equal(current.flushAnnouncements(), 1, "the clear is silent");
});

test("add fails after a blank edit: the failure is announced and the next saved add answers it", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const release = holdNextAdd(current);
  const before = submitComposer(current, "Gamma");
  await waitFor(() => current.adds.length > before, "the add to start");
  await blankRename(current, alpha);
  assert.equal(shownNotice(current), PRINTABLE);
  release("fail");
  await composerSettled(current, before);
  assert.equal(taskNamed(current, "Gamma"), undefined, "the add did not save");
  assert.equal(shownNotice(current), SAVE_FAILED, "the newer failure replaces the blank-name notice");
  assert.equal(current.flushAnnouncements(), 2);
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), true);
  assert.equal(shownNotice(current), SAVE_FAILED, "a saved rename does not answer an add");
  await composerSettled(current, submitComposer(current, "Gamma"));
  assert.equal(taskNamed(current, "Gamma")?.title, "Gamma");
  assert.equal(shownNotice(current), null, "the failure came before this add was submitted");
  assert.equal(current.flushAnnouncements(), 2);
});

// Doubt 4 of the report: the page shows one notice at a time, as the
// NoticePresenter did before (R55-W06 and R55-W20 keep that too). A failure
// replaced by a newer notice is not queued, so it is not shown again when
// the newer notice clears.
test("a failure replaced by another task's failure is not shown again after that task saves", async (t) => {
  const current = await noticeFixture(t);
  const alpha = taskNamed(current, "Alpha");
  const beta = taskNamed(current, "Beta");
  failWhen(current, (intent) => intent.kind === "renameTask");
  assert.equal(await current.use.renameTask(alpha, "Alpha 2"), false);
  assert.equal(await current.use.renameTask(beta, "Beta 2"), false);
  current.steer = () => null;
  assert.equal(await current.use.renameTask(beta, "Beta 2"), true);
  assert.equal(shownNotice(current), null, "Alpha's replaced failure is not queued");
  assert.equal(current.flushAnnouncements(), 2, "no announcement after the clear");
  assert.equal(taskNamed(current, "Alpha")?.title, "Alpha", "Alpha keeps its saved name");
});

// The second add waits for the first to release the action lock, and that
// wait polls with host timers, so the test gives the host real ones.
function realHostTimers(t, current) {
  const handles = new Set();
  current.host.setTimeout = (callback, delay) => {
    const handle = setTimeout(() => { handles.delete(handle); callback(); }, delay);
    handles.add(handle);
    return handle;
  };
  t.after(() => { for (const handle of handles) clearTimeout(handle); });
}

// Holds the next `count` adds, in submit order, until each `release(outcome)`.
function holdAdds(current, count) {
  const releases = [];
  const held = Array.from({ length: count }, () => new Promise((resolve) => { releases.push(resolve); }));
  current.steer = (intent) => (intent.kind === "addAndSelectTask" ? held.shift() ?? null : null);
  return releases;
}

// Doubt 3 of the report: an add failure has no task to name, so it has no
// subject. Any later saved add answers it, even one submitted before the
// failure was shown, because that add proves adding saves again.
test("two adds in flight: the first fails, the second saves and answers that failure", async (t) => {
  const current = await noticeFixture(t);
  realHostTimers(t, current);
  const [releaseFirst, releaseSecond] = holdAdds(current, 2);
  const first = submitComposer(current, "Gamma");
  await waitFor(() => current.adds.length > first, "the first add to start");
  const second = submitComposer(current, "Delta");
  await waitFor(() => current.adds.length > second, "the second add to start");
  releaseFirst("fail");
  await composerSettled(current, first);
  assert.equal(shownNotice(current), SAVE_FAILED);
  releaseSecond();
  await composerSettled(current, second);
  assert.equal(taskNamed(current, "Delta")?.title, "Delta", "the second add saved");
  assert.equal(taskNamed(current, "Gamma"), undefined, "the first add did not save");
  assert.equal(shownNotice(current), null);
  assert.equal(current.flushAnnouncements(), 1, "the clear is silent");
});
