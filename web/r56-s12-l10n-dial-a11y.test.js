"use strict";

// R56-S12:
// 1. taskFocusButton aria-label must format through a localized catalog template
//    (tasks.focusNamed) rather than concatenating an unlocalized ", " separator.
// 2. #dial must not carry a pointer-only click listener: it wraps semantic
//    role="timer" and role="img" descendants, while <details class="durations">
//    already exposes the native keyboard-accessible <summary> disclosure.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const { createI18n, validateCatalogs } = require("./i18n.js");
const viewModule = require("./app-view.js");

const readWeb = (name) => fs.readFileSync(path.join(__dirname, name), "utf8");
const appHtml = readWeb("app.html");
const appCss = readWeb("app.css");
const appViewSource = readWeb("app-view.js");
const englishCatalog = JSON.parse(readWeb("locales/en.json"));
const rtlCatalog = JSON.parse(readWeb("locales/ar-XB.json"));

function taskListFixture(t, { catalogs, locale }) {
  const dom = new JSDOM(`<section id="tasksScreen"><span id="taskCount"></span>
    <form id="taskForm"><input id="taskInput"><button type="submit">Add</button></form>
    <div id="taskList"></div></section>`);
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const i18n = createI18n({ catalogs, locale, document });
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((el) => [el.id, el]));
  const state = { tasks: [{ id: "task-1", title: "Write report" }], history: [], selectedTaskId: null };
  const selected = [];
  const use = {
    controlsBlocked: () => false,
    tr: (key, args = {}) => i18n.t(key, args),
    issueSelectedTaskOperation: (id) => selected.push(id),
    deleteTask: () => {},
    historyDateMs: () => 0,
    markPendingTaskDeletion: () => true,
    clearPendingTaskDeletion: () => {},
    workspaceOwnerId: () => null,
    positiveNumber: (value, fallback) => Number(value) || fallback
  };
  const view = viewModule.create({ state, external: { host: dom.window, elements }, use });
  view.renderTasks();
  return { elements, selected, button: () => elements.taskList.querySelector("button.task-focus") };
}

function dialPanelFixture(t) {
  const dom = new JSDOM(appHtml);
  t.after(() => dom.window.close());
  const { document } = dom.window;
  const elements = {
    durationForm: document.getElementById("durationForm"),
    dial: document.getElementById("dial"),
    durationInputs: [...document.querySelectorAll(".stepper input")],
    phaseButtons: [],
    stepButtons: [],
    autoStartBreaks: document.getElementById("autoStartBreaks")
  };
  const state = {
    ready: false,
    selectedPhase: "focus",
    autoStartBreaks: false,
    timer: { status: "idle" },
    durationsMs: { focus: 1_500_000, short_break: 300_000, long_break: 900_000 }
  };
  const use = { controlsBlocked: () => false, tr: (_key, _args, fallback) => fallback };
  const view = viewModule.create({ state, external: { host: dom.window, elements }, use });
  return { document, elements, state, view, panel: document.querySelector(".durations") };
}

test("R56-S12 tasks.focusNamed exists in all shipped catalogs and replaces unlocalized concatenation", () => {
  assert.deepEqual(validateCatalogs({ en: englishCatalog, "ar-XB": rtlCatalog }), []);
  assert.equal(englishCatalog["tasks.focusNamed"], "Focus task, {title}");
  assert.equal(rtlCatalog["tasks.focusNamed"], "\u200f⟦Föcûs tàsk, {title}⟧\u200f");
  assert.match(appViewSource, /use\.tr\(\s*"tasks\.focusNamed"/);
  assert.doesNotMatch(appViewSource, /use\.tr\("pattern\.nextTask"[^)]*\)\},\s*\$\{task\.title\}/);
});

test("R56-S12 taskFocusButton aria-label localizes in en, ar-XB, and non-English templates", (t) => {
  const catalogs = {
    en: englishCatalog,
    "ar-XB": rtlCatalog,
    ja: { ...englishCatalog, $meta: { locale: "ja", dir: "ltr", name: "Japanese" }, "tasks.focusNamed": "集中タスク：{title}" }
  };
  const enFixture = taskListFixture(t, { catalogs, locale: "en" });
  assert.equal(enFixture.button().getAttribute("aria-label"), "Focus task, Write report");

  const rtlFixture = taskListFixture(t, { catalogs, locale: "ar-XB" });
  const rtlLabel = rtlFixture.button().getAttribute("aria-label");
  assert.equal(rtlLabel, "\u200f⟦Föcûs tàsk, Write report⟧\u200f");
  assert.doesNotMatch(rtlLabel, /⟧\u200f,\s/);

  const jaFixture = taskListFixture(t, { catalogs, locale: "ja" });
  assert.equal(jaFixture.button().getAttribute("aria-label"), "集中タスク：Write report");
  jaFixture.button().click();
  assert.deepEqual(jaFixture.selected, ["task-1"]);
});

test("R56-S12 #dial stays a non-interactive container preserving timer and progress semantics", () => {
  const dom = new JSDOM(appHtml);
  const { document } = dom.window;
  const dial = document.getElementById("dial");
  const timer = dial.querySelector("#timerDisplay");
  const progress = dial.querySelector("#longBreakProgress");
  assert.equal(dial.tagName, "DIV");
  assert.equal(dial.getAttribute("role"), null);
  assert.equal(dial.getAttribute("tabindex"), null);
  assert.equal(timer.getAttribute("role"), "timer");
  assert.equal(progress.getAttribute("role"), "img");
  assert.doesNotMatch(appViewSource, /elements\.dial\??\.addEventListener/);
  dom.window.close();
});

test("R56-S12 clicking #dial does not mutate durations while native <summary> controls disclosure", (t) => {
  const { document, elements, state, view, panel } = dialPanelFixture(t);
  const summary = panel.querySelector("summary.rail-heading");
  assert.ok(summary, "native <summary> disclosure exists inside .durations");
  assert.match(appCss, /summary:focus-visible/);

  const render = (status) => {
    state.timer.status = status;
    view.renderDurations();
    return panel.open;
  };
  assert.equal(render("idle"), false);
  summary.click();
  assert.equal(panel.open, true, "native <summary> opens .durations while idle");
  assert.equal(render("running"), false);
  assert.equal(document.body.classList.contains("immersive"), true);
  elements.dial.click();
  assert.equal(document.body.classList.contains("immersive"), false, "exiting immersive mode reveals the rail");
  assert.equal(panel.open, false, "clicking #dial must not perform a pointer-only disclosure toggle");
  assert.equal(render("running"), false);

  summary.click();
  assert.equal(panel.open, true, "native <summary> opens .durations while running");
  assert.equal(render("running"), true, "reopened .durations stays open for the current run");
  summary.click();
  assert.equal(panel.open, false, "native <summary> closes .durations again");
  assert.equal(render("paused"), false, "manual collapse via <summary> is respected on pause");
});
