"use strict";

(function (root, factory) {
  const metadata = factory();
  if (typeof module === "object" && module.exports) module.exports = metadata;
  if (root) root.PomodoroughSharedCoreMetadata = metadata;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  const sha256 = "05f354cbab18787b472182a4842002590a599df1ff7c354f09e867da4433d67a";
  return Object.freeze({
    coreCommit: "12c236abf8fc8bbbb4d7e9098da38b2b25b04d23",
    sha256,
    wasmURL: `/pomodorough_core.wasm?sha256=${sha256}`,
    cacheVersion: `core-${sha256.slice(0, 16)}`
  });
});
