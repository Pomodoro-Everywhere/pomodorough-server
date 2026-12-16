"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "4335c5002e2371e6ce7ccd459dc64382240a95157cf69a08fbe7bf9aa55cdf2a";
  return Object.freeze({
    coreCommit: "756b476ee02d0514c36ccdd9a891f036467b88b8",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
