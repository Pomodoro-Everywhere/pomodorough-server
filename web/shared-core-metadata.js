"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "d0d213ab1b3ee97bbaba2d00bdf4b58227b3e64e9e4ed1997ff409b0010b5138";
  return Object.freeze({
    coreCommit: "f54727baa8e41d36ce44e93bdb72a8e56854938f",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
