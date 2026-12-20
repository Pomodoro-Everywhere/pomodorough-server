"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { viewFixture, setVisibility } = require("./test/ux-view-fixture.js");

async function animatedPage(t) {
  const page = await viewFixture(t);
  const animations = [];
  setVisibility(page.document, "visible");
  page.window.Element.prototype.animate = function (frames) {
    const motion = { element: this, frames, cancel() { this.cancelled = true; } };
    animations.push(motion);
    return motion;
  };
  return { ...page, animations };
}

test("duration changes animate once and rapid updates replace the previous animation", async (t) => {
  const { elements, state, animations, view } = await animatedPage(t);
  const input = elements.durationInputs[0];
  state.durationsMs[input.name] += 60000;
  view.renderDurations();
  view.renderDurations();
  const changes = animations.filter((entry) => entry.element === input);
  assert.equal(changes.length, 1);
  state.durationsMs[input.name] += 60000;
  view.renderDurations();
  assert.ok(changes[0].cancelled);
  assert.equal(input.value, String(state.durationsMs[input.name] / 60000));
});

test("reduced motion and background updates still render the new values immediately", async (t) => {
  const { elements, state, animations, window, document, view } = await animatedPage(t);
  const input = elements.durationInputs[0];
  window.matchMedia = (query) => ({ matches: query === "(prefers-reduced-motion: reduce)" });
  state.durationsMs[input.name] += 60000;
  view.renderDurations();
  assert.equal(animations.length, 0);
  window.matchMedia = () => ({ matches: false });
  setVisibility(document, "hidden");
  state.durationsMs[input.name] += 60000;
  view.renderDurations();
  assert.equal(animations.length, 0);
  assert.equal(input.value, String(state.durationsMs[input.name] / 60000));
});

test("unchanged task and history renders do not replay animations", async (t) => {
  const { elements, animations, view } = await animatedPage(t);
  elements.taskList.getClientRects = () => [{}];
  view.render();
  animations.length = 0;
  view.render();
  assert.deepEqual(animations.map((item) => item.element.id), []);
});

test("reordering slides the other rows while a live rename editor keeps focus", async (t) => {
  const { elements, state, animations, view, document } = await animatedPage(t);
  const list = elements.taskList;
  list.getClientRects = () => [{}];
  state.tasks = ["First", "Second", "Third"].map((title) => ({ id: title.toLowerCase(), title }));
  view.renderTasks();
  list.children[1].querySelector(".task-rename").click();
  const editor = list.querySelector(".task-rename-input");
  editor.focus();
  const editing = editor.closest(".task-row");
  for (const row of list.children) {
    row.getBoundingClientRect = () => ({ top: Array.from(list.children).indexOf(row) * 40 });
  }
  animations.length = 0;
  state.tasks = [state.tasks[2], state.tasks[0], state.tasks[1]];
  view.renderTasks();
  const moves = animations.filter(({ frames }) => frames[0].translate);
  assert.deepEqual(moves.map(({ frames }) => frames[0].translate), ["0 80px", "0 -40px"]);
  assert.equal(animations.some(({ element }) => element === editing), false);
  assert.equal(document.activeElement, editor);
});
