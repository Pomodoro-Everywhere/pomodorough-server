"use strict";

// R55-W07: the service worker answers a shell asset only when the exact
// pathname and query of the request is in SHELL, and an offline launch has
// nothing else to fall back on. Every same-origin script, stylesheet, icon and
// manifest that a shell page loads must therefore be precached under the URL
// the page requests. The diagnostics client was not, so an installed PWA that
// started offline ran without it for the whole page lifetime.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { JSDOM } = require("jsdom");

const webDirectory = __dirname;
const origin = "https://pomodorough.test";
// Navigations a shell page answers offline: the navigated route, the
// precached page entry the worker serves for it (networkFirstNavigation in
// sw.js), and the file the server sends for that entry (publicWebFile and
// resolveWebRequest in internal/server/static.go). Page references resolve
// against the navigated route, not the entry.
const shellNavigations = [
  { route: "/", entry: "/", file: "index.html" },
  { route: "/index.html", entry: "/index.html", file: "index.html" },
  { route: "/privacy", entry: "/privacy", file: "privacy.html" },
  { route: "/app?local=1", entry: "/app?local=1", file: "app.html" },
  { route: "/app", entry: "/app?local=1", file: "app.html" },
  // The cached /app page also answers every nested app route.
  { route: "/app/tasks", entry: "/app?local=1", file: "app.html" }
];
const pageAssetSelector = [
  "script[src]",
  'link[href][rel~="stylesheet"]',
  'link[href][rel~="modulepreload"]',
  'link[href][rel~="icon"]',
  'link[href][rel~="manifest"]'
].join(", ");

// Evaluates sw.js with offline caches whose match() answers the given entries.
function loadWorker(cachedEntries = {}, fetchResponse) {
  const listeners = {};
  const precached = [];
  const context = {
    URL,
    fetch: fetchResponse ?? (() => Promise.reject(new TypeError("offline"))),
    importScripts() {
      context.self.PomodoroughSharedCoreMetadata = require("./shared-core-metadata.js");
    },
    caches: {
      async open() { return { async addAll(urls) { precached.push(...urls); } }; },
      async match(request) { return Object.hasOwn(cachedEntries, request) ? cachedEntries[request] : undefined; }
    },
    self: {
      location: { origin },
      addEventListener(type, listener) { listeners[type] = listener; },
      skipWaiting: async () => {}
    }
  };
  vm.runInNewContext(fs.readFileSync(path.join(webDirectory, "sw.js"), "utf8"), context, { filename: "sw.js" });
  return { listeners, precached, networkFirstNavigation: context.networkFirstNavigation };
}

// Runs the worker's install handler and returns the URLs it precaches.
async function precachedShell() {
  const worker = loadWorker();
  let installation = null;
  worker.listeners.install({ waitUntil(promise) { installation = promise; } });
  await installation;
  return worker.precached;
}

// Returns the pathname and query of every same-origin asset the page loads,
// in document order, the form the worker's fetch handler looks up in SHELL.
function sameOriginPageAssets(html, pageURL) {
  const { document } = new JSDOM(html, { url: pageURL }).window;
  const pageOrigin = new URL(pageURL).origin;
  const assets = [];
  for (const element of document.querySelectorAll(pageAssetSelector)) {
    const reference = element.getAttribute(element.localName === "script" ? "src" : "href");
    const url = new URL(reference, pageURL);
    if (url.origin === pageOrigin) assets.push(`${url.pathname}${url.search}`);
  }
  return assets;
}

test("offline requests from v107 through v110 pages and locale loader survive a mixed rollout", async () => {
  const shell = await precachedShell();
  const entries = Object.fromEntries(shell.map(key => [key, key]));
  const worker = loadWorker(entries);
  const previous = [
    "/history-view.js?v=2", "/i18n.js?v=15",
    "/locales/en.json?v=14", "/locales/ar-XB.json?v=14",
    "/history-view.js?v=3", "/i18n.js?v=16",
    "/locales/en.json?v=15", "/locales/ar-XB.json?v=15"
  ];
  // The v112 view needs dial-face.js, which older pages never load, so no
  // older view script may be answered with the current one.
  const retiredViews = ["/app-view.js?v=31", "/app-view.js?v=32", "/app-view.js?v=33", "/app-view.js?v=34"];
  for (const key of [...previous, ...retiredViews, "/app-view.js?v=30", "/history-view.js?v=2&other=1"]) {
    const request = { method: "GET", url: origin + key };
    let response;
    worker.listeners.fetch({ request, respondWith(result) { response = result; } });
    if (previous.includes(key)) {
      const current = shell.find(asset => asset.startsWith(key.split("?")[0] + "?"));
      assert.ok(current);
      assert.equal(await response, current);
    } else {
      await assert.rejects(response, /offline/);
    }
  }
});

test("compatible assets survive HTTP errors and cache misses preserve the response", async () => {
  const unavailable = { status: 503 };
  const cached = { status: 200 };
  const request = { method: "GET", url: origin + "/history-view.js?v=2" };
  for (const entry of [cached, undefined]) {
    const worker = loadWorker({ "/history-view.js?v=4": entry }, async () => unavailable);
    let response;
    worker.listeners.fetch({ request, respondWith(result) { response = result; } });
    assert.equal(await response, entry ?? unavailable);
  }
});

function isPageEntry(entry) {
  const pathname = new URL(entry, origin).pathname;
  return path.extname(pathname) === "" || pathname.endsWith(".html");
}

test("the asset reader keeps exact same-origin asset URLs and nothing else", () => {
  const page = `<!DOCTYPE html><html><head>
    <link rel="stylesheet" href="/screen.css?v=2">
    <link rel="preload stylesheet" href="/print.css?v=5">
    <link rel="modulepreload" href="/module.js?v=6">
    <link rel="icon" href="/icon.svg">
    <link rel="manifest" href="/manifest.webmanifest">
    <link rel="preconnect" href="https://cdn.example">
    <link rel="stylesheet" href="https://fonts.example/font.css">
    <script src="/deferred.js?v=3" defer></script>
    <script src="/async.js?v=4" async></script>
    <script src="relative.js"></script>
    <script src="//pomodorough.test/protocol-relative.js?v=1"></script>
    <script src="https://cdn.example/sdk.js" crossorigin="anonymous"></script>
    <script>window.inline = true;</script>
  </head><body></body></html>`;
  assert.deepEqual(sameOriginPageAssets(page, `${origin}/app`), [
    "/screen.css?v=2", "/print.css?v=5", "/module.js?v=6", "/icon.svg", "/manifest.webmanifest",
    "/deferred.js?v=3", "/async.js?v=4", "/relative.js", "/protocol-relative.js?v=1"
  ]);
  assert.ok(sameOriginPageAssets(page, `${origin}/app/tasks`).includes("/app/relative.js"),
    "a relative reference resolves against the nested route the cached page answers");
});

// R55-W07 L1: cache.addAll rejects a list with a duplicate request, and the
// worker then never installs, so the PWA has no offline shell at all.
test("the precached shell lists every URL once", async () => {
  const shell = await precachedShell();
  const duplicates = shell.filter((entry, index) => shell.indexOf(entry) !== index);
  assert.deepEqual(duplicates, []);
});

// R55-W07 L2: the cached /app page answers nested app routes too.
test("page assets are also resolved against a nested app route", () => {
  assert.ok(shellNavigations.some(({ route, entry }) => route.startsWith("/app/") && entry === "/app?local=1"));
});

// R55-W14: a page the worker precaches must also be answered offline;
// /privacy was precached for legacy root-scope registrations but never served.
test("every precached page answers its navigations from the cache offline", async () => {
  const cachedEntries = Object.fromEntries(shellNavigations.map(({ entry }) => [entry, { entry }]));
  const worker = loadWorker(cachedEntries);
  const served = {};
  for (const { route } of shellNavigations) {
    served[route] = await worker.networkFirstNavigation({ url: `${origin}${route}` })
      .then((response) => response.entry, (error) => `rejected: ${error.message}`);
  }
  assert.deepEqual(served, Object.fromEntries(shellNavigations.map(({ route, entry }) => [route, entry])));
  await assert.rejects(worker.networkFirstNavigation({ url: `${origin}/signed-out` }), /offline/);
});

test("every page the shell precaches is checked for its assets", async () => {
  const shell = await precachedShell();
  const pageEntries = shell.filter(isPageEntry);
  assert.deepEqual(new Set(pageEntries), new Set(shellNavigations.map(({ entry }) => entry)));
});

test("every same-origin asset of a shell page is precached under its exact URL", async () => {
  const shell = new Set(await precachedShell());
  const missingByRoute = {};
  for (const { route, file } of shellNavigations) {
    const html = fs.readFileSync(path.join(webDirectory, file), "utf8");
    const assets = sameOriginPageAssets(html, `${origin}${route}`);
    assert.ok(assets.length > 0, `${file} loads no same-origin assets`);
    missingByRoute[route] = assets.filter((asset) => !shell.has(asset));
  }
  const expected = Object.fromEntries(shellNavigations.map(({ route }) => [route, []]));
  assert.deepEqual(missingByRoute, expected, "shell pages load assets the service worker does not precache");
});
