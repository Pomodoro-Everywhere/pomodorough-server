"use strict";

// Device roles (DESIGN 6): each browser chooses whether it is the whole app,
// a clock or a remote. The role lives only in this browser's localStorage,
// never syncs, and never sends a timer command.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const deviceRole = require("./device-role.js");
const { viewFixture, settle } = require("./test/ux-view-fixture.js");

function memoryHost(initial = {}, { failRead = false, failWrite = false } = {}) {
  const values = { ...initial };
  const warnings = [];
  return {
    values, warnings,
    console: { warn: (...args) => warnings.push(args) },
    localStorage: {
      getItem(key) { if (failRead) throw new Error("blocked"); return values[key] ?? null; },
      setItem(key, value) { if (failWrite) throw new Error("quota"); values[key] = String(value); }
    }
  };
}

test("readRole accepts only known roles and falls back to everything", () => {
  assert.equal(deviceRole.readRole(memoryHost()), "full");
  assert.equal(deviceRole.readRole(memoryHost({ [deviceRole.STORAGE_KEY]: "dial" })), "dial");
  assert.equal(deviceRole.readRole(memoryHost({ [deviceRole.STORAGE_KEY]: "remote" })), "remote");
  assert.equal(deviceRole.readRole(memoryHost({ [deviceRole.STORAGE_KEY]: "kiosk" })), "full");
  const blocked = memoryHost({}, { failRead: true });
  assert.equal(deviceRole.readRole(blocked), "full");
  assert.equal(blocked.warnings.length, 1, "a storage failure is logged, not swallowed");
});

test("writeRole stores a known role, rejects an unknown one and reports refusal", () => {
  const host = memoryHost();
  assert.equal(deviceRole.writeRole(host, "remote"), true);
  assert.equal(host.values[deviceRole.STORAGE_KEY], "remote");
  assert.throws(() => deviceRole.writeRole(host, "kiosk"), TypeError);
  assert.equal(host.values[deviceRole.STORAGE_KEY], "remote");
  const full = memoryHost({}, { failWrite: true });
  assert.equal(deviceRole.writeRole(full, "dial"), false);
  assert.equal(full.warnings.length, 1);
});

test("offersClock only for a live timer another device started", () => {
  const timer = (status, startedByDeviceId) => ({ status, startedByDeviceId });
  const offers = (role, value) => deviceRole.offersClock({ role, timer: value, deviceId: "device-here" });
  assert.equal(offers("full", timer("running", "device-there")), true);
  assert.equal(offers("full", timer("paused", "device-there")), true);
  assert.equal(offers("full", timer("running", "device-here")), false, "own timer");
  assert.equal(offers("full", timer("completed", "device-there")), false);
  assert.equal(offers("full", timer("running", null)), false);
  assert.equal(offers("full", null), false);
  assert.equal(offers("dial", timer("running", "device-there")), false, "already a clock");
});

function chooseRadio(current, value) {
  const input = current.document.querySelector(`input[name="deviceRole"][value="${value}"]`);
  input.checked = true;
  input.dispatchEvent(new current.window.Event("change", { bubbles: true }));
}

function pressKey(current, key) {
  current.document.dispatchEvent(new current.window.KeyboardEvent("keydown", { key, bubbles: true }));
}

function role(current) {
  return current.document.body.dataset.deviceRole;
}

function spyCommands(current) {
  const sent = [];
  const issue = current.use.issueCommand;
  current.use.issueCommand = (...args) => { sent.push(args[0]); return issue(...args); };
  return sent;
}

test("choosing a role marks the page, saves it locally and opens the timer", async (t) => {
  const current = await viewFixture(t);
  const sent = spyCommands(current);
  assert.equal(role(current), "full");
  assert.equal(current.state.activeScreen, "today");
  chooseRadio(current, "remote");
  assert.equal(role(current), "remote");
  assert.equal(current.host.localStorage.getItem(deviceRole.STORAGE_KEY), "remote");
  assert.equal(current.state.activeScreen, "today", "a remote shows the timer controls on Today");
  assert.equal(current.elements.roleExit.hidden, false);
  chooseRadio(current, "dial");
  assert.equal(role(current), "dial");
  assert.equal(current.elements.roleExit.hidden, false);
  await settle();
  assert.deepEqual(sent, [], "a role change sends no timer command");
});

test("a clock shows its controls on a tap or a key and hides them again", async (t) => {
  const current = await viewFixture(t);
  chooseRadio(current, "dial");
  const body = current.document.body;
  assert.equal(body.classList.contains("clock-controls"), false);
  current.document.body.dispatchEvent(new current.window.MouseEvent("click", { bubbles: true }));
  assert.equal(body.classList.contains("clock-controls"), true);
  const hide = current.callbacks.filter((entry) => entry.delay === deviceRole.CLOCK_CONTROLS_MS).at(-1);
  assert.ok(hide, "the controls hide after a few seconds");
  hide.callback();
  assert.equal(body.classList.contains("clock-controls"), false);
  pressKey(current, " ");
  assert.equal(body.classList.contains("clock-controls"), true);
  assert.equal(role(current), "dial");
});

test("Escape and the back button leave the clock for the whole app", async (t) => {
  const current = await viewFixture(t);
  chooseRadio(current, "dial");
  pressKey(current, "Escape");
  assert.equal(role(current), "full");
  assert.equal(current.elements.roleExit.hidden, true);
  assert.equal(current.document.activeElement, current.elements.timerToggle);
  assert.equal(current.host.localStorage.getItem(deviceRole.STORAGE_KEY), "full");
  chooseRadio(current, "remote");
  current.elements.roleExit.click();
  assert.equal(role(current), "full");
  assert.equal(current.document.querySelector('input[name="deviceRole"][value="full"]').checked, true);
  pressKey(current, "Escape");
  assert.equal(role(current), "full", "Escape does nothing outside the clock");
});

test("Show as clock appears only for a timer another device started", async (t) => {
  const current = await viewFixture(t);
  const button = current.elements.showAsClock;
  assert.equal(button.hidden, true, "no timer");
  await current.use.issueCommand("start");
  await settle();
  current.view.renderTimer();
  assert.equal(current.state.timer.startedByDeviceId, current.state.deviceId);
  assert.equal(button.hidden, true, "this device started it");
  current.state.timer = { ...current.state.timer, startedByDeviceId: "device-other" };
  current.view.renderTimer();
  assert.equal(button.hidden, false);
  button.click();
  assert.equal(role(current), "dial");
  assert.equal(button.hidden, true);
});

test("a refused save is shown and the page still follows the choice", async (t) => {
  const current = await viewFixture(t);
  // Assigning to a Storage object stores an item, so the refusal needs its
  // own storage object.
  const stored = current.host.localStorage;
  current.host.localStorage = { getItem: (key) => stored.getItem(key), setItem: () => { throw new Error("quota"); } };
  const warn = current.host.console?.warn;
  if (current.host.console) current.host.console.warn = () => {};
  t.after(() => { if (current.host.console) current.host.console.warn = warn; });
  chooseRadio(current, "remote");
  assert.equal(role(current), "remote", "the page still follows the choice");
  assert.match(current.elements.deviceRoleStatus.textContent, /Could not save/);
});

test("clock mode removes the card chrome and remote mode aligns controls cleanly", () => {
  const css = fs.readFileSync(path.join(__dirname, "app.css"), "utf8");
  const clockMachine = /body\[data-device-role="dial"\] \.workbench > \.timer-machine\s*\{[^}]*\}/.exec(css);
  assert.ok(clockMachine, "clock mode styles the timer machine directly");
  assert.match(clockMachine[0], /background:\s*transparent/);
  assert.match(clockMachine[0], /border:\s*0/);
  assert.match(clockMachine[0], /border-radius:\s*0/);
  assert.match(clockMachine[0], /box-shadow:\s*none/);
  assert.match(css, /body\[data-device-role="remote"\] \.workbench > \*\s*\{[^}]*inline-size:\s*100%/);
  assert.match(css, /@media\s*\(max-width:\s*640px\)\s*\{[\s\S]*?body\[data-device-role="remote"\] \.workbench > :first-child\s*\{[^}]*margin-block-start:\s*auto/);
  assert.match(css, /body\[data-device-role="remote"\][^\{]*\{[^}]*clip-path:\s*none/);
});
