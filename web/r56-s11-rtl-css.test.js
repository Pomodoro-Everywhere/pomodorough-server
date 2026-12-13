"use strict";

// R56-S11: rail, dialog, notice, and task CSS must stay direction-safe in RTL
// (ar-XB) without changing LTR rendering.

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

test("R56-S11 .rail-heading::after chevron points down/up in both LTR and RTL", () => {
  const closed = extractBlock(appCss, ".rail-heading::after {");
  assert.match(closed, /border-right:\s*2px solid\s*;/);
  assert.match(closed, /border-bottom:\s*2px solid\s*;/);
  assert.match(closed, /transform:\s*rotate\(45deg\)\s*;/);
  assert.match(closed, /margin-inline-end:\s*0\.25em\s*;/);
  assert.doesNotMatch(closed, /border-inline-(?:start|end)\s*:/);

  const open = extractBlock(appCss, ".durations[open] .rail-heading::after {");
  assert.match(open, /transform:\s*rotate\(225deg\)\s*;/);
});

test("R56-S11 .task-selector-row select uses logical padding and inline-end alignment", () => {
  const select = extractBlock(appCss, ".task-selector-row select {");
  assert.match(select, /padding-block:\s*0\.65rem\s*;/);
  assert.match(select, /padding-inline:\s*0\.75rem 2\.3rem\s*;/);
  assert.match(select, /text-align:\s*end\s*;/);
  assert.doesNotMatch(select, /\bpadding:\s/);
  assert.doesNotMatch(select, /text-align:\s*(?:left|right)\b/);
});

test("R56-S11 .stepper dividers and input use logical inline borders, padding, and alignment", () => {
  const divider = extractBlock(appCss, "\n.stepper button:first-child,\n.stepper label {");
  assert.match(divider, /border-inline-end:\s*1px solid var\(--track\)\s*;/);
  assert.doesNotMatch(divider, /border-(?:left|right)\s*:/);

  const stackedContainer = extractBlock(appCss, "@container (max-width: 12rem) {");
  const stackedDivider = extractBlock(stackedContainer, ".stepper button:first-child,\n  .stepper label {");
  assert.match(stackedDivider, /border-inline-end:\s*0\s*;/);
  assert.match(stackedDivider, /border-bottom:\s*1px solid var\(--track\)\s*;/);
  assert.doesNotMatch(stackedDivider, /border-(?:left|right)\s*:/);

  const input = extractBlock(appCss, "\n\n.stepper input {");
  assert.match(input, /padding-block:\s*0\s*;/);
  assert.match(input, /padding-inline:\s*0\.35rem 0\.1rem\s*;/);
  assert.match(input, /text-align:\s*end\s*;/);
  assert.doesNotMatch(input, /\bpadding:\s/);
  assert.doesNotMatch(input, /text-align:\s*(?:left|right)\b/);
});

test("R56-S11 .phase-button and forced-colors use logical alignment and border-inline-start", () => {
  const phase = extractBlock(appCss, "\n.phase-button {");
  assert.match(phase, /border-inline-start:\s*0\.25rem solid transparent\s*;/);
  assert.match(phase, /text-align:\s*start\s*;/);
  assert.doesNotMatch(phase, /text-align:\s*(?:left|right)\b/);

  const pressed = extractBlock(appCss, '\n.phase-button[aria-pressed="true"] {');
  assert.match(pressed, /border-inline-start-color:\s*var\(--signal\)\s*;/);

  const forced = extractBlock(appCss, "@media (forced-colors: active) {");
  const forcedRule = extractBlock(forced, '.screen-nav button[aria-selected="true"],\n  .phase-button[aria-pressed="true"] {');
  assert.match(forcedRule, /border-inline-start-color:\s*HighlightText\s*;/);
  assert.doesNotMatch(forcedRule, /border-left-color\s*:/);
});

test("R56-S11 .bootstrap-choices, confirmation, notices, and .task-form button use logical start borders", () => {
  const choice = extractBlock(appCss, "\n.bootstrap-choices button {");
  assert.match(choice, /border-inline-start:\s*0\.65rem solid var\(--platform\)\s*;/);
  assert.match(choice, /text-align:\s*start\s*;/);
  assert.doesNotMatch(choice, /border-left\s*:|text-align:\s*(?:left|right)\b/);

  const lastChoice = extractBlock(appCss, "\n.bootstrap-choices button:last-child {");
  assert.match(lastChoice, /border-inline-start-color:\s*var\(--signal\)\s*;/);

  const confirm = extractBlock(appCss, "\n.bootstrap-confirmation {");
  assert.match(confirm, /border-inline-start:\s*0\.7rem solid var\(--signal\)\s*;/);
  const busyConfirm = extractBlock(appCss, '\n.bootstrap-dialog[aria-busy="true"] .bootstrap-confirmation {');
  assert.match(busyConfirm, /border-inline-start-color:\s*var\(--ticket\)\s*;/);

  const notice = extractBlock(appCss, "\n\n.notice {");
  assert.match(notice, /border-inline-start:\s*0\.75rem solid var\(--signal\)\s*;/);
  const undo = extractBlock(appCss, "\n.undo-toast {");
  assert.match(undo, /border-inline-start-color:\s*var\(--track\)\s*;/);

  const taskBtn = extractBlock(appCss, "\n.task-form button {\n  padding:");
  assert.match(taskBtn, /border-inline-start:\s*0\s*;/);
  assert.doesNotMatch(taskBtn, /border-left\s*:/);
});

test("R56-S11 .task-actions uses logical inline margins across base, mobile, and container breakpoints", () => {
  const baseActions = extractBlock(appCss, "\n.task-actions {");
  assert.match(baseActions, /margin-inline-end:\s*0\.8rem\s*;/);

  const mobile = extractBlock(appCss, "@media (max-width: 640px) {");
  const mobileActions = extractBlock(mobile, ".task-actions {");
  assert.match(mobileActions, /margin-block:\s*0\s*;/);
  assert.match(mobileActions, /margin-inline:\s*0\.8rem 0\s*;/);
  assert.doesNotMatch(mobileActions, /\bmargin:\s|margin-(?:left|right)\s*:/);

  const container40 = extractBlock(appCss, "@container (max-width: 40rem) {\n  .task-form {");
  const container40Actions = extractBlock(container40, ".task-actions {");
  assert.match(container40Actions, /margin-block:\s*0\s*;/);
  assert.match(container40Actions, /margin-inline:\s*0\.8rem 0\s*;/);
  assert.doesNotMatch(container40Actions, /\bmargin:\s|margin-(?:left|right)\s*:/);

  const container16 = extractBlock(appCss, "@container (max-width: 16rem) {");
  const container16Actions = extractBlock(container16, ".task-actions {");
  assert.match(container16Actions, /margin-inline-start:\s*min\(0\.8rem,\s*5cqi\)\s*;/);
  assert.doesNotMatch(container16Actions, /margin-left\s*:/);
  const container16Notice = extractBlock(container16, "\n\n  .notice {");
  assert.match(container16Notice, /border-inline-start-width:\s*min\(0\.75rem,\s*4\.6875cqi\)\s*;/);
});
