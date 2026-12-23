"use strict";

// R56-S05: running-timer focus-mode active-tab rule must use scheme-aware
// var(--surface-alt) and var(--page-text) so both light and dark modes stay
// subdued against .screen-nav (--surface) with >= 4.5:1 contrast while keeping
// forced-colors: active intact.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
// The brand tokens (--porcelain, --muted, --sky) live in the generated dial-spec.css.
const dialSpecCss = fs.readFileSync(path.join(__dirname, "dial-spec.css"), "utf8");
const appHtml = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");

function relativeLuminance(hex) {
  const digits = hex.replace("#", "");
  const rgb = [0, 2, 4].map((offset) => parseInt(digits.slice(offset, offset + 2), 16) / 255);
  const linear = rgb.map((c) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)));
  return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
}

function contrastRatio(fg, bg) {
  const hi = Math.max(relativeLuminance(fg), relativeLuminance(bg));
  const lo = Math.min(relativeLuminance(fg), relativeLuminance(bg));
  return (hi + 0.05) / (lo + 0.05);
}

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

function readToken(block, name) {
  const match = new RegExp(`${name}:\\s*([^;]+);`).exec(block);
  assert.ok(match, `token ${name} exists`);
  return match[1].trim();
}

function resolveColorToken(block, fallbackBlock, value) {
  const varMatch = /^var\((--[^)]+)\)$/.exec(value);
  if (!varMatch) return value.toLowerCase();
  const tokenName = varMatch[1];
  const local = new RegExp(`${tokenName}:\\s*([^;]+);`).exec(block);
  const raw = local ? local[1].trim() : readToken(fallbackBlock, tokenName);
  return resolveColorToken(block, fallbackBlock, raw);
}

function extractRunningTabRule(forcedNoneBlock) {
  const match = /main:has\(#timerScreen:not\(\[hidden\]\)\s+\.dial\[data-status="running"\]\):not\(:has\(\.durations\[open\]\)\)\s+\.screen-nav:not\(:hover,\s*:focus-within\)\s+button\[aria-selected="true"\]\s*\{([^}]*)\}/.exec(
    forcedNoneBlock
  );
  assert.ok(match, "running-timer active-tab rule exists inside @media (forced-colors: none)");
  return match[1];
}

test("R56-S05 running-timer active tab uses scheme-aware surface-alt and page-text tokens", () => {
  const forcedNoneBlock = extractBlock(appCss, "@media (forced-colors: none)");
  const tabRule = extractRunningTabRule(forcedNoneBlock);

  assert.match(tabRule, /background:\s*var\(--surface-alt\)\s*;/);
  assert.match(tabRule, /color:\s*var\(--page-text\)\s*;/);
  assert.doesNotMatch(tabRule, /var\(--sky\)|var\(--track\)/);
  assert.match(
    forcedNoneBlock,
    /main:has\(#timerScreen:not\(\[hidden\]\)\s+\.dial\[data-status="running"\]\):not\(:has\(\.durations\[open\]\)\)\s+\.screen-nav:not\(:hover,\s*:focus-within\)\s+button\[aria-selected="true"\]\s+svg\s*\{[^}]*color:\s*currentColor\s*;/
  );
});

test("R56-S05 light and dark running-timer active tab achieve >= 4.5:1 contrast on subdued surfaces", () => {
  const lightRoot = (extractBlock(dialSpecCss, ":root") + extractBlock(appCss, ":root"));
  const darkBlock = extractBlock(appCss, "@media (prefers-color-scheme: dark)");
  const darkRoot = extractBlock(darkBlock, ":root");

  const lightSurface = resolveColorToken(lightRoot, lightRoot, "var(--surface)");
  const lightBg = resolveColorToken(lightRoot, lightRoot, "var(--surface-alt)");
  const lightFg = resolveColorToken(lightRoot, lightRoot, "var(--page-text)");
  const lightRatio = contrastRatio(lightFg, lightBg);

  assert.ok(
    lightRatio >= 4.5,
    `light --page-text (${lightFg}) on --surface-alt (${lightBg}) must be >= 4.5:1, got ${lightRatio.toFixed(2)}:1`
  );
  assert.ok(
    relativeLuminance(lightBg) < relativeLuminance(lightSurface) && relativeLuminance(lightBg) > 0.5,
    `light --surface-alt (${lightBg}) must stay softly recessed against --surface (${lightSurface})`
  );

  const darkSurface = resolveColorToken(darkRoot, lightRoot, "var(--surface)");
  const darkBg = resolveColorToken(darkRoot, lightRoot, "var(--surface-alt)");
  const darkFg = resolveColorToken(darkRoot, lightRoot, "var(--page-text)");
  const sky = resolveColorToken(lightRoot, lightRoot, "var(--sky)");
  const darkRatio = contrastRatio(darkFg, darkBg);

  assert.ok(
    relativeLuminance(sky) > 0.7 && relativeLuminance(darkSurface) < 0.05,
    `regression anchor: --sky (${sky}) is glaringly light against dark --surface (${darkSurface})`
  );
  assert.ok(
    darkRatio >= 4.5,
    `dark --page-text (${darkFg}) on --surface-alt (${darkBg}) must be >= 4.5:1, got ${darkRatio.toFixed(2)}:1`
  );
  assert.ok(
    relativeLuminance(darkBg) < relativeLuminance(darkSurface) && relativeLuminance(darkBg) < 0.05,
    `dark --surface-alt (${darkBg}) must stay subdued and dark against --surface (${darkSurface})`
  );
});

test("R56-S05 forced-colors active rule and HTML structure remain intact", () => {
  const forcedBlock = extractBlock(appCss, "@media (forced-colors: active)");
  assert.match(
    forcedBlock,
    /\.screen-nav button\[aria-selected="true"\],\s*\.phase-button\[aria-pressed="true"\]\s*\{[^}]*color:\s*HighlightText;[^}]*background:\s*Highlight;/
  );
  assert.match(appHtml, /<nav class="screen-nav"[\s\S]*?<button id="timerTab"[^>]*aria-selected="true"/);
  assert.match(appHtml, /<div id="timerScreen"[\s\S]*?<div id="dial" class="dial" data-status="idle">[\s\S]*?<details class="durations"/);
});
