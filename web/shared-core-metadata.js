"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "b748f96fd0c8c8b30f9494321776bff95ec11315b939678c9791ede95f82829e";
  return Object.freeze({
    coreCommit: "ad6badba563d6780bf9226c2d2d3131185000e6b",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
