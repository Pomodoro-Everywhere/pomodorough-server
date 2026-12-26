"use strict";

// R56-S07: <summary class="rail-heading"> must share the global :focus-visible
// ring (3px solid var(--focus-ring), 4px offset) so keyboard navigation to the
// "Timer durations" disclosure renders a consistent, unclipped, high-contrast
// indicator in light, dark, and forced-colors modes.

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

function globalFocusVisibleRule(css) {
  const match = /([^{}]*button:focus-visible[^{}]*)\{([^}]*)\}/.exec(css);
  assert.ok(match, "global :focus-visible rule exists");
  return {
    selectors: match[1].split(",").map((selector) => selector.trim()).filter(Boolean),
    body: match[2]
  };
}

test("R56-S07 global :focus-visible rule includes summary:focus-visible with 3px solid var(--focus-ring)", () => {
  const { selectors, body } = globalFocusVisibleRule(appCss);
  for (const expected of [
    "button:focus-visible",
    "a:focus-visible",
    "input:focus-visible",
    "select:focus-visible",
    "summary:focus-visible"
  ]) {
    assert.ok(selectors.includes(expected), `global :focus-visible selector list must include ${expected}`);
  }
  assert.match(body, /outline:\s*3px solid var\(--focus-ring\);/);
  assert.match(body, /outline-offset:\s*4px;/);
});

test("R56-S07 summary:focus-visible meets >= 3:1 non-text contrast in light and dark modes", () => {
  const lightRoot = (extractBlock(dialSpecCss, ":root") + extractBlock(appCss, ":root"));
  const darkBlock = extractBlock(appCss, "@media (prefers-color-scheme: dark)");
  const darkRoot = extractBlock(darkBlock, ":root");

  const lightRing = resolveColorToken(lightRoot, lightRoot, "var(--focus-ring)");
  const lightSurface = resolveColorToken(lightRoot, lightRoot, "var(--porcelain)");
  const lightRatio = contrastRatio(lightRing, lightSurface);
  assert.ok(
    lightRatio >= 3,
    `light --focus-ring (${lightRing}) on .recipe-rail (${lightSurface}) must be >= 3:1, got ${lightRatio.toFixed(2)}:1`
  );

  const darkRing = resolveColorToken(darkRoot, lightRoot, "var(--focus-ring)");
  const darkSurface = resolveColorToken(darkRoot, lightRoot, "var(--surface)");
  const darkRatio = contrastRatio(darkRing, darkSurface);
  assert.ok(
    darkRatio >= 3,
    `dark --focus-ring (${darkRing}) on .recipe-rail (${darkSurface}) must be >= 3:1, got ${darkRatio.toFixed(2)}:1`
  );
});

test("R56-S07 .rail-heading and .recipe-rail keep the focus outline unclipped and forced-colors compatible", () => {
  const headingBlock = extractBlock(appCss, ".rail-heading {");
  const railBlock = extractBlock(appCss, ".recipe-rail {");
  for (const [label, block] of [[".rail-heading", headingBlock], [".recipe-rail", railBlock]]) {
    assert.doesNotMatch(block, /overflow:\s*hidden/, `${label} must not clip the outset focus ring`);
    assert.doesNotMatch(block, /clip-path:/, `${label} must not clip the outset focus ring`);
    assert.doesNotMatch(block, /outline:\s*none/, `${label} must not suppress the focus outline`);
    assert.doesNotMatch(block, /forced-color-adjust:\s*none/, `${label} must allow forced-colors outline adjustment`);
  }
  assert.match(railBlock, /padding:/, ".recipe-rail must retain padding around the outset focus ring");

  const forcedBlock = extractBlock(appCss, "@media (forced-colors: active)");
  assert.doesNotMatch(forcedBlock, /summary:focus-visible|\.rail-heading/);
  assert.match(appHtml, /<details class="durations"[^>]*>\s*<summary class="rail-heading">/);
});
