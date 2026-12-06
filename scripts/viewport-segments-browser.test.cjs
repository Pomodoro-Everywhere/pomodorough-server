"use strict";

const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");
const { chromium } = require(process.env.POMODOROUGH_PLAYWRIGHT_MODULE || "playwright");
const fixture = JSON.parse(readFileSync(0, "utf8"));
// Since 0.54.0 the Timer bank hides inapplicable actions. The other fifteen
// Timer descendants (task selector, phase buttons, duration inputs and
// steppers, auto-start switch, Delete account) stay visible in every state.
const TIMER_BANK = Object.freeze({
  idle: ["timerToggle", "skipButton"],
  running: ["timerToggle", "finishButton", "cancelButton"],
  ringing: ["timerToggle", "skipButton", "clearButton"],
});
const TIMER_RAIL_DESCENDANTS = 15;

async function authenticatedContext(browser) {
  const context = await browser.newContext({ serviceWorkers: "allow", bypassCSP: false, ignoreHTTPSErrors: true });
  await context.addCookies([
    { name: fixture.sessionCookie, value: fixture.sessionToken, httpOnly: true },
    { name: fixture.csrfCookie, value: fixture.csrfToken, httpOnly: false }
  ].map((cookie) => ({ ...cookie, url: `${fixture.url}/`, secure: true, sameSite: "Lax" })));
  await context.addInitScript(() => { window.PomodoroughAppTest = { disableAutoStart: false }; });
  return context;
}

async function waitForReady(page) {
  try {
    await page.waitForFunction(() => window.PomodoroughAppTest?.state?.ready
      && !window.PomodoroughAppTest.state.bootstrapBlocked, null, { timeout: 15_000 });
  } catch (error) {
    const failure = await page.evaluate(() => ({ ready: window.PomodoroughAppTest?.state?.ready,
      notice: document.querySelector("#noticeText")?.textContent }));
    throw new Error(`Startup did not reach ready: ${JSON.stringify(failure)}`, { cause: error });
  }
}

async function readFrame(page) {
  return page.evaluate(() => {
    const rect = (selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    };
    const style = getComputedStyle(document.querySelector(".workbench"));
    const main = getComputedStyle(document.querySelector("main"));
    return {
      width: window.innerWidth, height: window.innerHeight,
      h2: matchMedia("(horizontal-viewport-segments: 2)").matches,
      v2: matchMedia("(vertical-viewport-segments: 2)").matches,
      h1: matchMedia("(horizontal-viewport-segments: 1)").matches,
      taskInput: rect("#taskInput"), taskButton: rect("#taskForm button"),
      taskForm: rect("#taskForm"), workbench: rect("#timer-workbench"),
      actionBank: rect(".action-bank"), timerToggle: rect("#timerToggle"),
      columnGap: style.columnGap, rowGap: style.rowGap, mainWidth: main.width,
    };
  });
}

function assertAvoidsX(frame, low, high, label) {
  for (const key of ["taskInput", "taskButton", "taskForm", "workbench"]) {
    const r = frame[key];
    if (!r) continue;
    assert.ok(!(r.left < high && r.right > low), `${label} ${key} [${r.left},${r.right}] crosses [${low},${high}]`);
  }
}

function assertAvoidsY(frame, low, high, label) {
  for (const key of ["taskInput", "taskButton", "taskForm"]) {
    const r = frame[key];
    if (!r) continue;
    assert.ok(!(r.top < high && r.bottom > low), `${label} ${key} [${r.top},${r.bottom}] crosses [${low},${high}]`);
  }
}

async function emulate(page, cdp, width, height, feature) {
  await page.setViewportSize({ width, height });
  await page.waitForTimeout(250);
  if (!feature) {
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await cdp.send("Emulation.clearDisplayFeaturesOverride").catch(() => {});
  } else {
    await cdp.send("Emulation.setDeviceMetricsOverride", { width, height, screenWidth: width,
      screenHeight: height, deviceScaleFactor: 1, mobile: true, displayFeature: feature });
    await cdp.send("Emulation.setDisplayFeaturesOverride", { features: [{
      orientation: feature.orientation, offset: feature.offset, maskLength: feature.maskLength }] }).catch(() => {});
  }
  await page.waitForTimeout(300);
}

async function checkHorizontal(page, cdp, width, height, offset, mask, label) {
  await emulate(page, cdp, width, height, { orientation: "vertical", offset, maskLength: mask });
  for (const screen of ["tasks", "timer"]) {
    if (screen === "tasks") await page.locator("#tasksTab").click();
    else await page.locator("#timerTab").click();
    await page.waitForTimeout(250);
    const frame = await readFrame(page);
    assert.equal(frame.h2, true, `${label} ${screen} segment reporting`);
    assert.equal(frame.columnGap, `${mask}px`, `${label} ${screen} derived gap`);
    assertAvoidsX(frame, offset, offset + mask, `${label} ${screen}`);
    console.log(`${label} ${screen} ok input=[${frame.taskInput.left.toFixed(1)},${frame.taskInput.right.toFixed(1)}] gap=${frame.columnGap}`);
  }
}

async function timerControls(page, scrollVertically) {
  return page.evaluate((scrollVertically) => {
    for (const el of document.querySelectorAll("*")) if (el.scrollLeft) el.scrollLeft = 0;
    window.scrollTo({ left: 0, top: 0, behavior: "instant" });
    const controls = [...document.querySelectorAll(
      "#timerScreen :is(button, input, select, textarea, a[href], summary, [tabindex]):not([tabindex='-1'])"
    )].filter((el) => el.checkVisibility());
    const bounds = controls.map((el) => {
      if (scrollVertically) {
        const r = el.getBoundingClientRect();
        window.scrollTo({ left: 0, top: scrollY + r.top + r.height / 2 - innerHeight / 2, behavior: "instant" });
      }
      const r = el.getBoundingClientRect();
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
      const clipped = [];
      for (let parent = el.parentElement; parent; parent = parent.parentElement) {
        if (!/hidden|clip|auto|scroll/.test(getComputedStyle(parent).overflowX)) continue;
        const p = parent.getBoundingClientRect();
        if (parent.scrollLeft || r.left < p.left - 1 || r.right > p.right + 1) clipped.push(parent.className);
      }
      const textFits = el.tagName !== "BUTTON" || (() => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return [...range.getClientRects()].every((t) => t.left >= r.left - 1 && t.right <= r.right + 1);
      })();
      return { key: el.id || el.getAttribute("aria-label"), left: r.left, right: r.right, top: r.top,
        bottom: r.bottom, width: r.width, height: r.height, disabled: el.disabled, textFits, clipped,
        scrollWidth: el.scrollWidth, clientWidth: el.clientWidth, hit: hit === el || el.contains(hit) };
    });
    const bank = document.querySelector(".action-bank");
    const dockInline = document.getElementById("timerDock").classList.contains("timer-dock-inline");
    return { bounds, dockInline, scrollX, scrollWidth: document.documentElement.scrollWidth,
      bankWidth: bank.clientWidth, bankScrollWidth: bank.scrollWidth };
  }, scrollVertically);
}

async function assertTimerControls(page, width, height, left, right, phase) {
  const bank = TIMER_BANK[phase];
  assert.ok(bank, `known timer phase ${phase}`);
  for (const vertical of [false, true]) {
    const frame = await timerControls(page, vertical);
    // A dock taller than a third of the viewport sits inline at the end of
    // the Timer content (UX round 2, B2 follow-up); its control counts too.
    const dock = frame.dockInline ? ["timerDockToggle"] : [];
    assert.equal(frame.bounds.length, TIMER_RAIL_DESCENDANTS + bank.length + dock.length,
      `${phase} all Timer interactive descendants measured`);
    assert.deepEqual(dock.filter((key) => !frame.bounds.some((control) => control.key === key)), [],
      `${phase} the inline dock control is measured`);
    assert.deepEqual(frame.bounds.filter((control) => Object.values(TIMER_BANK).flat().includes(control.key))
      .map((control) => control.key), bank, `${phase} Timer bank shows only applicable actions`);
    assert.equal(frame.scrollX, 0, "no horizontal window scroll");
    assert.ok(frame.scrollWidth <= width + 1, `${width}px ${left}..${right} document width ${frame.scrollWidth}`);
    assert.ok(frame.bankScrollWidth <= frame.bankWidth + 1, "no action-bank overflow");
    for (const control of frame.bounds) {
      const label = `${width}px ${left}..${right} ${control.key}`;
      assert.ok(control.left >= left - 1 && control.right <= right + 1, `${label} horizontal bounds`);
      assert.ok(control.width >= 24 && control.height >= 24, `${label} target minimum`);
      assert.ok(control.textFits && control.scrollWidth <= control.clientWidth + 1, `${label} readable label`);
      assert.deepEqual(control.clipped, [], `${label} no clipping or hidden horizontal scroll`);
      if (vertical) {
        assert.ok(control.top >= -1 && control.bottom <= height + 1, `${label} vertically reachable`);
        assert.ok(control.hit, `${label} center hit test`);
      }
    }
  }
}

async function timerKey(page, id, key, status) {
  await page.evaluate((id) => {
    const el = document.getElementById(id);
    const r = el.getBoundingClientRect();
    window.scrollTo({ left: 0, top: scrollY + r.top + r.height / 2 - innerHeight / 2, behavior: "instant" });
    el.focus({ preventScroll: true });
  }, id);
  assert.ok(await page.locator(`#${id}`).isEnabled(), `${id} enabled`);
  await page.keyboard.press(key);
  await page.waitForFunction((status) => PomodoroughAppTest.state.timer.status === status, status);
}

test("R49-S07 all Timer actions fit enabled, enlarged, segmented, and inset layouts",
  { timeout: 180_000 }, async (t) => {
    const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
    t.after(() => browser.close());
    const context = await authenticatedContext(browser);
    t.after(() => context.close());
    const page = await context.newPage();
    assert.equal((await page.goto(`${fixture.url}/app`)).status(), 200);
    await waitForReady(page);
    await page.waitForFunction(() => !!navigator.serviceWorker.controller && window.PomodoroughAppTest?.state?.ready);
    await page.route("**/api/v1/sync", (route) => route.abort("internetdisconnected"));
    const cdp = await context.newCDPSession(page);
    for (const font of [100, 200]) {
      await page.evaluate((font) => { document.documentElement.style.fontSize = `${font}%`; }, font);
      for (const offset of [470, 300, 360, 640, 0]) {
        const width = offset ? 960 : 320, height = offset ? 720 : 568;
        await emulate(page, cdp, width, height, offset ? { orientation: "vertical", offset, maskLength: 20 } : null);
        if (!offset) await cdp.send("Emulation.setDeviceMetricsOverride", {
          width, height, screenWidth: width, screenHeight: height, deviceScaleFactor: 1, mobile: false });
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: offset
          ? { top: 0, left: 0, right: 0, bottom: 0 } : { top: 47, left: 44, right: 44, bottom: 34 } });
        await page.waitForTimeout(200);
        console.log(`R49-S07 font=${font} offset=${offset} actualWidth=${await page.evaluate(() => innerWidth)}`);
        const left = offset ? 0 : 44, right = offset || width - 44;
        assert.equal(await page.evaluate(() => innerWidth), width, "actual layout viewport width");
        assert.equal(await page.evaluate(() => matchMedia("(horizontal-viewport-segments:2)").matches), !!offset);
        assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).fontSize), `${font * 0.16}px`);
        await assertTimerControls(page, width, height, left, right, "idle");
        await timerKey(page, "timerToggle", "Enter", "running");
        await assertTimerControls(page, width, height, left, right, "running");
        await timerKey(page, "timerToggle", "Space", "paused");
        await timerKey(page, "timerToggle", "Space", "running");
        await timerKey(page, "finishButton", "Enter", "completed");
        await page.waitForFunction(() => !document.querySelector("#clearButton").disabled);
        await assertTimerControls(page, width, height, left, right, "ringing");
        await timerKey(page, "clearButton", "Space", "completed");
        assert.ok(await page.locator("#clearButton").isDisabled(), "Clear stops the completion sound");
        await timerKey(page, "timerToggle", "Enter", "running");
        await timerKey(page, "cancelButton", "Enter", "idle");
      }
    }
  });

// R55-W05: the sticky timer dock is the last child of body, outside main. On
// a vertical fold it shares the masthead's first-segment anchor in both
// reading directions; a single screen and a horizontal fold keep the
// full-width dock. At 300% text the dock is taller than a third of the
// viewport, so it moves inline into the Timer screen and must keep that
// screen's width. Every row asserts that the dock is shown, so a dock that
// is hidden instead of moved fails.
const DOCK_MASK = 20;
const SYMMETRIC_DOCK_ROWS = [{ width: 720, height: 680, fold: 350 }, { width: 1100, height: 700, fold: 540 }]
  .flatMap((size) => [
    { ...size, label: `${size.width}x${size.height} vertical fold ${size.fold}`, orientation: "vertical" },
    { ...size, label: `${size.width}x${size.height} horizontal fold`, orientation: "horizontal", fold: 300 },
    { ...size, label: `${size.width}x${size.height} single screen`, orientation: null },
    { ...size, label: `${size.width}x${size.height} vertical fold ${size.fold}, 300% text`, orientation: "vertical",
      textScale: "300%", inline: true },
  ]);
// Unequal segments tell the first segment from the second one and from a
// half-viewport guess; other mask lengths move the second segment without
// moving the first. A vertical fold can sit in a portrait viewport, so the
// portrait rows fail a rule that applies only in landscape.
const ASYMMETRIC_DOCK_ROWS = [
  { width: 720, height: 680, fold: 200 }, { width: 720, height: 680, fold: 480 },
  { width: 720, height: 680, fold: 300, mask: 60 }, { width: 1100, height: 700, fold: 400, mask: 0 },
  { width: 600, height: 900, fold: 290 }, { width: 900, height: 1200, fold: 300, mask: 40 },
].map((size) => ({ ...size, orientation: "vertical",
  label: `${size.width}x${size.height} vertical fold ${size.fold} mask ${size.mask ?? DOCK_MASK}` }));
const DOCK_ROWS = [...SYMMETRIC_DOCK_ROWS, ...ASYMMETRIC_DOCK_ROWS];

// The timer display half above the top edge is off screen, so the dock is
// due; the dock sits at the bottom edge whatever the scroll position.
async function readShownDock(page, label) {
  await page.evaluate(() => {
    const display = document.getElementById("timerDisplay").getBoundingClientRect();
    window.scrollTo({ left: 0, top: scrollY + display.top + display.height / 2, behavior: "instant" });
  });
  await page.waitForFunction(() => {
    const dock = document.getElementById("timerDock");
    return !dock.hidden && !dock.classList.contains("timer-dock-waiting");
  }, null, { timeout: 5_000 }).catch((error) => { throw new Error(`${label} dock is not shown`, { cause: error }); });
  return page.evaluate(() => {
    const box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const element = (selector) => box(document.querySelector(selector).getBoundingClientRect());
    const text = document.createRange();
    text.selectNodeContents(document.getElementById("timerDockToggle"));
    const dock = document.getElementById("timerDock");
    return { dir: document.documentElement.dir, width: innerWidth, inline: dock.classList.contains("timer-dock-inline"),
      visible: dock.checkVisibility({ opacityProperty: true, visibilityProperty: true }),
      parts: { dock: element("#timerDock"), toggle: element("#timerDockToggle"), display: element("#timerDockDisplay"),
        ...Object.fromEntries([...text.getClientRects()].map((r, i) => [`label${i}`, box(r)])) },
      masthead: element(".masthead"), timerScreen: element("#timerScreen") };
  });
}

function assertDockPlacement(row, dock, name) {
  assert.equal(dock.visible, true, `${name} dock is rendered visible`);
  assert.equal(dock.inline, Boolean(row.inline), `${name} dock inline state`);
  assert.ok(Object.keys(dock.parts).includes("label0"), `${name} dock label measured`);
  if (row.inline) {
    assert.ok(Math.abs(dock.parts.dock.left - dock.timerScreen.left) <= 1
      && Math.abs(dock.parts.dock.right - dock.timerScreen.right) <= 1,
    `${name} inline dock [${dock.parts.dock.left},${dock.parts.dock.right}] keeps the Timer screen width`);
  } else if (row.orientation !== "vertical") {
    assert.ok(Math.abs(dock.parts.dock.left) <= 1 && Math.abs(dock.parts.dock.right - row.width) <= 1,
      `${name} full-width dock [${dock.parts.dock.left},${dock.parts.dock.right}]`);
  } else {
    assert.ok(Math.abs(dock.parts.dock.left - dock.masthead.left) <= 1
      && Math.abs(dock.parts.dock.right - dock.masthead.right) <= 1,
    `${name} dock [${dock.parts.dock.left},${dock.parts.dock.right}] shares the masthead segment`);
  }
  if (row.orientation !== "vertical") return;
  for (const [part, r] of Object.entries(dock.parts)) {
    assert.ok(r.left >= -1 && r.right <= row.fold + 1, `${name} ${part} [${r.left},${r.right}] in first segment`);
  }
}

// One browser per locale: a page of its own, with no state from the other.
async function openDockPage(t, locale) {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const context = await authenticatedContext(browser);
  const page = await context.newPage();
  assert.equal((await page.goto(`${fixture.url}/app?locale=${locale}`)).status(), 200);
  await waitForReady(page);
  await page.route("**/api/v1/sync", (route) => route.abort("internetdisconnected"));
  await page.locator("#timerTab").click();
  return { page, cdp: await context.newCDPSession(page) };
}

test("R55-W05 the shown timer dock stays in the first segment of a vertical fold",
  { timeout: 180_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openDockPage(t, locale);
      for (const row of DOCK_ROWS) {
        const name = `${locale} ${row.label}`;
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale ?? "");
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask ?? DOCK_MASK });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const dock = await readShownDock(page, name);
        assert.equal(dock.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        assert.equal(dock.width, row.width, `${name} layout viewport width`);
        assertDockPlacement(row, dock, name);
        console.log(`R55-W05 ${name} dock=[${dock.parts.dock.left},${dock.parts.dock.right}]`);
      }
      await cdp.detach();
    }
  });

test("R48-S09 segments bound task editor and groups",
  { timeout: 180_000 }, async (t) => {
    const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
    t.after(() => browser.close());
    console.log(`Browser ${browser.version()}`);
    const context = await authenticatedContext(browser);
    t.after(() => context.close());
    const page = await context.newPage();
    const response = await page.goto(`${fixture.url}/app`);
    assert.equal(response.status(), 200);
    await waitForReady(page);
    const cdp = await context.newCDPSession(page);
    const physical = await page.evaluate(() => ({
      h2: matchMedia("(horizontal-viewport-segments: 2)").matches,
      v2: matchMedia("(vertical-viewport-segments: 2)").matches }));
    console.log(`physical segments h2=${physical.h2} v2=${physical.v2}`);
    if (physical.h2 || physical.v2) {
      const frame = await readFrame(page);
      assert.ok(frame.taskInput.right > frame.taskInput.left, "physical editor visible");
      console.log(`physical confirmation input=[${frame.taskInput.left},${frame.taskInput.right}]`);
    } else {
      console.log("no physical segments; emulated assertions still run");
    }
    await emulate(page, cdp, 480, 720, null);
    await page.locator("#tasksTab").click();
    const single = await readFrame(page);
    assert.equal(single.h2, false, "single segment reports no dual");
    assert.ok(single.taskInput.right <= 481, "single 480px editor in viewport");
    console.log(`single 480x720 ok input=[${single.taskInput.left.toFixed(1)},${single.taskInput.right.toFixed(1)}]`);
    await checkHorizontal(page, cdp, 960, 720, 470, 20, "equal landscape");
    await checkHorizontal(page, cdp, 960, 720, 300, 20, "unequal left300");
    await checkHorizontal(page, cdp, 960, 720, 640, 20, "unequal left640");
    await checkHorizontal(page, cdp, 720, 960, 350, 20, "unequal portrait");
    for (const [offset, label] of [[470, "equal"], [300, "unequal top300"], [640, "unequal top640"]]) {
      await emulate(page, cdp, 720, 960, { orientation: "horizontal", offset, maskLength: 20 });
      for (const screen of ["tasks", "timer"]) {
        if (screen === "tasks") await page.locator("#tasksTab").click();
        else await page.locator("#timerTab").click();
        await page.waitForTimeout(250);
        const vert = await readFrame(page);
        assert.equal(vert.v2, true, `${label} vertical reporting`);
        assert.equal(vert.rowGap, "20px", `${label} vertical derived gap`);
        assertAvoidsY(vert, offset, offset + 20, `${label} portrait hinge ${screen}`);
        console.log(`${label} portrait ${screen} ok top=${vert.taskInput.top.toFixed(1)} gap=${vert.rowGap}`);
      }
    }
    await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await cdp.send("Emulation.clearDisplayFeaturesOverride").catch(() => {});
    await cdp.detach();
  });

// R55-W15: the site footer is a child of body, outside main. On a vertical
// fold it takes the masthead's first-segment anchor in both reading
// directions, so no footer link or text lies across the fold; a single screen
// and a horizontal fold keep the full-width footer. Unequal folds, another
// mask length, a portrait viewport and 200% text tell the first segment from
// a half-viewport guess and from a rule that fits only one size.
const FOOTER_ROWS = [
  { width: 720, height: 680, fold: 350 }, { width: 1100, height: 700, fold: 540 },
  { width: 720, height: 680, fold: 200 }, { width: 720, height: 680, fold: 480, mask: 60 },
  { width: 600, height: 900, fold: 290 }, { width: 720, height: 680, fold: 350, textScale: "200%" },
].map((row) => ({ ...row, orientation: "vertical", mask: row.mask ?? 20 }))
  .concat([{ width: 720, height: 680, fold: 300, mask: 20, orientation: "horizontal" },
    { width: 720, height: 680, orientation: null }])
  .map((row) => ({ ...row, label: `${row.width}x${row.height} ${row.orientation ?? "single"} fold`
    + `${row.orientation ? ` ${row.fold} mask ${row.mask}` : ""}${row.textScale ? ` ${row.textScale} text` : ""}` }));

async function readFooter(page) {
  return page.evaluate(() => {
    const box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const footer = document.querySelector(".site-footer");
    const contents = document.createRange();
    contents.selectNodeContents(footer);
    return { dir: document.documentElement.dir, width: innerWidth, footer: box(footer.getBoundingClientRect()),
      links: [...footer.querySelectorAll("a")].map((link) => box(link.getBoundingClientRect())),
      parts: [...contents.getClientRects()].filter((r) => r.width > 0).map(box) };
  });
}

function assertFooterPlacement(row, frame, name) {
  assert.ok(frame.links.length > 0 && frame.parts.length > frame.links.length, `${name} footer measured`);
  const [low, high] = row.orientation === "vertical" ? [0, row.fold] : [0, row.width];
  assert.ok(Math.abs(frame.footer.left - low) <= 1 && Math.abs(frame.footer.right - high) <= 1,
    `${name} footer [${frame.footer.left},${frame.footer.right}] fills [${low},${high}]`);
  if (row.orientation !== "vertical") return;
  for (const [kind, boxes] of [["link", frame.links], ["text", frame.parts]]) {
    for (const r of boxes) {
      assert.ok(r.left >= low - 1 && r.right <= high + 1, `${name} footer ${kind} [${r.left},${r.right}] in first segment`);
    }
  }
}

// One browser per locale: a page of its own, with no state from the other.
async function openFooterPage(t, locale) {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const context = await authenticatedContext(browser);
  const page = await context.newPage();
  assert.equal((await page.goto(`${fixture.url}/app?locale=${locale}`)).status(), 200);
  await waitForReady(page);
  await page.route("**/api/v1/sync", (route) => route.abort("internetdisconnected"));
  await page.locator("#tasksTab").click();
  return { page, cdp: await context.newCDPSession(page) };
}

test("R55-W15 the site footer stays in the first segment of a vertical fold",
  { timeout: 180_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openFooterPage(t, locale);
      for (const row of FOOTER_ROWS) {
        const name = `${locale} ${row.label}`;
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale ?? "");
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const frame = await readFooter(page);
        assert.equal(frame.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        assert.equal(frame.width, row.width, `${name} layout viewport width`);
        assertFooterPlacement(row, frame, name);
        console.log(`R55-W15 ${name} footer=[${frame.footer.left},${frame.footer.right}]`
          + ` links=${JSON.stringify(frame.links.map((r) => [r.left, r.right]))}`);
      }
      await cdp.detach();
    }
  });

// R55-W16: the skip link is fixed to the viewport, outside main. Focused from
// the keyboard on a vertical fold, it and its focus ring stay in the first
// segment, where main, the masthead and the footer sit, at that segment's
// start edge for the reading direction. A single screen and a horizontal fold
// keep the link at the viewport's start edge. The rows are the footer's, plus
// 200% text in a 250 px segment, where the label must wrap to stay inside.
const SKIP_LINK_ROWS = FOOTER_ROWS.concat([{ width: 720, height: 680, fold: 250, mask: 20, orientation: "vertical",
  textScale: "200%", label: "720x680 vertical fold 250 mask 20 200% text" }]);

async function readFocusedSkipLink(page, selector = "#skipTimerLink") {
  await page.evaluate((selector) => {
    window.scrollTo({ left: 0, top: 0, behavior: "instant" });
    document.querySelector(selector).focus();
  }, selector);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  return page.evaluate((selector) => {
    const link = document.querySelector(selector);
    const r = link.getBoundingClientRect();
    const style = getComputedStyle(link);
    return { dir: document.documentElement.dir, width: innerWidth,
      focused: document.activeElement === link && link.matches(":focus-visible"),
      link: { left: r.left, right: r.right, top: r.top, bottom: r.bottom },
      ring: style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset),
      chrome: ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"]
        .reduce((sum, key) => sum + parseFloat(style[key]), 0),
      text: (() => {
        const range = document.createRange();
        range.selectNodeContents(link);
        const runs = [...range.getClientRects()].filter((run) => run.width > 0);
        return { left: Math.min(...runs.map((run) => run.left)), right: Math.max(...runs.map((run) => run.right)),
          lines: new Set(runs.map((run) => Math.round(run.top))).size };
      })(),
      // Width of the label on one line, measured on an unplaced copy.
      natural: (() => {
        const copy = link.cloneNode(true);
        copy.style.cssText = "position: absolute; left: 0; right: auto; width: max-content; visibility: hidden";
        document.body.append(copy);
        const width = copy.getBoundingClientRect().width;
        copy.remove();
        return width;
      })(),
      // The base rule's start inset is 0.75rem.
      inset: 0.75 * parseFloat(getComputedStyle(document.documentElement).fontSize) };
  }, selector);
}

function assertSkipLinkPlacement(row, frame, name) {
  assert.equal(frame.focused, true, `${name} skip link has keyboard focus`);
  assert.ok(frame.ring > 0, `${name} skip link focus ring measured`);
  const high = row.orientation === "vertical" ? row.fold : row.width;
  const { left, right, top, bottom } = frame.link;
  assert.ok(left - frame.ring >= -1 && right + frame.ring <= high + 1 && top - frame.ring >= -1 && bottom > top,
    `${name} focused skip link and ring [${left},${right}] inside [0,${high}]`);
  if (frame.text.lines === 1) {
    assert.ok(Math.abs(right - left - frame.chrome - (frame.text.right - frame.text.left)) <= 1,
      `${name} skip link [${left},${right}] keeps its content width`);
  }
  const start = frame.dir === "rtl" ? high - right : left;
  assert.ok(Math.abs(start - frame.inset) <= 1,
    `${name} skip link [${left},${right}] starts ${frame.inset}px from the start edge of [0,${high}]`);
}

test("R55-W16 the focused skip link stays in the first segment of a vertical fold",
  { timeout: 180_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openFooterPage(t, locale);
      for (const row of SKIP_LINK_ROWS) {
        const name = `${locale} ${row.label}`;
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale ?? "");
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const frame = await readFocusedSkipLink(page);
        assert.equal(frame.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        assert.equal(frame.width, row.width, `${name} layout viewport width`);
        assertSkipLinkPlacement(row, frame, name);
        console.log(`R55-W16 ${name} skip=[${frame.link.left},${frame.link.right}] ring=${frame.ring}`
          + ` text=[${frame.text.left},${frame.text.right}] lines=${frame.text.lines}`);
      }
      await cdp.detach();
    }
  });

// R55-W24: the landing page has its own skip link, fixed to the viewport with
// a physical left inset. Focused from the keyboard on a vertical fold, it and
// its focus ring stay in the first segment, where the masthead and the landing
// shell sit, at that segment's start edge for the reading direction and 0.75rem
// below its top. When the label fits on one line between the segment insets,
// the link keeps one line and its natural width; otherwise it wraps to the
// segment width. A single screen and a horizontal fold keep today's position
// at the viewport's left edge. The rows are the app skip link's, plus 400% text
// in a 350 px segment. Since R55-W25 that row runs in `ar-XB` too: the page no
// longer widens past the viewport there.
const LANDING_SKIP_LINK_ROWS = SKIP_LINK_ROWS.concat([{ width: 720, height: 680, fold: 350, mask: 20,
  orientation: "vertical", textScale: "400%", label: "720x680 vertical fold 350 mask 20 400% text" }]);

function assertLandingSkipLinkPlacement(row, frame, name) {
  assert.equal(frame.focused, true, `${name} landing skip link has keyboard focus`);
  assert.ok(frame.ring > 0, `${name} landing skip link focus ring measured`);
  const vertical = row.orientation === "vertical";
  const high = vertical ? row.fold : row.width;
  const { left, right, top, bottom } = frame.link;
  assert.ok(left - frame.ring >= -1 && right + frame.ring <= high + 1 && bottom > top,
    `${name} focused landing skip link and ring [${left},${right}] inside [0,${high}]`);
  assert.ok(Math.abs(top - frame.inset) <= 1, `${name} landing skip link top ${top} is ${frame.inset}px below the top`);
  const room = high - (vertical ? 2 : 1) * frame.inset;
  const roomy = frame.natural <= room + 1;
  if (roomy) assert.equal(frame.text.lines, 1, `${name} landing skip link label fits on one line`);
  assert.ok(Math.abs(right - left - Math.min(frame.natural, room)) <= 1,
    `${name} landing skip link [${left},${right}] is ${Math.min(frame.natural, room)}px wide`);
  const start = vertical && frame.dir === "rtl" ? high - right : left;
  assert.ok(Math.abs(start - frame.inset) <= 1,
    `${name} landing skip link [${left},${right}] starts ${frame.inset}px from the start edge of [0,${high}]`);
  return roomy;
}

// One browser per locale: a page of its own, with no state from the other.
async function openLandingPage(t, locale) {
  const browser = await chromium.launch({ headless: true, args: ["--ignore-certificate-errors"],
    executablePath: process.env.CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const context = await browser.newContext({ ignoreHTTPSErrors: true });
  const page = await context.newPage();
  assert.equal((await page.goto(`${fixture.url}/?locale=${locale}`)).status(), 200);
  await page.waitForFunction((dir) => document.documentElement.getAttribute("dir") === dir,
    locale === "ar-XB" ? "rtl" : "ltr", { timeout: 15_000 });
  return { page, cdp: await context.newCDPSession(page) };
}

test("R55-W24 the focused landing skip link stays in the first segment of a vertical fold",
  { timeout: 180_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openLandingPage(t, locale);
      const roomyFolds = [];
      for (const row of LANDING_SKIP_LINK_ROWS) {
        const name = `${locale} ${row.label}`;
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale ?? "");
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const frame = await readFocusedSkipLink(page, ".skip-link");
        assert.equal(frame.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        assert.equal(frame.width, row.width, `${name} layout viewport width`);
        if (assertLandingSkipLinkPlacement(row, frame, name) && row.orientation === "vertical") roomyFolds.push(name);
        console.log(`R55-W24 ${name} skip=[${frame.link.left},${frame.link.right}] top=${frame.link.top}`
          + ` natural=${frame.natural} lines=${frame.text.lines}`);
      }
      assert.ok(roomyFolds.length > 0, `${locale} some vertical fold rows keep the label on one line`);
      await cdp.detach();
    }
  });

// R55-W17: the Timer digits take their size from the Timer machine's width as
// well as from the text scale, and the dial grows to hold its board. At
// enlarged text in a narrow segment the digits kept a rem floor wider than
// the machine, wrapped one glyph per line, and the board spilled out of the
// square dial over the instruction. Each row asserts that the digits take at
// most two lines, that every line and the kicker lie inside the board, the
// board inside the dial, the dial above the instruction, and at default text
// the dial square;
// that the digits stay the largest text on the board; that the kicker and the
// dial pointer cover neither the phase nor the digits, nor each other; that the
// board reads phase, digits, detail, progress from top to bottom; that the
// pointer hangs at its declared offset and, at default text, the kicker keeps
// its place; that no part of the Timer screen or the dock leaves the viewport,
// or the first segment of a vertical fold; and at default text that the page
// is no wider than the viewport. At enlarged text the account and history rows
// and the masthead (R55-W27) widen the page with some fonts, so those rows
// leave the bound and the page width is not checked; the dial, its labels and
// the recipe rail stay in the bound, and the rail padding leaves its controls
// at least half of the rail's width.
// The single-screen, horizontal-fold and wide rows guard the other Timer
// layouts. The 125% and 150% rows cover R55-W28, where the long right-to-left
// kicker covered the phase on a phone, and the 180-minute rows hold the
// widest countdown under the pointer.
const LONG_TIMER_KICKER = "Zeitmessung läuft gerade";
const TIMER_DIAL_ROWS = [
  ...["", "200%", "300%", "400%"].flatMap((textScale) => [
    { width: 720, height: 680, fold: 350, orientation: "vertical", textScale },
    { width: 1100, height: 700, fold: 540, orientation: "vertical", textScale },
    { width: 720, height: 680, fold: 300, orientation: "horizontal", textScale },
    { width: 390, height: 844, orientation: null, textScale },
    { width: 844, height: 390, orientation: null, textScale }]),
  ...["", "400%"].flatMap((textScale) => [
    { width: 320, height: 568, orientation: null, textScale },
    { width: 1024, height: 1366, orientation: null, textScale },
    { width: 1440, height: 900, orientation: null, textScale }]),
  ...["125%", "150%"].flatMap((textScale) => [
    { width: 720, height: 680, fold: 350, orientation: "vertical", textScale },
    { width: 1100, height: 700, fold: 540, orientation: "vertical", textScale },
    { width: 390, height: 844, orientation: null, textScale }]),
  ...["", "200%", "400%"].flatMap((textScale) => [
    { width: 720, height: 680, fold: 350, orientation: "vertical", textScale, focusMinutes: 180 },
    { width: 390, height: 844, orientation: null, textScale, focusMinutes: 180 }]),
  // A long left-to-right kicker, as a translation may bring, must stay in its
  // column beside the phase rather than run over it.
  ...["", "125%"].flatMap((textScale) => [
    { width: 1100, height: 700, fold: 540, orientation: "vertical", textScale, kicker: LONG_TIMER_KICKER },
    { width: 390, height: 844, orientation: null, textScale, kicker: LONG_TIMER_KICKER }]),
].map((row) => ({ pageWidth: !row.textScale, focusMinutes: 25, locales: ["en", "ar-XB"], ...row, mask: 20,
  ...(row.kicker && { locales: ["en"] }),
  label: `${row.width}x${row.height} ${row.orientation ?? "single"} fold`
    + `${row.orientation ? ` ${row.fold}` : ""} ${row.textScale || "100%"} text`
    + `${row.focusMinutes ? ` ${row.focusMinutes} min` : ""}${row.kicker ? " long kicker" : ""}` }));

// At default text the kicker keeps its corner place in the board, except on
// viewports of 370 px or less, which hide it.
const timerKickerPlace = (row) => (row.textScale ? null : row.width <= 370 ? "hidden" : "corner");

async function readTimerDial(page) {
  await page.evaluate(() => {
    const dial = document.getElementById("dial").getBoundingClientRect();
    window.scrollTo({ left: 0, top: scrollY + dial.top, behavior: "instant" });
  });
  return page.evaluate(() => {
    const box = (r) => ({ left: r.left, right: r.right, top: r.top, bottom: r.bottom });
    const element = (selector) => box(document.querySelector(selector).getBoundingClientRect());
    const digits = document.createRange();
    digits.selectNodeContents(document.getElementById("timerDisplay"));
    // The Timer screen without its account and history rows (R55-W27, which
    // widen with some fonts at enlarged text), plus the dock. This keeps the
    // dial, its board labels and the recipe rail in the bound.
    const timerParts = [...document.querySelectorAll("#timerScreen *, #timerDock *")]
      .filter((part) => !part.closest("#accountSection, .history-strip"))
      .map((part) => part.getBoundingClientRect()).filter((r) => r.width > 0);
    return { dir: document.documentElement.dir, width: innerWidth, scrollWidth: document.scrollingElement.scrollWidth,
      lines: [...digits.getClientRects()].filter((r) => r.width > 0).map(box),
      digitsSize: parseFloat(getComputedStyle(document.getElementById("timerDisplay")).fontSize),
      phaseSize: parseFloat(getComputedStyle(document.getElementById("phaseLabel")).fontSize),
      board: element(".dial-center"), dial: element("#dial"), instruction: element("#timerInstruction"),
      boardMargin: parseFloat(getComputedStyle(document.querySelector(".dial-center")).marginTop),
      kicker: document.querySelector(".board-kicker").checkVisibility() ? element(".board-kicker") : null,
      pointer: element(".dial-pointer"), phase: element("#phaseLabel"), display: element("#timerDisplay"),
      detail: element("#timerDetail"), progress: element("#longBreakProgress"),
      kickerText: document.querySelector(".board-kicker").textContent,
      timerLeft: Math.min(...timerParts.map((r) => r.left)), timerRight: Math.max(...timerParts.map((r) => r.right)),
      rail: railRoom(document.getElementById("durationForm")) };
    function railRoom(rail) {
      const style = getComputedStyle(rail);
      const width = rail.getBoundingClientRect().width;
      return { width, content: rail.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    }
  });
}

// Resolves the board and pointer offsets the style sheet declares with probes
// measured in place, so the expected kicker and pointer positions follow the
// tokens and the root text size instead of repeating them.
async function readDialInsets(page) {
  return page.evaluate(() => {
    const probe = (parent, size) => {
      const node = document.createElement("span");
      node.style.cssText = `position: absolute; visibility: hidden; margin: 0; border: 0; padding: 0; ${size}`;
      parent.append(node);
      const { width, height } = node.getBoundingClientRect();
      node.remove();
      return { width, height };
    };
    const board = document.querySelector(".dial-center");
    const dial = document.getElementById("dial");
    const corner = probe(board, "width: var(--board-kicker-left); height: var(--board-kicker-top)");
    const style = getComputedStyle(board);
    const px = (property) => parseFloat(style.getPropertyValue(property));
    return { kickerLeft: corner.width, kickerTop: corner.height,
      pointerOffset: probe(dial, "width: var(--dial-pointer-offset); height: 0").width,
      dialBorderTop: parseFloat(getComputedStyle(dial).borderTopWidth),
      borderLeft: px("border-left-width"), borderTop: px("border-top-width") };
  });
}

// Shows a longer kicker for one row, then the shipped text again.
async function setKickerText(page, text) {
  await page.evaluate((replacement) => {
    const kicker = document.querySelector(".board-kicker");
    window.shippedTimerKicker ??= kicker.textContent;
    kicker.textContent = replacement ?? window.shippedTimerKicker;
  }, text ?? null);
}

function assertInside(inner, outer, label) {
  assert.ok(inner.left >= outer.left - 1 && inner.right <= outer.right + 1
    && inner.top >= outer.top - 1 && inner.bottom <= outer.bottom + 1,
  `${label} [${inner.left},${inner.right}]x[${inner.top},${inner.bottom}]`
    + ` inside [${outer.left},${outer.right}]x[${outer.top},${outer.bottom}]`);
}

function assertBoardLabelsClear(frame, name) {
  const overlaps = (a, b) => a.left < b.right - 0.5 && a.right > b.left + 0.5
    && a.top < b.bottom - 0.5 && a.bottom > b.top + 0.5;
  for (const [label, cover] of [["kicker", frame.kicker], ["dial pointer", frame.pointer]]) {
    if (!cover) continue;
    const targets = [["phase", frame.phase], ["digits", frame.display]];
    if (label === "dial pointer" && frame.kicker) targets.push(["kicker", frame.kicker]);
    for (const [target, box] of targets) {
      assert.ok(!overlaps(cover, box), `${name} ${label} [${cover.left},${cover.right}]x[${cover.top},${cover.bottom}]`
        + ` clear of the ${target} [${box.left},${box.right}]x[${box.top},${box.bottom}]`);
    }
  }
}

// At default text the dial is square. Only the 180-minute countdown may need
// a taller dial, when wider fonts wrap it in a fold segment; the dial then
// grows exactly to the board and its clearance from the pointer.
function assertDefaultDialShape(row, frame, name) {
  const dialWidth = frame.dial.right - frame.dial.left;
  const dialHeight = frame.dial.bottom - frame.dial.top;
  const boardNeeds = frame.board.bottom - frame.board.top + 2 * frame.boardMargin;
  const grownToBoard = row.focusMinutes === 180 && boardNeeds > dialWidth && Math.abs(dialHeight - boardNeeds) <= 1;
  assert.ok(Math.abs(dialHeight - dialWidth) <= 1 || grownToBoard,
    `${name} dial ${dialWidth}x${dialHeight} is square, or grown to the board's ${boardNeeds}`);
}

function assertTimerDialPlacement(row, frame, name) {
  const usableRight = row.orientation === "vertical" ? row.fold : row.width;
  assert.ok(frame.timerLeft >= -1 && frame.timerRight <= usableRight + 1,
    `${name} Timer screen and dock [${frame.timerLeft},${frame.timerRight}] inside [0,${usableRight}]`);
  if (row.pageWidth) assert.equal(frame.scrollWidth, row.width, `${name} page scroll width fits the viewport`);
  // One break is allowed for wider fallback fonts; a glyph per line is not.
  assert.ok(frame.lines.length > 0 && frame.lines.length <= 2, `${name} digits on ${frame.lines.length} lines, at most 2`);
  assert.ok(frame.digitsSize > frame.phaseSize, `${name} digits ${frame.digitsSize}px above phase ${frame.phaseSize}px`);
  for (const [index, line] of frame.lines.entries()) assertInside(line, frame.board, `${name} digit line ${index}`);
  if (frame.kicker) assertInside(frame.kicker, frame.board, `${name} kicker`);
  assertInside(frame.board, frame.dial, `${name} board`);
  assertBoardLabelsClear(frame, name);
  assertBoardOrder(frame, name);
  assertRecipeRailRoom(frame, name);
  if (!row.textScale) assertDefaultDialShape(row, frame, name);
  assert.ok(frame.dial.bottom <= frame.instruction.top + 1,
    `${name} dial bottom ${frame.dial.bottom} above the instruction top ${frame.instruction.top}`);
}

// The recipe rail caps its padding by its container (R55-W17), so in a narrow
// segment at enlarged text the padding leaves the rail's controls at least half
// of its width. The old rem floor took more than half there. Its only overflow
// is the delete-account button in the rail's account row, which R55-W27 owns
// and which leaves the bound above.
function assertRecipeRailRoom(frame, name) {
  assert.ok(frame.rail.content >= frame.rail.width / 2,
    `${name} recipe rail content ${frame.rail.content}px is at least half of its ${frame.rail.width}px`);
}

// The board reads top to bottom: phase, digits, detail, then progress.
function assertBoardOrder(frame, name) {
  const rows = [["phase", frame.phase], ["digits", frame.display], ["detail", frame.detail],
    ["progress", frame.progress]];
  for (const [index, [label, box]] of rows.entries()) {
    if (index === 0) continue;
    const [aboveLabel, above] = rows[index - 1];
    assert.ok(above.bottom <= box.top + 0.5,
      `${name} ${aboveLabel} bottom ${above.bottom} above the ${label} top ${box.top}`);
  }
}

// The pointer hangs from the dial top by its declared offset at every scale.
// At default text the kicker keeps its corner inside the board's border, the
// same physical corner in both reading directions.
function assertTimerDialOffsets(row, frame, insets, name) {
  const near = (actual, expected, label) => assert.ok(Math.abs(actual - expected) <= 1,
    `${name} ${label} ${actual}, expected ${expected}`);
  near(frame.pointer.top, frame.dial.top + insets.dialBorderTop + insets.pointerOffset, "dial pointer top");
  const place = timerKickerPlace(row);
  if (!place) return;
  assert.equal(Boolean(frame.kicker), place === "corner", `${name} kicker ${frame.kicker ? "shown" : "hidden"}, expected ${place}`);
  if (!frame.kicker) return;
  near(frame.kicker.left, frame.board.left + insets.borderLeft + insets.kickerLeft, "corner kicker left");
  near(frame.kicker.top, frame.board.top + insets.borderTop + insets.kickerTop, "corner kicker top");
}

async function setFocusMinutes(page, minutes) {
  const shown = await page.locator("#timerDisplay").textContent();
  if (shown.startsWith(`${minutes}:`)) return;
  await page.locator("#focusDuration").fill(String(minutes));
  await page.locator("#focusDuration").dispatchEvent("change");
  await page.waitForFunction((prefix) => document.getElementById("timerDisplay").textContent.startsWith(prefix),
    `${minutes}:`, { timeout: 5_000 });
}

test("R55-W17 the Timer digits stay inside the dial above the instruction at enlarged text",
  { timeout: 360_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openDockPage(t, locale);
      for (const row of TIMER_DIAL_ROWS.filter((candidate) => candidate.locales.includes(locale))) {
        const name = `${locale} ${row.label}`;
        await setFocusMinutes(page, row.focusMinutes);
        await setKickerText(page, row.kicker);
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale);
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const frame = await readTimerDial(page);
        assert.equal(frame.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        if (row.kicker) assert.equal(frame.kickerText, row.kicker, `${name} kicker text`);
        if (row.pageWidth) assert.equal(frame.width, row.width, `${name} layout viewport width`);
        assertTimerDialPlacement(row, frame, name);
        assertTimerDialOffsets(row, frame, await readDialInsets(page), name);
        console.log(`R55-W17 ${name} digits=${frame.digitsSize}px lines=${frame.lines.length}`
          + ` dial=[${frame.dial.top},${frame.dial.bottom}] instruction=${frame.instruction.top}`);
      }
      await cdp.detach();
    }
  });

// R55-W27: at 300-400% text on a 320 px phone or a 300-350 px fold segment,
// words wider than their line (the masthead tagline, task row actions, notice
// and undo text, the saved-claim recovery copy, the generated task stat
// labels) and flex items held at their longest word ran past the body. With
// mobile emulation that widened the layout viewport (338 px in ar-XB). Every box and text run must stay inside
// the device width in the default and the transient app states. The box walk
// leaves out fixed layers, which sit over the page, but the layout viewport
// check still catches one that widens it: the right-to-left skip link, parked
// above the viewport, did at 350-400% text.
const APP_WIDTH_ROWS = [
  ...["300%", "400%"].map((textScale) => ({ width: 320, height: 568, textScale })),
  { width: 390, height: 844, textScale: "400%" },
  { width: 720, height: 680, fold: 350, textScale: "400%" },
  { width: 620, height: 680, fold: 300, textScale: "400%" },
  // The three-part saved-claim recovery panel overflowed in ar-XB here.
  { width: 720, height: 680, fold: 300, orientation: "horizontal", textScale: "250%" },
].map((row) => ({ ...row, mask: 20, label: `${row.width}x${row.height}`
  + `${row.fold ? ` ${row.orientation ?? "vertical"} fold ${row.fold}` : " single"} ${row.textScale} text` }));

// Default text must lay out exactly as it does without the R55-W27 rules, on
// phones and at 125-200% on a wide window, where a lower min-content would
// let a no-wrap row squeeze a word that fits (the r0 Dismiss break).
const APP_IDENTITY_ROWS = [
  { width: 390, height: 844, textScale: "100%", mobile: true },
  { width: 320, height: 568, textScale: "100%", mobile: true },
  { width: 620, height: 680, fold: 300, mask: 20, textScale: "100%" },
  ...["100%", "150%", "200%"].map((textScale) => ({ width: 1280, height: 800, textScale, mobile: false })),
].map((row) => ({ ...row, label: `${row.width}x${row.height}${row.fold ? ` vertical fold ${row.fold}` : ""}`
  + ` ${row.textScale} text` }));

// Host fonts differ: Mac metrics are narrower than DejaVu or Liberation, so
// a regression can hide on one host. The stress leg widens every glyph run
// by the same em amount on every host, which reaches DejaVu widths on Mac.
const APP_TEXT_STRESS = Object.freeze({ none: 0, wide: 0.06 });
const APP_LONG_TASK = "Antidisestablishmentarianism";

async function readAppWidth(page, deviceWidth) {
  return page.evaluate((limit) => {
    const name = (el) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`
      + (el.classList.length ? `.${[...el.classList].join(".")}` : "");
    const layered = (el) => {
      for (let node = el; node && node !== document.body; node = node.parentElement) {
        if (node.classList.contains("visually-hidden") || getComputedStyle(node).position === "fixed") return true;
      }
      return false;
    };
    const past = (r) => r.width > 0 && (r.left < -0.5 || r.right > limit + 0.5);
    const span = (r) => `[${r.left.toFixed(1)},${r.right.toFixed(1)}]`;
    const outside = [];
    let measured = 0;
    for (const el of document.body.querySelectorAll("*")) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || layered(el)) continue;
      measured += 1;
      if (past(r)) outside.push(`${name(el)} ${span(r)}`);
    }
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim() || layered(node.parentElement)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) {
        if (past(r)) outside.push(`${name(node.parentElement)} "${node.textContent.trim().slice(0, 24)}" ${span(r)}`);
      }
    }
    return { width: innerWidth, scrollWidth: document.documentElement.scrollWidth, measured, outside };
  }, deviceWidth);
}

// Every rendered box, keyed by document position, so two layouts of the same
// DOM compare element by element.
async function readAppRects(page) {
  return page.evaluate(() => [...document.body.querySelectorAll("*")].flatMap((el, index) => {
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return [];
    const id = `${index}:${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""}`;
    return [`${id} ${[r.left, r.top, r.width, r.height].map((n) => n.toFixed(2)).join(",")}`];
  }));
}

async function setAppLayout(page, cdp, row) {
  await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale);
  await emulate(page, cdp, row.width, row.height,
    row.fold && { orientation: row.orientation ?? "vertical", offset: row.fold, maskLength: row.mask });
  if (row.fold) return;
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width, height: row.height,
    screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: row.mobile ?? true });
  await page.waitForTimeout(300);
}

// Adds `em` to every element's own letter-spacing through the CSSOM (the CSP
// allows that). The original value is kept so a repeat call stays idempotent
// and newly rendered rows get the same stress.
async function stressAppText(page, em) {
  await page.evaluate((delta) => {
    const original = (window.__w27LetterSpacing ??= new WeakMap());
    for (const el of [document.body, ...document.body.querySelectorAll("*")]) {
      if (!original.has(el)) {
        const style = getComputedStyle(el);
        const own = style.letterSpacing === "normal" ? 0 : parseFloat(style.letterSpacing) / parseFloat(style.fontSize);
        original.set(el, own);
      }
      if (delta) el.style.setProperty("letter-spacing", `${(original.get(el) + delta).toFixed(4)}em`);
    }
  }, em);
}

// The rule-off reference: the served sheet with every block that a
// "/* R55-W27:" comment introduces removed, adopted in place of the served
// sheet on the same DOM. Returns how many blocks it removed.
async function useRuleOffStyles(page, ruleOff) {
  return page.evaluate(async (off) => {
    const link = document.querySelector('link[rel="stylesheet"][href*="app.css"]');
    if (!window.__w27RuleOff) {
      const css = await (await fetch(link.href)).text();
      let text = "";
      let from = 0;
      let removed = 0;
      for (let at = css.indexOf("/* R55-W27:"); at >= 0; at = css.indexOf("/* R55-W27:", from)) {
        let end = css.indexOf("{", css.indexOf("*/", at));
        for (let depth = 0; end < css.length; end += 1) {
          if (css[end] === "{") depth += 1;
          if (css[end] === "}" && --depth === 0) break;
        }
        text += css.slice(from, at);
        from = end + 1;
        removed += 1;
      }
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(text + css.slice(from));
      window.__w27RuleOff = { sheet, removed };
    }
    link.sheet.disabled = off;
    document.adoptedStyleSheets = off ? [window.__w27RuleOff.sheet] : [];
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return window.__w27RuleOff.removed;
  }, ruleOff);
}

async function addAppTask(page, title) {
  await page.locator("#tasksTab").click();
  const present = await page.evaluate((t) => [...document.querySelectorAll("#taskList .task-name")]
    .some((el) => el.textContent.trim() === t), title);
  if (present) return;
  await page.locator("#taskInput").fill(title);
  await page.locator("#taskForm button").click();
  await page.waitForFunction((t) => [...document.querySelectorAll("#taskList .task-name")]
    .some((el) => el.textContent.trim() === t), title, { timeout: 8_000 });
}

// Drives AppView.renderConflict through the app state: a plain rejected
// change (recovery null), an unarmed saved-claim recovery (false), an armed
// one (true), or no conflict (undefined).
async function showAppConflict(page, recovery) {
  await page.evaluate((armed) => {
    const app = window.PomodoroughAppTest;
    app.state.conflict = armed === undefined ? null
      : app.tr("conflict.reason", {}, "A synchronized change was rejected.");
    app.state.savedClaimRecovery = armed === undefined || armed === null ? null : { queues: [], armed };
    app.render();
  }, recovery);
  await page.waitForTimeout(300);
  assert.equal(await page.locator("#conflictPanel").isHidden(), recovery === undefined,
    "the conflict panel keeps the state the test set");
}

// Ordered: each state starts from the one before it.
const APP_STATES = [
  ["timer", async (page) => { await page.locator("#timerTab").click(); }],
  ["task list", async (page) => {
    for (const title of ["Write quarterly report", APP_LONG_TASK]) await addAppTask(page, title);
  }],
  ["task rename", async (page) => {
    await page.locator("#taskList .task-rename").first().click();
    await page.waitForSelector("#taskList .task-rename-input");
  }],
  ["undo toast", async (page) => {
    await page.locator("#taskList .task-rename-cancel").first().click();
    await addAppTask(page, "Disposable");
    await page.locator("#taskList .task-row", { hasText: "Disposable" }).locator(".task-delete").click();
    await page.waitForSelector("#undoToast:not([hidden])");
  }],
  ["notice", async (page) => {
    await page.locator("#undoToastUndo").click();
    await page.locator("#timerTab").click();
    await page.evaluate(() => {
      window.PomodoroughAppTest.showNotice("The change could not be saved because synchronization is unavailable right now.");
      document.getElementById("noticeRetry").hidden = false;
    });
    await page.waitForSelector("#notice:not([hidden])");
  }],
  ["conflict", async (page) => {
    await page.locator("#noticeDismiss").click();
    await page.waitForSelector("#notice", { state: "hidden" });
    await showAppConflict(page, null);
  }],
  ["saved-claim recovery", async (page) => { await showAppConflict(page, false); }],
  ["armed saved-claim recovery", async (page) => { await showAppConflict(page, true); }],
  ["delete account dialog", async (page) => {
    await showAppConflict(page, undefined);
    await page.locator("#deleteAccountButton").click();
    await page.waitForSelector("#deleteAccount[open]");
  }],
  ["running timer", async (page) => {
    await page.locator("#deleteAccount .confirmation-cancel").click();
    await page.locator("#timerToggle").click();
    await page.waitForFunction(() => document.getElementById("dial").dataset.status === "running");
  }],
  ["running task list", async (page) => { await page.locator("#tasksTab").click(); }],
  ["history", async (page) => {
    await page.locator("#timerTab").click();
    await page.locator("#finishButton").click();
    await page.waitForSelector("#historyList .history-item");
  }],
];

const APP_IDENTITY_STATES = new Set(["task list", "undo toast", "notice", "conflict",
  "saved-claim recovery", "armed saved-claim recovery", "delete account dialog"]);

async function walkAppStates(t, locale, visit) {
  const { page, cdp } = await openDockPage(t, locale);
  for (const [state, enter] of APP_STATES) {
    await setAppLayout(page, cdp, { width: 390, height: 844, textScale: "" });
    await enter(page);
    await visit(page, cdp, state);
  }
  await cdp.detach();
}

function assertAppFitsViewport(row, frame, name) {
  assert.ok(frame.measured > 50, `${name} page boxes measured (${frame.measured})`);
  assert.deepEqual(frame.outside, [], `${name} no box or text run past [0,${row.width}]`);
  assert.ok(frame.scrollWidth <= frame.width,
    `${name} document scrollWidth ${frame.scrollWidth} fits innerWidth ${frame.width}`);
  assert.equal(frame.width, row.width, `${name} layout viewport ${frame.width} stays at the device width`);
}

async function checkAppFits(page, cdp, name, stress) {
  for (const row of APP_WIDTH_ROWS) {
    await setAppLayout(page, cdp, row);
    await stressAppText(page, stress);
    const frame = await readAppWidth(page, row.width);
    assertAppFitsViewport(row, frame, `${name} ${row.label}`);
  }
  console.log(`R55-W27 ${name} fits ${APP_WIDTH_ROWS.length} rows`);
}

async function checkAppIdentity(page, cdp, name, stress) {
  for (const row of APP_IDENTITY_ROWS) {
    await setAppLayout(page, cdp, row);
    await stressAppText(page, stress);
    let served = await readAppRects(page);
    let ruleOff = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.ok((await useRuleOffStyles(page, true)) >= 1, `${name} found the R55-W27 blocks`);
      ruleOff = await readAppRects(page);
      await useRuleOffStyles(page, false);
      const after = await readAppRects(page);
      if (served.length === after.length && served.every((rect, index) => rect === after[index])) break;
      served = after;
    }
    const moved = served.filter((rect, index) => rect !== ruleOff[index]);
    assert.ok(served.length > 50, `${name} ${row.label} rects measured (${served.length})`);
    assert.deepEqual(moved.slice(0, 8), [], `${name} ${row.label} lays out as without the R55-W27 rules`);
  }
  console.log(`R55-W27 ${name} matches the rule-off layout in ${APP_IDENTITY_ROWS.length} rows`);
}

for (const [stressName, stress] of Object.entries(APP_TEXT_STRESS)) {
  const leg = stress ? ` with ${stress} em letter-spacing stress` : "";
  test(`R55-W27 every app state fits a 320 px phone and 300-350 px fold segments at 300-400% text${leg}`,
    { timeout: 300_000 }, async (t) => {
      for (const locale of ["en", "ar-XB"]) {
        await walkAppStates(t, locale, async (page, cdp, state) => {
          await checkAppFits(page, cdp, `${locale} ${state} ${stressName}`, stress);
        });
      }
    });

  test(`R55-W27 default text lays out as without the R55-W27 rules${leg}`,
    { timeout: 300_000 }, async (t) => {
      for (const locale of ["en", "ar-XB"]) {
        await walkAppStates(t, locale, async (page, cdp, state) => {
          if (APP_IDENTITY_STATES.has(state)) await checkAppIdentity(page, cdp, `${locale} ${state} ${stressName}`, stress);
        });
      }
    });
}

// R55-W25: on a vertical fold the landing hero, like the masthead, takes the
// first segment, at the segment's start edge for the reading direction, and
// every line of text in main wraps inside it. The page never grows wider than
// the viewport: in `ar-XB` overflow toward the inline end runs left of the
// viewport and used to widen the layout viewport, shifting the fixed skip link
// off screen. A single screen and a horizontal fold keep the full-width hero.
// 200% text in a 200 px segment and 400% text in a 350 px one are the rows the
// old layout widened in `ar-XB`. The native section's heading and release note
// keep each word inside its own box: at 400% text on a single 720 px screen
// their two columns were narrower than one word, which widened the page on
// Linux Chromium and pushed the release note past its box on macOS.
const LANDING_HERO_ROWS = [
  ...["", "200%", "400%"].flatMap((textScale) => [
    { width: 720, height: 680, fold: 350, orientation: "vertical", textScale },
    { width: 1100, height: 700, fold: 540, orientation: "vertical", textScale },
    { width: 720, height: 680, fold: 300, orientation: "horizontal", textScale },
    { width: 720, height: 680, orientation: null, textScale }]),
  ...["", "200%"].map((textScale) => ({ width: 720, height: 680, fold: 200, orientation: "vertical", textScale })),
].map((row) => ({ ...row, mask: 20, label: `${row.width}x${row.height} ${row.orientation ?? "single"} fold`
  + `${row.orientation ? ` ${row.fold}` : ""} ${row.textScale || "100%"} text` }));

async function readLandingHero(page) {
  return page.evaluate(() => {
    const box = (r) => ({ left: r.left, right: r.right });
    const runs = [];
    const walker = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (!node.textContent.trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const r of range.getClientRects()) if (r.width > 0) runs.push({ ...box(r), text: node.textContent.trim() });
    }
    const title = document.querySelector("#hero-title");
    const nativeOverflow = [...document.querySelectorAll(".section-heading > *, .release-note :is(h3, p)")]
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${el.id || el.className || el.tagName} ${el.scrollWidth}>${el.clientWidth}`);
    return { dir: document.documentElement.dir, width: innerWidth, scrollWidth: document.scrollingElement.scrollWidth,
      hero: box(document.querySelector(".hero").getBoundingClientRect()), runs,
      title: box(title.getBoundingClientRect()), copy: box(title.parentElement.getBoundingClientRect()), nativeOverflow };
  });
}

function assertLandingHeroPlacement(row, frame, name) {
  assert.equal(frame.scrollWidth, row.width, `${name} page scroll width ${frame.scrollWidth} fits the viewport`);
  const high = row.orientation === "vertical" ? row.fold : row.width;
  assert.ok(Math.abs(frame.hero.left) <= 1 && Math.abs(frame.hero.right - high) <= 1,
    `${name} hero [${frame.hero.left},${frame.hero.right}] fills [0,${high}]`);
  assert.ok(frame.runs.length > 10, `${name} main text measured`);
  for (const run of frame.runs) {
    assert.ok(run.left >= -1 && run.right <= high + 1,
      `${name} main text "${run.text.slice(0, 24)}" [${run.left},${run.right}] inside [0,${high}]`);
  }
  const start = frame.dir === "rtl" ? frame.copy.right - frame.title.right : frame.title.left - frame.copy.left;
  assert.ok(Math.abs(start) <= 1, `${name} hero title [${frame.title.left},${frame.title.right}] at the start edge`);
  assert.deepEqual(frame.nativeOverflow, [], `${name} native section text fits its boxes`);
}

// The link box, not its ring: on a single screen at 400% text the label fills
// the viewport and the ring passes its end edge, as it did before R55-W25.
function assertSkipLinkOnScreen(row, frame, name) {
  assert.equal(frame.focused, true, `${name} landing skip link has keyboard focus`);
  const { left, right, top } = frame.link;
  assert.ok(left >= -1 && right <= row.width + 1 && top >= -1,
    `${name} focused landing skip link [${left},${right}] on screen [0,${row.width}]`);
}

test("R55-W25 the landing hero stays in the first segment of a vertical fold without widening the page",
  { timeout: 180_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openLandingPage(t, locale);
      for (const row of LANDING_HERO_ROWS) {
        const name = `${locale} ${row.label}`;
        await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale);
        await emulate(page, cdp, row.width, row.height,
          row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
        if (!row.orientation) await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width,
          height: row.height, screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
        const hero = await readLandingHero(page);
        assert.equal(hero.dir, locale === "ar-XB" ? "rtl" : "ltr", `${name} direction`);
        assert.equal(hero.width, row.width, `${name} layout viewport width`);
        assertLandingHeroPlacement(row, hero, name);
        assertSkipLinkOnScreen(row, await readFocusedSkipLink(page, ".skip-link"), name);
        console.log(`R55-W25 ${name} hero=[${hero.hero.left},${hero.hero.right}] scrollWidth=${hero.scrollWidth}`
          + ` runs=${hero.runs.length}`);
      }
      await cdp.detach();
    }
  });

// R55-W26: no public page grows wider than a plain phone or than the first
// segment of a vertical fold, at any text size, in either reading direction.
// Rem paddings and letter-spaced words used to outgrow 390 and 320 px phones
// at 300-400% text; in `ar-XB` that overflow ran left of the viewport,
// widened the layout viewport and moved the fixed skip link off screen. Every
// element box and text run of the masthead, main and footer stays inside
// [0, high], and those regions and the hero still fill it.
// A signed-out visitor reaches the signed-out page at /app and the not-found
// page at any path the web root does not serve; the privacy policy is English.
// A 430 px phone at 300-400% text keeps the narrow rules on the widest phones:
// it scrolled sideways while those rules stopped at 400 px.
const PUBLIC_PAGES = [{ path: "/", status: 200, localized: true }, { path: "/app", status: 401, localized: true },
  { path: "/no-such-page", status: 404, localized: true }, { path: "/privacy", status: 200, localized: false }];
const PUBLIC_REFLOW_ROWS = [...["", "200%", "300%", "400%"].flatMap((textScale) => [
  { width: 390, height: 844, orientation: null, textScale },
  { width: 320, height: 640, orientation: null, textScale },
  { width: 720, height: 680, fold: 350, orientation: "vertical", textScale },
  { width: 720, height: 680, fold: 300, orientation: "vertical", textScale },
]), ...["300%", "400%"].map((textScale) => ({ width: 430, height: 932, orientation: null, textScale }))]
  .map((row) => ({ ...row, mask: 20, label: `${row.width}x${row.height} ${row.orientation ? "vertical fold" : "phone"}`
  + `${row.orientation ? ` ${row.fold}` : ""} ${row.textScale || "100%"} text` }));

async function emulatePublicRow(page, cdp, row) {
  await page.evaluate((scale) => { document.documentElement.style.fontSize = scale; }, row.textScale);
  await emulate(page, cdp, row.width, row.height,
    row.orientation && { orientation: row.orientation, offset: row.fold, maskLength: row.mask });
  if (row.orientation) return;
  await cdp.send("Emulation.setDeviceMetricsOverride", { width: row.width, height: row.height,
    screenWidth: row.width, screenHeight: row.height, deviceScaleFactor: 1, mobile: true });
  await page.waitForTimeout(300);
}

async function readPublicPage(page) {
  return page.evaluate(() => {
    const box = (r) => ({ left: r.left, right: r.right });
    const regions = [...document.querySelectorAll("body > .masthead, body > main, body > footer")];
    const parts = [];
    for (const region of regions) {
      for (const element of [region, ...region.querySelectorAll("*")]) {
        const r = element.getBoundingClientRect();
        if (r.width > 0) parts.push({ ...box(r), what: `${element.tagName.toLowerCase()}.${element.className}` });
      }
      const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const r of range.getClientRects()) if (r.width > 0) parts.push({ ...box(r), what: `"${node.textContent.trim().slice(0, 24)}"` });
      }
    }
    const hero = document.querySelector(".hero");
    return { dir: document.documentElement.dir, width: innerWidth, scrollWidth: document.scrollingElement.scrollWidth,
      regions: regions.map((region) => ({ ...box(region.getBoundingClientRect()), what: region.tagName.toLowerCase() })),
      hero: hero && box(hero.getBoundingClientRect()), parts, skipLink: Boolean(document.querySelector(".skip-link")),
      title: hero && parseFloat(getComputedStyle(hero.querySelector("h1")).fontSize) };
  });
}

function assertPublicReflow(row, frame, name) {
  assert.equal(frame.width, row.width, `${name} layout viewport width ${frame.width}`);
  assert.equal(frame.scrollWidth, row.width, `${name} page scroll width ${frame.scrollWidth} fits the viewport`);
  const high = row.orientation === "vertical" ? row.fold : row.width;
  assert.ok(frame.regions.length > 0 && frame.parts.length > 10, `${name} page measured`);
  for (const region of [...frame.regions, ...(frame.hero ? [{ ...frame.hero, what: "hero" }] : [])]) {
    assert.ok(Math.abs(region.left) <= 1 && Math.abs(region.right - high) <= 1,
      `${name} ${region.what} [${region.left},${region.right}] fills [0,${high}]`);
  }
  for (const part of frame.parts) {
    assert.ok(part.left >= -1 && part.right <= high + 1,
      `${name} ${part.what} [${part.left},${part.right}] inside [0,${high}]`);
  }
}

// The wordmark name breaks beside the symbol rather than dropping below it
// while the symbol and its gap take at most half the masthead line; only a
// symbol too large for the line sends the name to a line of its own.
async function assertWordmarkNameBesideSymbol(page, name) {
  const mark = await page.evaluate(() => {
    const wordmark = document.querySelector(".wordmark");
    if (!wordmark) return null;
    const [symbol, label] = [...wordmark.children].map((child) => child.getBoundingClientRect());
    const masthead = getComputedStyle(wordmark.parentElement);
    const line = wordmark.parentElement.clientWidth - parseFloat(masthead.paddingLeft) - parseFloat(masthead.paddingRight);
    return { symbol, label, line, gap: parseFloat(getComputedStyle(wordmark).columnGap) };
  });
  if (!mark || mark.symbol.width + mark.gap > mark.line / 2) return;
  assert.ok(mark.label.top < mark.symbol.bottom,
    `${name} wordmark name top ${mark.label.top} beside the symbol ending at ${mark.symbol.bottom}`);
}

// Padded panels of the public pages (the hero, the native section, the
// departure board, the action row, both notes and the route cards) must leave room inside
// their padding for the widest piece their content breaks into.
const PADDED_PANELS = ".hero, .native-section, .departure-board, .primary-actions, .choice-note, .release-note, .route-card";

async function assertPanelsHoldTheirContent(page, name) {
  const panels = await page.evaluate((selector) => [...document.querySelectorAll(selector)]
    .filter((panel) => panel.getBoundingClientRect().width > 0).map((panel) => {
      const r = panel.getBoundingClientRect();
      const style = getComputedStyle(panel);
      return { what: panel.className, low: r.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
        high: r.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
        children: [...panel.children].map((child) => child.getBoundingClientRect()).filter((c) => c.width > 0)
          .map((c) => ({ left: c.left, right: c.right })) };
    }), PADDED_PANELS);
  for (const panel of panels) {
    for (const child of panel.children) {
      assert.ok(child.left >= panel.low - 1 && child.right <= panel.high + 1,
        `${name} ${panel.what} item [${child.left},${child.right}] inside its content box [${panel.low},${panel.high}]`);
    }
  }
}

// The departure title, the buttons and the route copy keep a content box wider
// than zero: rem paddings once left the buttons and the route copy no room at
// all, so their text stood one letter per line outside the box.
const TEXT_BOXES = "#departure-title, .primary-actions .button, .recommendation, .route-copy";

async function assertTextBoxesKeepRoom(page, name) {
  const boxes = await page.evaluate((selector) => [...document.querySelectorAll(selector)]
    .filter((box) => box.getBoundingClientRect().width > 0).map((box) => {
      const style = getComputedStyle(box);
      return { what: box.className || box.id, content: box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    }), TEXT_BOXES);
  for (const box of boxes) assert.ok(box.content > 0, `${name} ${box.what} content box ${box.content}px wider than zero`);
}

// The labels that must keep whole words. The departure title and the action
// buttons measure a word against the widest box they can take, so a button
// squeezed narrower than its words fails. The departure header and board
// labels, the eyebrows and the page and section headings share their line
// with other items or set their own measure, so they measure a word against
// their own line.
const WHOLE_WORD_LABELS = { widest: "#departure-title, .primary-actions .button",
  ownLine: ".departure-header > span, .board-label, .board-status, .eyebrow, main h1, main h2, main h3" };

// Runs in the page. Lists the words of the `labels` that break between two
// letters or digits although the word fits the room of its element. The room
// of a `widest` label is its parent's content box less its own padding and
// border; the room of an `ownLine` label is its own content box, or its
// parent's when it is inline. A break after a hyphen or a slash is a line
// break.
function readBrokenFittingWords(labels) {
  const lineOf = (node, at) => {
    const range = document.createRange();
    range.setStart(node, at);
    range.setEnd(node, at + 1);
    const rect = [...range.getClientRects()].find((r) => r.width > 0);
    return rect && Math.round(rect.top / 2);
  };
  const brokenInside = (node, word, start) => [...word].some((letter, i) => i > 0
    && /[\p{L}\p{N}]/u.test(word[i - 1]) && /[\p{L}\p{N}]/u.test(letter)
    && lineOf(node, start + i) !== undefined && lineOf(node, start + i - 1) !== undefined
    && lineOf(node, start + i) !== lineOf(node, start + i - 1));
  const contentOf = (box) => {
    const style = getComputedStyle(box);
    return box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  };
  const roomOf = (element, widest) => {
    const own = getComputedStyle(element);
    if (!widest) return contentOf(own.display === "inline" ? element.parentElement : element);
    return contentOf(element.parentElement) - parseFloat(own.paddingLeft) - parseFloat(own.paddingRight)
      - parseFloat(own.borderLeftWidth) - parseFloat(own.borderRightWidth);
  };
  const broken = [];
  const elements = [...document.querySelectorAll(labels.widest)].map((element) => [element, true])
    .concat([...document.querySelectorAll(labels.ownLine)].map((element) => [element, false]));
  for (const [element, widest] of elements) {
    if (element.getBoundingClientRect().width === 0) continue;
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of node.textContent.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const width = [...range.getClientRects()].reduce((sum, r) => sum + r.width, 0);
        if (width > roomOf(element, widest) - 1 || !brokenInside(node, match[0], match.index)) continue;
        broken.push(`${match[0]} (${Math.round(width)}px)`);
      }
    }
  }
  return broken;
}

// A word of a label or heading that fits its line stays whole: "Mac" never
// stands as M/A/C. Only a word wider than the whole line may break between
// letters.
async function assertLabelsKeepWholeWords(page, name) {
  const broken = await page.evaluate(readBrokenFittingWords, WHOLE_WORD_LABELS);
  assert.deepEqual(broken, [], `${name} labels and headings keep whole words that fit their line`);
}

// Inline padding leaves at least two thirds of every padded panel to its
// content. The rem paddings grow with the text while the screen does not: at
// 300-400% text, uncapped, they left a button no content width at all, so
// its words broke between letters although the screen had room for them.
const CAPPED_PADDINGS = ".masthead, footer, .hero, .native-section, .departure-board, .departure-header, "
  + ".recommendation, .primary-actions, .primary-actions .button, .choice-note, .release-note, .route-card";

async function assertPaddingLeavesRoom(page, name) {
  const panels = await page.evaluate((selector) => [...document.querySelectorAll(selector)]
    .filter((panel) => panel.clientWidth > 0).map((panel) => {
      const style = getComputedStyle(panel);
      return { what: panel.className || panel.tagName.toLowerCase(), width: panel.clientWidth,
        content: panel.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) };
    }), CAPPED_PADDINGS);
  for (const { what, width, content } of panels) {
    assert.ok(content * 3 >= width * 2, `${name} ${what} content ${content}px of its ${width}px padding box`);
  }
}

// The text of an action button, a footer link, the departure title, the route
// copy and the route arrow stays inside its element's border box. A word wider
// than the whole button once spilled past its border because the label's flex
// item kept that word as its minimum width, rem paddings once pushed the title
// and the route copy past their boxes, and the arrow once overhung a
// zero-width column. An element whose text shows checks its box even when that
// box is zero wide; only an element that shows no text is skipped.
const BOXED_TEXT = ".primary-actions .button, footer a, #departure-title, .route-copy strong, .route-copy small, .route-arrow";

async function assertTextInsideItsBox(page, name) {
  const boxes = await page.evaluate((selector) => [...document.querySelectorAll(selector)].map((element) => {
    const box = element.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(element);
    const rects = [...range.getClientRects()].filter((r) => r.width > 0);
    return { what: element.textContent.trim().slice(0, 24), box: [box.left, box.right], shown: rects.length > 0,
      text: [Math.min(...rects.map((r) => r.left)), Math.max(...rects.map((r) => r.right))] };
  }).filter((element) => element.shown), BOXED_TEXT);
  for (const { what, box, text } of boxes) {
    assert.ok(box[1] > box[0], `${name} "${what}" box [${box}] around its text is wider than zero`);
    assert.ok(text[0] >= box[0] - 1 && text[1] <= box[1] + 1,
      `${name} "${what}" text [${text}] inside its box [${box}]`);
  }
}

// The route copy takes the card's free room before the arrow's column does:
// the arrow's column grows past the arrow only while the copy already has its
// one-line width. The copy once broke words beside empty arrow room because
// the longest word of the route code, which spans the arrow's flexible column,
// set that column's minimum. The arrow takes at most 13% of the route list, so
// it shrinks with the list rather than with the whole screen or fold.
async function assertRouteCopyTakesFreeRoom(page, name) {
  const cards = await page.evaluate(() => [...document.querySelectorAll(".route-card")]
    .filter((card) => card.getBoundingClientRect().width > 0).map((card) => {
      const copy = card.querySelector(".route-copy");
      const arrow = card.querySelector(".route-arrow");
      const glyph = document.createRange();
      glyph.selectNodeContents(arrow);
      const list = getComputedStyle(card.parentElement);
      const width = copy.getBoundingClientRect().width;
      copy.style.width = "max-content";
      const oneLine = copy.getBoundingClientRect().width;
      copy.style.width = "";
      return { what: copy.textContent.trim().slice(0, 24), width, oneLine,
        glyph: glyph.getBoundingClientRect().width, spare: arrow.getBoundingClientRect().width - glyph.getBoundingClientRect().width,
        list: card.parentElement.clientWidth - parseFloat(list.paddingLeft) - parseFloat(list.paddingRight) };
    }));
  for (const { what, width, oneLine, glyph, spare, list } of cards) {
    assert.ok(spare <= 1 || width >= oneLine - 1,
      `${name} route "${what}" copy ${width}px of its ${oneLine}px line beside ${spare}px of empty arrow room`);
    assert.ok(glyph <= list * 0.13 + 1, `${name} route "${what}" arrow ${glyph}px within 13% of its ${list}px list`);
  }
}

// R55-W25 L2: on a vertical fold the hero title takes the size a plain phone
// as wide as the first segment gives it, not a share of the whole viewport.
async function assertFoldTitleFollowsSegment(page, cdp, row, frame, name) {
  if (row.orientation !== "vertical" || frame.title === null) return;
  await emulatePublicRow(page, cdp, { ...row, width: row.fold, orientation: null });
  const phone = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector(".hero h1")).fontSize));
  assert.ok(Math.abs(frame.title - phone) <= 0.5,
    `${name} hero title ${frame.title}px matches the ${phone}px of a ${row.fold} px wide phone`);
}

// The skip link keeps the start inset of R55-W24: the viewport's left edge on
// a plain screen, the first segment's start edge on a vertical fold. A label
// too long for the screen wraps to the room between both insets, so the link
// and its focus ring never touch the far edge, and the label stays in the box.
function assertPublicSkipLink(row, frame, name) {
  assert.equal(frame.focused, true, `${name} skip link has keyboard focus`);
  assert.ok(frame.ring > 0, `${name} skip link focus ring measured`);
  const high = row.orientation === "vertical" ? row.fold : row.width;
  const { left, right, top } = frame.link;
  assert.ok(left - frame.ring >= -1 && right + frame.ring <= high + 1 && Math.abs(top - frame.inset) <= 1,
    `${name} focused skip link and ring [${left},${right}] top ${top} inside [0,${high}]`);
  const start = row.orientation === "vertical" && frame.dir === "rtl" ? high - right : left;
  assert.ok(Math.abs(start - frame.inset) <= 1, `${name} skip link [${left},${right}] starts ${frame.inset}px from the start edge`);
  const room = high - 2 * frame.inset;
  assert.ok(Math.abs(right - left - Math.min(frame.natural, room)) <= 1,
    `${name} skip link [${left},${right}] is ${Math.min(frame.natural, room)}px wide`);
  assert.ok(frame.text.left >= left - 1 && frame.text.right <= right + 1,
    `${name} skip link label [${frame.text.left},${frame.text.right}] inside its box [${left},${right}]`);
}

test("R55-W26 public pages never scroll sideways on a phone or a vertical fold at any text size",
  { timeout: 900_000 }, async (t) => {
    for (const locale of ["en", "ar-XB"]) {
      const { page, cdp } = await openLandingPage(t, locale);
      for (const { path, status, localized } of PUBLIC_PAGES) {
        const dir = localized && locale === "ar-XB" ? "rtl" : "ltr";
        assert.equal((await page.goto(`${fixture.url}${path}?locale=${locale}`)).status(), status, `${locale} ${path} status`);
        await page.waitForFunction((want) => document.documentElement.dir === want || (!document.documentElement.dir
          && want === "ltr"), dir, { timeout: 15_000 });
        for (const row of PUBLIC_REFLOW_ROWS) {
          const name = `${locale} ${path} ${row.label}`;
          await emulatePublicRow(page, cdp, row);
          const frame = await readPublicPage(page);
          assert.equal(frame.dir || "ltr", dir, `${name} direction`);
          assertPublicReflow(row, frame, name);
          if (frame.skipLink) assertPublicSkipLink(row, await readFocusedSkipLink(page, ".skip-link"), name);
          await assertWordmarkNameBesideSymbol(page, name);
          await assertPanelsHoldTheirContent(page, name);
          await assertTextBoxesKeepRoom(page, name);
          await assertPaddingLeavesRoom(page, name);
          await assertLabelsKeepWholeWords(page, name);
          await assertTextInsideItsBox(page, name);
          await assertRouteCopyTakesFreeRoom(page, name);
          await assertFoldTitleFollowsSegment(page, cdp, row, frame, name);
          console.log(`R55-W26 ${name} scrollWidth=${frame.scrollWidth} parts=${frame.parts.length}`);
        }
      }
      await cdp.detach();
    }
  });
