"use strict";

// R56-S08: #syncStatus must remain mounted in the accessibility tree across
// every sync state (never display: none) so screen readers announce updates
// reliably, and visible sync problems (error, offline, conflict) must sit in
// normal flow inside .notice-stack instead of floating over .timer-machine or
// .task-form via position: absolute; top: 100%.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { loadCore, snapshot, seedMeta } = require("./test/account-ownership-fixture.js");
const { viewFixture } = require("./test/ux-view-fixture.js");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
const appHtml = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");

const HEALTHY_STATES = Object.freeze(["loading", "synced", "syncing"]);
const PROBLEM_STATES = Object.freeze(["error", "offline", "conflict"]);

function extractBlock(css, marker) {
  const start = css.indexOf(marker);
  assert.notEqual(start, -1, `${marker} exists`);
  const open = css.indexOf("{", start);
  assert.ok(open > start, `${marker} opens a block`);
  let depth = 0;
  for (let i = open; i < css.length; i += 1) {
    if (css[i] === "{") depth += 1;
    if (css[i] === "}") {
      depth -= 1;
      if (depth === 0) return css.slice(open + 1, i);
    }
  }
  throw new Error(`unterminated block for ${marker}`);
}

function styledAppDom(t) {
  const syncRules = [
    ".sync-status {",
    ".sync-status:not([data-state=\"error\"], [data-state=\"offline\"], [data-state=\"conflict\"]) {"
  ].map((marker) => `${marker}${extractBlock(appCss, marker)}}`).join("\n");
  const html = appHtml.replace("</head>", `<style>${syncRules}</style></head>`);
  const dom = new JSDOM(html, { url: "https://local.test/app" });
  t.after(() => dom.window.close());
  return dom;
}

test("R56-S08 .sync-status CSS never uses display: none or position: absolute; top: 100%", () => {
  const baseBlock = extractBlock(appCss, ".sync-status {");
  const hiddenSelector = '.sync-status:not([data-state="error"], [data-state="offline"], [data-state="conflict"]) {';
  const hiddenBlock = extractBlock(appCss, hiddenSelector);

  for (const [label, block] of [[".sync-status", baseBlock], [hiddenSelector, hiddenBlock]]) {
    assert.doesNotMatch(block, /display:\s*none/, `${label} must not toggle display: none`);
    assert.doesNotMatch(block, /visibility:\s*hidden/, `${label} must not hide from the accessibility tree`);
    assert.doesNotMatch(block, /top:\s*100%/, `${label} must not float below .notice-stack at top: 100%`);
  }

  assert.match(baseBlock, /display:\s*flex;/);
  assert.match(baseBlock, /position:\s*static;/);
  assert.doesNotMatch(baseBlock, /position:\s*absolute/, "visible .sync-status must stay in normal flow");
  assert.doesNotMatch(baseBlock, /pointer-events:\s*none/, "visible .sync-status must not float over controls");
  assert.match(hiddenBlock, /clip-path:\s*inset\(50%\);/);
  assert.match(hiddenBlock, /overflow:\s*hidden;/);
});

test("R56-S08 #syncStatus stays mounted in the accessibility tree and sits in-flow for problem states", (t) => {
  const dom = styledAppDom(t);
  const { document, getComputedStyle } = dom.window;
  const syncStatus = document.getElementById("syncStatus");
  assert.equal(syncStatus.getAttribute("role"), "status");
  assert.equal(syncStatus.getAttribute("aria-live"), "polite");
  assert.equal(syncStatus.hidden, false);

  for (const state of HEALTHY_STATES) {
    syncStatus.dataset.state = state;
    const style = getComputedStyle(syncStatus);
    assert.notEqual(style.display, "none", `${state} must keep #syncStatus mounted`);
    assert.notEqual(style.visibility, "hidden", `${state} must keep #syncStatus exposed to screen readers`);
    assert.equal(style.width, "1px", `${state} visually collapses #syncStatus`);
    assert.equal(style.height, "1px", `${state} takes no visual height`);
    assert.equal(style.overflow, "hidden");
  }

  for (const state of PROBLEM_STATES) {
    syncStatus.dataset.state = state;
    const style = getComputedStyle(syncStatus);
    assert.equal(style.display, "flex", `${state} displays #syncStatus as flex`);
    assert.equal(style.position, "static", `${state} keeps #syncStatus in normal flow`);
    assert.notEqual(style.top, "100%", `${state} does not float at top: 100%`);
    assert.notEqual(style.pointerEvents, "none", `${state} sits in-flow instead of floating with pointer-events: none`);
  }
});

test("R56-S08 view transitions keep #syncStatus mounted and update sticky scroll padding", async (t) => {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  await seedMeta(current.use.database(), { snapshot: snapshot("account-A") });
  await current.use.reloadPersistedState();
  current.view.render();

  const { syncStatus, syncStatusText, noticeStack } = current.elements;
  let stackHeight = 0;
  noticeStack.getBoundingClientRect = () => ({ height: stackHeight });

  assert.equal(syncStatus.dataset.state, "synced");
  assert.equal(syncStatus.hidden, false);
  assert.equal(syncStatusText.textContent, "In sync");

  stackHeight = 44;
  current.state.retrying = true;
  current.view.renderSyncStatus();
  assert.equal(syncStatus.dataset.state, "error");
  assert.equal(syncStatus.hidden, false);
  assert.equal(syncStatusText.textContent, "Retrying sync");
  assert.equal(current.document.documentElement.style.scrollPaddingTop, "44px");

  stackHeight = 0;
  current.state.retrying = false;
  current.view.renderSyncStatus();
  assert.equal(syncStatus.dataset.state, "synced");
  assert.equal(syncStatus.hidden, false);
  assert.equal(current.document.documentElement.style.scrollPaddingTop, "");
});
