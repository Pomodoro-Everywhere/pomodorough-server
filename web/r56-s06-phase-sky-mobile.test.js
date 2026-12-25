"use strict";

// R56-S06: .phase-sky (sun/moon) must stay visible on standard mobile
// phones at default 100% text size where .timer-machine .dial resolves to its
// 16rem..17.5rem range, while still hiding when enlarged text or narrow
// containers shrink .dial below the safe clearance threshold.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const appCss = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
const appHtml = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");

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

function readPhaseSkyThresholdRem() {
  const match = /@container\s*\(max-width:\s*([0-9.]+)rem\)\s*\{\s*\.phase-sky\s*\{\s*display:\s*none;\s*\}\s*\}/.exec(appCss);
  assert.ok(match, "a rem-based @container rule hides .phase-sky when cramped");
  return Number(match[1]);
}

function readMobileDialClampRem() {
  const mobileBlock = extractBlock(appCss, "@media (max-width: 640px)");
  const dialRule = extractBlock(mobileBlock, ".timer-machine .dial");
  const match = /width:\s*min\(100%,\s*clamp\(([0-9.]+)rem,\s*([0-9.]+)svh,\s*([0-9.]+)rem\)\)\s*;/.exec(dialRule);
  assert.ok(match, "mobile .timer-machine .dial uses min(100%, clamp(minRem, svh, maxRem))");
  return { minRem: Number(match[1]), svhPct: Number(match[2]) / 100, maxRem: Number(match[3]) };
}

function mobileDialWidthRem(vw, svh, rootPx, clamp) {
  const mainInner = vw - 2 * 0.75 * rootPx;
  const machinePad = Math.min(0.7 * rootPx, 0.08 * mainInner);
  const machineInner = mainInner - 2 * machinePad;
  const clamped = Math.max(clamp.minRem * rootPx, Math.min(clamp.svhPct * svh, clamp.maxRem * rootPx));
  return Math.min(machineInner, clamped) / rootPx;
}

test("R56-S06 phase-sky hide threshold sits strictly below the 16rem mobile dial floor", () => {
  const dialBlock = extractBlock(appCss, ".dial {");
  assert.match(dialBlock, /container-type:\s*inline-size\s*;/);

  const thresholdRem = readPhaseSkyThresholdRem();
  const clamp = readMobileDialClampRem();

  assert.equal(clamp.minRem, 16, "mobile dial floor remains 16rem");
  assert.ok(
    thresholdRem < clamp.minRem,
    `.phase-sky hide threshold (${thresholdRem}rem) must be below mobile dial floor (${clamp.minRem}rem)`
  );
  assert.ok(
    thresholdRem >= 14,
    `.phase-sky hide threshold (${thresholdRem}rem) must stay high enough to hide on 150%-200% cramped dials`
  );
});

test("R56-S06 keeps .phase-sky visible on 100% mobile iPhones and 320px viewports", () => {
  const thresholdRem = readPhaseSkyThresholdRem();
  const clamp = readMobileDialClampRem();
  const defaultPhones = [
    { name: "320px narrow mobile", vw: 320, svh: 560 },
    { name: "iPhone SE 2/3 Safari (375x667)", vw: 375, svh: 553 },
    { name: "iPhone SE 2/3 PWA (375x667)", vw: 375, svh: 667 },
    { name: "iPhone 12/13 mini Safari (375x812)", vw: 375, svh: 635 },
    { name: "iPhone 13/14 Safari (390x844)", vw: 390, svh: 663 },
    { name: "iPhone 15/16 Safari (393x852)", vw: 393, svh: 659 }
  ];

  for (const phone of defaultPhones) {
    const dialRem = mobileDialWidthRem(phone.vw, phone.svh, 16, clamp);
    assert.ok(dialRem >= 16 && dialRem <= 17.6, `${phone.name} resolves to 16..17.6rem (got ${dialRem.toFixed(2)}rem)`);
    assert.ok(
      dialRem > thresholdRem,
      `${phone.name} (${dialRem.toFixed(2)}rem) must exceed hide threshold (${thresholdRem}rem) so .phase-sky stays visible`
    );
  }
});

test("R56-S06 still hides .phase-sky when text enlargement cramps the dial", () => {
  const thresholdRem = readPhaseSkyThresholdRem();
  const clamp = readMobileDialClampRem();
  const crampedCases = [
    { name: "320px at 150% text", vw: 320, svh: 560, rootPx: 24 },
    { name: "iPhone SE 375px at 150% text", vw: 375, svh: 553, rootPx: 24 },
    { name: "iPhone 15/16 393px at 150% text", vw: 393, svh: 659, rootPx: 24 },
    { name: "320px at 200% text", vw: 320, svh: 560, rootPx: 32 },
    { name: "iPhone SE 375px at 200% text", vw: 375, svh: 553, rootPx: 32 },
    { name: "iPhone 15/16 393px at 200% text", vw: 393, svh: 659, rootPx: 32 }
  ];

  for (const scenario of crampedCases) {
    const dialRem = mobileDialWidthRem(scenario.vw, scenario.svh, scenario.rootPx, clamp);
    assert.ok(
      dialRem <= thresholdRem,
      `${scenario.name} (${dialRem.toFixed(2)}rem) must trigger @container (max-width: ${thresholdRem}rem) to hide .phase-sky`
    );
  }
});

test("R56-S06 16rem mobile dial clears the zenith sun/moon disc and preserves HTML markup", () => {
  // The dial spec's disc fills the 100-unit face. At its zenith the sun is
  // topRise units above the center, with radius sunRadius.
  const { orbit, light } = require("./dial-spec.js");
  const sunZenithBottomRatio = (orbit.centerY - orbit.topRise + light.sunRadius) / 100;
  const dialRem = 16;
  const digitsRem = Math.min(3.5, 0.21 * dialRem) * 1.08;
  const runningContentRem = 0.875 * 1.35 + digitsRem + (0.4 + 0.8125 * 1.35) + (0.45 + 0.8 * 1.35);
  const phaseTopRatio = (dialRem - runningContentRem) / 2 / dialRem;

  assert.ok(
    phaseTopRatio > sunZenithBottomRatio,
    `at 16rem mobile dial, .dial-phase top (${(phaseTopRatio * 100).toFixed(1)}%) clears zenith sky (${(sunZenithBottomRatio * 100).toFixed(1)}%)`
  );
  assert.match(appHtml, /<g class="phase-sky"[\s\S]*?class="sun"[\s\S]*?class="moon"/);
});
