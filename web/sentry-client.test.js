"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const client = require("./sentry-client.js");

const WEB_DSN = "https://web-key@o1.ingest.sentry.io/2";

function fakeDocument({ meta = {}, withHead = true } = {}) {
  const appended = [];
  return {
    appended,
    querySelector(selector) {
      const match = /^meta\[name="([^"]+)"\]$/.exec(selector);
      if (!match) return null;
      const content = meta[match[1]];
      return typeof content === "string" ? { content } : null;
    },
    createElement(tag) {
      return { tagName: tag };
    },
    head: withHead ? { appendChild(node) { appended.push(node); } } : null
  };
}

test("sentry DSN slot accepts only well-formed HTTPS DSNs", () => {
  assert.equal(client.isUsableDsn(WEB_DSN), true);
  assert.equal(client.isUsableDsn(""), false);
  assert.equal(client.isUsableDsn("%POMODOROUGH_SENTRY_DSN%"), false);
  assert.equal(client.isUsableDsn("http://key@o1.ingest.sentry.io/2"), false);
  assert.equal(client.isUsableDsn("not a dsn"), false);
  assert.equal(client.isUsableDsn(null), false);
});

test("sentry environment validator accepts safe slugs and fails closed to production", () => {
  for (const valid of ["production", "staging", "  production-eu  ", "qa_1.eu-west", "a".repeat(64)]) {
    assert.equal(client.isUsableEnvironment(valid), true, valid);
    assert.equal(client.normalizeEnvironment(valid), valid.trim(), valid);
  }
  const invalid = [
    "", "   ", "%POMODOROUGH_SENTRY_ENVIRONMENT%", 'staging"><script>', "staging'><script>",
    "staging env", "staging/eu", ".staging", "-staging", "a".repeat(65), null, undefined, 42
  ];
  for (const value of invalid) {
    assert.equal(client.isUsableEnvironment(value), false, String(value));
    assert.equal(client.normalizeEnvironment(value), "production", String(value));
  }
});

test("sentry settings prefer the window slot over the meta tag", () => {
  const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN, "sentry-environment": "staging" } });
  const settings = client.collectSettings({
    document,
    window: { __SENTRY_DSN__: "https://other@o9.ingest.sentry.io/9", __SENTRY_ENVIRONMENT__: "canary" }
  });
  assert.equal(settings.dsn, "https://other@o9.ingest.sentry.io/9");
  assert.equal(settings.environment, "canary");
});

test("sentry settings fall back to the server-rendered meta tag", () => {
  const document = fakeDocument({
    meta: { "sentry-dsn": `  ${WEB_DSN}  `, "sentry-environment": "  staging  ", "pomodorough-version": "0.14.0" }
  });
  const settings = client.collectSettings({ document, window: {} });
  assert.equal(settings.dsn, WEB_DSN);
  assert.equal(settings.release, "pomodorough-web@0.14.0");
  assert.equal(settings.environment, "staging");
});

test("sentry settings default environment to production when unset, placeholder, or invalid", () => {
  for (const metaEnv of [undefined, "", "   ", "%POMODOROUGH_SENTRY_ENVIRONMENT%", 'staging"><script>']) {
    const meta = { "sentry-dsn": WEB_DSN };
    if (metaEnv !== undefined) meta["sentry-environment"] = metaEnv;
    const settings = client.collectSettings({ document: fakeDocument({ meta }), window: {} });
    assert.equal(settings.environment, "production", String(metaEnv));
  }
});

test("sentry settings stay disabled without a usable DSN", () => {
  assert.deepEqual(client.collectSettings({ document: fakeDocument(), window: {} }), { dsn: "" });
  assert.deepEqual(
    client.collectSettings({ document: fakeDocument({ meta: { "sentry-dsn": "%POMODOROUGH_SENTRY_DSN%" } }), window: {} }),
    { dsn: "" }
  );
  assert.equal(client.releaseFromDocument(fakeDocument()), "pomodorough-web@unknown");
});

test("sentry init pins replay sampling and masks recorded content", () => {
  const calls = [];
  const sentry = {
    replayIntegration: (options) => ({ name: "replay", options }),
    init: (options) => calls.push(options)
  };
  const initialized = client.initializeSdk({ dsn: WEB_DSN, release: "pomodorough-web@0.14.0" }, sentry);
  assert.equal(initialized, true);
  assert.equal(calls.length, 1);
  const options = calls[0];
  assert.equal(options.dsn, WEB_DSN);
  assert.equal(options.release, "pomodorough-web@0.14.0");
  assert.equal(options.environment, "production");
  assert.equal(options.replaysSessionSampleRate, 0.1);
  assert.equal(options.replaysOnErrorSampleRate, 1.0);
  assert.deepEqual(
    options.integrations.map((integration) => integration.options),
    [{ maskAllText: true, maskAllInputs: true, blockAllMedia: true }]
  );
});

test("sentry init and beforeSend forward configured environment and fail closed on invalid values", () => {
  const calls = [];
  const sentry = {
    replayIntegration: (options) => ({ name: "replay", options }),
    init: (options) => calls.push(options)
  };
  assert.equal(
    client.initializeSdk({ dsn: WEB_DSN, release: "pomodorough-web@0.59.0", environment: "staging" }, sentry),
    true
  );
  assert.equal(calls[0].environment, "staging");
  assert.equal(calls[0].beforeSend({ level: "error" }).environment, "staging");

  assert.equal(
    client.initializeSdk({ dsn: WEB_DSN, release: "pomodorough-web@0.59.0", environment: 'staging"><script>' }, sentry),
    true
  );
  assert.equal(calls[1].environment, "production");
  assert.equal(calls[1].beforeSend({ level: "error" }).environment, "production");
});

test("sentry start passes meta sentry-environment into SDK init on script load", () => {
  const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN, "sentry-environment": "staging" } });
  client.start({ document, window: {} });
  const previous = globalThis.Sentry;
  const calls = [];
  globalThis.Sentry = { replayIntegration: () => ({ name: "replay" }), init: (options) => calls.push(options) };
  try {
    document.appended[0].onload();
  } finally {
    if (previous === undefined) delete globalThis.Sentry;
    else globalThis.Sentry = previous;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].environment, "staging");
  assert.equal(calls[0].beforeSend({ level: "warning" }).environment, "staging");
});

test("sentry init refuses to start without the SDK replay integration", () => {
  assert.equal(client.initializeSdk({ dsn: WEB_DSN }, null), false);
  assert.equal(client.initializeSdk({ dsn: WEB_DSN }, { init: () => {} }), false);
});

test("sentry start injects the pinned SDK bundle only when enabled", () => {
  const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN } });
  const started = client.start({ document, window: {} });
  assert.deepEqual(started, { enabled: true });
  assert.equal(document.appended.length, 1);
  const script = document.appended[0];
  assert.equal(script.src, client.SDK_URL);
  assert.ok(script.src.includes(client.SDK_VERSION));
  assert.equal(script.integrity, client.SDK_INTEGRITY);
  assert.equal(script.crossOrigin, "anonymous");
});

test("sentry start loads the SDK on script load and stays silent without a DSN", () => {
  const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN } });
  client.start({ document, window: {} });
  const previous = globalThis.Sentry;
  const calls = [];
  globalThis.Sentry = { replayIntegration: () => ({ name: "replay" }), init: (options) => calls.push(options) };
  try {
    document.appended[0].onload();
  } finally {
    if (previous === undefined) delete globalThis.Sentry;
    else globalThis.Sentry = previous;
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0].dsn, WEB_DSN);

  const idle = fakeDocument();
  assert.deepEqual(client.start({ document: idle, window: {} }), { enabled: false });
  assert.equal(idle.appended.length, 0);
  assert.deepEqual(client.start({ document: fakeDocument({ meta: { "sentry-dsn": WEB_DSN }, withHead: false }), window: {} }), { enabled: false });
  assert.deepEqual(client.start(null), { enabled: false });
});

function withFrontendReporting(t, { dsn = WEB_DSN } = {}) {
  const calls = [];
  const breadcrumbs = [];
  const previousSentry = globalThis.Sentry;
  const previousDocument = globalThis.document;
  const hadDsnSlot = Object.hasOwn(globalThis, "__SENTRY_DSN__");
  const previousDsnSlot = globalThis.__SENTRY_DSN__;
  globalThis.Sentry = {
    captureException: (error, context) => calls.push({ error, context }),
    addBreadcrumb: (crumb) => breadcrumbs.push(crumb)
  };
  calls.breadcrumbs = breadcrumbs;
  globalThis.document = fakeDocument({ meta: dsn ? { "sentry-dsn": dsn } : {} });
  delete globalThis.__SENTRY_DSN__;
  client.resetFrontendErrorRateLimitForTest();
  t.after(() => {
    if (previousSentry === undefined) delete globalThis.Sentry;
    else globalThis.Sentry = previousSentry;
    if (previousDocument === undefined) delete globalThis.document;
    else globalThis.document = previousDocument;
    if (hadDsnSlot) globalThis.__SENTRY_DSN__ = previousDsnSlot;
    else delete globalThis.__SENTRY_DSN__;
    client.resetFrontendErrorRateLimitForTest();
  });
  return calls;
}

test("frontend errors stay silent without a usable DSN or SDK", (t) => {
  client.resetFrontendErrorRateLimitForTest();
  t.after(() => client.resetFrontendErrorRateLimitForTest());
  assert.equal(client.reportFrontendError(new Error("boom"), "sync.deferred"), false);
  const calls = withFrontendReporting(t, { dsn: "" });
  assert.equal(client.reportFrontendError(new Error("boom"), "sync.deferred"), false);
  assert.equal(calls.length, 0);
});

test("frontend errors reject missing operations and empty errors", (t) => {
  const calls = withFrontendReporting(t);
  assert.equal(client.reportFrontendError(new Error("boom"), ""), false);
  assert.equal(client.reportFrontendError(new Error("boom")), false);
  assert.equal(client.reportFrontendError(null, "sync.deferred"), false);
  assert.equal(client.reportFrontendError(undefined, "sync.deferred"), false);
  assert.equal(calls.length, 0);
});

test("frontend errors report warning-level events with only the operation tag and error name", (t) => {
  const calls = withFrontendReporting(t);
  const error = new TypeError("Sync failed (503) at https://example.com/sync user@example.com");
  assert.equal(client.reportFrontendError(error, "sync.deferred"), true);
  assert.equal(calls.length, 1);
  const { error: reported, context } = calls[0];
  assert.equal(reported.name, "TypeError");
  assert.equal(reported.message, "sync.deferred");
  assert.equal(context.level, "warning");
  assert.equal(context.tags["error.operation"], "sync.deferred");
});

test("S69 frontend reports never carry user content, only op tag plus error name", (t) => {
  const calls = withFrontendReporting(t);
  const secrets = [
    "Write release notes",
    "user@example.com",
    "https://example.com/sync?token=token-secret-xyz",
    "bearer-secret-123",
    "sk-live-abcdef123456"
  ];
  const inputs = [
    new Error(`task save failed: ${secrets.join(" ")}`),
    new TypeError(secrets[0]),
    secrets.join(" "),
    { name: "CustomError", message: secrets.join(" ") },
    { message: secrets.join(" ") }
  ];
  inputs.forEach((input, index) => {
    assert.equal(client.reportFrontendError(input, `actions.task.save-failed.${index}`), true);
  });
  assert.equal(calls.length, inputs.length);
  const payload = JSON.stringify(calls);
  for (const secret of secrets) {
    assert.ok(!payload.includes(secret), `reported payload leaks ${secret}`);
  }
  for (const [index, { error: reported, context }] of calls.entries()) {
    assert.equal(reported.message, `actions.task.save-failed.${index}`);
    assert.equal(context.tags["error.operation"], `actions.task.save-failed.${index}`);
    assert.equal(context.level, "warning");
  }
});

test("frontend errors are rate-safe within a minute window", (t) => {
  const calls = withFrontendReporting(t);
  for (let index = 0; index < client.FRONTEND_ERROR_MAX_PER_WINDOW; index += 1) {
    assert.equal(client.reportFrontendError(new Error(`failure ${index}`), `sync.deferred.${index}`), true);
  }
  assert.equal(calls.length, client.FRONTEND_ERROR_MAX_PER_WINDOW);
  assert.equal(client.reportFrontendError(new Error("overflow"), "sync.deferred.overflow"), false);
  assert.equal(calls.length, client.FRONTEND_ERROR_MAX_PER_WINDOW);
});

test("quota rejection does not poison a new incident across window rollover", (t) => {
  const calls = withFrontendReporting(t);
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Math, "random", () => 0.5);
  for (let index = 0; index < client.FRONTEND_ERROR_MAX_PER_WINDOW; index += 1) {
    assert.equal(client.reportFrontendError(new Error("quota"), `quota.${index}`), true);
  }
  now += client.FRONTEND_ERROR_WINDOW_MS - 1;
  assert.equal(client.reportFrontendError(new Error("new"), "quota.new"), false);
  now += 1;
  assert.equal(client.reportFrontendError(new Error("new"), "quota.new"), true);
  assert.equal(calls.length, client.FRONTEND_ERROR_MAX_PER_WINDOW + 1);
  assert.equal(calls.breadcrumbs.length, 0);
  assert.equal(client.reportFrontendError(new Error("new"), "quota.new"), false);
  assert.equal(calls.breadcrumbs.length, 1);
});

test("failed capture commits neither quota nor incident dedup state", (t) => {
  const calls = withFrontendReporting(t);
  const capture = globalThis.Sentry.captureException;
  t.mock.method(Date, "now", () => 1_000_000);
  t.mock.method(Math, "random", () => 0.5);
  globalThis.Sentry.captureException = () => { throw new Error("SDK unavailable"); };
  for (let index = 0; index < client.FRONTEND_ERROR_MAX_PER_WINDOW; index += 1) {
    assert.equal(client.reportFrontendError(new Error("failure"), "capture.retry"), false);
  }
  globalThis.Sentry.captureException = capture;
  assert.equal(client.reportFrontendError(new Error("failure"), "capture.retry"), true);
  for (let index = 1; index < client.FRONTEND_ERROR_MAX_PER_WINDOW; index += 1) {
    assert.equal(client.reportFrontendError(new Error("failure"), `capture.distinct.${index}`), true);
  }
  assert.equal(calls.length, client.FRONTEND_ERROR_MAX_PER_WINDOW);
  assert.equal(client.reportFrontendError(new Error("failure"), "capture.overflow"), false);
});

test("repeat bursts do not spend quota reserved for distinct incidents", (t) => {
  const calls = withFrontendReporting(t);
  t.mock.method(Date, "now", () => 1_000_000);
  t.mock.method(Math, "random", () => 0.5);
  assert.equal(client.reportFrontendError(new Error("repeat"), "repeat.original"), true);
  for (let index = 0; index < 50; index += 1) {
    assert.equal(client.reportFrontendError(new Error("repeat"), "repeat.original"), false);
  }
  for (let index = 1; index < client.FRONTEND_ERROR_MAX_PER_WINDOW; index += 1) {
    assert.equal(client.reportFrontendError(new Error("distinct"), `distinct.${index}`), true);
  }
  assert.equal(calls.length, client.FRONTEND_ERROR_MAX_PER_WINDOW);
  assert.equal(calls.breadcrumbs.length, 50);
  assert.equal(client.reportFrontendError(new Error("overflow"), "distinct.overflow"), false);
});

test("frontend repeat bursts collapse to one error plus breadcrumbs", (t) => {
  const calls = withFrontendReporting(t);
  assert.equal(client.reportFrontendError(new Error("boom"), "sync.deferred"), true);
  for (let index = 0; index < 4; index += 1) {
    assert.equal(client.reportFrontendError(new Error("boom"), "sync.deferred"), false);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls.breadcrumbs.length, 4);
  assert.ok(calls.breadcrumbs.every((crumb) => crumb.message === "sync.deferred"));
  assert.ok(calls.breadcrumbs.every((crumb) => crumb.category === "error.repeat"));
});

test("frontend dedup keeps distinct operations and error names separate", (t) => {
  const calls = withFrontendReporting(t);
  assert.equal(client.reportFrontendError(new Error("boom"), "sync.deferred"), true);
  assert.equal(client.reportFrontendError(new Error("boom"), "bootstrap.retry.deferred"), true);
  const typed = new TypeError("boom");
  assert.equal(client.reportFrontendError(typed, "sync.deferred"), true);
  assert.equal(calls.length, 3);
});

test("frontend dedup backoff stays bounded with jitter", () => {
  assert.ok(client.frontendErrorBackoff(0, 0) >= client.FRONTEND_ERROR_DEDUP_MS * 0.5);
  assert.ok(client.frontendErrorBackoff(0, 0) <= client.FRONTEND_ERROR_DEDUP_MS);
  assert.ok(client.frontendErrorBackoff(0, 1) >= client.FRONTEND_ERROR_DEDUP_MS);
  assert.ok(client.frontendErrorBackoff(0, 1) <= client.FRONTEND_ERROR_DEDUP_MS * 1.2);
  const capped = client.frontendErrorBackoff(99, 0.5);
  assert.equal(capped, client.FRONTEND_ERROR_DEDUP_MAX_MS);
});

test("frontend scrubber truncates and redacts URLs and emails", () => {
  assert.equal(client.scrubFrontendErrorMessage(""), "");
  assert.equal(client.scrubFrontendErrorMessage(null), "");
  const long = `https://example.com/${"x".repeat(2000)} user@example.com ${"y".repeat(2000)}`;
  const scrubbed = client.scrubFrontendErrorMessage(long);
  assert.ok(scrubbed.length <= client.FRONTEND_ERROR_MESSAGE_MAX);
  assert.doesNotMatch(scrubbed, /user@example\.com/);
});

test("sentry start stays off for dev hosts", () => {
  const cases = [
    ["localhost", false],
    ["localhost:8790", false],
    ["127.0.0.1", false],
    ["127.0.0.1:8790", false],
    ["::1", false],
    ["[::1]:8790", false],
    ["pomodorough.local", false],
    ["LOCALHOST", false],
    ["pomodorough.egigoka.me", true],
    ["192.168.1.10", true]
  ];
  for (const [hostname, wantEnabled] of cases) {
    const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN } });
    const started = client.start({ document, window: { location: { hostname } } });
    assert.deepEqual(started, { enabled: wantEnabled }, `hostname ${hostname}`);
    assert.equal(document.appended.length, wantEnabled ? 1 : 0, `hostname ${hostname}`);
  }
});

test("sentry dev-host matcher covers loopback and .local", () => {
  for (const host of ["localhost", "127.0.0.1", "::1", "[::1]", "box.local", "box.localhost"]) {
    assert.equal(client.isDevHostName(host), true, host);
  }
  for (const host of ["", null, undefined, "pomodorough.egigoka.me", "192.168.1.10", "example.com"]) {
    assert.equal(client.isDevHostName(host), false, String(host));
  }
  assert.equal(client.isDevHost({ document: fakeDocument(), window: {} }), false);
});

test("SDK load failure warns instead of staying silent", () => {
  const document = fakeDocument({ meta: { "sentry-dsn": WEB_DSN } });
  assert.deepEqual(client.start({ document, window: {} }), { enabled: true });
  const warnings = [];
  const previousConsole = globalThis.console;
  globalThis.console = { warn: (...args) => warnings.push(args) };
  try {
    document.appended[0].onerror();
  } finally {
    globalThis.console = previousConsole;
  }
  assert.equal(warnings.length, 1);
  assert.match(String(warnings[0][0]), /error monitoring unavailable/);
});

test("warn-only sync/session/bootstrap/view/actions sites report with static operations", () => {
  const wiredSites = [
    ["app-sync.js", "Pomodorough bootstrap gate unavailable:", "sync.preflight.bootstrap-gate"],
    ["app-sync.js", "Pomodorough pending queues unavailable:", "sync.preflight.pending-queues"],
    ["app-sync.js", "Pomodorough sync deferred:", "sync.deferred"],
    ["app-session.js", "Pomodorough session deferred:", "session.initialize.deferred"],
    ["app-session.js", "Pomodorough pending queues unavailable before logout:", "session.logout.pending-queues"],
    ["app-session.js", "Pomodorough pending logout cleanup failed:", "session.logout-recovery.cleanup-failed"],
    ["app-session.js", "Pomodorough account deletion request failed:", "session.delete-account.request-failed"],
    ["app-session.js", "Pomodorough server revocation deferred until reconnect:", "session.logout.revocation-deferred"],
    ["app-session.js", "Pomodorough local sign-out cleanup was incomplete:", "session.logout.cleanup-incomplete"],
    ["app-bootstrap.js", "Pomodorough bootstrap restart deferred:", "bootstrap.restart.deferred"],
    ["app-bootstrap.js", "Pomodorough bootstrap resolution deferred:", "bootstrap.resolution.deferred"],
    ["app-view.js", "Cross-tab sign-out cleanup was incomplete:", "view.cross-tab-logout.cleanup-incomplete"],
    ["app-view.js", "Timer ownership release failed:", "view.timer-ownership.release-failed"],
    ["app-actions.js", "Timer ownership renewal failed:", "actions.timer-ownership.renewal-failed"]
  ];
  assert.equal(wiredSites.length, 14);
  for (const [file, message, operation] of wiredSites) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    assert.match(source, new RegExp(message.replace(/[.?]/g, "\\$&")),
      `${file} must keep its warn message`);
    const call = `reportFrontendError(error, "${operation}")`;
    assert.ok(source.includes(call), `${file} must report with ${operation}`);
  }
});

test("S28 startup/session/storage sites report with static operations", () => {
  const warnSites = [
    ["app.js", "Pomodorough localization unavailable; using embedded English:", "startup.localization.unavailable"],
    ["app.js", "Pomodorough offline shell unavailable:", "startup.offline-shell.unavailable"],
    ["app-session.js", "Pomodorough remains offline:", "session.restore.offline"],
    ["app-session.js", "Deleted account local-data cleanup will retry on next launch:", "session.delete-account.cleanup-retry"]
  ];
  assert.equal(warnSites.length, 4);
  for (const [file, message, operation] of warnSites) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    assert.match(source, new RegExp(message.replace(/[.?]/g, "\\$&")),
      `${file} must keep its warn message`);
    const call = `reportFrontendError(error, "${operation}")`;
    assert.ok(source.includes(call), `${file} must report with ${operation}`);
  }
  const session = fs.readFileSync(path.join(__dirname, "app-session.js"), "utf8");
  assert.ok(session.includes('reportFrontendError(failure, "session.stream.error")'),
    "app-session.js must report stream errors with session.stream.error");
  assert.match(session, /\.onerror\s*=/, "app-session.js must wire revision stream onerror");
  const storage = fs.readFileSync(path.join(__dirname, "app-storage.js"), "utf8");
  assert.ok(storage.includes('reportFrontendError(error, "storage.failure")'),
    "app-storage.js must report with storage.failure");
  assert.match(storage, /AccountOwnershipError/, "app-storage.js must keep ownership quarantine");
});

test("S30 storage/locale sites report with static operations", () => {
  const warnSites = [
    ["i18n.js", "Pomodorough locale fallback:", "i18n.locale.fallback"],
    ["app.js", "Pomodorough durable storage unavailable:", "startup.storage.unavailable"]
  ];
  assert.equal(warnSites.length, 2);
  for (const [file, message, operation] of warnSites) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    assert.match(source, new RegExp(message.replace(/[.?]/g, "\\$&")),
      `${file} must keep its warn message`);
    const call = `reportFrontendError(error, "${operation}")`;
    assert.ok(source.includes(call), `${file} must report with ${operation}`);
  }
  const composition = fs.readFileSync(path.join(__dirname, "app.js"), "utf8");
  assert.ok(composition.includes('call(application, "tr", "notice.storageUnavailable"'),
    "app.js must keep the resource-backed storage notice");
  assert.ok(composition.includes('call(application, "renderSyncStatus")'),
    "app.js must keep rendering sync status after storage failure");
  const storage = fs.readFileSync(path.join(__dirname, "app-storage.js"), "utf8");
  assert.ok(storage.includes('reportFrontendError(error, "storage.failure")'),
    "app-storage.js must report with storage.failure");
  assert.match(storage, /AccountOwnershipError/, "app-storage.js must keep ownership quarantine");
  const i18n = fs.readFileSync(path.join(__dirname, "i18n.js"), "utf8");
  assert.match(i18n, /function reportFrontendError\(error, operation\)/,
    "i18n.js must route reports through the frontend error wrapper");
});

test("S32 actions/bootstrap save-failed sites report with static operations", (t) => {
  const wiredSites = [
    ["app-actions.js", "actions.duration.save-failed"],
    ["app-actions.js", "actions.auto-start.save-failed"],
    ["app-actions.js", "actions.selected-task.save-failed"],
    ["app-actions.js", "actions.task.save-failed"],
    ["app-actions.js", "actions.timer.save-failed"],
    ["app-actions.js", "actions.timer.clear-failed"],
    ["app-actions.js", "actions.timer.finish-failed"],
    ["app-actions.js", "view.phase.save-failed"],
    ["app-bootstrap.js", "bootstrap.retry.deferred"],
    ["app-bootstrap.js", "bootstrap.choice.deferred"]
  ];
  assert.equal(wiredSites.length, 10);
  for (const [file, operation] of wiredSites) {
    const source = fs.readFileSync(path.join(__dirname, file), "utf8");
    const call = `reportFrontendError(error, "${operation}")`;
    assert.ok(source.includes(call), `${file} must report with ${operation}`);
    assert.match(operation, /^[a-z0-9][a-z0-9.-]*$/,
      `${operation} must stay a static PII-free operation tag`);
  }
  const actions = fs.readFileSync(path.join(__dirname, "app-actions.js"), "utf8");
  assert.doesNotMatch(actions, /async issueRetargetOperation|actions\.retarget\.save-failed/);
  assert.match(actions, /function reportFrontendError\(error, operation\)/,
    "app-actions.js must route reports through the frontend error wrapper");
  assert.ok(actions.includes('"notice.durationSaveFailed"'),
    "app-actions.js must keep the duration save-failed notice");
  assert.ok(actions.includes('"notice.autoStartSaveFailed"'),
    "app-actions.js must keep the auto-start save-failed notice");
  assert.ok(actions.includes('"notice.taskChoiceSaveFailed"'),
    "app-actions.js must keep the task-choice save-failed notice");
  assert.ok(actions.includes('"notice.taskSaveFailed"'),
    "app-actions.js must keep the task save-failed notice");
  assert.ok(actions.includes('"notice.taskDeleteFailed"'),
    "app-actions.js must keep the task delete-failed notice");
  assert.ok(actions.includes('"notice.timerSaveFailed"'),
    "app-actions.js must keep the timer save-failed notice");
  assert.match(actions, /AccountOwnershipError/,
    "app-actions.js must keep ownership quarantine for clear");
  const bootstrap = fs.readFileSync(path.join(__dirname, "app-bootstrap.js"), "utf8");
  assert.match(bootstrap, /function reportFrontendError\(error, operation\)/,
    "app-bootstrap.js must route reports through the frontend error wrapper");
  assert.ok(bootstrap.includes("handleResolutionLimit(error)"),
    "app-bootstrap.js must keep resolution-limit handling");
  assert.ok(bootstrap.includes('"notice.historyChoiceFailed"'),
    "app-bootstrap.js must keep the history-choice notice");
  assert.ok(bootstrap.includes("History resolution could not be retried."),
    "app-bootstrap.js must keep the retry error text");
  const calls = withFrontendReporting(t);
  const piiError = new Error("Write release notes https://example.com/sync user@example.com");
  assert.equal(client.reportFrontendError(piiError, "actions.task.save-failed"), true);
  assert.equal(calls.length, 1);
  const { error: reported, context } = calls[0];
  assert.equal(context.level, "warning");
  assert.equal(context.tags["error.operation"], "actions.task.save-failed");
  assert.equal(reported.name, "Error");
  assert.equal(reported.message, "actions.task.save-failed");
});

function finishTimerFixture(overrides = {}) {
  const actionsModule = require("./app-actions.js");
  const incarnation = require("./test/incarnation-fixture.js");
  const state = {
    actionLocked: false, autoStartBreaks: false, deviceId: "device-1",
    timer: { id: "timer-1", phase: "focus", status: "running", plannedDurationMs: 60_000 },
    user: incarnation.accountUser("user-1"), localOwnerId: incarnation.ownerId("user-1")
  };
  const calls = [];
  const host = {
    crypto: { randomUUID: () => "break-1" },
    console: { warn: (...args) => calls.push(["warn", ...args]) },
    clearTimeout: () => {}, setTimeout: () => 0, clearInterval: () => {}, setInterval: () => 0
  };
  const syncStorage = {
    AccountOwnershipError: incarnation.storage.AccountOwnershipError,
    planWorkspaceMutation: async () => { throw new Error("finish offline"); }, ...overrides.syncStorage
  };
  const use = {
    captureAccountContext: () => incarnation.captureAccountContext(state, host),
    controlsBlocked: () => false, clone: structuredClone, trustedNow: () => 5,
    elapsedFor: () => 1000, tabId: () => "tab-1", settingsValue: () => ({}), monotonicNow: () => null,
    database: () => ({}), assertExpectedAccount: () => {},
    quarantineAccountMismatch: () => calls.push("quarantine"),
    tr: (_key, _values, fallback) => fallback, showNotice: (message) => calls.push(["notice", message]),
    rebuildOptimisticState: () => {}, render: () => {}, scheduleSync: () => {},
    phaseConfig: () => ({ focus: {}, short_break: {}, long_break: {} }), phaseLabel: (phase) => phase
  };
  Object.assign(use, require("./app-storage.js").create({ state, external: { host, syncCore: incarnation.sync, syncStorage }, use }));
  const actions = actionsModule.create({
    state, external: { host, syncCore: incarnation.sync, syncStorage }, use
  });
  return { actions, calls, incarnation, state, syncStorage };
}

test("S40 rejected timer finish warns, notices, and reports with static operation", async (t) => {
  const fixture = finishTimerFixture();
  const reports = [];
  const previous = globalThis.PomodoroughSentryClient;
  globalThis.PomodoroughSentryClient = { reportFrontendError: (error, operation) => reports.push([error, operation]) };
  t.after(() => {
    if (previous === undefined) delete globalThis.PomodoroughSentryClient;
    else globalThis.PomodoroughSentryClient = previous;
  });
  assert.equal(await fixture.actions.finishTimer(false), false);
  // UX round 2 (A2): the notice is a localized sentence; raw error text stays in reporting.
  assert.deepEqual(fixture.calls.filter((entry) => entry[0] === "notice").map((entry) => entry[1]),
    ["Timer action could not be saved. Try again."]);
  assert.equal(reports[0][0].message, "finish offline");
  assert.ok(fixture.calls.some((entry) => entry[0] === "warn" && /Pomodorough timer finish failed:/.test(entry[1])));
  assert.equal(reports.length, 1);
  assert.equal(reports[0][1], "actions.timer.finish-failed");
  assert.match(reports[0][1], /^[a-z0-9][a-z0-9.-]*$/);
  fixture.calls.length = 0;
  reports.length = 0;
  const owned = new fixture.incarnation.storage.AccountOwnershipError("stale owner");
  fixture.syncStorage.planWorkspaceMutation = async () => { throw owned; };
  assert.equal(await fixture.actions.finishTimer(false), false);
  assert.ok(fixture.calls.includes("quarantine"));
  assert.equal(reports.length, 0);
});

test("service worker stays silent with a reasoned comment", () => {
  const worker = fs.readFileSync(path.join(__dirname, "sw.js"), "utf8");
  assert.match(worker, /stay silent by design/);
  assert.doesNotMatch(worker, /reportFrontendError/);
  assert.doesNotMatch(worker, /captureException/);
});

test("S55 service worker documents each Sentry-dark site", () => {
  const worker = fs.readFileSync(path.join(__dirname, "sw.js"), "utf8");
  assert.equal(worker.match(/S55 documented-silent/g).length, 2);
  assert.match(worker, /client\.navigate\(client\.url\)\.catch\(\(\) => null\)/);
  assert.match(worker, /networkFirstNavigation/);
});
