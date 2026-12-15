"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "7fda231b3b7bf812765f15e89e60cd46913ef3cadb4e4d16c7958e9c3ce15b83";
  return Object.freeze({
    coreCommit: "fb5011ae0741755e2190fdd586c2b6581b856346",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
