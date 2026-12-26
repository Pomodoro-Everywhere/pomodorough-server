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

test("header tabs switch between Today and Mountains, Settings keeps back bar, and Today has no mountains strip", async (t) => {
  const current = await viewFixture(t);
  current.view.setupScreenNavigation();
  current.view.setupSettingsEvents();
  assert.equal(current.document.querySelector(".screen-nav"), null, "old 3-tab bar is removed");
  assert.equal(current.document.getElementById("todayMountainsStrip"), null, "mountains strip removed from Today");
  assert.equal(current.document.getElementById("todayMountainsSvg"), null, "mountains strip SVG removed from Today");
  assert.equal(current.elements.todayScreen.hidden, false);
  assert.equal(current.elements.todayTab.getAttribute("aria-selected"), "true");
  assert.equal(current.elements.mountainsTab.getAttribute("aria-selected"), "false");
  assert.equal(current.elements.todayBar.hidden, false);
  assert.equal(current.elements.subScreenBar.hidden, true);

  current.elements.mountainsTab.click();
  assert.equal(current.elements.mountainsScreen.hidden, false);
  assert.equal(current.elements.todayScreen.hidden, true);
  assert.equal(current.elements.todayBar.hidden, false, "header tabs remain visible on Mountains");
  assert.equal(current.elements.todayDate.hidden, true, "Today date hides on Mountains");
  assert.equal(current.elements.subScreenBar.hidden, true);
  assert.equal(current.elements.mountainsTab.getAttribute("aria-selected"), "true");
  assert.equal(current.elements.todayTab.getAttribute("aria-selected"), "false");

  current.elements.mountainsTab.dispatchEvent(new current.window.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true, cancelable: true }));
  assert.equal(current.elements.todayScreen.hidden, false);
  assert.equal(current.elements.todayTab.getAttribute("aria-selected"), "true");
  assert.equal(current.elements.todayDate.hidden, false);

  current.elements.settingsButton.click();
  assert.equal(current.elements.settingsScreen.hidden, false);
  assert.equal(current.elements.todayBar.hidden, true);
  assert.equal(current.elements.subScreenBar.hidden, false);
  assert.ok(current.elements.settingsScreen.contains(current.elements.syncSettings));
  assert.ok(current.elements.settingsScreen.contains(current.document.getElementById("flowMode")));
  current.elements.backToToday.click();
  assert.equal(current.elements.todayScreen.hidden, false);
});

test("current task name renders inside the dial in the lower band with ellipsis styling", async (t) => {
  const current = await viewFixture(t);
  const dial = current.elements.dial;
  const runningTask = current.document.getElementById("runningTask");
  assert.ok(dial.contains(runningTask), "runningTask lives inside #dial");
  assert.equal(runningTask.classList.contains("dial-task"), true);
  assert.equal(await current.use.addTask("Quarterly review"), true);
  await settle();
  current.view.renderTimer();
  assert.equal(runningTask.textContent, "Quarterly review", "selected focus task appears inside dial");
  assert.equal(await current.use.issueCommand("start"), true);
  await settle();
  current.view.renderTimer();
  assert.equal(runningTask.textContent, "Quarterly review", "running focus task appears inside dial");
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  assert.match(css, /\.dial-task\s*\{[^}]*position:\s*absolute/);
  assert.match(css, /\.dial-task\s*\{[^}]*text-overflow:\s*ellipsis/);
  assert.match(css, /\.dial-task\s*\{[^}]*white-space:\s*nowrap/);
});

test("timer controls sit beside the dial in landscape and below in portrait", () => {
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  assert.match(css, /\.today-now \.timer-stage\s*\{[^}]*flex-direction:\s*column/);
  const sideBySide = /@media\s*\(orientation:\s*landscape\)\s*\{([\s\S]*?)\n\}/.exec(css);
  assert.ok(sideBySide, "landscape side-by-side media query exists");
  assert.match(sideBySide[1], /\.today-now \.timer-stage\s*\{[^}]*display:\s*grid/);
  assert.match(sideBySide[1], /\.today-now \.action-bank\s*\{[^}]*flex-direction:\s*column/);
});

test("above-the-fold proof: portrait stacks buttons below dial and landscape places them beside dial", async (t) => {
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
  await page.waitForSelector("#typedStartToggle:not([disabled])");
  assert.equal(await page.locator("#typedStartForm").isHidden(), true, "typed start starts collapsed");
  await page.click("#typedStartToggle");
  await page.fill("#typedStartInput", "+ Taxes 2026");
  await page.press("#typedStartInput", "Enter");
  await page.waitForSelector("#taskList .task-row", { timeout: 5000 }).catch((err) => {
    throw new Error(`${err.message} | pageerrors=${JSON.stringify(errors)}`);
  });
  assert.equal(await page.locator("#typedStartForm").isHidden(), true, "typed start collapses after submit");
  const portrait = await page.evaluate(() => {
    const dial = document.getElementById("dial").getBoundingClientRect();
    const controls = document.querySelector(".timer-controls").getBoundingClientRect();
    const task = document.querySelector("#taskList .task-row").getBoundingClientRect();
    return { dial, controls, task, scrollY: window.scrollY };
  });
  assert.equal(portrait.scrollY, 0, "no scrolling");
  assert.equal(portrait.dial.width, 390 - 2 * 16);
  assert.ok(portrait.controls.top >= portrait.dial.bottom - 1, "controls sit below dial on narrow portrait");
  assert.ok(portrait.dial.top >= 0 && portrait.dial.bottom <= 844, `dial fits above fold: ${JSON.stringify(portrait.dial)}`);
  assert.ok(portrait.task.top >= 0 && portrait.task.bottom <= 844, `first planned task fits above fold: ${JSON.stringify(portrait.task)}`);

  await page.setViewportSize({ width: 640, height: 760 });
  const mediumPortrait = await page.evaluate(() => {
    const dial = document.getElementById("dial").getBoundingClientRect();
    const controls = document.querySelector(".timer-controls").getBoundingClientRect();
    return { dial, controls };
  });
  assert.ok(mediumPortrait.controls.top >= mediumPortrait.dial.bottom - 1, `controls sit below dial on portrait 640x760: ${JSON.stringify(mediumPortrait)}`);

  await page.setViewportSize({ width: 960, height: 640 });
  const landscape = await page.evaluate(() => {
    const dial = document.getElementById("dial").getBoundingClientRect();
    const controls = document.querySelector(".timer-controls").getBoundingClientRect();
    return { dial, controls };
  });
  assert.ok(landscape.controls.left >= landscape.dial.right - 1, `controls sit beside dial on landscape 960x640: ${JSON.stringify(landscape)}`);
});
