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

test("dial background shadow preset stays zero at steady day and night and peaks at twilight", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  const baseRule = css.match(/\.dial-center\s*>\s*::before\s*\{[^}]*\}/);
  assert.ok(baseRule, "expected .dial-center > ::before rule");
  assert.match(baseRule[0], /opacity:\s*0;/);
  assert.match(baseRule[0], /filter:\s*blur\(var\(--dial-shadow-blur\)\);/);
  assert.match(baseRule[0], /transform:\s*scale\(var\(--dial-shadow-spread-x\),\s*var\(--dial-shadow-spread-y\)\);/);
  assert.match(baseRule[0], /background:\s*var\(--dial-shadow-color\);/);
  const twilightRule = css.match(/\.dial\[data-sky-motion\]\s+\.dial-center\s*>\s*::before\s*\{[^}]*\}/);
  assert.ok(twilightRule, "expected twilight .dial-center > ::before rule");
  assert.match(twilightRule[0],
    /var\(--dial-shadow-opacity\)\s*\*\s*pow\(sin\(var\(--night-progress\)\s*\*\s*180deg\),\s*var\(--dial-shadow-power\)\)/);
  // The preset itself now lives in the shared dial spec; dial-face.js hands it to CSS.
  const motion = require("./dial-face.js").motionProperties();
  assert.equal(motion["--dial-shadow-color"], "#3a5a73");
  assert.equal(motion["--dial-shadow-opacity"], "0.59");
  assert.equal(motion["--dial-shadow-power"], "4.5");
  assert.equal(motion["--dial-shadow-blur"], "5.5cqi");
  assert.equal(motion["--dial-shadow-spread-x"], "1.03");
  assert.equal(motion["--dial-shadow-spread-y"], "1.09");
});
