"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "a003fe6d5c914a04d7c427d8f2e006cbd2595b3c4448b6f3696bd258d4b72d67";
  return Object.freeze({
    coreCommit: "b52d283a522e3b9699dd566e1f4617c35e608bea",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
