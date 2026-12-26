"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "45f27ee0f7aa2a150f933528a078e463a1ded707efc66329871d99b14ea7df65";
  return Object.freeze({
    coreCommit: "b9bef793c3828012b4b8a6483278f8d1dc64d53f",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
