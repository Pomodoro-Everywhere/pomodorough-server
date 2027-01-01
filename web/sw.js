"use strict";

importScripts("/shared-core-metadata.js?v=20");

const CORE_METADATA = self.PomodoroughSharedCoreMetadata;
if (!CORE_METADATA) throw new Error("Shared core metadata is unavailable");
// Service-worker fetch failures stay silent by design: the worker has no
// document/DSN context and must never phone error monitoring itself. Pages
// report through the frontend error wrapper; offline fallbacks below serve cache.
const CACHE_NAME = `pomodorough-shell-v161-${CORE_METADATA.cacheVersion}`;
const CACHE_PREFIX = "pomodorough-shell-";
const SHELL = [
  "/",
  "/index.html",
  "/privacy",
  "/landing.css?v=7",
  "/platform-selector.js?v=1",
  "/landing-dial.js?v=1",
  "/landing.js?v=3",
  "/sentry-client.js?v=6",
  "/app?local=1",
  "/dial-spec.css?v=1",
  "/dial.css?v=2",
  "/app.css?v=61",
  "/shared-core-metadata.js?v=20",
  "/shared-core.js?v=11",
  CORE_METADATA.wasmURL,
  "/sync-core.js?v=33",
  "/sync-authority.js?v=1",
  "/sync-storage-uuid.js?v=1",
  "/workspace-core.js?v=2",
  "/workspace-transaction.js?v=7",
  "/sync-storage.js?v=50",
  "/event-log-sync.js?v=7",
  "/event-log-exchange.js?v=21",
  "/i18n.js?v=27",
  "/locales/en.json?v=26",
  "/locales/ar-XB.json?v=26",
  "/app-runtime.js?v=1",
  "/account-operation.js?v=1",
  "/browser-push.js?v=1",
  "/app-state.js?v=18",
  "/app-storage.js?v=20",
  "/app-actions.js?v=18",
  "/task-planning.js?v=7",
  "/app-sync.js?v=17",
  "/app-bootstrap.js?v=10",
  "/app-session.js?v=20",
  "/history-view.js?v=5",
  "/timer-preferences.js?v=3",
  "/dial-spec.js?v=1",
  "/dial-face.js?v=2",
  "/sync-attention.js?v=1",
  "/device-role.js?v=1",
  "/typed-start.js?v=6",
  "/today-view.js?v=1",
  "/mountains-view.js?v=4",
  "/app-view.js?v=49",
  "/app.js?v=58",
  "/manifest.webmanifest",
  "/icon.svg"
];

const PHASE_MESSAGE_KEYS = { focus: "phase.focus", short_break: "phase.shortBreak", long_break: "phase.longBreak" };
// Used only when the browser evicted the cached locale files.
const ENGLISH_MESSAGES = {
  "phase.focus": "Focus", "phase.shortBreak": "Short break", "phase.longBreak": "Long break",
  "timer.complete": "{phase} complete", "timer.notification.body": "Your next Pomodorough interval is ready."
};

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(activateShell());
});

async function activateShell() {
  const cacheNames = await caches.keys();
  const staleShells = cacheNames.filter(
    (cacheName) => cacheName.startsWith(CACHE_PREFIX) && cacheName !== CACHE_NAME
  );
  await Promise.all(staleShells.map((cacheName) => caches.delete(cacheName)));
  await self.clients.claim();
  if (staleShells.length === 0) return;
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // S55 documented-silent: post-purge refresh is best-effort; a failed
  // navigate heals on the next load, and the worker has no Sentry/document
  // context to report through (see header).
  await Promise.all(windows.map((client) => client.navigate(client.url).catch(() => null)));
}

// The server pushes to browsers only when a focus or break ends. A browser may
// drop a subscription whose push shows nothing, so every push shows something.
self.addEventListener("push", (event) => {
  event.waitUntil(showPhaseEnd(event.data));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openApp(event.notification.data?.timerId));
});

async function showPhaseEnd(data) {
  const end = phaseEndPayload(data);
  const messages = await notificationMessages();
  const phase = messages[PHASE_MESSAGE_KEYS[end.phase]];
  const title = phase ? messages["timer.complete"].replace("{phase}", () => phase) : "Pomodorough";
  await self.registration.showNotification(title, {
    body: messages["timer.notification.body"],
    // The open page alerts through this registration under the same tag, so
    // one replaces the other.
    tag: `pomodorough-${end.timerId}`, requireInteraction: true, icon: "/icon.svg",
    data: { timerId: end.timerId }
  });
  tellPages(await appWindows(), "phase-end-shown", end.timerId);
}

async function appWindows() {
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  return windows.filter((client) => /^\/app(\/|$)/.test(new URL(client.url).pathname));
}

function tellPages(pages, type, timerId) {
  for (const page of pages) page.postMessage({ type, timerId });
}

function phaseEndPayload(data) {
  try { return data.json() || {}; } catch { return {}; }
}

async function notificationMessages() {
  const codes = (self.navigator.languages || []).flatMap((language) => [language, language.split("-")[0]]);
  const locales = [...codes, "en"].map((code) => SHELL.find(
    (asset) => asset.toLowerCase().startsWith(`/locales/${code.toLowerCase()}.json?`)
  )).filter(Boolean);
  const cached = await caches.match(locales[0]);
  return cached ? cached.json() : ENGLISH_MESSAGES;
}

async function openApp(timerId) {
  const pages = await appWindows();
  tellPages(pages, "phase-end-clicked", timerId);
  if (pages.length > 0) return pages[0].focus();
  return self.clients.openWindow("/app");
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/auth/")) {
    event.respondWith(fetch(request));
    return;
  }

  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
    return;
  }

  // During a rolling deploy, v107 through v109 HTML or its locale loader can land in
  // this shell. Only these copy-only changes are interchangeable offline. The
  // v112 view draws the dial from dial-face.js, which older pages do not load,
  // so older view scripts are no longer interchangeable.
  const firstVersion = {
    "/history-view.js": 2, "/i18n.js": 15,
    "/locales/en.json": 14, "/locales/ar-XB.json": 14
  }[url.pathname];
  if (firstVersion && [firstVersion, firstVersion + 1].some(version => url.search === `?v=${version}`)) {
    const current = SHELL.find(asset => asset.startsWith(`${url.pathname}?v=`));
    event.respondWith(caches.match(current).then(cached => cached || fetch(request)));
    return;
  }

  if (!SHELL.includes(`${url.pathname}${url.search}`)) {
    event.respondWith(fetch(request));
    return;
  }

  event.respondWith(cacheFirst(request));
});

async function networkFirstNavigation(request) {
  // S55 documented-silent: offline fallbacks serve cache; when no cache
  // entry exists the error rethrows to the browser navigation, which
  // surfaces it. The worker never reports to Sentry itself (see header).
  try {
    return await fetch(request);
  } catch (error) {
    const url = new URL(request.url);
    // R55-W14: legacy root-scope registrations control the public pages too,
    // and the offline landing links to /privacy, so every precached public
    // page is answered from the cache.
    if (url.pathname === "/" || url.pathname === "/index.html" || url.pathname === "/privacy") {
      const landing = await caches.match(url.pathname);
      if (landing) return landing;
      throw error;
    }
    if (url.pathname !== "/app" && !url.pathname.startsWith("/app/")) throw error;
    const cached = await caches.match("/app?local=1");
    if (cached) return cached;
    throw error;
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  if (cached) return cached;

  const response = await fetch(request);
  if (response.ok && response.type === "basic") {
    const cache = await caches.open(CACHE_NAME);
    await cache.put(request, response.clone());
  }
  return response;
}
