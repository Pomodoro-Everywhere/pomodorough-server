"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "e85cd407ec3fdbdd252f4c1de5012971942e83921e84c39a60b971062f2dc629";
  return Object.freeze({
    coreCommit: "3680bc814377307213d4f1b87e67ebdb8c7e3f0c",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
