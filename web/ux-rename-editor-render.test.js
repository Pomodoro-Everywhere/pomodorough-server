"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore } = require("./test/account-ownership-fixture.js");
const { viewFixture, settle, waitFor, spy, rowFor } = require("./test/ux-view-fixture.js");
const { accountUser } = require("./test/incarnation-fixture.js");

// R55-W01: the task list is rendered again at the end of every
// synchronization cycle (every 15 seconds) and on every change from another
// tab or device. Before the fix each render replaced the rename editor with a
// new input: the caret jumped to the end, a selection collapsed and an IME
// composition was committed early. The open editor's row now stays in the
// document across renders while every other row is rebuilt around it.

const THREE = ["Alpha", "Mid task", "Zulu"];

async function editorFixture(t, titles = THREE) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  // The wait for the action lock polls through the host timer; a macrotask
  // per poll lets the rename settle without real time.
  current.host.setTimeout = (callback) => { setImmediate(callback); return 0; };
  for (const title of titles) assert.equal(await current.use.addTask(title), true);
  current.renames = spy(current.use, "renameTask", []);
  return current;
}

const taskTitled = (current, title) => current.state.tasks.find((task) => task.title === title);
const shownRows = (current) => [...current.elements.taskList.children]
  .map((row) => row.querySelector(".task-name")?.value ?? row.querySelector(".task-name")?.textContent).join(" > ");
const editors = (current) => current.elements.taskList.querySelectorAll(".task-rename-input");

// The full render that performSync ends with, or that a storage event from
// another tab asks for.
const backgroundRender = (current) => current.view.render();

// jsdom does not move focus to a clicked button as a browser does, so the
// button is focused before it is clicked. Rename selects the whole title.
function openEditor(current, title) {
  const button = rowFor(current.elements, taskTitled(current, title).id).querySelector(".task-rename");
  button.focus();
  button.click();
  const input = editors(current)[0];
  assert.equal(current.document.activeElement, input, "Rename focuses the editor");
  return input;
}

function type(current, input, value) {
  input.value = value;
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
}

// Records every node the task list loses and every focus loss of the input.
function watchEditor(current, input) {
  const removed = [];
  const observer = new current.window.MutationObserver((records) => {
    for (const record of records) removed.push(...record.removedNodes);
  });
  observer.observe(current.elements.taskList, { childList: true });
  const blurs = [];
  input.addEventListener("blur", () => blurs.push("blur"));
  input.addEventListener("focusout", () => blurs.push("focusout"));
  return {
    blurs,
    removedRows() { removed.push(...observer.takeRecords().flatMap((record) => [...record.removedNodes])); return removed; },
    stop() { observer.disconnect(); }
  };
}

function caret(input) {
  return [input.selectionStart, input.selectionEnd, input.selectionDirection];
}

test("R55-W01 a background render keeps the open editor node, value, selection and caret", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  const row = input.closest(".task-row");
  assert.deepEqual(caret(input).slice(0, 2), [0, "Mid task".length], "Rename selects the whole title");
  type(current, input, "Mid task draft");
  input.setSelectionRange(2, 5, "backward");
  const watch = watchEditor(current, input);
  for (let render = 0; render < 3; render += 1) {
    backgroundRender(current);
    assert.equal(editors(current)[0], input, "the editor is the same node");
    assert.equal(current.document.activeElement, input, "the editor keeps focus");
    assert.equal(input.value, "Mid task draft");
    assert.deepEqual(caret(input), [2, 5, "backward"], "the selection survives the render");
  }
  input.setSelectionRange(4, 4);
  backgroundRender(current);
  assert.deepEqual(caret(input), [4, 4, "none"], "a caret in the middle stays there");
  assert.equal(watch.removedRows().includes(row), false, "the editor row never leaves the document");
  assert.deepEqual(watch.blurs, [], "the editor never loses focus");
  watch.stop();
  assert.equal(shownRows(current), "Alpha > Mid task draft > Zulu");
});

// jsdom has no input method, so the test stands in for one with the
// composition events. What a browser needs is that the input is never taken
// out of the document and never loses focus while a composition runs.
test("R55-W01 a render during a composition does not end it", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  type(current, input, "Email");
  input.setSelectionRange(5, 5);
  const watch = watchEditor(current, input);
  input.dispatchEvent(new current.window.CompositionEvent("compositionstart", { bubbles: true, data: "" }));
  type(current, input, "Emailにほ");
  backgroundRender(current);
  assert.equal(input.isConnected, true);
  assert.equal(editors(current)[0], input, "the composing input is the same node");
  assert.equal(current.document.activeElement, input);
  assert.deepEqual(caret(input).slice(0, 2), [7, 7]);
  type(current, input, "Email日本");
  input.dispatchEvent(new current.window.CompositionEvent("compositionend", { bubbles: true, data: "日本" }));
  assert.deepEqual(watch.blurs, []);
  assert.equal(watch.removedRows().includes(input.closest(".task-row")), false);
  watch.stop();
  assert.equal(input.value, "Email日本");
});

test("R55-W01 other rows still change while the editor stays open", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  type(current, input, "Mid draft");
  input.setSelectionRange(1, 3);
  // Changes that another device makes reach the page as state and a render.
  assert.equal(await current.use.addTask("Beta"), true);
  assert.equal(await current.use.deleteTask(taskTitled(current, "Zulu")), true);
  assert.equal(await current.use.renameTask(taskTitled(current, "Alpha"), "Omega"), true);
  backgroundRender(current);
  const expected = current.state.tasks.map((task) => (task.title === "Mid task" ? "Mid draft" : task.title));
  assert.equal(shownRows(current), expected.join(" > "), "the list follows the workspace in its order");
  assert.deepEqual([...expected].sort(), ["Beta", "Mid draft", "Omega"]);
  assert.equal(current.elements.taskCount.textContent, "03");
  assert.equal(editors(current).length, 1);
  assert.equal(editors(current)[0], input);
  assert.deepEqual(caret(input).slice(0, 2), [1, 3]);
  assert.equal(current.document.activeElement, input);
});

test("R55-W01 the counts of the edited row still follow the workspace", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  const taskId = taskTitled(current, "Mid task").id;
  const read = current.use.getWorkspaceReadModel;
  current.use.getWorkspaceReadModel = () => {
    const model = read();
    const completedFocusTodayByTask = { ...model.tasks.completedFocusTodayByTask, [taskId]: { count: 2, elapsedMs: 50 * 60000 } };
    return { ...model, tasks: { ...model.tasks, completedFocusTodayByTask } };
  };
  backgroundRender(current);
  const stats = [...input.closest(".task-row").querySelectorAll(".task-stat-value")].map((cell) => cell.textContent);
  assert.deepEqual(stats, ["2", "50 min"]);
  assert.equal(editors(current)[0], input);
});

test("R55-W01 closing the editor lets the next render rebuild the row", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  const row = input.closest(".task-row");
  type(current, input, "Mid draft");
  input.closest(".task-row").querySelector(".task-rename-cancel").click();
  backgroundRender(current);
  const rebuilt = rowFor(current.elements, taskTitled(current, "Mid task").id);
  assert.notEqual(rebuilt, row);
  assert.equal(rebuilt.querySelector(".task-name").textContent, "Mid task");
  assert.equal(editors(current).length, 0);
  const again = openEditor(current, "Mid task");
  assert.notEqual(again, input, "a new edit gets a new editor");
  assert.equal(again.value, "Mid task", "a new edit starts from the title, not the old draft");
});

// The task's identity comes from its title, so a rename on another device
// removes the edited task just as a delete does. The draft is the person's,
// so the row stays until the edit ends, and the rename intent decides.
test("R55-W01 an edited task that another device removes keeps its editor until Save", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  type(current, input, "Mid draft");
  input.setSelectionRange(0, 3);
  assert.equal(await current.use.renameTask(taskTitled(current, "Mid task"), "Elsewhere"), true);
  backgroundRender(current);
  assert.equal(editors(current)[0], input, "the editor stays");
  assert.deepEqual(caret(input).slice(0, 2), [0, 3]);
  assert.equal(current.elements.taskCount.textContent, "03", "the count is the workspace's");
  assert.deepEqual(current.state.tasks.map((task) => task.title).sort(), ["Alpha", "Elsewhere", "Zulu"]);
  const sent = current.renames.length;
  current.document.activeElement.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  await waitFor(() => current.renames.length === sent + 1, "the rename intent");
  await assert.rejects(current.renames[sent].result, { name: "TaskRemovedError" },
    "the workspace has no such task, so the rename is refused");
  await settle();
  assert.equal(editors(current).length, 0, "the edit ended");
  assert.deepEqual(current.state.tasks.map((task) => task.title).sort(), ["Alpha", "Elsewhere", "Zulu"]);
  assert.equal(shownRows(current).includes("Mid"), false, "the removed task's row is gone");
});

test("R55-W01 Cancel on an edited task that another device removed drops its row", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  assert.equal(await current.use.deleteTask(taskTitled(current, "Mid task")), true);
  backgroundRender(current);
  assert.equal(shownRows(current), "Alpha > Mid task > Zulu", "the row stays where it was");
  input.closest(".task-row").querySelector(".task-rename-cancel").click();
  assert.equal(shownRows(current), "Alpha > Zulu");
  backgroundRender(current);
  assert.equal(shownRows(current), "Alpha > Zulu");
});

// The only row is the hard case: without the kept row the list is empty, and
// the empty-list item must not take the editor's place.
test("R55-W01 the only task removed by another device keeps its editor instead of the empty list", async (t) => {
  const current = await editorFixture(t, ["Solo"]);
  const input = openEditor(current, "Solo");
  type(current, input, "Solo draft");
  input.setSelectionRange(1, 2);
  assert.equal(await current.use.deleteTask(taskTitled(current, "Solo")), true);
  backgroundRender(current);
  assert.equal(current.state.tasks.length, 0);
  assert.equal(editors(current)[0], input, "the editor stays");
  assert.equal(current.elements.taskList.children.length, 1, "only the edited row is shown");
  assert.equal(current.elements.taskList.firstElementChild, input.closest(".task-row"));
  assert.deepEqual(caret(input).slice(0, 2), [1, 2]);
  assert.equal(current.document.activeElement, input);
  assert.equal(current.elements.taskCount.textContent, "00", "the count is the workspace's");
  input.closest(".task-row").querySelector(".task-rename-cancel").click();
  assert.equal(editors(current).length, 0);
  assert.equal(current.elements.taskList.querySelector(".task-row"), null, "Cancel leaves the empty list");
  assert.equal(current.elements.taskList.children.length, 1, "the empty-list item is shown");
});

// The same account signed in again with a new incarnation (a reset on another
// device) gives the page a new workspace owner, as sign-out and another
// account do.
test("R55-W01 an editor from another workspace closes on the next render", async (t) => {
  const current = await editorFixture(t);
  const input = openEditor(current, "Mid task");
  type(current, input, "Mid draft");
  const [user, owner] = [current.state.user, current.use.workspaceOwnerId()];
  current.state.user = accountUser(user.id, 2);
  assert.notEqual(current.use.workspaceOwnerId(), owner, "the workspace owner changed");
  backgroundRender(current);
  assert.equal(editors(current).length, 0, "sign-out or another account ends the edit");
  assert.equal(input.isConnected, false);
  assert.equal(shownRows(current), "Alpha > Mid task > Zulu");
  current.state.user = user;
  backgroundRender(current);
  assert.equal(editors(current).length, 0, "the closed edit does not come back with the old owner");
  const again = openEditor(current, "Zulu");
  backgroundRender(current);
  assert.equal(editors(current)[0], again, "an editor opened in the current workspace is kept");
});
