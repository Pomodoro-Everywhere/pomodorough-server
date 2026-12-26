"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "b638a8811acbdb04a25012735decf9d108f2b226344b5e3267217b93c729b95e";
  return Object.freeze({
    coreCommit: "1b2293c3bf00c2d83c93c76d6fb473cd608bfbd0",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
