"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const incarnationFixture = require("./test/incarnation-fixture.js");
const { BrowserPush } = require("./browser-push.js");
const { viewFixture, waitFor } = require("./test/ux-view-fixture.js");
const sessionModule = require("./app-session.js");
const sharedCoreMetadata = require("./shared-core-metadata.js");

const SERVER_KEY = "server-key";

function memoryStorage() {
  const values = new Map();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key)
  };
}

// The browser side: one subscription per service worker, whoever created it.
function browserPushService() {
  const service = { current: null, created: 0, removed: [] };
  service.pushManager = {
    getSubscription: async () => service.current,
    subscribe: async (options) => {
      service.options = options;
      service.created += 1;
      const endpoint = `https://push.example/${service.created}`;
      service.current = {
        endpoint, toJSON: () => ({ endpoint }),
        unsubscribe: async () => {
          service.removed.push(endpoint);
          if (service.current?.endpoint === endpoint) service.current = null;
          return true;
        }
      };
      return service.current;
    }
  };
  return service;
}

function accountState(user = "user-1") {
  return {
    authenticated: true, sessionIdentityValidated: true, csrfToken: "csrf", deviceId: "browser-1",
    user: incarnationFixture.accountUser(user), localOwnerId: incarnationFixture.ownerId(user),
    pending: [], browserPushActive: false
  };
}

function pushFixture({ user, service = browserPushService(), localStorage = memoryStorage(), permission = "granted", respond, legacy = null } = {}) {
  const state = accountState(user);
  const requests = [];
  const warnings = [];
  const streams = [];
  const fixture = { connect: true };
  const registration = { pushManager: service.pushManager };
  // Old versions installed the worker for the whole site.
  const registrationsFound = [registration, ...(legacy ? [{ pushManager: legacy.pushManager }] : [])];
  const host = {
    crypto: require("node:crypto").webcrypto, localStorage, Notification: { permission },
    console: { warn: (...args) => warnings.push(args) },
    navigator: { onLine: true, serviceWorker: { ready: Promise.resolve(registration), getRegistration: async () => registration,
      getRegistrations: async () => registrationsFound } },
    location: { assign() {} }, setTimeout: () => 1,
    EventSource: class {
      constructor() {
        this.listeners = {};
        streams.push(this);
        if (fixture.connect) setImmediate(() => this.emit("open"));
      }
      addEventListener(type, listener) { this.listeners[type] = listener; }
      emit(type) { this.listeners[type]?.({}); }
      close() {}
    },
    fetch: async (url, options) => {
      requests.push({ url, ...options });
      if (respond) await respond(url);
      return { ok: true, status: 200, json: async () => ({ webPushPublicKey: SERVER_KEY }) };
    }
  };
  const push = new BrowserPush({ state, host, syncCore: incarnationFixture.sync });
  const context = incarnationFixture.captureAccountContext(state, host);
  const registrations = () => requests.filter(({ url }) => url === "/api/v2/push/register").map(({ body }) => JSON.parse(body));
  return Object.assign(fixture,
    { context, host, localStorage, push, registrations, requests, service, state, streams, warnings });
}

test("a signed-in browser with permission registers its subscription once", async () => {
  const fixture = pushFixture();
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.deepEqual({ ...fixture.service.options }, { userVisibleOnly: true, applicationServerKey: SERVER_KEY });
  assert.deepEqual(fixture.registrations(), [{
    deviceId: "browser-1", platform: "webpush", token: JSON.stringify({ endpoint: "https://push.example/1" })
  }]);
  assert.equal(fixture.requests[1].headers["X-CSRF-Token"], "csrf");
  assert.equal(fixture.requests[1].credentials, "same-origin");
  assert.equal(fixture.state.browserPushActive, true);
  await fixture.push.enable(fixture.context);
  assert.equal(fixture.requests.length, 2, "a stream reconnect must not register again");
});

test("push stays off without permission, a session, a device or a server key", async () => {
  const cases = {
    "permission not granted": ({ host }) => { host.Notification.permission = "default"; },
    "signed out": ({ state }) => { state.authenticated = false; },
    "no device": ({ state }) => { state.deviceId = null; },
    "no service worker": ({ host }) => { delete host.navigator.serviceWorker; },
    "server without push": ({ host }) => {
      host.fetch = async () => ({ ok: true, json: async () => ({ webPushPublicKey: null }) });
    }
  };
  for (const [name, change] of Object.entries(cases)) {
    const fixture = pushFixture();
    change(fixture);
    assert.equal(await fixture.push.enable(fixture.context), false, name);
    assert.equal(fixture.service.created, 0, name);
    assert.equal(fixture.state.browserPushActive, false, name);
    assert.deepEqual(fixture.warnings, [], name);
  }
});

test("a failed registration is logged and the next stream connection retries it", async () => {
  let failures = 1;
  const fixture = pushFixture({ respond: async (url) => {
    if (url.endsWith("/register") && failures-- > 0) throw new Error("offline");
  } });
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.state.browserPushActive, false);
  assert.match(String(fixture.warnings[0][1]), /offline/);
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.equal(fixture.service.created, 1, "the retry reuses the subscription");
});

test("a registration that the server refuses leaves push off", async () => {
  const fixture = pushFixture();
  const { fetch } = fixture.host;
  fixture.host.fetch = async (url, options) => {
    const response = await fetch(url, options);
    return url.endsWith("/register") ? { ...response, ok: false, status: 500 } : response;
  };
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.state.browserPushActive, false);
  assert.match(String(fixture.warnings[0][1]), /500/);
});

test("overlapping attempts register one subscription once", async () => {
  const fixture = pushFixture();
  const attempts = [fixture.push.enable(fixture.context), fixture.push.enable(fixture.context)];
  assert.deepEqual(await Promise.all(attempts), [true, true]);
  assert.equal(fixture.service.created, 1);
  assert.equal(fixture.registrations().length, 1);
});

test("the same account registers a new subscription after a release", async () => {
  const fixture = pushFixture();
  await fixture.push.enable(fixture.context);
  await fixture.push.release();
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.deepEqual(fixture.registrations().map(({ token }) => JSON.parse(token).endpoint),
    ["https://push.example/1", "https://push.example/2"]);
});

test("a stream reconnect registers again after the browser dropped or replaced the subscription", async () => {
  const fixture = pushFixture();
  await fixture.push.enable(fixture.context);
  fixture.service.current = null;
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.equal(fixture.state.browserPushActive, true);
  fixture.service.current = { ...fixture.service.current, toJSON: () => ({ endpoint: "https://push.example/rotated" }),
    endpoint: "https://push.example/rotated" };
  await fixture.push.enable(fixture.context);
  assert.deepEqual(fixture.registrations().map(({ token }) => JSON.parse(token).endpoint),
    ["https://push.example/1", "https://push.example/2", "https://push.example/rotated"]);
});

test("push is active again when a reconnect finds the subscription that one failed check missed", async () => {
  let offline = false;
  const fixture = pushFixture({ respond: async () => { if (offline) throw new Error("offline"); } });
  await fixture.push.enable(fixture.context);
  const { getSubscription } = fixture.service.pushManager;
  fixture.service.pushManager.getSubscription = async () => {
    fixture.service.pushManager.getSubscription = getSubscription;
    throw new Error("lookup failed");
  };
  offline = true;
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.state.browserPushActive, false);
  offline = false;
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.equal(fixture.state.browserPushActive, true);
  assert.equal(fixture.registrations().length, 1);
});

test("sign-out while a reconnect checks the subscription leaves push off", async () => {
  const fixture = pushFixture();
  await fixture.push.enable(fixture.context);
  const { getSubscription } = fixture.service.pushManager;
  let released;
  fixture.service.pushManager.getSubscription = async () => {
    fixture.service.pushManager.getSubscription = getSubscription;
    released = fixture.push.release();
    return getSubscription();
  };
  assert.equal(await fixture.push.enable(fixture.context), false);
  await released;
  assert.equal(fixture.state.browserPushActive, false);
  assert.equal(fixture.service.current, null);
  assert.equal(fixture.registrations().length, 1);
});

test("a subscription on an old site-wide worker is removed at sign-out and on a new registration", async () => {
  const legacy = browserPushService();
  const fixture = pushFixture({ legacy });
  await legacy.pushManager.subscribe({});
  await fixture.push.enable(fixture.context);
  assert.equal(legacy.current, null, "two subscriptions would show every push twice");
  await legacy.pushManager.subscribe({});
  await fixture.push.release();
  assert.equal(legacy.current, null);
  assert.equal(fixture.service.current, null);
  assert.equal(fixture.localStorage.getItem("pomodoroughPushOwner"), null);
});

test("one worker's failure keeps the marker and does not stop the others' removal", async () => {
  const legacy = browserPushService();
  const fixture = pushFixture({ legacy });
  await fixture.push.enable(fixture.context);
  await legacy.pushManager.subscribe({});
  failNextRemoval(fixture.service);
  await fixture.push.release();
  assert.equal(legacy.current, null);
  assert.match(String(fixture.warnings[0][1]), /push service down/);
  assert.notEqual(fixture.service.current, null);
  await fixture.push.finishRelease();
  assert.equal(fixture.service.current, null, "the marker makes the next start try again");
  assert.equal(fixture.localStorage.getItem("pomodoroughPushOwner"), null);
});

test("a page reload keeps the subscription and another account replaces it", async () => {
  const service = browserPushService();
  const localStorage = memoryStorage();
  const first = pushFixture({ service, localStorage });
  await first.push.enable(first.context);
  const reloaded = pushFixture({ service, localStorage });
  await reloaded.push.enable(reloaded.context);
  assert.equal(service.created, 1);
  const other = pushFixture({ service, localStorage, user: "user-2" });
  await other.push.enable(other.context);
  assert.deepEqual(service.removed, ["https://push.example/1"]);
  assert.deepEqual(other.registrations().map(({ token }) => JSON.parse(token).endpoint), ["https://push.example/2"]);
});

test("release removes the subscription without a request", async () => {
  const fixture = pushFixture();
  await fixture.push.enable(fixture.context);
  const sent = fixture.requests.length;
  await fixture.push.release();
  assert.deepEqual(fixture.service.removed, ["https://push.example/1"]);
  assert.equal(fixture.state.browserPushActive, false);
  assert.equal(fixture.requests.length, sent);
});

test("sign-out during the browser's subscribe step leaves no subscription", async () => {
  const fixture = pushFixture();
  const { pushManager } = fixture.service;
  const subscribe = pushManager.subscribe;
  pushManager.subscribe = async (options) => {
    await fixture.push.release();
    return subscribe(options);
  };
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.service.current, null);
  assert.deepEqual(fixture.registrations(), []);
});

test("sign-out while the server registers does not mark push active", async () => {
  const fixture = pushFixture({ respond: async (url) => {
    if (url.endsWith("/register")) await fixture.push.release();
  } });
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.service.current, null);
  assert.equal(fixture.state.browserPushActive, false);
});

function sessionActions(fixture, use = {}) {
  return sessionModule.create({
    state: fixture.state, emit() {},
    external: { host: fixture.host, syncCore: incarnationFixture.sync, elements: {},
      syncStorage: { AccountOwnershipError: incarnationFixture.storage.AccountOwnershipError } },
    use: { captureAccountContext: () => fixture.context, needsBootstrapResolution: () => false,
      tabId: () => "tab-1", cleanupIdentity: () => ({}), assertCleanupIdentity() {},
      clearLocalData: async (_identity, issuer) => issuer, tr: (_key, _values, fallback) => fallback, ...use }
  });
}

async function settle() {
  for (let turn = 0; turn < 5; turn += 1) await new Promise(setImmediate);
}

test("the session registers push when its stream opens and removes it at sign-out", async () => {
  const fixture = pushFixture();
  const session = sessionActions(fixture);
  session.openRevisionStream(fixture.context);
  await settle();
  assert.equal(fixture.registrations().length, 1);
  session.markPendingLogout();
  await settle();
  assert.deepEqual(fixture.service.removed, ["https://push.example/1"]);
});

test("every stream connection retries a registration that failed", async () => {
  let failures = 1;
  const fixture = pushFixture({ respond: async (url) => {
    if (url.endsWith("/register") && failures-- > 0) throw new Error("offline");
  } });
  const session = sessionActions(fixture);
  session.openRevisionStream(fixture.context);
  await settle();
  assert.equal(fixture.state.browserPushActive, false);
  fixture.streams[0].emit("open");
  await settle();
  assert.equal(fixture.state.browserPushActive, true);
  const sent = fixture.requests.length;
  fixture.streams[0].emit("open");
  await settle();
  assert.equal(fixture.requests.length, sent, "a registered browser sends nothing on a reconnect");
});

test("a replaced stream's late connection does not register push", async () => {
  const fixture = pushFixture();
  fixture.connect = false;
  const session = sessionActions(fixture);
  session.openRevisionStream(fixture.context);
  session.closeRevisionStream();
  fixture.streams[0].emit("open");
  await settle();
  assert.deepEqual(fixture.requests, []);
});

function failNextRemoval(service) {
  const { getSubscription } = service.pushManager;
  service.pushManager.getSubscription = async () => {
    service.pushManager.getSubscription = getSubscription;
    return { unsubscribe: async () => { throw new Error("push service down"); } };
  };
}

test("another account signing in without a sign-out removes the first account's subscription", async () => {
  // Account 1 registers for push in this browser.
  const first = pushFixture();
  const { service, localStorage } = first;
  sessionActions(first).openRevisionStream(first.context);
  await settle();
  assert.equal(service.current.endpoint, "https://push.example/1");
  assert.equal(first.registrations().length, 1);

  // Account 1's session ends without a sign-out (expiry). Account 2 signs in:
  // a fresh page load with account 1's local data still on the device.
  const next = pushFixture({ service, localStorage });
  Object.assign(next.state, { authenticated: false, sessionIdentityValidated: false, csrfToken: null, user: null });
  let blocked = false;
  const capture = () => incarnationFixture.captureAccountContext(next.state, next.host);
  const session = sessionActions(next, {
    captureAccountContext: capture, needsBootstrapResolution: () => blocked,
    quarantineOwnerState() {}, render() {}, renderProfile() {},
    // The different_owner plan waits for the person's confirmation.
    restartBootstrapForCurrentAccount: async () => { blocked = true; }
  });
  const pushFetch = next.host.fetch;
  next.host.fetch = async (url, options) => url === "/api/v1/me"
    ? { ok: true, status: 200, json: async () => ({ user: incarnationFixture.accountUser("user-2"), csrfToken: "csrf-2" }) }
    : pushFetch(url, options);
  await session.clearPendingLogoutData({}, capture()); // every start runs this
  assert.equal(await session.loadSession(capture()), true);
  session.openRevisionStream(capture());
  await settle();

  assert.equal(next.state.user.id, "user-2", "account 2 is signed in");
  assert.equal(blocked, true, "bootstrap waits for the ownership confirmation");
  assert.deepEqual(service.removed, ["https://push.example/1"],
    "account 1's subscription must be gone once account 2 is signed in");
});

test("an account change found while an edit is sent removes the first account's subscription", async () => {
  // Another tab signed in to account 2 and landed outside the app.
  const page = pushFixture();
  let blocked = false;
  const session = sessionActions(page, {
    needsBootstrapResolution: () => blocked, quarantineOwnerState() {}, render() {}, renderProfile() {},
    restartBootstrapForCurrentAccount: async () => { blocked = true; }
  });
  session.openRevisionStream(page.context);
  await settle();
  assert.equal(page.service.current.endpoint, "https://push.example/1");
  const pushFetch = page.host.fetch;
  page.host.fetch = async (url, options) => url === "/api/v1/me"
    ? { ok: true, status: 200, json: async () => ({ user: incarnationFixture.accountUser("user-2"), csrfToken: "csrf-2" }) }
    : pushFetch(url, options);

  await assert.rejects(session.refreshMutationCsrf(page.context.ownerId, page.context), /account changed/i);
  await settle();

  assert.equal(blocked, true, "bootstrap waits for the ownership confirmation");
  assert.deepEqual(page.service.removed, ["https://push.example/1"]);
});

test("the next start removes a subscription that sign-out could not remove", async () => {
  const first = pushFixture();
  const { service, localStorage } = first;
  await first.push.enable(first.context);
  failNextRemoval(service);
  sessionActions(first).markPendingLogout();
  await settle();
  assert.match(String(first.warnings[0][1]), /push service down/);
  assert.deepEqual(service.removed, []);
  first.localStorage.removeItem("pomodoroughPendingLogout");
  const restarted = pushFixture({ service, localStorage });
  await sessionActions(restarted).clearPendingLogoutData({}, restarted.context);
  await settle();
  assert.deepEqual(service.removed, ["https://push.example/1"]);
  assert.equal(localStorage.getItem("pomodoroughPushOwner"), null);
});

test("a start removes nothing that an account owns", async () => {
  const first = pushFixture();
  const { service, localStorage } = first;
  await first.push.enable(first.context);
  failNextRemoval(service);
  await first.push.release();
  const next = pushFixture({ service, localStorage, user: "user-2" });
  await next.push.enable(next.context);
  const removed = service.removed.length;
  await sessionActions(next).clearPendingLogoutData({}, next.context);
  await settle();
  assert.equal(service.removed.length, removed);
  assert.equal(service.current.endpoint, "https://push.example/2");
});

test("a subscription made during sign-out stays marked when its removal fails", async () => {
  const fixture = pushFixture();
  const { pushManager } = fixture.service;
  const { subscribe } = pushManager;
  pushManager.subscribe = async (options) => {
    await fixture.push.release();
    const subscription = await subscribe(options);
    failNextRemoval(fixture.service);
    return subscription;
  };
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.deepEqual(fixture.service.removed, []);
  await fixture.push.finishRelease();
  assert.deepEqual(fixture.service.removed, ["https://push.example/1"]);
});

test("a revoked permission turns push off and a new grant registers again", async () => {
  const fixture = pushFixture();
  await fixture.push.enable(fixture.context);
  fixture.host.Notification.permission = "denied";
  fixture.service.current = null;
  assert.equal(await fixture.push.enable(fixture.context), false);
  assert.equal(fixture.state.browserPushActive, false);
  fixture.host.Notification.permission = "granted";
  assert.equal(await fixture.push.enable(fixture.context), true);
  assert.equal(fixture.registrations().length, 2);
});

test("the enable alerts button turns push on and updates the note", async (t) => {
  const current = await viewFixture(t);
  current.host.Notification = { permission: "granted" };
  current.use.primeCompletionAlerts = async () => {};
  current.use.enableBrowserPush = async () => { current.state.browserPushActive = true; return true; };
  current.view.setupTimerEvents();
  current.view.renderTimer();
  const note = current.elements.completionLimit;
  assert.match(note.textContent, /require an active browser/);
  current.elements.enableAlerts.click();
  await waitFor(() => /while Pomodorough is closed/.test(note.textContent), "the push note");
});

function workerFixture({ languages = ["en-GB"], cached = true, windows = [] } = {}) {
  const listeners = {};
  const shown = [];
  const opened = [];
  const self = {
    PomodoroughSharedCoreMetadata: sharedCoreMetadata,
    navigator: { languages }, location: { origin: "https://pomodorough.test" },
    addEventListener: (type, listener) => { listeners[type] = listener; },
    registration: { showNotification: async (title, options) => { shown.push({ title, ...options }); } },
    clients: { matchAll: async () => windows, openWindow: async (url) => { opened.push(url); } }
  };
  const match = async (url) => cached
    ? { json: async () => JSON.parse(fs.readFileSync(path.join(__dirname, url.split("?")[0]), "utf8")) } : undefined;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "sw.js"), "utf8"),
    { self, URL, Promise, importScripts() {}, caches: { match } });
  const dispatch = async (type, event) => {
    let work;
    listeners[type]({ ...event, waitUntil: (promise) => { work = promise; } });
    await work;
  };
  return { dispatch, opened, shown };
}

const pushed = (value) => ({ data: { json: () => JSON.parse(value) } });
const focusEnd = pushed('{"timerId":"timer-1","phase":"focus","endedAtMs":1}');

test("a push names the phase that ended under the in-page alert's tag", async () => {
  const worker = workerFixture();
  await worker.dispatch("push", focusEnd);
  assert.equal(worker.shown.length, 1);
  const { title, body, tag, requireInteraction } = worker.shown[0];
  assert.equal(worker.shown[0].data.timerId, "timer-1");
  assert.deepEqual({ title, body, tag, requireInteraction }, {
    title: "Focus complete", body: "Your next Pomodorough interval is ready.", tag: "pomodorough-timer-1", requireInteraction: true
  });
});

test("a push names both breaks by the server's phase names", async () => {
  for (const [phase, title] of [["short_break", "Short break complete"], ["long_break", "Long break complete"]]) {
    for (const cached of [true, false]) {
      const worker = workerFixture({ cached });
      await worker.dispatch("push", pushed(JSON.stringify({ timerId: "timer-1", phase, endedAtMs: 1 })));
      assert.equal(worker.shown[0].title, title);
    }
  }
});

test("a push uses the browser's language and works without cached locales", async () => {
  const catalog = JSON.parse(fs.readFileSync(path.join(__dirname, "locales/ar-XB.json"), "utf8"));
  const translated = workerFixture({ languages: ["xx", "ar-XB"] });
  await translated.dispatch("push", focusEnd);
  assert.equal(translated.shown[0].body, catalog["timer.notification.body"]);
  const regional = workerFixture({ languages: ["en-GB", "ar-XB"] });
  await regional.dispatch("push", focusEnd);
  assert.equal(regional.shown[0].title, "Focus complete", "en-GB has no catalog of its own and uses English");
  const evicted = workerFixture({ cached: false });
  await evicted.dispatch("push", focusEnd);
  assert.equal(evicted.shown[0].title, "Focus complete");
});

test("an unreadable push still shows a notification", async () => {
  for (const event of [{ data: null }, pushed("not json"), pushed("null"), pushed('{"phase":"unknown"}')]) {
    const worker = workerFixture();
    await worker.dispatch("push", event);
    assert.deepEqual(worker.shown.map(({ title }) => title), ["Pomodorough"]);
  }
});

function appPage(url, log) {
  return { url: `https://pomodorough.test${url}`, focus: async () => { log.push(["focus", url]); },
    postMessage: ({ type, timerId }) => { log.push([type, timerId, url]); } };
}

function clicked(timerId) {
  const notification = { closed: 0, close() { this.closed += 1; }, data: { timerId } };
  return { notification };
}

test("a notification click focuses the open app and tells its pages, or opens it", async () => {
  for (const url of ["/app?local=1", "/app/history", "/app/tasks"]) {
    const log = [];
    const open = workerFixture({ windows: [appPage("/privacy", log), appPage("/apple", log), appPage(url, log)] });
    const event = clicked("timer-1");
    await open.dispatch("notificationclick", event);
    assert.deepEqual(log, [["phase-end-clicked", "timer-1", url], ["focus", url]]);
    assert.deepEqual(open.opened, []);
    assert.equal(event.notification.closed, 1);
  }
  const closed = workerFixture();
  await closed.dispatch("notificationclick", { notification: { close() {} } });
  assert.deepEqual(closed.opened, ["/app"]);
});

test("a push tells the open pages which phase end it showed", async () => {
  const log = [];
  const worker = workerFixture({ windows: [appPage("/app/history", log), appPage("/privacy", log)] });
  await worker.dispatch("push", focusEnd);
  assert.equal(worker.shown.length, 1);
  assert.deepEqual(log, [["phase-end-shown", "timer-1", "/app/history"]]);
});

test("the page passes the worker's messages to its alert", async (t) => {
  const current = await viewFixture(t);
  const received = [];
  const listeners = {};
  Object.defineProperty(current.host.navigator, "serviceWorker", { configurable: true,
    value: { addEventListener: (type, listener) => { listeners[type] = listener; } } });
  current.use.receivePushMessage = (message) => received.push(message);
  current.view.setupTimerEvents();
  listeners.message({ data: { type: "phase-end-clicked", timerId: "timer-1" } });
  assert.deepEqual(received, [{ type: "phase-end-clicked", timerId: "timer-1" }]);
});
