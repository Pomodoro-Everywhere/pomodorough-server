"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "6a580f5ac3ed00072a0208d7b4819bcb597bcf8540b7683a7633ba12a60fe49f";
  return Object.freeze({
    coreCommit: "eb28422d7490fc482644cf8d0ac619a5732e0d05",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
