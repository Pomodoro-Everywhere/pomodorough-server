"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "2f2c1fb2d8ce47cdb0ac7d587afd07d22b4bea5d48c45a442d758670c6eddc70";
  return Object.freeze({
    coreCommit: "eb28422d7490fc482644cf8d0ac619a5732e0d05",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
