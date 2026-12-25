"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { viewFixture } = require("./test/ux-view-fixture.js");

async function openPicker(t) {
  const current = await viewFixture(t);
  const { elements, view, window, state } = current;
  state.activeScreen = "today";
  view.setupPreferenceEvents();
  const dialog = elements.timerTaskDialog;
  dialog.showModal = () => { dialog.open = true; };
  dialog.close = () => { dialog.open = false; dialog.onclose(); };
  const before = elements.taskSelector.value;
  elements.taskSelector.value = "create-task";
  elements.taskSelector.dispatchEvent(new window.Event("change"));
  assert.equal(elements.taskSelector.value, before);
  assert.ok(dialog.open);
  const form = dialog.querySelector("form");
  const input = form.querySelector("input");
  const create = form.querySelector('[type="submit"]');
  const submit = () => form.onsubmit(new window.Event("submit"));
  return { ...current, input, dialog, create, submit };
}

test("timer create selects the Core task, keeps the typed-start draft and leaves Start explicit", async (t) => {
  const { input, dialog, create, submit, state, elements } = await openPicker(t);
  elements.typedStartInput.value = "Board draft";
  input.value = "  ";
  input.oninput();
  assert.ok(create.disabled);
  input.value = "Plan day";
  input.oninput();
  assert.equal(create.disabled, false);
  await submit();
  assert.equal(dialog.open, false);
  assert.equal(state.tasks.find(task => task.id === state.selectedTaskId)?.title, "Plan day");
  assert.equal(state.pending.length, 0);
  assert.equal(elements.typedStartInput.value, "Board draft");
  assert.equal(state.activeScreen, "today");
});

test("a refused timer task stays editable and a changed owner cancels the retry", async (t) => {
  const { use, dialog, input, submit, elements } = await openPicker(t);
  let attempts = 0;
  use.addTask = async () => { attempts += 1; return false; };
  input.value = "Keep draft";
  await submit();
  assert.ok(dialog.open);
  assert.equal(input.disabled, false);
  assert.equal(input.value, "Keep draft");
  assert.equal(elements.timerTaskError.hidden, false);
  use.workspaceOwnerId = () => "different-owner";
  await submit();
  assert.equal(attempts, 1);
  assert.equal(dialog.open, false);
});
