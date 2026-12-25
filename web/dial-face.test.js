"use strict";

const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { JSDOM } = require("jsdom");

const spec = require("./dial-spec.js");
const dialFace = require("./dial-face.js");

// The SHA-256 of pomodorough-core dial/dial-v1.json this client draws from.
const PINNED_DIAL_SPEC = "d8531d1a94c98151551bc08762143c4c942cc338a0a711f4a4066c3bc39b1b36";

function face() {
  const html = fs.readFileSync(path.join(__dirname, "app.html"), "utf8");
  const { document } = new JSDOM(html).window;
  return document.querySelector(".dial-face");
}

function coreCheckout() {
  const server = path.join(__dirname, "..");
  return ["core", "pomodorough-core"].map((name) => path.join(server, "..", name))
    .find((dir) => fs.existsSync(path.join(dir, "scripts", "generate_dial.py")));
}

test("the web dial is generated from the pinned shared dial spec", () => {
  assert.equal(spec.sha256, PINNED_DIAL_SPEC);
  assert.ok(Object.isFrozen(spec));
  const css = fs.readFileSync(path.join(__dirname, "dial-spec.css"), "utf8");
  assert.ok(css.split("\n", 2)[1].includes(PINNED_DIAL_SPEC), "dial-spec.css carries the same spec");
});

test("the generated dial files match the sibling Core generator when it is checked out", (t) => {
  const core = coreCheckout();
  if (!core) return t.skip("no sibling pomodorough-core checkout");
  for (const [target, file] of [["web-js", "dial-spec.js"], ["web-css", "dial-spec.css"]]) {
    const result = childProcess.spawnSync("python3", [
      path.join(core, "scripts", "generate_dial.py"), target, path.join(__dirname, file), "--check"
    ], { encoding: "utf8" });
    assert.equal(result.status, 0, `${file}: ${result.stdout}${result.stderr}`);
  }
});

test("the face skeleton is filled from the spec in drawing order and only once", () => {
  const svg = face();
  assert.equal(dialFace.drawFace(svg), true);
  assert.equal(dialFace.drawFace(svg), true);
  assert.equal(svg.querySelectorAll(".stars circle").length, spec.stars.length);
  assert.equal(svg.querySelectorAll("#skyFocus stop").length, spec.themes.focus.sky.length);
  assert.equal(svg.querySelectorAll("#skyDusk stop").length, spec.themes.dusk.sky.length);
  assert.equal(svg.querySelectorAll("#skyTwilight stop").length, spec.transition.twilightSky.length);
  const progress = svg.querySelector(".dial-progress");
  assert.equal(Number(progress.getAttribute("r")), spec.ring.radius);
  assert.equal(Number(progress.getAttribute("stroke-width")), spec.ring.width);
  assert.equal(svg.querySelector(".moon-face").getAttribute("d"), spec.light.moon);
  assert.equal(svg.querySelector(".dial-disc").getAttribute("r"), "50");
  const order = [".dial-sky", ".stars", ".phase-sky", ".peaks", ".snow.ice-field", ".snow.summit",
    ".valley", ".foothills", ".dial-rim", ".dial-ticks", ".dial-track", ".dial-progress"];
  const all = [...svg.querySelectorAll("*")];
  const positions = order.map((selector) => all.indexOf(svg.querySelector(selector)));
  assert.deepEqual([...positions].sort((a, b) => a - b), positions);
  assert.equal(dialFace.drawFace(null), false);
});

test("one tick per started minute, and ticks over land take the land colour", () => {
  const ticks = dialFace.tickLines(25);
  assert.equal(ticks.length, 25);
  assert.equal(ticks.filter((tick) => tick.major).length, 5);
  assert.equal(ticks[0].y2, spec.orbit.centerY - spec.ticks.outerRadius);
  for (const tick of ticks) {
    const middleX = (tick.x1 + tick.x2) / 2;
    const middleY = (tick.y1 + tick.y2) / 2;
    const land = middleY >= spec.ticks.landFromY || (middleX > 50 && middleY >= spec.ticks.eastLandFromY);
    assert.equal(tick.land, land);
  }
  assert.ok(ticks.some((tick) => tick.land) && ticks.some((tick) => !tick.land));
});

test("the light follows the spec arc and leaves towards its own side", () => {
  const { reachX, topRise, sideDrop, setDegrees, setShare } = spec.orbit;
  assert.deepEqual(dialFace.lightPosition(0), { x: -reachX, y: sideDrop - topRise });
  assert.deepEqual(dialFace.lightPosition(0.5), { x: 0, y: -topRise });
  assert.deepEqual(dialFace.lightPosition(1), { x: reachX, y: sideDrop - topRise });
  for (const direction of [1, -1]) {
    const { keyframes, options } = dialFace.orbitKeyframes(dialFace.lightPosition(1), direction);
    assert.deepEqual(keyframes.map((frame) => frame.offset), [0, setShare / 2, setShare, 1]);
    assert.ok(keyframes.at(-1).transform.startsWith(`rotate(${direction * setDegrees * Math.PI / 180}rad)`));
    assert.equal(options.duration, spec.transition.seconds * 1000);
    assert.equal(options.direction, direction < 0 ? "reverse" : "normal");
  }
});

test("phases map to the generated dial themes including dusk for flow overtime", () => {
  assert.equal(dialFace.themeFor("focus"), "focus");
  assert.equal(dialFace.themeFor("focus", true), "dusk");
  assert.equal(dialFace.themeFor("short_break"), "short_break");
  assert.equal(dialFace.themeFor("short_break", true), "short_break");
  assert.equal(dialFace.themeFor("long_break"), "long_break");
  assert.equal(dialFace.themeFor("dusk"), "dusk");
  assert.equal(dialFace.themeFor("toString"), "focus");
  assert.equal(dialFace.themeColors("long_break"), spec.themes.longBreak);
  assert.equal(dialFace.themeColors("focus", true), spec.themes.dusk);
  const css = fs.readFileSync(path.join(__dirname, "dial-spec.css"), "utf8");
  for (const theme of ["short_break", "long_break", "dusk"]) assert.ok(css.includes(`[data-dial-theme="${theme}"]`));
});

test("the dial styles draw only from spec variables", () => {
  const css = ["app.css", "dial.css"].map((file) => fs.readFileSync(path.join(__dirname, file), "utf8")).join("\n");
  // The app and the landing share dial.css; each page's own dial rules are
  // held to the same rule, so the two dials cannot drift apart in colour.
  for (const file of ["app.css", "dial.css", "landing.css"]) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    const dialRules = source.match(/\.dial[^{]*\{[^}]*\}/g) || [];
    assert.ok(dialRules.length > 0, `${file} has dial rules`);
    for (const rule of dialRules) {
      const body = rule.slice(rule.indexOf("{"));
      assert.doesNotMatch(body, /#[0-9a-f]{3,8}\b/i, `literal colour in ${file}: ${rule.slice(0, 60)}`);
    }
  }
  for (const [name, value] of Object.entries(dialFace.motionProperties())) {
    assert.ok(css.includes(`var(${name})`), `${name} is read by the app dial styles`);
    assert.equal(typeof value, "string");
  }
});
