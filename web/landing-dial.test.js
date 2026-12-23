"use strict";

// The landing page runs a real 25-minute focus on the shared dial, and "Keep
// this timer" hands it to the app in local mode, where Core starts it.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");
const { IDBFactory } = require("fake-indexeddb");

const landingDial = require("./landing-dial.js");
const dialFace = require("./dial-face.js");
const { openApp, settle } = require("./test/ux-round2-app-fixture.js");

const MINUTE = 60_000;

function landing({ reducedMotion = false } = {}) {
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const { document } = new JSDOM(html).window;
  const clock = { now: 1_000, tick: null };
  const host = {
    document,
    now: () => clock.now,
    setInterval: (callback) => { clock.tick = callback; },
    matchMedia: () => ({ matches: reducedMotion })
  };
  const dial = landingDial.mount(host);
  const part = (selector) => document.querySelector(selector);
  const advance = (ms) => { clock.now += ms; clock.tick(); };
  return { document, dial, part, advance, clock };
}

test("a landing run starts, pauses, resumes and completes at 25 minutes", () => {
  let run = { startedAt: null, pausedAt: null, pausedMs: 0 };
  assert.equal(landingDial.statusOf(run, 0), "idle");
  run = landingDial.toggle(run, 1_000);
  assert.equal(landingDial.statusOf(run, 1_000 + MINUTE), "running");
  assert.equal(landingDial.elapsedMs(run, 1_000 + MINUTE), MINUTE);
  run = landingDial.toggle(run, 1_000 + MINUTE);
  assert.equal(landingDial.statusOf(run, 1_000 + 10 * MINUTE), "paused");
  assert.equal(landingDial.elapsedMs(run, 1_000 + 10 * MINUTE), MINUTE, "a pause stops the clock");
  run = landingDial.toggle(run, 1_000 + 10 * MINUTE);
  assert.equal(landingDial.elapsedMs(run, 1_000 + 11 * MINUTE), 2 * MINUTE);
  assert.equal(landingDial.statusOf(run, 1_000 + 40 * MINUTE), "completed");
  assert.equal(landingDial.elapsedMs(run, 1_000 + 40 * MINUTE), landingDial.FOCUS_MS);
  const again = landingDial.toggle(run, 1_000 + 40 * MINUTE);
  assert.equal(landingDial.statusOf(again, 1_000 + 40 * MINUTE), "running", "Start after the end begins a new focus");
});

test("the landing clock counts down whole seconds", () => {
  assert.equal(landingDial.clockText(landingDial.FOCUS_MS), "25:00");
  assert.equal(landingDial.clockText(24 * MINUTE + 59_001), "25:00");
  assert.equal(landingDial.clockText(61_000), "01:01");
  assert.equal(landingDial.clockText(0), "00:00");
});

test("the landing dial draws the shared face and runs from the Start button", () => {
  const { dial, part, advance } = landing();
  assert.ok(dial);
  assert.equal(part(".dial-ticks").childElementCount, dialFace.tickLines(25).length);
  assert.equal(part("[data-landing-dial]").dataset.status, "idle");
  assert.equal(part(".timer-display").textContent, "25:00");
  assert.equal(part("[data-landing-keep]").hidden, true, "nothing to keep before a start");
  part("[data-landing-toggle]").click();
  assert.equal(dial.status(), "running");
  assert.equal(part("[data-landing-toggle]").textContent, "Pause");
  assert.equal(part("[data-landing-keep]").hidden, false);
  advance(90_000);
  assert.equal(part(".timer-display").textContent, "23:30");
  assert.equal(part(".timer-display").getAttribute("datetime"), "PT1410S");
  const circumference = dialFace.ringCircumference();
  assert.equal(Number(part(".dial-progress").style.strokeDashoffset), circumference * (1 - 90_000 / landingDial.FOCUS_MS));
  part("[data-landing-toggle]").click();
  assert.equal(dial.status(), "paused");
  assert.equal(part("[data-landing-toggle]").textContent, "Resume");
});

test("the landing sun crosses the sky unless motion is reduced", () => {
  const moving = landing();
  moving.part("[data-landing-toggle]").click();
  moving.advance(landingDial.FOCUS_MS / 4);
  const quarter = dialFace.lightPosition(0.25);
  assert.equal(moving.part(".sun").getAttribute("transform"), `translate(${quarter.x.toFixed(2)} ${quarter.y.toFixed(2)})`);
  const still = landing({ reducedMotion: true });
  still.part("[data-landing-toggle]").click();
  still.advance(landingDial.FOCUS_MS / 4);
  const noon = dialFace.lightPosition(0.5);
  assert.equal(still.part(".sun").getAttribute("transform"), `translate(${noon.x.toFixed(2)} ${noon.y.toFixed(2)})`);
});

test("the landing dial takes translated button labels", () => {
  const { dial, part } = landing();
  dial.relabel({ start: "⟦Start⟧", pause: "⟦Pause⟧", resume: "⟦Resume⟧" });
  assert.equal(part("[data-landing-toggle]").textContent, "⟦Start⟧");
  part("[data-landing-toggle]").click();
  assert.equal(part("[data-landing-toggle]").textContent, "⟦Pause⟧");
});

test("pages without the landing dial mount nothing", () => {
  const { document } = new JSDOM("<main></main>").window;
  assert.equal(landingDial.mount({ document, now: () => 0, setInterval() {}, matchMedia: () => null }), null);
});

test("Keep this timer opens the app in local mode with the handoff the app reads", () => {
  const html = fs.readFileSync(path.join(__dirname, "index.html"), "utf8");
  const app = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
  const { document } = new JSDOM(html).window;
  assert.equal(document.querySelector("[data-landing-keep]").getAttribute("href"), landingDial.KEEP_TIMER_URL);
  const hash = new URL(landingDial.KEEP_TIMER_URL, "https://local.test").hash;
  assert.match(app, new RegExp(`const KEEP_LANDING_TIMER = "${hash}";`));
});

function recordReplacements(urls) {
  return (window) => {
    window.history.replaceState = (_state, _title, url) => urls.push(url);
  };
}

async function waitForPending(current) {
  for (let i = 0; i < 100 && !current.state.pending.length; i++) await settle();
}

test("a kept landing timer starts one local focus and clears the handoff", async (t) => {
  const urls = [];
  const kept = await openApp(t, { indexedDB: new IDBFactory(), search: "?local=1", hash: "#keep=focus",
    prepare: recordReplacements(urls) });
  await waitForPending(kept);
  assert.equal(kept.state.localOnly, true);
  assert.equal(kept.state.timer.status, "running");
  assert.equal(kept.state.timer.phase, "focus");
  assert.equal(kept.state.pending.length, 1, "one start, nothing else");
  assert.deepEqual(urls, ["/app?local=1"]);
  assert.deepEqual(kept.control.requests, [], "the handoff contacts no account");
});

test("a signed-in app ignores the landing handoff", async (t) => {
  const urls = [];
  const signedIn = await openApp(t, { hash: "#keep=focus", prepare: recordReplacements(urls) });
  await settle();
  assert.equal(signedIn.state.localOnly, false);
  assert.notEqual(signedIn.state.timer?.status, "running");
  assert.deepEqual(urls, ["/app"], "the handoff is still cleared");
});

test("the local app without the handoff starts nothing", async (t) => {
  const plain = await openApp(t, { indexedDB: new IDBFactory(), search: "?local=1" });
  await settle();
  assert.notEqual(plain.state.timer?.status, "running");
  assert.equal(plain.state.pending.length, 0);
});
