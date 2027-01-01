"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const webDirectory = __dirname;
const workerSource = fs.readFileSync(path.join(webDirectory, "sw.js"), "utf8");
const landingSource = fs.readFileSync(path.join(webDirectory, "index.html"), "utf8");
const appSource = fs.readFileSync(path.join(webDirectory, "app.html"), "utf8");
const applicationScriptFiles = [
  "app.js", "app-state.js", "app-storage.js", "app-actions.js", "task-planning.js", "app-sync.js",
  "app-bootstrap.js", "browser-push.js", "app-session.js", "history-view.js", "timer-preferences.js", "dial-spec.js", "dial-face.js", "sync-attention.js", "device-role.js", "typed-start.js", "today-view.js", "mountains-view.js",
  "app-view.js"
];
const appCompositionSource = fs.readFileSync(path.join(webDirectory, "app.js"), "utf8");
const appStorageSource = fs.readFileSync(path.join(webDirectory, "app-storage.js"), "utf8");
const appScriptSource = applicationScriptFiles
  .map((file) => fs.readFileSync(path.join(webDirectory, file), "utf8")).join("\n");
const appStyleSource = fs.readFileSync(path.join(webDirectory, "app.css"), "utf8");
const landingScriptSource = fs.readFileSync(path.join(webDirectory, "landing.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(webDirectory, "manifest.webmanifest"), "utf8"));
const sharedCoreMetadata = require("./shared-core-metadata.js");

function workerFixture(initialCacheNames, cachedApp = null, cachedLanding = null, cachedAssets = {}) {
  const listeners = {};
  const cacheNames = new Set(initialCacheNames);
  const calls = [];
  const clients = ["one", "two"].map((name) => ({
    url: `https://pomodorough.test/${name}`,
    navigate(url) {
      calls.push(`navigate:${url}`);
      return Promise.resolve(this);
    }
  }));
  const context = {
    URL,
    Promise,
    fetch: () => Promise.reject(new Error("Unexpected fetch.")),
    importScripts(url) {
      assert.equal(url, "/shared-core-metadata.js?v=18");
      context.self.PomodoroughSharedCoreMetadata = sharedCoreMetadata;
    },
    caches: {
      async keys() {
        return [...cacheNames];
      },
      async delete(cacheName) {
        calls.push(`delete:${cacheName}`);
        return cacheNames.delete(cacheName);
      },
      async open() {
        return { addAll: async () => {}, put: async () => {} };
      },
      async match(request) {
        if (request === "/app?local=1") return cachedApp;
        if (request === "/" || request === "/index.html") return cachedLanding;
        if (Object.hasOwn(cachedAssets, request)) return cachedAssets[request];
        return null;
      }
    },
    self: {
      location: { origin: "https://pomodorough.test" },
      addEventListener(type, listener) {
        listeners[type] = listener;
      },
      skipWaiting: async () => {},
      clients: {
        async claim() {
          calls.push("claim");
        },
        async matchAll(options) {
          calls.push(`match:${JSON.stringify(options)}`);
          return clients;
        }
      }
    }
  };
  vm.runInNewContext(workerSource, context, { filename: "sw.js" });
  return {
    calls,
    cacheFirst: context.cacheFirst,
    networkFirstNavigation: context.networkFirstNavigation,
    async activate() {
      let completion;
      listeners.activate({ waitUntil(promise) { completion = promise; } });
      await completion;
    }
  };
}

// PWA-13: privacy links stay on the serving origin, so a self-hosted or
// offline instance opens its own /privacy page instead of production.
test("every shipped privacy link uses the serving origin's privacy page", () => {
  const privacyPolicy = "/privacy";
  for (const source of [appSource, landingSource]) {
    const links = [...source.matchAll(/href="([^"]*privacy[^"]*)"/g)].map((match) => match[1]);
    assert.ok(links.length > 0);
    assert.deepEqual(new Set(links), new Set([privacyPolicy]));
  }
});

test("shell entry assets use cache-busting version URLs", () => {
  for (const [asset, version] of [["app.css", 61], ["dial-spec.css", 1], ["dial.css", 2]]) {
    assert.match(appSource, new RegExp(`/${asset.replace(".", "\\.")}\\?v=${version}"`));
    assert.match(workerSource, new RegExp(`/${asset.replace(".", "\\.")}\\?v=${version}"`));
  }
  assert.match(appSource, /\/app\.js\?v=58/);
  assert.match(workerSource, /\/app\.js\?v=58/);
  assert.match(appSource, /\/shared-core-metadata\.js\?v=18/);
  assert.match(appSource, /\/shared-core\.js\?v=11/);
  assert.match(workerSource, /\/shared-core-metadata\.js\?v=18/);
  assert.match(workerSource, /\/shared-core\.js\?v=11/);
  assert.doesNotMatch(workerSource, /aec9688661f39b92f21de8a26231419f0a2839ab7629bd158af5a46d49632ddf/);
  assert.match(appScriptSource, /sharedCoreHost\.SharedCore\.load/);
  assert.match(appCompositionSource,
    /const core = await call\(application, "loadSharedCore"\);\s*context\.assertCurrent\(\);\s*application\.externals\.syncStorage\.setSharedCore\(core\)/);
  assert.ok(
    appCompositionSource.indexOf('syncStorage.setSharedCore(core)')
      < appCompositionSource.indexOf('await call(application, "loadLocalState", context)')
  );
  assert.match(appScriptSource, /\.taskIdentity\(/);
  assert.match(appSource, /\/sync-core\.js\?v=33/);
  assert.match(workerSource, /\/sync-core\.js\?v=33/);
  for (const source of [appSource, workerSource]) {
    assert.match(source, /\/workspace-transaction\.js\?v=7"/);
    assert.match(source, /\/sync-storage\.js\?v=49"/);
    assert.match(source, /\/event-log-sync\.js\?v=5"/);
    assert.match(source, /\/event-log-exchange\.js\?v=20"/);
  }
  assert.match(appSource, /\/i18n\.js\?v=27/);
  for (const asset of ["/i18n.js?v=27", "/locales/en.json?v=26", "/locales/ar-XB.json?v=26"]) {
    assert.match(workerSource, new RegExp(`"${asset.replace(/[.?]/g, "\\$&")}"`));
  }
  const scriptVersions = {
    "app-state.js": 18, "app-storage.js": 20, "app-actions.js": 18, "task-planning.js": 6, "app-sync.js": 17,
    "app-bootstrap.js": 10, "app-session.js": 20, "history-view.js": 5, "timer-preferences.js": 3, "dial-face.js": 2, "typed-start.js": 6, "today-view.js": 1, "mountains-view.js": 4, "app-view.js": 49
  };
  for (const file of applicationScriptFiles.filter((file) => file !== "app.js")) {
    const asset = `/${file}?v=${scriptVersions[file] || 1}`;
    assert.match(appSource, new RegExp(`"${asset.replace(/[.?]/g, "\\$&")}"`));
    assert.match(workerSource, new RegExp(`"${asset.replace(/[.?]/g, "\\$&")}"`));
  }
  assert.match(workerSource, /pomodorough-shell-v158-/);
  assert.match(workerSource, /"\/"/);
  assert.match(workerSource, /"\/index\.html"/);
  assert.match(workerSource, /"\/privacy"/);
  assert.match(workerSource, /"\/app\?local=1"/);
  assert.doesNotMatch(workerSource.split("];")[0], /"\/app"/);
  for (const asset of ["/landing.css?v=7", "/platform-selector.js?v=1", "/landing-dial.js?v=1", "/landing.js?v=3", "/icon.svg"]) {
    assert.match(workerSource, new RegExp(`"${asset.replace(/[.?]/g, "\\$&")}"`));
  }
});

test("web shell provides direction-aware focus and control styling", () => {
  assert.match(appStyleSource, /inset-inline-start/);
  assert.match(appStyleSource, /border-inline-start/);
  assert.match(appStyleSource, /:dir\(rtl\).*auto-start-toggle/s);
  assert.match(appStyleSource, /focus-visible/);
});

test("timer copy discloses next-timer and browser completion semantics", () => {
  assert.match(appSource, /Changes apply to the next timer/);
  assert.match(appSource, /Focus task/);
  assert.match(appSource, /Switching moves all time already spent to this task/);
  assert.match(appSource, /Using it next keeps this session with its current task/);
  assert.doesNotMatch(appSource, /active timer keeps its assignment/);
  assert.match(appSource, /require an active browser or installed PWA/);
});

test("account controls do not render the account name", () => {
  assert.doesNotMatch(appSource, /id="profileName"/);
  assert.doesNotMatch(appScriptSource, /profileName|state\.user\.name/);
  assert.match(appScriptSource, /tr\("account\.profilePhoto"/);
});

test("selected-task sync upgrades IndexedDB with a dedicated pending store", () => {
  assert.match(appStorageSource, /const DB_VERSION = 5;/);
  assert.match(appStorageSource, /const SELECTED_TASK_PENDING_STORE = "pendingSelectedTasks";/);
  assert.match(appStorageSource, /\[SELECTED_TASK_PENDING_STORE, "id"\]/);
});

test("manifest and service worker stay scoped to app route", () => {
  assert.deepEqual(
    { id: manifest.id, start_url: manifest.start_url, scope: manifest.scope },
    { id: "/", start_url: "/app", scope: "/app" }
  );
  assert.match(appSource, /<link rel="manifest" href="\/manifest\.webmanifest" crossorigin="use-credentials">/);
  assert.match(landingSource, /href="\/app"[^>]*>Use Web app<\/a>/);
  assert.match(appCompositionSource, /serviceWorker\.register\("\/sw\.js", \{ scope: "\/app" \}\)/);
  assert.doesNotMatch(appCompositionSource, /getRegistration\("\/"\)|unregister\(\)/);
  assert.doesNotMatch(landingScriptSource, /getRegistration\("\/"\)|unregister\(\)/);
});

test("offline navigation keeps root landing and app route distinct", async () => {
  const cachedApp = { name: "cached app" };
  const cachedLanding = { name: "cached landing" };
  const fixture = workerFixture([], cachedApp, cachedLanding);
  assert.equal(
    await fixture.networkFirstNavigation({ url: "https://pomodorough.test/app/timer" }),
    cachedApp
  );
  assert.equal(
    await fixture.networkFirstNavigation({ url: "https://pomodorough.test/" }),
    cachedLanding
  );
  await assert.rejects(
    fixture.networkFirstNavigation({ url: "https://pomodorough.test/other" }),
    /Unexpected fetch/
  );
});

test("offline landing migration serves exact cached redirect assets", async () => {
  const cachedLanding = { name: "cached landing" };
  const assets = Object.fromEntries(
    ["/landing.css?v=7", "/platform-selector.js?v=1", "/landing-dial.js?v=1", "/landing.js?v=3", "/icon.svg"]
      .map((url) => [url, { url }])
  );
  const fixture = workerFixture([], { name: "cached app" }, cachedLanding, assets);
  assert.equal(await fixture.networkFirstNavigation({ url: "https://pomodorough.test/" }), cachedLanding);
  for (const [url, response] of Object.entries(assets)) {
    assert.equal(await fixture.cacheFirst(url), response);
  }
});

test("worker upgrade claims and reloads existing windows once", async () => {
  const fixture = workerFixture(["pomodorough-shell-v7", "unrelated-cache"]);
  await fixture.activate();
  await fixture.activate();

  assert.deepEqual(fixture.calls, [
    "delete:pomodorough-shell-v7",
    "claim",
    "match:{\"type\":\"window\",\"includeUncontrolled\":true}",
    "navigate:https://pomodorough.test/one",
    "navigate:https://pomodorough.test/two",
    "claim"
  ]);
});

test("fresh worker activation claims without reloading windows", async () => {
  const fixture = workerFixture([]);
  await fixture.activate();
  assert.deepEqual(fixture.calls, ["claim"]);
});
