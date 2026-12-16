"use strict";

// R55-W18 and R55-W19 in a real browser, through the task list and the
// composer. Storage is wrapped in the page only to fail or hold chosen task
// intents; everything else is the shipped PWA against the test server.

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { chromium } = require(process.env.POMODOROUGH_PLAYWRIGHT_MODULE || "playwright");
const fixture = JSON.parse(readFileSync(0, "utf8"));

const WAIT = { timeout: 15_000, polling: 100 };
const SAVE_FAILED = "Task change could not be saved. Try again.";
const PRINTABLE = "Enter a printable task name.";

async function authenticatedContext(browser) {
  const context = await browser.newContext({ serviceWorkers: "allow", bypassCSP: false, ignoreHTTPSErrors: true });
  await context.addCookies([
    { name: fixture.sessionCookie, value: fixture.sessionToken, httpOnly: true },
    { name: fixture.csrfCookie, value: fixture.csrfToken, httpOnly: false }
  ].map((cookie) => ({ ...cookie, url: `${fixture.url}/`, secure: true, sameSite: "Lax" })));
  await context.addInitScript(() => { window.PomodoroughAppTest = { disableAutoStart: false }; });
  // sync-storage.js publishes a frozen API. The page gets an unfrozen copy so
  // setStorageMethodForTest can wrap one method; every method is the shipped one.
  await context.addInitScript(() => {
    let storage;
    Object.defineProperty(window, "PomodoroughStorage", { configurable: true,
      get: () => storage, set: (api) => { storage = Object.assign({}, api); } });
  });
  // No scene signs out; this keeps any navigation away from the real sign-in provider.
  await context.route((url) => url.pathname === "/auth/google/start",
    (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<title>signed out</title>" }));
  return context;
}

async function waitForReady(page) {
  await page.waitForFunction(() => window.PomodoroughAppTest?.state?.ready
    && !window.PomodoroughAppTest.state.bootstrapBlocked, null, WAIT);
}

function waitForIdle(page) {
  return page.waitForFunction(() => {
    const state = window.PomodoroughAppTest.state;
    return !state.actionLocked && !state.syncing && state.pending.length + state.pendingTaskOperations.length === 0;
  }, null, WAIT);
}

// `window.r55Steer.rule(intent)` returns "fail", a promise to wait for
// (resolving to "fail" fails the save), or nothing to save. The notice text
// node is observed so each shown notice counts as one announcement and a
// silent clear counts none.
async function installSteering(page) {
  await page.evaluate(() => {
    const plan = window.PomodoroughStorage.planWorkspaceMutation;
    const steer = { rule: () => null, announcements: 0 };
    window.r55Steer = steer;
    window.PomodoroughAppTest.setStorageMethodForTest("planWorkspaceMutation", async (database, input) => {
      const step = await steer.rule(input.intent || {});
      if (step === "fail") throw new Error("QuotaExceededError: injected");
      return plan(database, input);
    });
    const observer = new MutationObserver((records) => {
      steer.announcements += records.filter((record) => record.type === "childList").length;
    });
    observer.observe(document.getElementById("noticeText"), { childList: true });
    steer.countAnnouncements = () => {
      steer.announcements += observer.takeRecords().filter((record) => record.type === "childList").length;
      return steer.announcements;
    };
  });
}

function failRenames(page, failing) {
  return page.evaluate((kinds) => {
    window.r55Steer.rule = (intent) => (kinds.includes(intent.kind) ? "fail" : null);
  }, failing);
}

// Holds the next add until window.r55ReleaseAdd(outcome) runs.
function holdNextAdd(page) {
  return page.evaluate(() => {
    let pending = true;
    const held = new Promise((resolve) => { window.r55ReleaseAdd = resolve; });
    window.r55Steer.rule = (intent) => {
      if (!pending || intent.kind !== "addAndSelectTask") return null;
      pending = false;
      return held;
    };
  });
}

function shownNotice(page) {
  return page.evaluate(() => {
    const notice = document.getElementById("notice");
    if (notice.hidden) return null;
    return { text: document.getElementById("noticeText").textContent, role: notice.getAttribute("role") };
  });
}

async function assertNotice(page, text, label) {
  const shown = await shownNotice(page);
  assert.deepEqual(shown && shown.text, text, label);
  if (text) assert.equal(shown.role, "alert", `${label}: announced`);
}

function announcements(page) {
  return page.evaluate(() => window.r55Steer.countAnnouncements());
}

function taskRow(page, title) {
  return page.locator(".task-row", { has: page.locator("strong.task-name", { hasText: new RegExp(`^${title}$`) }) });
}

async function addTask(page, title) {
  await page.locator("#taskInput").fill(title);
  await page.locator("#taskInput").press("Enter");
}

async function renameTask(page, title, draft) {
  const row = taskRow(page, title);
  if (await row.locator(".task-rename").isHidden()) await row.locator(".task-more").click();
  await row.locator(".task-rename").click();
  const input = page.locator(".task-rename-input");
  await input.fill(draft);
  await input.press("Enter");
  await page.waitForFunction(() => !document.querySelector(".task-rename-input"), null, WAIT);
}

async function settledAdd(page, title) {
  await addTask(page, title);
  await taskRow(page, title).waitFor(WAIT);
  await waitForIdle(page);
}

async function openPage(browser, t) {
  const context = await authenticatedContext(browser);
  t.after(() => context.close());
  const page = await context.newPage();
  const response = await page.goto(`${fixture.url}/app`);
  assert.equal(response.status(), 200);
  await waitForReady(page);
  await waitForIdle(page);
  await page.locator("[data-screen-button='tasks']").click();
  await installSteering(page);
  return page;
}

async function twoFailuresThenRetries(page) {
  await settledAdd(page, "Alpha");
  await settledAdd(page, "Beta");
  await failRenames(page, ["renameTask"]);
  await renameTask(page, "Alpha", "Alpha 2");
  await waitForIdle(page);
  await renameTask(page, "Beta", "Beta 2");
  await waitForIdle(page);
  await assertNotice(page, SAVE_FAILED, "both renames failed");
  await failRenames(page, []);
  await renameTask(page, "Alpha", "Alpha 2");
  await taskRow(page, "Alpha 2").waitFor(WAIT);
  await waitForIdle(page);
  await assertNotice(page, SAVE_FAILED, "Beta's rename is still not saved");
  await renameTask(page, "Beta", "Beta 2");
  await taskRow(page, "Beta 2").waitFor(WAIT);
  await waitForIdle(page);
  await assertNotice(page, null, "both retries saved");
  assert.equal(await announcements(page), 2, "one announcement per failure, none per clear");
}

async function lateAddKeepsNewerBlankNotice(page) {
  const before = await announcements(page);
  await holdNextAdd(page);
  await addTask(page, "Gamma");
  await renameTask(page, "Alpha 2", "   ");
  await assertNotice(page, PRINTABLE, "blank rename refused");
  await page.evaluate(() => window.r55ReleaseAdd(null));
  await taskRow(page, "Gamma").waitFor(WAIT);
  await waitForIdle(page);
  await assertNotice(page, PRINTABLE, "the blank-name notice came after the add was submitted");
  assert.equal(await announcements(page), before + 1);
}

async function addFailsAfterBlankEdit(page) {
  const before = await announcements(page);
  await holdNextAdd(page);
  await addTask(page, "Delta");
  await renameTask(page, "Beta 2", "   ");
  await assertNotice(page, PRINTABLE, "blank rename refused");
  await page.evaluate(() => window.r55ReleaseAdd("fail"));
  await page.waitForFunction((text) => document.getElementById("noticeText").textContent === text, SAVE_FAILED, WAIT);
  await waitForIdle(page);
  await assertNotice(page, SAVE_FAILED, "the add failure replaces the blank-name notice");
  assert.equal(await taskRow(page, "Delta").count(), 0, "the add did not save");
  await settledAdd(page, "Delta");
  await assertNotice(page, null, "the failure came before this add was submitted");
  assert.equal(await announcements(page), before + 2);
}

test("R55-W18 and R55-W19 task notices in Chromium", { timeout: 180_000 }, async (t) => {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  console.log(`Browser ${browser.version()}`);
  const page = await openPage(browser, t);
  await t.test("R55-W18 two tasks fail, then one retry saves: the other failure stays until its own retry", async () => {
    await twoFailuresThenRetries(page);
  });
  await t.test("R55-W19 add submitted, blank edit, add resolves: the newer blank-name notice stays", async () => {
    await lateAddKeepsNewerBlankNotice(page);
  });
  await t.test("R55-W19 add fails after a blank edit: announced, then answered by the next saved add", async () => {
    await addFailsAfterBlankEdit(page);
  });
});
