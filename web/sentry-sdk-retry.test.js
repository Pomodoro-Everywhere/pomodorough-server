"use strict";

// R55-W13: after an offline start the diagnostics client tried to load the
// Sentry SDK once and never again, so the page reported nothing for its whole
// lifetime after the network returned, and reports raised meanwhile were
// dropped. The SDK URL is never fetched here: jsdom does not load external
// scripts, and each test fires the script element's load or error event.

const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const client = require("./sentry-client.js");

const WEB_DSN = "https://web-key@o1.ingest.sentry.io/2";
// The first load plus three retries; pinned so the bound cannot drift silently.
const MAX_ATTEMPTS = 4;
const HELD_REPORTS_MAX = 10;
// R55-W13F: a stalled load is abandoned after this long; pinned like the bound.
const LOAD_TIMEOUT_MS = 30_000;

// Builds a signed-in page on a production-like host with a controllable
// network state, page visibility, SDK script log and retry listener count.
function pageFixture(t, { online = true } = {}) {
  const dom = new JSDOM(
    `<!doctype html><html><head><meta name="sentry-dsn" content="${WEB_DSN}"></head><body></body></html>`,
    { url: "https://pomodorough.test/app" }
  );
  const { window } = dom;
  const { document } = window;
  const state = { online, visibility: "visible", injected: [], windowListeners: new Set(), documentListeners: new Set() };
  state.listenerCount = () => state.windowListeners.size + state.documentListeners.size;
  Object.defineProperty(window.navigator, "onLine", { configurable: true, get: () => state.online });
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state.visibility });
  trackRetryListeners(window, state.windowListeners, "online");
  trackRetryListeners(document, state.documentListeners, "visibilitychange");
  const appendChild = document.head.appendChild.bind(document.head);
  document.head.appendChild = (node) => {
    if (node.src.startsWith(client.SDK_URL)) state.injected.push(node);
    return appendChild(node);
  };
  const warnings = t.mock.method(globalThis.console, "warn", () => {});
  const timers = installFakeTimers(window);
  installGlobals(t, document);
  return {
    state, window, document, warnings, timers,
    start: () => client.start({ document, window }),
    latest: () => state.injected[state.injected.length - 1],
    fail: () => state.injected[state.injected.length - 1].dispatchEvent(new window.Event("error")),
    succeed: () => state.injected[state.injected.length - 1].dispatchEvent(new window.Event("load")),
    goOnline() { state.online = true; window.dispatchEvent(new window.Event("online")); },
    showPage(visibility) { state.visibility = visibility; document.dispatchEvent(new window.Event("visibilitychange")); }
  };
}

// Counts the retry listeners that are attached and not yet removed.
function trackRetryListeners(target, listeners, type) {
  const add = target.addEventListener.bind(target);
  const remove = target.removeEventListener.bind(target);
  target.addEventListener = (name, listener, options) => {
    if (name === type) listeners.add(listener);
    return add(name, listener, options);
  };
  target.removeEventListener = (name, listener, options) => {
    if (name === type) listeners.delete(listener);
    return remove(name, listener, options);
  };
}

// Replaces the page's timers with a clock the test advances by hand, so the
// SDK load timeout fires without waiting and no real timer outlives a test.
function installFakeTimers(window) {
  const scheduled = new Map();
  let now = 0;
  let nextId = 1;
  window.setTimeout = (callback, delay) => {
    scheduled.set(nextId, { at: now + delay, callback });
    return nextId++;
  };
  window.clearTimeout = (id) => scheduled.delete(id);
  return {
    armed: () => scheduled.size,
    advance(ms) {
      now += ms;
      for (const [id, timer] of [...scheduled]) {
        if (timer.at > now) continue;
        scheduled.delete(id);
        timer.callback();
      }
    }
  };
}

// The SDK stub stands in for the CDN bundle; nothing leaves the process.
function installGlobals(t, document) {
  const previousSentry = globalThis.Sentry;
  const previousDocument = globalThis.document;
  delete globalThis.Sentry;
  globalThis.document = document;
  client.resetFrontendErrorRateLimitForTest();
  t.after(() => {
    if (previousSentry === undefined) delete globalThis.Sentry;
    else globalThis.Sentry = previousSentry;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    client.resetFrontendErrorRateLimitForTest();
  });
}

// Like the real bundle, the stub drops every capture made before init (kept in
// `dropped` so a test can show it) and records breadcrumbs. `withClient` adds
// the bundle's getClient, which has no client until init; `started` models an
// SDK some other path already initialised; `startable: false` models a bundle
// init cannot use.
function stubSdk({ withClient = false, startable = true, started = false } = {}) {
  const sdk = { inits: started ? [{}] : [], captured: [], dropped: [], breadcrumbs: [] };
  globalThis.Sentry = {
    init: (options) => sdk.inits.push(options),
    captureException: (error, context) => {
      const capture = { name: error.name, message: error.message, context };
      (sdk.inits.length ? sdk.captured : sdk.dropped).push(capture);
    },
    addBreadcrumb: (crumb) => sdk.breadcrumbs.push(crumb)
  };
  if (startable) globalThis.Sentry.replayIntegration = (options) => ({ name: "replay", options });
  if (withClient) globalThis.Sentry.getClient = () => (sdk.inits.length ? { name: "client" } : undefined);
  return sdk;
}

function warningTexts(page) {
  return page.warnings.mock.calls.map((call) => String(call.arguments[0]));
}

test("an offline page does not retry the SDK until the browser is online again", (t) => {
  const page = pageFixture(t, { online: false });
  assert.deepEqual(page.start(), { enabled: true });
  assert.equal(page.state.injected.length, 1, "the first load still runs");
  page.fail();
  page.showPage("hidden");
  page.showPage("visible");
  page.window.dispatchEvent(new page.window.Event("online"));
  assert.equal(page.state.injected.length, 1, "no retry while navigator.onLine is false");
  page.goOnline();
  assert.equal(page.state.injected.length, 2, "one retry once the browser is online");
});

test("one retry on online loads and initialises the SDK once, then stops listening", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  page.goOnline();
  assert.equal(page.state.injected.length, 2);
  assert.equal(page.state.listenerCount(), 2, "online and visibility listeners wait while loading");
  const sdk = stubSdk();
  page.succeed();
  assert.equal(sdk.inits.length, 1);
  assert.equal(sdk.inits[0].dsn, WEB_DSN);
  page.goOnline();
  page.showPage("visible");
  assert.equal(page.state.injected.length, 2, "no load after the SDK started");
  assert.equal(sdk.inits.length, 1, "the SDK is initialised once");
  assert.equal(page.state.listenerCount(), 0, "retry listeners are removed after success");
});

test("only one SDK load is in flight at a time", (t) => {
  const page = pageFixture(t);
  page.start();
  page.goOnline();
  page.showPage("visible");
  assert.equal(page.state.injected.length, 1, "the first load is still in flight");
  page.fail();
  page.goOnline();
  page.goOnline();
  page.showPage("visible");
  assert.equal(page.state.injected.length, 2, "one retry per failure, never two at once");
});

test("a page turning visible while online retries a failed SDK load", (t) => {
  const page = pageFixture(t);
  page.start();
  page.fail();
  page.showPage("hidden");
  assert.equal(page.state.injected.length, 1, "a hidden page does not retry");
  page.showPage("visible");
  assert.equal(page.state.injected.length, 2);
});

test("SDK retries stop after a bounded number of failed loads", (t) => {
  const page = pageFixture(t);
  page.start();
  for (let signal = 0; signal < MAX_ATTEMPTS * 3; signal += 1) {
    if (page.latest().isConnected) page.fail();
    page.goOnline();
  }
  assert.equal(page.state.injected.length, MAX_ATTEMPTS);
  page.fail();
  page.goOnline();
  assert.equal(page.state.injected.length, MAX_ATTEMPTS, "no load after giving up");
  assert.equal(page.state.listenerCount(), 0, "retry listeners are removed after giving up");
  assert.equal(page.document.querySelectorAll("script[src]").length, 0, "failed elements are removed");
  assert.equal(client.SDK_LOAD_MAX_ATTEMPTS, MAX_ATTEMPTS);
  assert.match(warningTexts(page).at(-1), new RegExp(`attempt ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}.*giving up`));
});

test("a failed SDK load is warned with its reason and attempt, never swallowed", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  page.goOnline();
  page.fail();
  assert.deepEqual(warningTexts(page), [
    `Pomodorough error monitoring unavailable: SDK offline (attempt 1 of ${MAX_ATTEMPTS}); retrying when the network returns`,
    `Pomodorough error monitoring unavailable: SDK load failed (attempt 2 of ${MAX_ATTEMPTS}); retrying when the network returns`
  ]);
});

test("reports raised before the SDK starts are sent once a retry succeeds", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  const privateError = new TypeError("task Pay rent for someone@example.com");
  assert.equal(client.reportFrontendError(privateError, "sync.deferred"), false);
  assert.equal(client.reportFrontendError(new TypeError("again"), "sync.deferred"), false);
  assert.equal(client.reportFrontendError(new RangeError("other"), "storage.failure"), false);
  page.goOnline();
  const sdk = stubSdk();
  page.succeed();
  assert.deepEqual(sdk.captured.map(({ name, message }) => [name, message]), [
    ["TypeError", "sync.deferred"], ["RangeError", "storage.failure"]
  ]);
  assert.deepEqual(sdk.dropped, [], "held reports are replayed only after init");
  assert.equal(sdk.captured[0].context.tags["error.operation"], "sync.deferred");
  assert.equal(client.reportFrontendError(new Error("late"), "storage.failure"), true, "later reports go straight out");
});

test("held reports are bounded and drop the oldest first", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  const operations = Array.from({ length: HELD_REPORTS_MAX + 2 }, (_, index) => `held.operation.${index}`);
  for (const operation of operations) client.reportFrontendError(new Error("x"), operation);
  page.goOnline();
  const sdk = stubSdk();
  page.succeed();
  assert.deepEqual(sdk.captured.map(({ message }) => message), operations.slice(2));
  assert.equal(client.PENDING_REPORT_MAX, HELD_REPORTS_MAX);
});

test("held reports are dropped and counted when the SDK never loads", (t) => {
  const page = pageFixture(t);
  page.start();
  client.reportFrontendError(new Error("x"), "sync.deferred");
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
    page.fail();
    page.goOnline();
  }
  page.fail();
  assert.match(warningTexts(page).at(-1), /giving up, 1 held reports dropped/);
  const sdk = stubSdk({ started: true });
  assert.equal(client.reportFrontendError(new Error("x"), "storage.failure"), true);
  assert.deepEqual(sdk.captured.map(({ message }) => message), ["storage.failure"], "nothing stale is replayed");
});

test("repeats of one held incident do not push out another", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  client.reportFrontendError(new TypeError("first"), "sync.deferred");
  client.reportFrontendError(new RangeError("second"), "storage.failure");
  for (let repeat = 0; repeat < HELD_REPORTS_MAX; repeat += 1) {
    client.reportFrontendError(new TypeError("repeat"), "sync.deferred");
  }
  page.goOnline();
  const sdk = stubSdk();
  page.succeed();
  assert.deepEqual(sdk.captured.map(({ message }) => message), ["sync.deferred", "storage.failure"]);
});

test("a stalled SDK load times out, is removed, and the next online signal retries", (t) => {
  const page = pageFixture(t);
  page.start();
  const stalled = page.latest();
  page.timers.advance(LOAD_TIMEOUT_MS - 1);
  page.goOnline();
  assert.equal(page.state.injected.length, 1, "the stalled load still blocks a second load");
  assert.equal(page.timers.armed(), 1, "a retry signal during the load arms no second timeout");
  page.timers.advance(1);
  assert.equal(stalled.isConnected, false, "the abandoned element is removed");
  assert.equal(page.timers.armed(), 0);
  stalled.dispatchEvent(new page.window.Event("error"));
  assert.deepEqual(warningTexts(page), [
    `Pomodorough error monitoring unavailable: SDK load timed out (attempt 1 of ${MAX_ATTEMPTS}); retrying when the network returns`
  ]);
  assert.equal(page.state.listenerCount(), 2, "retry listeners stay attached");
  page.goOnline();
  assert.equal(page.state.injected.length, 2, "the next online signal starts a new load");
  page.fail();
  assert.match(warningTexts(page).at(-1), /attempt 2 of/, "a late error from the abandoned element is not an attempt");
  assert.equal(client.SDK_LOAD_TIMEOUT_MS, LOAD_TIMEOUT_MS);
});

test("a late load from an abandoned element starts nothing; the retry replays once", (t) => {
  const page = pageFixture(t);
  page.start();
  const stalled = page.latest();
  client.reportFrontendError(new TypeError("private task text"), "sync.deferred");
  page.timers.advance(LOAD_TIMEOUT_MS);
  // The browser may still finish the abandoned request and run the bundle.
  const sdk = stubSdk({ withClient: true });
  stalled.dispatchEvent(new page.window.Event("load"));
  assert.equal(sdk.inits.length, 0, "a late load does not start the SDK");
  assert.equal(client.reportFrontendError(new RangeError("x"), "storage.failure"), false, "still held");
  assert.deepEqual(sdk.captured, [], "nothing goes to an SDK without a client");
  page.goOnline();
  stalled.dispatchEvent(new page.window.Event("load"));
  assert.equal(sdk.inits.length, 0, "a late load during the retry does not settle the retry");
  assert.equal(page.timers.armed(), 1, "a late load leaves the retry's timeout armed");
  page.succeed();
  stalled.dispatchEvent(new page.window.Event("load"));
  assert.equal(sdk.inits.length, 1, "the SDK starts once");
  assert.deepEqual(sdk.captured.map(({ name, message }) => [name, message]), [
    ["TypeError", "sync.deferred"], ["RangeError", "storage.failure"]
  ]);
  assert.equal(page.state.listenerCount(), 0);
});

test("a load that settles in time disarms its timeout", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  assert.equal(page.timers.armed(), 0, "a failed load leaves no timeout armed");
  page.goOnline();
  assert.equal(page.timers.armed(), 1, "every load arms its own timeout");
  const sdk = stubSdk();
  page.succeed();
  assert.equal(page.timers.armed(), 0, "a successful load leaves no timeout armed");
  page.timers.advance(LOAD_TIMEOUT_MS * 2);
  assert.equal(page.latest().isConnected, true, "the loaded element stays");
  assert.equal(sdk.inits.length, 1);
  assert.equal(warningTexts(page).length, 1, "only the offline failure was warned");
});

test("timed-out loads count toward the attempt bound", (t) => {
  const page = pageFixture(t);
  page.start();
  client.reportFrontendError(new Error("x"), "sync.deferred");
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt += 1) {
    page.timers.advance(LOAD_TIMEOUT_MS);
    page.goOnline();
  }
  page.timers.advance(LOAD_TIMEOUT_MS);
  assert.equal(page.state.injected.length, MAX_ATTEMPTS);
  assert.match(warningTexts(page).at(-1),
    new RegExp(`load timed out \\(attempt ${MAX_ATTEMPTS} of ${MAX_ATTEMPTS}\\); giving up, 1 held reports dropped`));
  assert.equal(page.document.querySelectorAll("script[src]").length, 0, "timed-out elements are removed");
  assert.equal(page.state.listenerCount(), 0);
});

// R55-W22: Chromium makes a request for a URL that is still pending wait on
// that request, so a retry with the same URL after a stalled load reaches no
// server. Every retry must name its own URL and keep the pinned integrity.
test("each SDK retry after a stall or a failure asks for its own URL with the pinned integrity", (t) => {
  const page = pageFixture(t);
  page.start();
  page.timers.advance(LOAD_TIMEOUT_MS);
  page.goOnline();
  page.fail();
  page.goOnline();
  page.timers.advance(LOAD_TIMEOUT_MS);
  page.goOnline();
  const expected = [client.SDK_URL, `${client.SDK_URL}?attempt=2`, `${client.SDK_URL}?attempt=3`,
    `${client.SDK_URL}?attempt=4`];
  assert.deepEqual(page.state.injected.map((node) => node.src), expected);
  for (const node of page.state.injected) {
    assert.equal(node.integrity, client.SDK_INTEGRITY, `${node.src} keeps the pinned integrity`);
    assert.equal(node.crossOrigin, "anonymous", `${node.src} stays a CORS request`);
  }
  assert.equal(new Set(expected).size, MAX_ATTEMPTS, "no two attempts share a URL");
});

test("a retry that loads its own URL starts the SDK once and replays held reports", (t) => {
  const page = pageFixture(t);
  page.start();
  client.reportFrontendError(new Error("held"), "sync.deferred");
  page.timers.advance(LOAD_TIMEOUT_MS);
  page.goOnline();
  assert.equal(page.latest().src, `${client.SDK_URL}?attempt=2`);
  const sdk = stubSdk();
  page.succeed();
  assert.equal(sdk.inits.length, 1);
  assert.deepEqual(sdk.captured.map((capture) => capture.message), ["sync.deferred"]);
  assert.equal(page.state.listenerCount(), 0);
});

test("a bundle that loads but cannot start warns once with the dropped count", (t) => {
  const page = pageFixture(t);
  page.start();
  client.reportFrontendError(new TypeError("task Pay rent for someone@example.com"), "sync.deferred");
  client.reportFrontendError(new RangeError("other"), "storage.failure");
  const sdk = stubSdk({ startable: false });
  page.succeed();
  assert.equal(sdk.inits.length, 0);
  assert.deepEqual(warningTexts(page), [
    "Pomodorough error monitoring unavailable: SDK loaded but did not start; 2 held reports dropped"
  ]);
  page.goOnline();
  page.showPage("visible");
  assert.equal(page.state.injected.length, 1, "the same pinned bundle is not loaded again");
  assert.equal(page.state.listenerCount(), 0);
  assert.equal(page.timers.armed(), 0);
  assert.deepEqual(sdk.captured, [], "dropped reports are never sent");
});

test("a bundle that cannot start is warned even when no report was held", (t) => {
  const page = pageFixture(t);
  page.start();
  stubSdk({ startable: false });
  page.succeed();
  assert.deepEqual(warningTexts(page), [
    "Pomodorough error monitoring unavailable: SDK loaded but did not start; 0 held reports dropped"
  ]);
});

test("held reports with one operation and different error names each arrive", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  client.reportFrontendError(new TypeError("first"), "sync.deferred");
  client.reportFrontendError(new RangeError("second"), "sync.deferred");
  client.reportFrontendError(new TypeError("repeat"), "sync.deferred");
  page.goOnline();
  const sdk = stubSdk();
  page.succeed();
  assert.deepEqual(sdk.captured.map(({ name, message }) => [name, message]), [
    ["TypeError", "sync.deferred"], ["RangeError", "sync.deferred"]
  ]);
});

test("a late error or load from an abandoned element leaves the retry's timeout armed", (t) => {
  const page = pageFixture(t);
  page.start();
  const stalled = page.latest();
  page.timers.advance(LOAD_TIMEOUT_MS);
  page.goOnline();
  assert.equal(page.timers.armed(), 1, "the retry arms its own timeout");
  stalled.dispatchEvent(new page.window.Event("error"));
  assert.equal(page.timers.armed(), 1, "a late error does not disarm the retry");
  stalled.dispatchEvent(new page.window.Event("load"));
  assert.equal(page.timers.armed(), 1, "a late load does not disarm the retry");
  page.timers.advance(LOAD_TIMEOUT_MS);
  assert.equal(page.state.injected[1].isConnected, false, "the stalled retry is abandoned too");
  assert.match(warningTexts(page).at(-1), /load timed out \(attempt 2 of/);
});

// A replay that ran twice would capture once (dedupe) but would add an
// error.repeat breadcrumb per held report and double the dedupe window.
test("held reports are replayed once and each suppressed repeat doubles the dedupe window", (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Math, "random", () => 0.5);
  const page = pageFixture(t, { online: false });
  page.start();
  page.fail();
  client.reportFrontendError(new TypeError("x"), "sync.deferred");
  page.goOnline();
  const sdk = stubSdk();
  page.succeed();
  assert.equal(sdk.captured.length, 1, "one capture at replay");
  assert.deepEqual(sdk.breadcrumbs, [], "the replay itself is not a repeat");
  now += client.FRONTEND_ERROR_DEDUP_MS - 1;
  assert.equal(client.reportFrontendError(new TypeError("y"), "sync.deferred"), false, "inside the window");
  assert.deepEqual(sdk.breadcrumbs, [{ message: "sync.deferred", category: "error.repeat", level: "warning" }]);
  // Each suppressed repeat doubles the window once, measured from the replay:
  // one repeat makes it 2x, so the base window's end is still suppressed.
  now = 1_000_000 + client.FRONTEND_ERROR_DEDUP_MS;
  assert.equal(client.reportFrontendError(new TypeError("z"), "sync.deferred"), false, "inside the doubled window");
  assert.equal(sdk.breadcrumbs.length, 2, "one breadcrumb per suppressed repeat");
  // Two repeats make it 4x; at its end the report is sent.
  now = 1_000_000 + client.FRONTEND_ERROR_DEDUP_MS * 4;
  assert.equal(client.reportFrontendError(new TypeError("w"), "sync.deferred"), true, "after the 4x window");
  assert.equal(sdk.captured.length, 2);
});

test("a load that times out while the browser is offline is warned as timed out", (t) => {
  const page = pageFixture(t, { online: false });
  page.start();
  page.timers.advance(LOAD_TIMEOUT_MS);
  assert.deepEqual(warningTexts(page), [
    `Pomodorough error monitoring unavailable: SDK load timed out (attempt 1 of ${MAX_ATTEMPTS}); retrying when the network returns`
  ]);
});
