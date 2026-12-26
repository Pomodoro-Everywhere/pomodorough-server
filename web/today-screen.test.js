"use strict";

// Today screen, navigation, row actions, and content-before-chrome phone layout
// (DESIGN 10 & idea 12).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const todayView = require("./today-view.js");
const taskPlanning = require("./task-planning.js");
const historyView = require("./history-view.js");
const { viewFixture, settle, waitFor } = require("./test/ux-view-fixture.js");

test("old links and hashes to Timer, Tasks, and History route to Today or Mountains", () => {
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app/timer", hash: "" }), { screen: "today", focus: "timer" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app/tasks", hash: "" }), { screen: "today", focus: "tasks" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app/history", hash: "" }), { screen: "mountains", focus: "mountains" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app", hash: "#history" }), { screen: "mountains", focus: "mountains" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app", hash: "#tasks" }), { screen: "today", focus: "tasks" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app", hash: "#settings" }), { screen: "settings", focus: "settings" });
  assert.deepEqual(todayView.resolveRoute({ pathname: "/app", hash: "" }), { screen: "today", focus: null });
});

test("finished sessions show oldest first, last two by default, with Show earlier above them", async (t) => {
  const current = await viewFixture(t);
  const now = new Date();
  const at = (h, m) => new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0).toISOString();
  assert.equal(await current.use.addTask("Taxes"), true);
  const taxes = current.state.tasks.find((item) => item.title === "Taxes");
  current.state.history = [
    { id: "h3", timerId: "t3", phase: "focus", status: "completed", taskId: taxes.id, plannedDurationMs: 1_500_000, elapsedMs: 1_500_000, startedAt: at(11, 0), completedAt: at(11, 25), endedAt: at(11, 25) },
    { id: "h1", timerId: "t1", phase: "focus", status: "completed", taskId: taxes.id, plannedDurationMs: 1_500_000, elapsedMs: 1_500_000, startedAt: at(9, 0), completedAt: at(9, 25), endedAt: at(9, 25) },
    { id: "h2", timerId: "t2", phase: "focus", status: "completed", taskId: taxes.id, plannedDurationMs: 1_500_000, elapsedMs: 3_000_000, openEnded: true, startedAt: at(10, 0), completedAt: at(10, 50), endedAt: at(10, 50) }
  ];
  current.view.renderHistory();
  const toggle = current.document.getElementById("showEarlierSessions");
  const list = current.document.getElementById("finishedList");
  assert.equal(toggle.hidden, false);
  assert.equal(toggle.textContent, "Show 1 earlier");
  assert.equal(list.children.length, 2, "only last two shown by default");
  assert.match(list.children[0].textContent, /50 min/, "second session comes before third (oldest first)");
  assert.match(list.children[1].textContent, /25 min/);
  toggle.click();
  assert.equal(list.children.length, 3, "expanding shows all sessions oldest first");
  assert.equal(toggle.textContent, "Hide earlier");
});

test("Today separates Today, Later with quiet future day, and collapsible N done, with keyboard/button paths for drag", async (t) => {
  const current = await viewFixture(t);
  assert.equal(await current.use.addTask("Carried"), true);
  assert.equal(await current.use.addTask("Planned"), true);
  assert.equal(await current.use.addTask("Someday"), true);
  assert.equal(await current.use.addTask("Finished"), true);
  const byTitle = (title) => current.state.tasks.find((item) => item.title === title);
  const client = { state: current.state, syncStorage: current.stale.external.syncStorage, use: current.use, host: current.host };
  const context = current.use.captureAccountContext();
  const today = historyView.dayKey();

  await taskPlanning.update(client, context, (board) => {
    board.planAdopted = true;
    board.plans[byTitle("Carried").id] = {
      taskId: byTitle("Carried").id, day: "2020-01-01", rank: 0, estimate: 2,
      editId: "11111111-1111-4111-8111-111111111111", updatedAtMs: 100
    };
    board.plans[byTitle("Planned").id] = {
      taskId: byTitle("Planned").id, day: today, rank: 1048576, estimate: 3,
      editId: "22222222-2222-4222-8222-222222222222", updatedAtMs: 100
    };
    board.plans[byTitle("Someday").id] = {
      taskId: byTitle("Someday").id, day: "2099-12-28", rank: 0, estimate: null,
      editId: "33333333-3333-4333-8333-333333333333", updatedAtMs: 100
    };
    taskPlanning.changeCompletion(board, byTitle("Finished").id, true, current.host.crypto.randomUUID(), 100);
  });
  current.view.render();

  const todayRows = [...current.elements.taskList.querySelectorAll(".task-row")];
  assert.deepEqual(todayRows.map((row) => row.querySelector(".task-name").textContent), ["Carried", "Planned"]);
  assert.equal(todayRows[0].dataset.carried, "true", "carried task comes first without blame");
  const laterRows = [...current.elements.laterTaskList.querySelectorAll(".task-row")];
  assert.equal(laterRows.length, 1);
  assert.equal(laterRows[0].querySelector(".task-name").textContent, "Someday");
  assert.ok(laterRows[0].querySelector(".task-future-day").textContent.length > 0, "shows quiet future day");
  assert.equal(current.document.getElementById("completedTasks").textContent, "1 done");
  assert.equal(current.elements.doneTaskList.hidden, true);
  // Keyboard/button path for drag reorder: Move up on Planned swaps it above Carried.
  todayRows[1].querySelector(".task-more").click();
  todayRows[1].querySelector(".task-move-up").click();
  await waitFor(() => current.elements.taskList.querySelector(".task-name").textContent === "Planned", "moved up");
  // Do today moves Someday from Later to Today.
  current.elements.laterTaskList.querySelector(".task-pin").click();
  await waitFor(() => current.elements.taskList.querySelectorAll(".task-row").length === 3, "planned from later");
});

test("navigation opens Mountains and Settings from Today and removes old tab bar", async (t) => {
  const current = await viewFixture(t);
  current.view.setupScreenNavigation();
  current.view.setupSettingsEvents();
  assert.equal(current.document.querySelector(".screen-nav"), null, "old 3-tab bar is removed");
  assert.equal(current.elements.todayScreen.hidden, false);
  current.elements.todayMountainsStrip.click();
  assert.equal(current.elements.mountainsScreen.hidden, false);
  assert.equal(current.elements.todayScreen.hidden, true);
  current.elements.backToToday.click();
  assert.equal(current.elements.todayScreen.hidden, false);
  current.elements.settingsButton.click();
  assert.equal(current.elements.settingsScreen.hidden, false);
  assert.ok(current.elements.settingsScreen.contains(current.elements.syncSettings));
  assert.ok(current.elements.settingsScreen.contains(current.document.getElementById("flowMode")));
});

test("above-the-fold proof: on 390x844 with default text, BOTH the dial AND first planned task are visible without scrolling", async (t) => {
  let playwright;
  try { playwright = require("playwright"); }
  catch { return t.skip("playwright unavailable"); }
  const mime = { ".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".json": "application/json", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".webmanifest": "application/manifest+json" };
  const server = http.createServer((req, res) => {
    const clean = req.url.split("?")[0];
    const rel = clean === "/app" ? "app.html" : clean.replace(/^\//, "");
    const file = path.join(__dirname, rel);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const { port } = server.address();
  const browser = await playwright.chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(`http://127.0.0.1:${port}/app?local=1`);
  await page.waitForSelector("#typedStartInput:not([disabled])");
  await page.fill("#typedStartInput", "+ Taxes 2026");
  await page.press("#typedStartInput", "Enter");
  await page.waitForSelector("#taskList .task-row", { timeout: 5000 }).catch((err) => {
    throw new Error(`${err.message} | pageerrors=${JSON.stringify(errors)}`);
  });
  const boxes = await page.evaluate(() => {
    const dial = document.getElementById("dial").getBoundingClientRect();
    const task = document.querySelector("#taskList .task-row").getBoundingClientRect();
    return { dial: { top: dial.top, bottom: dial.bottom }, task: { top: task.top, bottom: task.bottom }, scrollY: window.scrollY };
  });
  assert.equal(boxes.scrollY, 0, "no scrolling");
  assert.equal((await page.locator("#dial").boundingBox()).width, 390 - 2 * 16);
  assert.ok(boxes.dial.top >= 0 && boxes.dial.bottom <= 844, `dial fits above fold: ${JSON.stringify(boxes.dial)}`);
  assert.ok(boxes.task.top >= 0 && boxes.task.bottom <= 844, `first planned task fits above fold: ${JSON.stringify(boxes.task)}`);
});
