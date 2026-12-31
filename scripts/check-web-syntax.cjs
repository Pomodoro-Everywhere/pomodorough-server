"use strict";

// Fast in-process syntax check equivalent to `node --check` across all web
// runtime scripts, web tests, test helpers, and CJS scripts.
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const ROOT = path.join(__dirname, "..");

const WEB_RUNTIME_FILES = Object.freeze([
  "web/shared-core.js",
  "web/sync-core.js",
  "web/sync-authority.js",
  "web/sync-storage-uuid.js",
  "web/workspace-core.js",
  "web/workspace-transaction.js",
  "web/sync-storage.js",
  "web/i18n.js",
  "web/sentry-client.js",
  "web/app-runtime.js",
  "web/account-operation.js",
  "web/browser-push.js",
  "web/app-state.js",
  "web/app-storage.js",
  "web/app-actions.js",
  "web/app-sync.js",
  "web/app-bootstrap.js",
  "web/app-session.js",
  "web/history-view.js",
  "web/timer-preferences.js",
  "web/dial-spec.js",
  "web/dial-face.js",
  "web/sync-attention.js",
  "web/device-role.js",
  "web/app-view.js",
  "web/app.js",
  "web/sw.js",
  "web/platform-selector.js",
  "web/landing-dial.js",
  "web/landing.js"
]);

function listMatching(dir, predicate) {
  return fs.readdirSync(path.join(ROOT, dir))
    .filter(predicate)
    .sort()
    .map((name) => `${dir}/${name}`);
}

function filesToCheck() {
  return [
    ...WEB_RUNTIME_FILES,
    ...listMatching("web", (name) => name.endsWith(".test.js")),
    ...listMatching("web/test", (name) => name.endsWith(".js")),
    ...listMatching("scripts", (name) => name.endsWith(".cjs"))
  ];
}

function stripShebang(source) {
  return source.startsWith("#!") ? source.replace(/^#![^\n]*/, "") : source;
}

function checkFile(relPath) {
  const fullPath = path.join(ROOT, relPath);
  const source = stripShebang(fs.readFileSync(fullPath, "utf8"));
  // Match Node's CommonJS wrapper so top-level return/let/const match `node --check`.
  vm.compileFunction(source, ["exports", "require", "module", "__filename", "__dirname"], {
    filename: fullPath
  });
}

function main() {
  for (const relPath of filesToCheck()) {
    checkFile(relPath);
  }
}

main();
