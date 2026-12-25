"use strict";

// R56-S04: dark mode .duration-preview (and .durations > small) must use
// var(--subtle) so contrast against dark .recipe-rail (--surface) meets WCAG
// 2.1 AA (>= 4.5:1) without regressing light mode or forced-colors mode.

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

function subtleSelectorsIn(darkBlock) {
  const match = /([^{}]+)\{\s*color:\s*var\(--subtle\);\s*\}/.exec(darkBlock);
  assert.ok(match, "dark mode defines a color: var(--subtle) rule");
  return match[1].split(",").map((selector) => selector.trim()).filter(Boolean);
}

test("R56-S04 dark mode overrides .duration-preview and .durations > small to var(--subtle)", () => {
  const darkBlock = extractBlock(appCss, "@media (prefers-color-scheme: dark)");
  const selectors = subtleSelectorsIn(darkBlock);
  assert.ok(selectors.includes(".duration-preview"), ".duration-preview must use var(--subtle) in dark mode");
  assert.ok(selectors.includes(".durations > small"), ".durations > small must use var(--subtle) in dark mode");
  assert.match(darkBlock, /\.recipe-rail\s*\{[^}]*background:\s*var\(--surface\)/);
});

test("R56-S04 dark-mode .duration-preview and .durations > small meet WCAG 2.1 AA contrast", () => {
  const lightRoot = (extractBlock(dialSpecCss, ":root") + extractBlock(appCss, ":root"));
  const darkBlock = extractBlock(appCss, "@media (prefers-color-scheme: dark)");
  const darkRoot = extractBlock(darkBlock, ":root");

  const darkSurface = resolveColorToken(darkRoot, lightRoot, "var(--surface)");
  const darkSubtle = resolveColorToken(darkRoot, lightRoot, "var(--subtle)");
  const muted = resolveColorToken(lightRoot, lightRoot, "var(--muted)");

  assert.ok(
    contrastRatio(muted, darkSurface) < 4.5,
    `regression anchor: dark --muted (${muted}) on --surface (${darkSurface}) fails AA`
  );
  const ratio = contrastRatio(darkSubtle, darkSurface);
  assert.ok(
    ratio >= 4.5,
    `dark --subtle (${darkSubtle}) on --surface (${darkSurface}) must be >= 4.5:1, got ${ratio.toFixed(2)}:1`
  );
});

test("R56-S04 light mode and forced-colors mode remain intact", () => {
  const lightRoot = (extractBlock(dialSpecCss, ":root") + extractBlock(appCss, ":root"));
  const lightSurface = resolveColorToken(lightRoot, lightRoot, "var(--surface)");
  const lightMuted = resolveColorToken(lightRoot, lightRoot, "var(--muted)");
  assert.match(
    appCss,
    /\.duration-preview,\s*\.durations > small\s*\{[^}]*color:\s*var\(--muted\)/
  );
  assert.ok(
    contrastRatio(lightMuted, lightSurface) >= 4.5,
    `light --muted (${lightMuted}) on --surface (${lightSurface}) must stay >= 4.5:1`
  );

  const forcedBlock = extractBlock(appCss, "@media (forced-colors: active)");
  assert.doesNotMatch(forcedBlock, /\.duration-preview|\.durations\s*>\s*small/);
  assert.match(appHtml, /<details class="durations"[^>]*>[\s\S]*?<span class="duration-preview"/);
});
