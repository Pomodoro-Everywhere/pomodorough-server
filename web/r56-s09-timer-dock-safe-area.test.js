"use strict";

// R56-S09: when fixed mobile bottom tabs are active at max-width: 640px,
// .screen-nav already pads for env(safe-area-inset-bottom) and --bottom-tabs
// includes that full height. .timer-dock sits above .screen-nav and must not
// double-count env(safe-area-inset-bottom), while non-mobile and static-nav
// layouts keep the bottom safe-area inset on the sticky dock.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");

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

test("R56-S09 base .timer-dock preserves bottom safe-area inset for non-mobile and dual-segment layouts", () => {
  const baseDock = extractBlock(appCss, "\n.timer-dock {");
  assert.match(baseDock, /position:\s*sticky\s*;/);
  assert.match(baseDock, /bottom:\s*var\(--bottom-tabs,\s*0px\)\s*;/);
  assert.match(baseDock, /calc\(0\.6rem \+ env\(safe-area-inset-bottom,\s*0px\)\)/);
  assert.match(baseDock, /env\(safe-area-inset-left,\s*0px\)/);
  assert.match(baseDock, /env\(safe-area-inset-right,\s*0px\)/);

  const dualSegment = extractBlock(appCss, "@media (horizontal-viewport-segments: 2)");
  const dualDock = extractBlock(dualSegment, ".timer-dock:not(.timer-dock-inline)");
  assert.doesNotMatch(dualDock, /padding-bottom\s*:/, "dual-segment dock inherits base safe-area bottom padding");
});

test("R56-S09 mobile @media (max-width: 640px) omits duplicate safe-area-inset-bottom on .timer-dock", () => {
  const mobileBlock = extractBlock(appCss, "@media (max-width: 640px)");
  const mobileNav = extractBlock(mobileBlock, ".screen-nav {");
  assert.match(mobileNav, /position:\s*fixed\s*;/);
  assert.match(mobileNav, /bottom:\s*0\s*;/);
  assert.match(mobileNav, /env\(safe-area-inset-bottom,\s*0px\)/);

  const mobileDock = extractBlock(mobileBlock, ".timer-dock {");
  assert.match(mobileDock, /padding-bottom:\s*0\.6rem\s*;/);
  assert.doesNotMatch(
    mobileDock,
    /env\(safe-area-inset-bottom/,
    "dock above fixed mobile tabs must not repeat safe-area-inset-bottom"
  );
});

test("R56-S09 short-landscape static-nav fallback restores safe-area inset for sticky dock only", () => {
  const shortMobile = extractBlock(appCss, "@media (max-width: 640px) and (max-height: 24rem)");
  const shortNav = extractBlock(shortMobile, ".screen-nav {");
  assert.match(shortNav, /position:\s*static\s*;/);

  const shortDock = extractBlock(shortMobile, ".timer-dock:not(.timer-dock-inline)");
  assert.match(shortDock, /padding-bottom:\s*calc\(0\.6rem \+ env\(safe-area-inset-bottom,\s*0px\)\)\s*;/);

  const inlineDock = extractBlock(appCss, "\n.timer-dock-inline {");
  assert.match(inlineDock, /padding:\s*0\.6rem clamp\(0\.9rem,\s*4vw,\s*4\.5rem\)\s*;/);
  assert.doesNotMatch(inlineDock, /env\(safe-area-inset-bottom/);
});
