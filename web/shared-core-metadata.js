"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "cc5b9528357f5988a1cadc33c67dc374a03899c5dcb0c744c124496a1d995a5b";
  return Object.freeze({
    coreCommit: "fb5011ae0741755e2190fdd586c2b6581b856346",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
