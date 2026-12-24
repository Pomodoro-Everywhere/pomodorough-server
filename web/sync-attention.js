(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughSyncAttention = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // A healthy app says nothing about sync. These are the only cases that
  // interrupt the page, highest first; only one shows at a time. An expired
  // sign-in is not one of them: the web app goes to sign-in at once.
  const ATTENTION_ORDER = Object.freeze([
    "bootstrapChoice",
    "changeRefused",
    "storageFailed",
    "changesWaiting"
  ]);
  const QUEUE_WAIT_LIMIT_MS = 24 * 60 * 60 * 1000;

  const QUEUE_NAMES = Object.freeze([
    "pending", "pendingTaskOperations", "pendingDurationOperations",
    "pendingAutoStartOperations", "pendingSelectedTaskOperations"
  ]);

  // Every queued change carries the hybrid-clock wall time it was made at.
  function oldestQueuedAtMs(state) {
    let oldest = null;
    for (const name of QUEUE_NAMES) {
      for (const item of state?.[name] || []) {
        const wallMs = Number(item?.hlcWallMs);
        if (!Number.isFinite(wallMs) || wallMs <= 0) continue;
        if (oldest === null || wallMs < oldest) oldest = wallMs;
      }
    }
    return oldest;
  }

  function changesWaiting(facts) {
    const oldest = facts.oldestQueuedAtMs;
    if (!Number.isFinite(oldest) || !Number.isFinite(facts.nowMs)) return false;
    return facts.nowMs - oldest > QUEUE_WAIT_LIMIT_MS;
  }

  function attentionFor(facts = {}) {
    const flags = { ...facts, changesWaiting: changesWaiting(facts) };
    return ATTENTION_ORDER.find((kind) => flags[kind] === true) ?? null;
  }

  return Object.freeze({ ATTENTION_ORDER, QUEUE_WAIT_LIMIT_MS, oldestQueuedAtMs, attentionFor });
});
