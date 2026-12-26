"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { viewFixture } = require("./test/ux-view-fixture.js");
const syncStorage = require("./sync-storage.js");
const mountainsView = require("./mountains-view.js");

function completedFocus(id, taskId, start, end, extra = {}) {
  const elapsedMs = extra.elapsedMs ?? (Date.parse(end) - Date.parse(start));
  return {
    id, timerId: id, commandId: `${id}-cmd`,
    phase: "focus", status: "completed", taskId,
    plannedDurationMs: extra.plannedDurationMs ?? elapsedMs,
    elapsedMs, startedAt: start, endedAt: end, completedAt: end, ...extra
  };
}

function completedBreak(id, start, end) {
  const elapsedMs = Date.parse(end) - Date.parse(start);
  return {
    id, timerId: id, commandId: `${id}-cmd`,
    phase: "short_break", status: "completed", taskId: null,
    plannedDurationMs: elapsedMs, elapsedMs, startedAt: start, endedAt: end, completedAt: end
  };
}

test("local-calendar span builders produce valid non-overlapping spans for all five ranges including DST dates", () => {
  const springForward = new Date(2026, 2, 8, 12, 0, 0);
  const fallBack = new Date(2026, 10, 1, 12, 0, 0);
  for (const anchor of [springForward, fallBack, new Date(2026, 11, 23, 12, 0, 0)]) {
    const day = mountainsView.buildSpans("day", anchor).spans;
    assert.equal(day.length, 1);
    const dayHours = (Date.parse(day[0].end) - Date.parse(day[0].start)) / 3_600_000;
    assert.ok(dayHours >= 22 && dayHours <= 26, `day span length ${dayHours}h stays inside 22..26h`);

    const week = mountainsView.buildSpans("week", anchor).spans;
    assert.equal(week.length, 7);
    for (let i = 1; i < week.length; i += 1) assert.equal(week[i].start, week[i - 1].end);

    const month = mountainsView.buildSpans("month", anchor).spans;
    assert.ok(month.length >= 28 && month.length <= 31);
    for (let i = 1; i < month.length; i += 1) assert.equal(month[i].start, month[i - 1].end);

    const quarter = mountainsView.buildSpans("quarter", anchor).spans;
    assert.equal(quarter.length, 13);
    for (let i = 1; i < quarter.length; i += 1) assert.equal(quarter[i].start, quarter[i - 1].end);

    const year = mountainsView.buildSpans("year", anchor).spans;
    assert.equal(year.length, 12);
    for (let i = 1; i < year.length; i += 1) assert.equal(year[i].start, year[i - 1].end);
  }
});

test("SVG ridges draw straight-line polygons far then near directly from Core 0..10,000 points", async (t) => {
  const current = await viewFixture(t);
  const now = new Date();
  const s1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 0, 0);
  const e1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 25, 0);
  const b1 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 9, 30, 0);
  const e2 = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 10, 20, 0);
  assert.equal(await current.use.addTask("Taxes"), true);
  const taskId = current.state.tasks[0].id;
  current.state.history = [
    completedFocus("h1", taskId, s1.toISOString(), e1.toISOString()),
    completedBreak("h2", e1.toISOString(), b1.toISOString()),
    completedFocus("h3", taskId, b1.toISOString(), e2.toISOString(), { openEnded: true })
  ];
  current.view.renderHistory();

  const expected = syncStorage.landscape({
    spans: mountainsView.buildSpans("day", now).spans.map(({ start, end }) => ({ start, end })),
    history: current.state.history
  });
  assert.equal(current.elements.todayMountainsSvg, undefined, "Today screen has no mountains strip");
  const svg = current.elements.mountainsRidge;
  const polys = [...svg.querySelectorAll("polygon")];
  assert.equal(polys.length, 2, "far and near polygons only");
  assert.equal(polys[0].getAttribute("class"), "ridge-far", "far drawn first");
  assert.equal(polys[1].getAttribute("class"), "ridge-near", "near drawn second");
  assert.equal(polys[0].getAttribute("points"), mountainsView.polygonPoints(expected.far));
  assert.equal(polys[1].getAttribute("points"), mountainsView.polygonPoints(expected.near));
  assert.equal(svg.querySelectorAll("path").length, 0, "no curved bezier smoothing paths");
});

test("peak selection by tap and arrow keys updates card and accessible list, and span taps drill down", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Design"), true);
  assert.equal(await current.use.addTask("Review"), true);
  const [design, review] = current.state.tasks;
  const today = new Date();
  const y = today.getFullYear(), m = today.getMonth(), d = today.getDate();
  const s1 = new Date(y, m, d, 9, 0, 0), e1 = new Date(y, m, d, 9, 25, 0);
  const s2 = new Date(y, m, d, 11, 0, 0), e2 = new Date(y, m, d, 11, 50, 0);
  const prevMonth = new Date(y, m - 1, 15, 10, 0, 0), prevMonthEnd = new Date(y, m - 1, 15, 10, 45, 0);
  current.state.history = [
    completedFocus("f1", design.id, s1.toISOString(), e1.toISOString()),
    completedFocus("f2", review.id, s2.toISOString(), e2.toISOString(), { startEstimated: true }),
    completedFocus("f3", design.id, prevMonth.toISOString(), prevMonthEnd.toISOString())
  ];
  current.view.renderHistory();

  // Day view: two peaks, arrow-right selects second peak and updates card + accessible list
  const peakButtons = () => [...current.document.querySelectorAll("#mountainsPeaks .peak-target")];
  assert.equal(peakButtons().length, 2);
  assert.match(current.elements.mountainsPeakCard.textContent, /Design/);
  peakButtons()[0].dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
  assert.equal(peakButtons()[1].getAttribute("aria-pressed"), "true");
  assert.match(current.elements.mountainsPeakCard.textContent, /Review/);
  assert.doesNotMatch(current.elements.mountainsPeakCard.textContent, /\u2013/, "startEstimated shows end time only");
  const listItems = [...current.elements.mountainsList.querySelectorAll("li")];
  assert.equal(listItems.length, 2);
  assert.match(listItems[0].textContent, /Design/);
  assert.match(listItems[1].textContent, /Review/);

  // Year view -> drill down into month -> drill down into day
  current.document.querySelector('#mountainsRange [data-range="year"]').click();
  assert.equal(current.document.querySelector('#mountainsRange [data-range="year"]').getAttribute("aria-pressed"), "true");
  assert.ok(peakButtons().length >= 1);
  current.elements.mountainsPeakCard.querySelector(".mountains-open-span").click();
  assert.equal(current.document.querySelector('#mountainsRange [data-range="month"]').getAttribute("aria-pressed"), "true");
  current.elements.mountainsPeakCard.querySelector(".mountains-open-span").click();
  assert.equal(current.document.querySelector('#mountainsRange [data-range="day"]').getAttribute("aria-pressed"), "true");
});

test("empty span shows flat land and calm empty text with no streaks, goals, or empty-day marks", async (t) => {
  const current = await viewFixture(t);
  current.state.history = [];
  current.view.renderHistory();
  assert.equal(current.document.querySelectorAll("#mountainsPeaks .peak-target").length, 0);
  assert.equal(current.elements.mountainsList.children.length, 0);
  assert.equal(current.elements.mountainsPeakCard.textContent, "No focus sessions in this span.");
  assert.doesNotMatch(current.elements.mountainsScreen.textContent, /streak|goal|missed/i);
  const farPoints = current.elements.mountainsRidge.querySelector(".ridge-far").getAttribute("points");
  const nearPoints = current.elements.mountainsRidge.querySelector(".ridge-near").getAttribute("points");
  assert.equal(farPoints, "0,10000 0,8900 10000,8900 10000,10000");
  assert.equal(nearPoints, "0,10000 0,9500 10000,9500 10000,10000");
});
