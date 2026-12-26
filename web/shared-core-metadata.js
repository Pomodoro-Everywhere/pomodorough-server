"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "3f6688d510fe896c4b16dc4f7873b28c5a704c9baf747597b54f1d19553c5f21";
  return Object.freeze({
    coreCommit: "1bd262c65cb2e2ef880e364beadc1c54c263dd35",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
