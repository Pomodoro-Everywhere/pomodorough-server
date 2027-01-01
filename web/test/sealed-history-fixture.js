"use strict";

const FOCUS_MS = 1_500_000;
const DAY_MS = 86_400_000;
const STARTED_MS = Date.UTC(2025, 0, 10, 9);
const DEVICE = "sealed-history-device";

/** An account log with sessions in two sealed months and one recent session, before and after sealing. */
function sealedHistory(call) {
  const taskId = call("task.identity.v1", { title: "Archived work" }).id;
  const events = [];
  const append = (atMs, action) => {
    const number = events.length + 1;
    events.push({ id: `sealed-event-${number}`, deviceId: DEVICE, originSeq: number, seq: number, atMs, action });
  };
  append(STARTED_MS, { type: "task.upsert", taskId, title: "Archived work" });
  for (const [index, day] of [0, 1, 31, 300].entries()) {
    const startMs = STARTED_MS + day * DAY_MS + 1000;
    const timerId = `sealed-timer-${index + 1}`;
    append(startMs, { type: "timer.start", timerId, phase: "focus", plannedDurationMs: FOCUS_MS, taskId });
    append(startMs + FOCUS_MS, { type: "timer.finish", timerId });
  }
  const nowMs = events.at(-1).atMs + 1000;
  const input = { events, nowMs, compactedUpToSeq: events.length };
  const sealed = call("eventLog.compact.v1", { ...input, sealHistoryBeforeMs: STARTED_MS + 200 * DAY_MS });
  return {
    taskId, nowMs, headSeq: events.length,
    unsealed: call("eventLog.compact.v1", input).snapshot,
    snapshot: sealed.snapshot,
    segments: Object.fromEntries(sealed.emittedSegments.map(item => [item.segmentId, JSON.stringify(item.segment)]))
  };
}

module.exports = { sealedHistory };
