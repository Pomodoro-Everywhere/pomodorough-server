"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "4a254f1aca5d26f38891b8583f898b6184df851450b0e8dc7be8660877ef8e3f";
  return Object.freeze({
    coreCommit: "d8687e68b85bdd4fe3b2dc0a8b6e3e0bdbf253f9",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
