"use strict";

// R56-S10: on narrow dual-segment viewports (<= 640px with
// horizontal-viewport-segments: 2), the single-screen mobile fixed bottom-bar
// rule must not hijack .screen-nav or strip .timer-dock safe-area padding.
// Standard single-screen <= 640px browsers still receive the fixed bottom bar.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
const appHtml = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");
const viewModule = require("./app-view.js");

function extractBlock(css, marker, from = 0) {
  const start = css.indexOf(marker, from);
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

function measureBottomTabsTransition(t, dir, navHeight) {
  const dom = new JSDOM(appHtml, { url: "https://pomodorough.test/app", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  const { document } = dom.window;
  document.documentElement.dir = dir;
  const nav = document.querySelector(".screen-nav");
  assert.equal(nav.parentElement.tagName, "MAIN", ".screen-nav stays inside first-segment <main>");
  nav.getBoundingClientRect = () => ({ height: navHeight });
  let navPosition = "fixed";
  const baseComputed = dom.window.getComputedStyle.bind(dom.window);
  dom.window.getComputedStyle = (el) => (el === nav ? { position: navPosition } : baseComputed(el));
  const elements = Object.fromEntries([...document.querySelectorAll("[id]")].map((el) => [el.id, el]));
  const view = viewModule.create({
    state: { activeScreen: "timer" },
    external: { host: dom.window, elements },
    use: {}
  });
  view.watchTimerDock();
  const whenFixed = document.documentElement.style.getPropertyValue("--bottom-tabs");
  navPosition = "static";
  dom.window.dispatchEvent(new dom.window.Event("resize"));
  const whenStatic = document.documentElement.style.getPropertyValue("--bottom-tabs");
  return { whenFixed, whenStatic };
}

test("R56-S10 dual-segment narrow override follows all @media (max-width: 640px) rules", () => {
  const mobileFixedPos = appCss.indexOf("@media (max-width: 640px)");
  const shortMobilePos = appCss.indexOf("@media (max-width: 640px) and (max-height: 24rem)");
  const duoNarrowMarker = "@media (max-width: 640px) and (horizontal-viewport-segments: 2)";
  const duoNarrowPos = appCss.indexOf(duoNarrowMarker);

  assert.ok(mobileFixedPos >= 0, "standard mobile rule exists");
  assert.ok(shortMobilePos > mobileFixedPos, "short mobile fallback follows standard mobile rule");
  assert.ok(duoNarrowPos > shortMobilePos, "dual-segment narrow override follows all mobile rules");
  assert.doesNotMatch(
    appCss,
    /@media\s*\([^)]*max-width:\s*640px[^)]*horizontal-viewport-segments:\s*1/,
    "standard mobile tabs must not depend on horizontal-viewport-segments: 1 browser support"
  );
});

test("R56-S10 narrow dual-segment keeps .screen-nav in-flow in segment 0 for LTR and RTL", () => {
  const earlyDuo = extractBlock(appCss, "@media (horizontal-viewport-segments: 2)");
  const earlyMain = extractBlock(earlyDuo, "main {");
  assert.match(earlyMain, /width:\s*env\(viewport-segment-width 0 0,\s*100%\)\s*;/);
  assert.match(earlyMain, /margin:\s*0 auto 0 env\(viewport-segment-left 0 0,\s*0px\)\s*;/);
  assert.doesNotMatch(
    earlyDuo,
    /\.screen-nav\b/,
    "in-flow .screen-nav inside <main> must not double-apply segment width/margin"
  );

  const duoNarrow = extractBlock(appCss, "@media (max-width: 640px) and (horizontal-viewport-segments: 2)");
  const nav = extractBlock(duoNarrow, ".screen-nav {");
  assert.match(nav, /position:\s*static\s*;/);
  assert.match(nav, /inset:\s*auto\s*;/);
  assert.match(nav, /width:\s*auto\s*;/);
  assert.match(nav, /max-width:\s*100%\s*;/);
  assert.match(nav, /margin:\s*0 0 min\(2cqi,\s*1\.25rem\)\s*;/);
  assert.match(nav, /padding:\s*0\s*;/);
  assert.match(nav, /background:\s*transparent\s*;/);
  assert.match(nav, /box-shadow:\s*none\s*;/);

  const tablist = extractBlock(duoNarrow, '.screen-nav [role="tablist"] {');
  assert.match(tablist, /display:\s*flex\s*;/);
  assert.match(tablist, /width:\s*fit-content\s*;/);
  assert.match(tablist, /padding:\s*0\.25em\s*;/);
});

test("R56-S10 narrow dual-segment preserves .timer-dock segment-0 anchor and safe-area inset", () => {
  const duoNarrow = extractBlock(appCss, "@media (max-width: 640px) and (horizontal-viewport-segments: 2)");
  const dock = extractBlock(duoNarrow, ".timer-dock:not(.timer-dock-inline) {");
  assert.match(dock, /width:\s*env\(viewport-segment-width 0 0,\s*100%\)\s*;/);
  assert.match(dock, /max-width:\s*env\(viewport-segment-width 0 0,\s*100%\)\s*;/);
  assert.match(dock, /margin-left:\s*env\(viewport-segment-left 0 0,\s*0px\)\s*;/);
  assert.match(dock, /margin-right:\s*auto\s*;/);
  assert.match(dock, /padding-bottom:\s*calc\(0\.6rem \+ env\(safe-area-inset-bottom,\s*0px\)\)\s*;/);
});

test("R56-S10 standard <= 640px mobile keeps fixed bottom tabs while static dual-segment clears --bottom-tabs", (t) => {
  const mobile = extractBlock(appCss, "@media (max-width: 640px)");
  const mobileNav = extractBlock(mobile, ".screen-nav {");
  assert.match(mobileNav, /position:\s*fixed\s*;/);
  assert.match(mobileNav, /inset-inline:\s*0\s*;/);
  assert.match(mobileNav, /bottom:\s*0\s*;/);

  assert.deepEqual(measureBottomTabsTransition(t, "ltr", 58), { whenFixed: "58px", whenStatic: "0px" });
  assert.deepEqual(measureBottomTabsTransition(t, "rtl", 58), { whenFixed: "58px", whenStatic: "0px" });
});
