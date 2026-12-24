"use strict";

// R56-S08: #syncStatus must remain mounted in the accessibility tree across
// every sync state (never display: none) so screen readers read it reliably.
// Quiet sync (DESIGN 4) moved it out of .notice-stack into Settings, section
// Sync, so no sync state floats over .timer-machine or .task-form; problems
// the user must act on reach the page only through the in-flow #syncAttention.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");
const { loadCore, snapshot, seedMeta } = require("./test/account-ownership-fixture.js");
const { viewFixture } = require("./test/ux-view-fixture.js");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
const appHtml = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");

const HEALTHY_STATES = Object.freeze(["loading", "synced", "syncing", "local"]);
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
  const syncRules = [".sync-status {", ".sync-attention {"]
    .map((marker) => `${marker}${extractBlock(appCss, marker)}}`).join("\n");
  const html = appHtml.replace("</head>", `<style>${syncRules}</style></head>`);
  const dom = new JSDOM(html, { url: "https://local.test/app" });
  t.after(() => dom.window.close());
  return dom;
}

test("R56-S08 .sync-status CSS never uses display: none or position: absolute; top: 100%", () => {
  const baseBlock = extractBlock(appCss, ".sync-status {");
  const attentionBlock = extractBlock(appCss, ".sync-attention {");
  for (const [label, block] of [[".sync-status", baseBlock], [".sync-attention", attentionBlock]]) {
    assert.doesNotMatch(block, /display:\s*none/, `${label} must not toggle display: none`);
    assert.doesNotMatch(block, /visibility:\s*hidden/, `${label} must not hide from the accessibility tree`);
    assert.doesNotMatch(block, /top:\s*100%/, `${label} must not float at top: 100%`);
    assert.doesNotMatch(block, /position:\s*(absolute|fixed|sticky)/, `${label} must stay in normal flow`);
    assert.doesNotMatch(block, /pointer-events:\s*none/, `${label} must not float over controls`);
  }
  assert.match(baseBlock, /display:\s*flex;/);
  assert.match(baseBlock, /position:\s*static;/);
  assert.doesNotMatch(appCss, /\.sync-status:not\(/, "no state styles the status as a page banner any more");
});

test("R56-S08 #syncStatus stays mounted in Settings and never sits in the notice stack", (t) => {
  const dom = styledAppDom(t);
  const { document, getComputedStyle } = dom.window;
  const syncStatus = document.getElementById("syncStatus");
  assert.equal(syncStatus.getAttribute("role"), "status");
  assert.equal(syncStatus.hidden, false);
  assert.equal(syncStatus.closest("#noticeStack"), null, "the sync status left the sticky notice stack");
  assert.equal(syncStatus.closest("#syncSettings")?.closest("#durationForm")?.id, "durationForm");
  const attention = document.getElementById("syncAttention");
  assert.equal(attention.parentElement.tagName, "MAIN", "the sync message sits in the page flow");
  assert.equal(attention.closest("#noticeStack"), null);

  for (const state of [...HEALTHY_STATES, ...PROBLEM_STATES]) {
    syncStatus.dataset.state = state;
    const style = getComputedStyle(syncStatus);
    assert.equal(style.display, "flex", `${state} keeps #syncStatus mounted`);
    assert.notEqual(style.visibility, "hidden", `${state} keeps #syncStatus exposed to screen readers`);
    assert.equal(style.position, "static", `${state} keeps #syncStatus in normal flow`);
    assert.notEqual(style.top, "100%", `${state} does not float at top: 100%`);
    assert.notEqual(style.pointerEvents, "none");
  }
});

test("R56-S08 view transitions keep #syncStatus mounted and leave the sticky scroll padding alone", async (t) => {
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
  assert.equal(current.document.documentElement.style.scrollPaddingTop, "",
    "a sync state change no longer resizes the notice stack");
  assert.equal(current.elements.syncAttention.hidden, true, "retrying is a quiet state");

  stackHeight = 0;
  current.state.retrying = false;
  current.view.renderSyncStatus();
  assert.equal(syncStatus.dataset.state, "synced");
  assert.equal(syncStatus.hidden, false);
  assert.equal(current.document.documentElement.style.scrollPaddingTop, "");
});
