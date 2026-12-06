"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "9b5241e700f24ffb2c9f547753d37197865ec1469de36e5f2e0054520cbdc19f";
  return Object.freeze({
    coreCommit: "7bd3d769e1b3c2c1bd40c3eccefc779c37a53f82",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
