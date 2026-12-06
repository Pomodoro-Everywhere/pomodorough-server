"use strict";

// R55-W02: the merge question tests share one page. Every fixture runs on the
// bundled Core with three tasks, a spy on renames, Core identities and
// intents, and a stand-in for the browser's modal dialogs.

const assert = require("node:assert/strict");
const { loadCore } = require("./account-ownership-fixture.js");
const { viewFixture, settle, waitFor, spy, rowFor } = require("./ux-view-fixture.js");

const THREE = ["Alpha", "Mid task", "Zulu"];
const QUESTION_ID = "taskMergeConfirmation";

async function mergeFixture(t) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  current.core = core;
  // The wait for the action lock polls through the host timer.
  current.host.setTimeout = (callback) => { setImmediate(callback); return 0; };
  t.after(() => { current.state.actionLocked = false; });
  for (const title of THREE) assert.equal(await current.use.addTask(title), true);
  current.renames = spy(current.use, "renameTask", []);
  current.identities = spy(current.use, "sharedTaskIdentity", []);
  current.intents = [];
  const persist = current.use.persistWorkspaceIntent;
  current.use.persistWorkspaceIntent = (intent, ...rest) => {
    current.intents.push(intent);
    return persist(intent, ...rest);
  };
  givePageModalDialogs(current);
  return current;
}

// jsdom has no modal dialogs. These stand in for the browser's: showModal
// opens the dialog and close closes it and fires "close" on a later turn, as
// Chromium does. The person's answers are given by the tests through the
// dialog's own controls.
function givePageModalDialogs(current) {
  const prototype = current.window.HTMLDialogElement.prototype;
  prototype.showModal = function () { this.open = true; };
  prototype.close = function () {
    if (!this.open) return;
    this.open = false;
    setImmediate(() => this.dispatchEvent(new current.window.Event("close")));
  };
}

const taskTitled = (current, title) => current.state.tasks.find((task) => task.title === title);
const titles = (current) => current.state.tasks.map((task) => task.title);
const rowOf = (current, title) => rowFor(current.elements, taskTitled(current, title).id);
const question = (current) => current.document.getElementById(QUESTION_ID);
const questionOpen = (current) => Boolean(question(current)?.open);
const shownNotice = (current) => (current.elements.notice.hidden ? null : current.elements.noticeText.textContent);

function focused(current) {
  const active = current.document.activeElement;
  if (!active || active === current.document.body) return "BODY";
  return `${active.className}: ${active.getAttribute("aria-label") || active.textContent}`;
}

function beginRename(current, title, draft) {
  const button = rowOf(current, title).querySelector(".task-rename");
  button.focus();
  button.click();
  const input = rowOf(current, title).querySelector(".task-rename-input");
  input.value = draft;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
  return input;
}

function pressEnter(current, input) {
  input.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
}

// Types `draft` over `title` and presses Enter, then waits until Core has
// answered (or refused the title) and the rename either asks or ends.
async function renameByEnter(current, title, draft) {
  const asked = current.identities.length;
  pressEnter(current, beginRename(current, title, draft));
  await waitFor(() => current.identities.length > asked, "the identity question to Core");
  await Promise.allSettled([current.identities[asked].result]);
  await settle();
}

const pressMerge = (current) => question(current).querySelector("form").requestSubmit();
const pressCancel = (current) => question(current).querySelector(".confirmation-cancel").click();
const pressEscape = (current) => current.document.activeElement.dispatchEvent(
  new current.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));

function questionTexts(current) {
  const dialog = question(current);
  const text = (selector) => dialog.querySelector(selector).textContent;
  return {
    title: text("h2"), message: text(`#${QUESTION_ID}Message`), detail: text(`#${QUESTION_ID}Detail`),
    merge: text(".confirmation-danger"), cancel: text(".confirmation-cancel")
  };
}

// After Cancel nothing of the rename is left: no rename was sent, no intent
// was written, and no in-flight record moves focus on a later render or after
// a delete of the task (R55-W09 question 12).
async function assertNothingBehind(current) {
  assert.equal(current.renames.length, 0, "no rename was sent");
  assert.deepEqual(current.intents, [], "no intent was written");
  assert.deepEqual(titles(current), THREE);
  current.view.render();
  const zulu = rowOf(current, "Zulu").querySelector(".task-rename");
  zulu.focus();
  current.view.render();
  assert.equal(focused(current), "task-rename: Rename Zulu", "a render leaves focus where the person put it");
  const remove = rowOf(current, "Mid task").querySelector(".task-delete");
  remove.focus();
  remove.click();
  await settle();
  assert.equal(focused(current), "task-delete: Delete Zulu", "a delete moves focus to the next task, not to a merge target");
}

module.exports = {
  THREE, QUESTION_ID, mergeFixture, taskTitled, titles, rowOf, question, questionOpen, shownNotice, focused,
  beginRename, pressEnter, renameByEnter, pressMerge, pressCancel, pressEscape, questionTexts, assertNothingBehind
};
