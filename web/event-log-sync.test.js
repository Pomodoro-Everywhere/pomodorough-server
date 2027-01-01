"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { SharedCore } = require("./shared-core.js");
const eventLogSync = require("./event-log-sync.js");
const { sealedHistory } = require("./test/sealed-history-fixture.js");

test("web sync v2: partial reset preserves origin and waits for delivery evidence", () => {
  const state = eventLogSync.createEmptyState("web");
  const record = () => eventLogSync.recordLocalAction(state, { type: "pref.autoStart", enabled: true }, 1_766_728_800_000);
  const first = record();
  eventLogSync.applySyncResponse(state, { acks: [{ id: first.id, status: "duplicate" }] });
  assert.deepEqual(eventLogSync.buildSyncRequest(state).push, [first]);
  eventLogSync.applySyncResponse(state, { events: [{ ...first, seq: 1 }] });
  assert.deepEqual(eventLogSync.buildSyncRequest(state).push, []);
  eventLogSync.applySyncResponse(state, { reset: true, hasMore: true, headSeq: 2 });
  assert.equal(record().originSeq, 2);
  eventLogSync.applySyncResponse(state, { reset: true, snapshot: { vectorClock: { web: 2 } } });
  assert.deepEqual(eventLogSync.buildSyncRequest(state).push, []);
});

test("epoch replacement rejects unsent writes and restarts the origin across pages", () => {
  const state = eventLogSync.createEmptyState("web");
  const record = () => eventLogSync.recordLocalAction(state, { type: "pref.autoStart", enabled: true }, 1_766_728_800_000);
  const first = record();
  const inflight = record();
  const result = eventLogSync.applySyncResponse(state, {
    reset: true, logEpoch: 2, hasMore: true, headSeq: 2, acks: [{ id: first.id, status: "rejected" }],
  });
  assert.deepEqual(result.rejected.map(ack => ack.id), [first.id, inflight.id]);
  assert.deepEqual(eventLogSync.buildSyncRequest(state).push, []);
  eventLogSync.applySyncResponse(state, { logEpoch: 2, hasMore: false });
  assert.equal(record().originSeq, 1);
  const restored = eventLogSync.applySyncResponse(state, {
    reset: true, logEpoch: 1, hasMore: true, headSeq: 2, originHead: 2,
  });
  assert.equal(restored.rejected.length, 1);
  assert.equal(record().originSeq, 3);
});

function loadWasmCore() {
  const wasmPath = path.resolve(__dirname, "./pomodorough_core.wasm");
  const bytes = fs.readFileSync(wasmPath);
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {});
  const core = new SharedCore(instance);
  return (operation, input) => core.call(operation, input);
}

test("a restarted peer requests missing origins even after receiving a newer event", () => {
  const core = loadWasmCore();
  const sender = eventLogSync.createEmptyState("origin");
  const receiver = eventLogSync.createEmptyState("other");
  const now = 1_766_728_800_000;
  const first = eventLogSync.recordLocalAction(sender, { type: "pref.autoStart", enabled: true }, now);
  const second = eventLogSync.recordLocalAction(sender, { type: "pref.autoStart", enabled: false }, now + 1);
  eventLogSync.applyIrohDelta(core, receiver, { events: [second] }, now + 2);
  const restarted = structuredClone(receiver);
  const hello = () => eventLogSync.buildIrohHello(restarted, "room");
  const delta = eventLogSync.buildIrohDelta(core, sender, "room", hello());
  assert.deepEqual(delta.events, [first, second]);
  eventLogSync.applyIrohDelta(core, restarted, delta, now + 3);
  assert.deepEqual(hello().vectorClock, { origin: 2 });
  assert.deepEqual(eventLogSync.buildIrohDelta(core, sender, "room", hello()).events, []);
});

test("web sync v2: incremental delta, compaction shrinkage, and long-offline Iroh P2P convergence", () => {
  const coreCall = loadWasmCore();
  const baseMs = 1_766_728_800_000;
  const taskAlpha = coreCall("task.identity.v1", { title: "Alpha" }).id;
  const taskBeta = coreCall("task.identity.v1", { title: "Beta" }).id;

  // Simulate 3 peers: peerA, peerB (online), peerC (offline past peerA's compaction!)
  const peerA = eventLogSync.createEmptyState("web-peer-a");
  const peerB = eventLogSync.createEmptyState("web-peer-b");
  const peerC = eventLogSync.createEmptyState("web-peer-c");

  eventLogSync.recordLocalAction(peerA, { type: "task.upsert", taskId: taskAlpha, title: "Alpha" }, baseMs + 1000);
  eventLogSync.recordLocalAction(peerA, { type: "pref.duration", phase: "focus", durationMs: 1_800_000 }, baseMs + 2000);

  // Sync peerA -> peerB and peerC via Iroh v3 delta.
  for (const peer of [peerB, peerC]) {
    const hello = eventLogSync.buildIrohHello(peer, "room-1");
    const delta = eventLogSync.buildIrohDelta(coreCall, peerA, "room-1", hello);
    assert.equal(delta.snapshot, null);
    assert.equal(delta.events.length, 2);
    eventLogSync.applyIrohDelta(coreCall, peer, delta, baseMs + 3000);
    // Tell peerA what peerB/peerC have.
    const backDelta = eventLogSync.buildIrohDelta(coreCall, peer, "room-1", eventLogSync.buildIrohHello(peerA, "room-1"));
    eventLogSync.applyIrohDelta(coreCall, peerA, backDelta, baseMs + 3000);
  }

  // 45 days later: peerC is still offline; peerA & peerB add more events and delete Alpha.
  const laterMs = baseMs + 45 * 24 * 60 * 60 * 1000;
  eventLogSync.recordLocalAction(peerA, { type: "task.delete", taskId: taskAlpha }, laterMs);
  eventLogSync.recordLocalAction(peerA, { type: "task.upsert", taskId: taskBeta, title: "Beta" }, laterMs + 1000);
  eventLogSync.recordLocalAction(peerA, { type: "timer.start", timerId: "tm-a", phase: "focus", plannedDurationMs: 60_000, taskId: taskBeta }, laterMs + 2000);
  eventLogSync.recordLocalAction(peerA, { type: "timer.finish", timerId: "tm-a" }, laterMs + 60_000);

  // Move peerA's pending into synced as if confirmed, then exchange with peerB.
  for (const ev of Object.values(peerA.pendingEvents)) {
    peerA.syncedEvents[ev.id] = ev;
    delete peerA.pendingEvents[ev.id];
  }
  const deltaAB = eventLogSync.buildIrohDelta(coreCall, peerA, "room-1", eventLogSync.buildIrohHello(peerB, "room-1"));
  eventLogSync.applyIrohDelta(coreCall, peerB, deltaAB, laterMs + 70_000);
  const deltaBA = eventLogSync.buildIrohDelta(coreCall, peerB, "room-1", eventLogSync.buildIrohHello(peerA, "room-1"));
  eventLogSync.applyIrohDelta(coreCall, peerA, deltaBA, laterMs + 70_000);

  // peerA shrinks its local log (peerC is stale > 30 days, peerB is caught up).
  const compacted = eventLogSync.maybeCompactLocalLog(coreCall, peerA, laterMs + 75_000, {
    triggerRowCount: 4,
    minTailEvents: 1,
    maxUncompactedRows: 100,
    activeWindowMs: 30 * 24 * 60 * 60 * 1000
  });
  assert.equal(compacted, true);
  assert.equal(Object.keys(peerA.syncedEvents).length, 1);

  // peerC worked offline on day 10: tried stale upsert of Alpha + ran offline focus session!
  const day10Ms = baseMs + 10 * 24 * 60 * 60 * 1000;
  eventLogSync.recordLocalAction(peerC, { type: "task.upsert", taskId: taskAlpha, title: "Alpha" }, day10Ms);
  eventLogSync.recordLocalAction(peerC, { type: "timer.start", timerId: "tm-c", phase: "focus", plannedDurationMs: 60_000 }, day10Ms + 1000);
  eventLogSync.recordLocalAction(peerC, { type: "timer.finish", timerId: "tm-c" }, day10Ms + 50_000);

  // peerC reconnects to peerA: peerA sends compacted snapshot + tail; peerC sends its offline events!
  const deltaAC = eventLogSync.buildIrohDelta(coreCall, peerA, "room-1", eventLogSync.buildIrohHello(peerC, "room-1"));
  assert.notEqual(deltaAC.snapshot, null);
  eventLogSync.applyIrohDelta(coreCall, peerC, deltaAC, laterMs + 80_000);

  const deltaCA = eventLogSync.buildIrohDelta(coreCall, peerC, "room-1", eventLogSync.buildIrohHello(peerA, "room-1"));
  eventLogSync.applyIrohDelta(coreCall, peerA, deltaCA, laterMs + 80_000);

  const deltaAB2 = eventLogSync.buildIrohDelta(coreCall, peerA, "room-1", eventLogSync.buildIrohHello(peerB, "room-1"));
  eventLogSync.applyIrohDelta(coreCall, peerB, deltaAB2, laterMs + 85_000);

  const finalNow = laterMs + 90_000;
  const stateA = eventLogSync.reduceState(coreCall, peerA, finalNow);
  const stateB = eventLogSync.reduceState(coreCall, peerB, finalNow);
  const stateC = eventLogSync.reduceState(coreCall, peerC, finalNow);

  assert.deepEqual(stateA.tasks, stateB.tasks);
  assert.deepEqual(stateA.tasks, stateC.tasks);
  assert.deepEqual(stateA.history, stateB.history);
  assert.deepEqual(stateA.history, stateC.history);
  assert.equal(stateA.tasks.length, 1);
  assert.equal(stateA.tasks[0].id, taskBeta);
  assert.equal(stateA.history.length, 2);
});

test("web sync v2: hydration advances nextOriginSeq and compactedAtMs, reset restarts at 1", () => {
  const coreCall = loadWasmCore();
  const baseMs = 1_766_728_800_000;
  const rehydrated = eventLogSync.createEmptyState("web-rehyd");
  eventLogSync.applyIrohDelta(
    coreCall,
    rehydrated,
    {
      type: "event_log_delta",
      roomId: "r",
      deviceId: "peer-1",
      snapshot: { version: 1, compactedAtMs: baseMs + 100_000, vectorClock: { "web-rehyd": 5 } },
      events: [],
      vectorClock: { "web-rehyd": 5 },
      compactedClock: { "web-rehyd": 5 }
    },
    baseMs + 100_000
  );
  const evAfterHydrate = eventLogSync.recordLocalAction(rehydrated, { type: "pref.autoStart", enabled: true }, baseMs + 50_000);
  assert.equal(evAfterHydrate.originSeq, 6);
  assert.equal(evAfterHydrate.atMs, baseMs + 100_001);

  eventLogSync.applySyncResponse(rehydrated, {
    serverTimeMs: baseMs + 200_000,
    logEpoch: 2,
    reset: true,
    headSeq: 0,
    baseSeq: 0,
    hasMore: false,
    snapshot: null,
    acks: [{ id: evAfterHydrate.id, status: "rejected", reason: "log epoch mismatch" }],
    events: []
  });
  const evAfterReset = eventLogSync.recordLocalAction(rehydrated, { type: "pref.autoStart", enabled: false }, baseMs + 200_000);
  assert.equal(evAfterReset.originSeq, 1);
});

test("web sync v2: caps push at 500, retains accepted pending across pages, preserves peer-only state", () => {
  const coreCall = loadWasmCore();
  const baseMs = 1_766_728_800_000;
  const st = eventLogSync.createEmptyState("web-cap");
  for (let i = 0; i < 505; i += 1) {
    eventLogSync.recordLocalAction(st, { type: "pref.autoStart", enabled: i % 2 === 0 }, baseMs + i);
  }
  const req = eventLogSync.buildSyncRequest(st);
  assert.equal(req.push.length, 500);

  // T13: Peer Iroh snapshot covering web-cap up to 505 must NOT drop pending server uploads!
  eventLogSync.applyIrohDelta(
    coreCall,
    st,
    {
      type: "event_log_delta",
      roomId: "r",
      deviceId: "peer-1",
      snapshot: { version: 1, compactedAtMs: baseMs + 1000, vectorClock: { "web-cap": 505 } },
      events: [],
      vectorClock: { "web-cap": 505 },
      compactedClock: { "web-cap": 505 }
    },
    baseMs + 1000
  );
  assert.equal(eventLogSync.buildSyncRequest(st).push.length, 500);

  // T11 + T12: Paginated non-reset response keeps accepted pending event locally and preserves peer-only synced event.
  const b = eventLogSync.createEmptyState("web-b");
  const peerOnlyEv = { id: "peer-only", deviceId: "peer-a", originSeq: 1, atMs: baseMs + 10, action: { type: "pref.autoStart", enabled: true } };
  b.syncedEvents[peerOnlyEv.id] = peerOnlyEv;
  const ownEv = eventLogSync.recordLocalAction(b, { type: "pref.duration", phase: "focus", durationMs: 1_800_000 }, baseMs + 20);
  eventLogSync.applySyncResponse(
    b,
    {
      serverTimeMs: baseMs + 30,
      logEpoch: 1,
      reset: false,
      headSeq: 4,
      baseSeq: 2,
      hasMore: true,
      snapshot: { version: 1, compactedAtMs: baseMs + 5, vectorClock: { "other-dev": 2 } },
      acks: [{ id: ownEv.id, status: "accepted", seq: 4 }],
      events: []
    },
    coreCall
  );
  assert.equal(b.lastSeq, 2);
  assert.ok(b.syncedEvents["peer-only"]);
  assert.ok(b.syncedEvents[ownEv.id]);
});

test("web sync v2: Core engine handles clock skew restamp, unverified_compacted restore, device rotation, and divergence", () => {
  const coreCall = loadWasmCore();
  const state = eventLogSync.createEmptyState("web-skew-1");
  const serverNow = 1_766_728_800_000;

  // Record a +15m skewed edit, then apply clock_skew rejection -> restamped & kept pending.
  const skewed = eventLogSync.recordLocalAction(
    state,
    { type: "pref.autoStart", enabled: true },
    serverNow + 900_000,
    undefined,
    coreCall
  );
  const skewOutcome = eventLogSync.applySyncResponse(
    state,
    {
      serverTimeMs: serverNow,
      logEpoch: 1,
      reset: false,
      headSeq: 0,
      baseSeq: 0,
      hasMore: false,
      originHead: 0,
      acks: [{ id: skewed.id, status: "rejected", code: "clock_skew", reason: "event timestamp outside allowed bounds" }],
      events: []
    },
    coreCall
  );
  assert.equal(skewOutcome.restampedCount, 1);
  assert.equal(skewOutcome.retrySuggested, true);
  assert.equal(Object.keys(state.pendingEvents).length, 1);
  assert.equal(state.rejectedEvents.length, 0);
  assert.ok(state.pendingEvents[skewed.id].atMs < serverNow + 10_000);

  // unverified_compacted archives into rejectedEvents instead of silently dropping, and restore re-queues it!
  const unverifiedOutcome = eventLogSync.applySyncResponse(
    state,
    {
      serverTimeMs: serverNow + 2000,
      logEpoch: 1,
      reset: false,
      headSeq: 5,
      baseSeq: 5,
      hasMore: false,
      originHead: 5,
      acks: [{ id: skewed.id, status: "unverified_compacted", code: "compacted_unverified", reason: "already compacted" }],
      events: []
    },
    coreCall
  );
  assert.equal(unverifiedOutcome.rejected.length, 1);
  assert.equal(state.rejectedEvents.length, 1);
  assert.equal(state.nextOriginSeq, 6);

  const restored = eventLogSync.restoreRejectedEdit(coreCall, state, skewed.id, serverNow + 3000);
  assert.equal(restored.originSeq, 6);
  assert.equal(state.rejectedEvents.length, 0);

  // Device ID rotation rebases pending events cleanly onto new device ID.
  const rebased = eventLogSync.rotateDeviceId(coreCall, state, "web-restored-2");
  assert.equal(rebased, 1);
  assert.equal(state.deviceId, "web-restored-2");
  const rotatedPending = Object.values(state.pendingEvents)[0];
  assert.equal(rotatedPending.deviceId, "web-restored-2");
  assert.equal(rotatedPending.originSeq, 1);

  // Divergence check detects mismatched projection fingerprint at same Core version.
  const divOutcome = eventLogSync.applySyncResponse(
    state,
    {
      serverTimeMs: serverNow + 4000,
      logEpoch: 1,
      reset: false,
      headSeq: 5,
      baseSeq: 5,
      hasMore: false,
      originHead: 0,
      acks: [],
      events: [],
      fingerprint: `${coreCall("core.version", {}).coreVersion}:${"0".repeat(64)}`
    },
    coreCall
  );
  assert.ok(divOutcome.fingerprintMismatch);
});

test("only the device that started a session keeps it open after its end", () => {
  const core = loadWasmCore();
  const owner = eventLogSync.createEmptyState("owner");
  const peer = eventLogSync.createEmptyState("peer");
  const startedAt = 1_766_728_800_000;
  const timerId = "4b4d3c5e-6f0a-4c1b-8d2e-3f4a5b6c7d8e";
  const start = eventLogSync.recordLocalAction(owner,
    { type: "timer.start", timerId, phase: "focus", plannedDurationMs: 60_000 }, startedAt);
  eventLogSync.applyIrohDelta(core, peer, { events: [start] }, startedAt);
  const afterEnd = startedAt + 90_000;
  const status = (state) => eventLogSync.reduceForOwner(core, state, afterEnd).canonicalTimer.status;

  assert.equal(status(owner), "running");
  assert.equal(status(peer), "completed");

  eventLogSync.recordLocalAction(owner, { type: "timer.finish", timerId }, afterEnd);
  const ended = eventLogSync.reduceForOwner(core, owner, afterEnd);
  assert.equal(ended.canonicalTimer.status, "completed");
  assert.equal(ended.history.length, 1);
});

test("the log folds the confirmed events that the server folded", () => {
  const core = loadWasmCore();
  const state = eventLogSync.createEmptyState("reader");
  const atMs = 1_766_728_800_000;
  const events = [true, false, true].map((enabled, index) => ({
    id: `pref-${index + 1}`, deviceId: "peer", originSeq: index + 1, seq: index + 1, atMs: atMs + index,
    action: { type: "pref.autoStart", enabled }
  }));
  const page = { serverTimeMs: atMs + 10, logEpoch: 1, headSeq: 3, baseSeq: 0, hasMore: false, acks: [], events };
  eventLogSync.applySyncResponse(state, page, core);
  assert.equal(Object.keys(state.syncedEvents).length, 3);

  eventLogSync.applySyncResponse(state, { ...page, events: [], compactedSeq: 3 }, core);

  assert.deepEqual(state.syncedEvents, {});
  assert.equal(eventLogSync.reduceState(core, state, atMs + 10).autoStartBreaks, true);
});

function stateFrom(snapshot) {
  return { ...eventLogSync.createEmptyState("reader"), snapshot: structuredClone(snapshot) };
}

test("stored segments give a sealed log the history that it had before sealing", () => {
  const core = loadWasmCore();
  const { unsealed, snapshot, segments, nowMs } = sealedHistory(core);
  const read = (source, bodies) => eventLogSync.reduceForOwner(core, stateFrom(source), nowMs, bodies).history;
  const complete = read(unsealed);

  assert.equal(Object.keys(segments).length, 2);
  assert.equal(complete.length, 4);
  const shown = read(snapshot, segments);
  assert.deepEqual(shown, complete);
  shown[0].taskId = "changed-by-the-caller";
  assert.deepEqual(read(snapshot, segments), complete, "the kept rows must not change");

  const [, partial] = Object.entries(segments);
  assert.deepEqual(read(snapshot, Object.fromEntries([partial])), complete.slice(3), "a month is missing");
  assert.deepEqual(eventLogSync.missingSegmentRefs(snapshot, Object.fromEntries([partial])).map(ref => ref.segmentId),
    Object.keys(segments).slice(0, 1));
});

test("a rename reaches the sealed rows while it is pending, after it is undone and after compaction", () => {
  const core = loadWasmCore();
  const { unsealed, snapshot, segments, nowMs, headSeq, taskId } = sealedHistory(core);
  const renamedId = core("task.identity.v1", { title: "Renamed work" }).id;
  const taskIds = (source, bodies, rename) => {
    const state = stateFrom(source);
    if (rename) {
      eventLogSync.recordLocalAction(state, { type: "task.rename", taskId, newTaskId: renamedId, title: "Renamed work" }, nowMs);
    }
    return eventLogSync.reduceState(core, state, nowMs, bodies).history.map(row => row.taskId);
  };

  assert.deepEqual(taskIds(snapshot, segments, false), Array(4).fill(taskId));
  const renamed = taskIds(snapshot, segments, true);
  assert.deepEqual(renamed, taskIds(unsealed, {}, true));
  assert.deepEqual(renamed, Array(4).fill(renamedId));

  const rename = { id: "compacted-rename", deviceId: "renamer", originSeq: 1, seq: headSeq + 1, atMs: nowMs,
    action: { type: "task.rename", taskId, newTaskId: renamedId, title: "Renamed work" } };
  const compacted = core("eventLog.compact.v1", { snapshot, events: [rename], nowMs, compactedUpToSeq: rename.seq }).snapshot;
  assert.deepEqual(taskIds(snapshot, segments, false), Array(4).fill(taskId));
  assert.deepEqual(taskIds(compacted, segments, false), Array(4).fill(renamedId));
  assert.deepEqual(taskIds(snapshot, segments, false), Array(4).fill(taskId));
});

test("a late action on an archived session is judged with the archived sessions", () => {
  const core = loadWasmCore();
  const { unsealed, snapshot, segments, nowMs } = sealedHistory(core);
  const reduce = (source, bodies) => {
    const state = stateFrom(source);
    const late = eventLogSync.recordLocalAction(state, { type: "timer.finish", timerId: "sealed-timer-1" }, nowMs);
    const { history, outcomes } = eventLogSync.reduceState(core, state, nowMs, bodies);
    return { history, outcome: outcomes[late.id] };
  };

  const judged = reduce(snapshot, segments);
  assert.deepEqual(judged, reduce(unsealed));
  assert.equal(judged.history.length, 4);
});

/** A sealed log, and its reductions with every Core call recorded. */
function recordedReductions() {
  const core = loadWasmCore();
  const sealed = sealedHistory(core);
  const calls = [];
  const recorded = (operation, input) => {
    calls.push({ operation, months: (input.segments ?? []).map(segment => segment.month) });
    // A test can make a segment larger than the limits without a change of its content.
    return core(operation, { ...input, segments: input.segments?.map(({ padding: _, ...segment }) => segment) });
  };
  const reduce = (source, bodies, action) => {
    const state = stateFrom(source);
    const event = action && eventLogSync.recordLocalAction(state, action, sealed.nowMs, undefined, core);
    const projection = eventLogSync.reduceState(recorded, state, sealed.nowMs, bodies);
    return { history: projection.history, outcome: projection.outcomes[event?.id] };
  };
  const monthsOf = (operation) => calls.filter(call => call.operation === operation).map(call => call.months);
  return { ...sealed, reduce, monthsOf };
}

test("a late action opens only the sealed months from its session on", () => {
  const { unsealed, snapshot, segments, reduce, monthsOf } = recordedReductions();
  const late = { type: "timer.finish", timerId: "sealed-timer-3" };

  assert.deepEqual(reduce(snapshot, segments, late), reduce(unsealed, {}, late));
  assert.deepEqual(monthsOf("eventLog.reduce.v1"), [[], ["2025-02"], []]);
  assert.deepEqual(monthsOf("eventLog.projectSegments.v1"), [["2025-01"]]);
});

test("a late action waits while its sealed months do not fit in one request", () => {
  const { unsealed, snapshot, segments, reduce, monthsOf } = recordedReductions();
  const padded = Object.fromEntries(Object.entries(segments).map(([id, body]) => (
    [id, JSON.stringify({ ...JSON.parse(body), padding: "x".repeat(16 * 1024 * 1024) })]
  )));

  const waiting = reduce(snapshot, padded, { type: "timer.finish", timerId: "sealed-timer-1" });
  assert.deepEqual(waiting.outcome, { status: "ignored", reason: "requires archived history" });
  assert.deepEqual(waiting.history, reduce(unsealed).history);
  assert.deepEqual(monthsOf("eventLog.reduce.v1"), [[], []]);
});

test("sealed months that do not fit in one projection are projected in parts", () => {
  const { unsealed, snapshot, segments, taskId, reduce, monthsOf } = recordedReductions();
  const padded = Object.fromEntries(Object.entries(segments).map(([id, body]) => (
    [id, body + " ".repeat(4 * 1024 * 1024)]
  )));

  // No other test uses this title, so no earlier rows are kept for it.
  const title = "Projected in parts";
  const rename = { type: "task.rename", taskId, newTaskId: loadWasmCore()("task.identity.v1", { title }).id, title };
  assert.deepEqual(reduce(snapshot, padded, rename).history, reduce(unsealed, {}, rename).history);
  assert.deepEqual(monthsOf("eventLog.projectSegments.v1"), [["2025-01"], ["2025-02"]]);
});

test("sealed rows follow a renamed task that is deleted and restored", () => {
  const { unsealed, snapshot, segments, nowMs, taskId, reduce } = recordedReductions();
  const core = loadWasmCore();
  const renamedId = core("task.identity.v1", { title: "Renamed work" }).id;
  const actions = [
    { type: "task.rename", taskId, newTaskId: renamedId, title: "Renamed work" },
    { type: "task.delete", taskId: renamedId },
    { type: "task.upsert", taskId, title: "Archived work" }
  ];
  const compacted = (snapshotBefore, action, originSeq) => core("eventLog.compact.v1", {
    snapshot: snapshotBefore, nowMs, compactedUpToSeq: snapshotBefore.compactedUpToSeq + 1,
    events: [{ id: `later-${originSeq}`, deviceId: "renamer", originSeq,
      seq: snapshotBefore.compactedUpToSeq + 1, atMs: nowMs + originSeq, action }]
  }).snapshot;

  let [sealed, complete] = [snapshot, unsealed];
  for (const [index, action] of actions.entries()) {
    [sealed, complete] = [compacted(sealed, action, index + 1), compacted(complete, action, index + 1)];
    assert.deepEqual(reduce(sealed, segments).history, reduce(complete).history, action.type);
  }
});

test("an automatic break after a late finish starts when its focus ended", () => {
  const core = loadWasmCore();
  const state = eventLogSync.createEmptyState("owner");
  const startedAt = 1_766_728_800_000;
  const openedAt = startedAt + 20 * 60_000;
  const record = (action, atMs) => eventLogSync.recordLocalAction(state, action, atMs, undefined, core);
  record({ type: "timer.start", timerId: "focus", phase: "focus", plannedDurationMs: 60_000 }, startedAt);
  record({ type: "timer.finish", timerId: "focus" }, openedAt);
  record({ type: "timer.start", timerId: "break", phase: "short_break", plannedDurationMs: 300_000, afterTimerId: "focus" }, openedAt);

  const { history, canonicalTimer } = eventLogSync.reduceState(core, state, openedAt);
  assert.equal(Date.parse(history.find(row => row.timerId === "focus").endedAt), startedAt + 60_000);
  assert.equal(canonicalTimer.id, "break");
  assert.equal(canonicalTimer.status, "completed");
});
