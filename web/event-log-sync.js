(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PomodoroughEventLogSync = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_PULL_LIMIT = 500;
  const MAX_PUSH_BATCH = 500;

  function makeEventId() {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    return `ev-${Date.now()}-${Math.random().toString(16).slice(2, 12)}`;
  }

  function cloneJson(value) {
    return value == null ? value : JSON.parse(JSON.stringify(value));
  }

  function createEmptyState(deviceId) {
    return {
      deviceId,
      logEpoch: 1,
      lastSeq: 0,
      nextOriginSeq: 1,
      maxAtMs: 0,
      snapshot: null,
      syncedEvents: {},
      pendingEvents: {},
      rejectedEvents: [],
      peerCursors: {},
      restampAttempts: {}
    };
  }

  function normalizeEngineState(state) {
    return {
      deviceId: state.deviceId,
      logEpoch: Number(state.logEpoch || 1),
      lastSeq: Number(state.lastSeq || 0),
      nextOriginSeq: Number(state.nextOriginSeq || 1),
      maxAtMs: Number(state.maxAtMs || 0),
      snapshot: state.snapshot ?? null,
      syncedEvents: state.syncedEvents || {},
      pendingEvents: state.pendingEvents || {},
      rejectedEvents: Array.isArray(state.rejectedEvents) ? state.rejectedEvents : [],
      peerCursors: state.peerCursors || {},
      restampAttempts: state.restampAttempts || {}
    };
  }

  function applyMutatedState(target, next) {
    target.deviceId = next.deviceId;
    target.logEpoch = next.logEpoch;
    target.lastSeq = next.lastSeq;
    target.nextOriginSeq = next.nextOriginSeq;
    target.maxAtMs = next.maxAtMs;
    target.snapshot = next.snapshot ?? null;
    target.syncedEvents = next.syncedEvents || {};
    target.pendingEvents = next.pendingEvents || {};
    target.rejectedEvents = next.rejectedEvents || [];
    target.peerCursors = next.peerCursors || {};
    target.restampAttempts = next.restampAttempts || {};
  }

  function mergedEvents(state) {
    const byId = new Map();
    for (const ev of Object.values(state.syncedEvents || {})) byId.set(ev.id, ev);
    for (const ev of Object.values(state.pendingEvents || {})) byId.set(ev.id, ev);
    return Array.from(byId.values());
  }

  function currentVectorClock(state, coreCall = null) {
    if (coreCall) {
      return coreCall("eventLog.engine.vectorClock.v1", { state: normalizeEngineState(state) }).vectorClock;
    }
    const clock = cloneJson(state.snapshot?.vectorClock || {});
    const byDevice = new Map();
    for (const ev of mergedEvents(state)) {
      let seqs = byDevice.get(ev.deviceId);
      if (!seqs) {
        seqs = new Set();
        byDevice.set(ev.deviceId, seqs);
      }
      seqs.add(Number(ev.originSeq));
    }
    for (const [deviceId, seqs] of byDevice) {
      let head = Number(clock[deviceId] || 0);
      while (seqs.has(head + 1)) head += 1;
      if (head > 0) clock[deviceId] = head;
    }
    return clock;
  }

  function recordLocalAction(state, action, wallNowMs, idGenerator = makeEventId, coreCall = null) {
    if (coreCall) {
      const out = coreCall("eventLog.engine.recordAction.v1", {
        state: normalizeEngineState(state),
        action: cloneJson(action),
        nowMs: Math.max(Math.trunc(wallNowMs), 1),
        eventId: idGenerator()
      });
      applyMutatedState(state, out.state);
      return out.event;
    }
    const atMs = Math.max(Math.trunc(wallNowMs), Number(state.maxAtMs || 0) + 1, 1);
    const event = {
      id: idGenerator(),
      deviceId: state.deviceId,
      originSeq: state.nextOriginSeq,
      atMs,
      action: cloneJson(action)
    };
    state.nextOriginSeq += 1;
    state.maxAtMs = atMs;
    state.pendingEvents[event.id] = event;
    return event;
  }

  function buildSyncRequest(state, limit = DEFAULT_PULL_LIMIT, options = null) {
    const push = Object.values(state.pendingEvents || {})
      .sort((a, b) => a.originSeq - b.originSeq)
      .slice(0, MAX_PUSH_BATCH);
    const req = {
      deviceId: state.deviceId,
      afterSeq: state.lastSeq,
      expectedLogEpoch: state.logEpoch,
      limit,
      push
    };
    if (options?.includeFingerprint) req.includeFingerprint = true;
    return req;
  }

  /**
   * Folds nothing while this device still has to end its own session. A fold over later events
   * stores the session as completed, and this device could no longer end it. A later page folds
   * the same events.
   */
  function foldableSeq(state, compactedSeq, coreCall) {
    if (!Object.values(state.syncedEvents).some((event) => event.seq <= compactedSeq)) return null;
    const timer = reduceState(coreCall, state, Math.max(state.maxAtMs, 1)).canonicalTimer;
    return endsOnThisDevice(state, timer) ? null : compactedSeq;
  }

  function applySyncResponse(state, response, coreCall = null) {
    if (coreCall && isFullSnapshot(state.snapshot) && isFullSnapshot(response.snapshot)) {
      const normalizedResponse = {
        serverTimeMs: Math.max(Number(response.serverTimeMs || state.maxAtMs || 1), 1),
        logEpoch: Number(response.logEpoch ?? state.logEpoch ?? 1),
        reset: Boolean(response.reset),
        headSeq: Number(response.headSeq ?? state.lastSeq ?? 0),
        baseSeq: Number(response.baseSeq ?? 0),
        hasMore: Boolean(response.hasMore),
        originHead: response.originHead ?? null,
        snapshot: response.snapshot ?? null,
        acks: response.acks || [],
        events: response.events || [],
        fingerprint: response.fingerprint ?? null,
        // Core folds the same confirmed events as the server and compares afterwards.
        compactedSeq: foldableSeq(state, response.compactedSeq, coreCall)
      };
      const out = coreCall("eventLog.engine.applySyncResponse.v1", {
        state: normalizeEngineState(state),
        response: normalizedResponse
      });
      if (out && out.state && out.outcome) {
        applyMutatedState(state, out.state);
        return out.outcome;
      }
    }
    return applySyncResponseFallback(state, response);
  }

  function applySyncResponseFallback(state, response) {
    const replaced = Boolean(response.reset) && Number(response.logEpoch ?? state.logEpoch) !== state.logEpoch;
    const displaced = replaced ? replaceEpochFallback(state, response) : [];
    if (response.reset) {
      if (replaced || !response.hasMore) state.nextOriginSeq = Number(response.originHead ?? 0) + 1;
      state.snapshot = response.snapshot ? cloneJson(response.snapshot) : null;
      state.syncedEvents = {};
      pruneCoveredFallback(state, true);
      state.logEpoch = Number(response.logEpoch || state.logEpoch);
      state.lastSeq = Number(response.baseSeq || 0);
    } else if (response.snapshot != null) {
      state.snapshot = cloneJson(response.snapshot);
      state.logEpoch = Number(response.logEpoch || state.logEpoch);
      state.lastSeq = Math.max(state.lastSeq, Number(response.baseSeq || 0));
      pruneCoveredFallback(state, false);
    }
    if (state.snapshot?.compactedAtMs > state.maxAtMs) state.maxAtMs = state.snapshot.compactedAtMs;
    applyEventsFallback(state, response.events || []);
    const rejected = applyReceiptsFallback(state, response, displaced);
    advanceOriginFallback(state, response.originHead);
    return { rejected, displaced: displaced.map(d => d.event), restampedCount: 0, retrySuggested: false,
      hasMore: Boolean(response.hasMore), headSeq: Number(response.headSeq || state.lastSeq) };
  }

  function replaceEpochFallback(state, response) {
    const accepted = new Set((response.acks || []).filter(ack => ack.status === "accepted").map(ack => ack.id));
    const displaced = [];
    for (const event of Object.values(state.pendingEvents).sort((a, b) => a.originSeq - b.originSeq)) {
      if (accepted.has(event.id)) continue;
      displaced.push({ id: event.id, status: "rejected", code: "epoch_mismatch", reason: "log epoch mismatch", event });
      delete state.pendingEvents[event.id];
    }
    state.peerCursors = {};
    return displaced;
  }

  function applyEventsFallback(state, events) {
    for (const ev of events) {
      state.syncedEvents[ev.id] = cloneJson(ev);
      const pending = state.pendingEvents[ev.id];
      if (pending && pending.deviceId === ev.deviceId && pending.originSeq === ev.originSeq) {
        delete state.pendingEvents[ev.id];
      }
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
      if (ev.atMs > state.maxAtMs) state.maxAtMs = ev.atMs;
    }
  }

  function applyReceiptsFallback(state, response, displaced) {
    const rejected = new Map(displaced.map(ack => [ack.id, ack]));
    const compacted = state.snapshot?.vectorClock || {};
    for (const ack of response.acks || []) {
      const pending = state.pendingEvents[ack.id];
      if (pending && (ack.status === "accepted" || ack.status === "duplicate")) {
        if (pending.originSeq <= Number(compacted[pending.deviceId] || 0)) {
          delete state.pendingEvents[ack.id];
        } else if (!state.syncedEvents[ack.id]) {
          state.syncedEvents[ack.id] = cloneJson(pending);
        }
      } else if (ack.status === "rejected" || ack.status === "unverified_compacted") {
        delete state.pendingEvents[ack.id];
        rejected.set(ack.id, { ...rejected.get(ack.id), ...ack, event: pending ?? rejected.get(ack.id)?.event });
      }
    }
    return [...rejected.values()];
  }

  function pruneCoveredFallback(state, serverConfirmed) {
    const compacted = state.snapshot?.vectorClock || {};
    for (const [id, ev] of Object.entries(state.syncedEvents)) {
      if (ev.originSeq <= Number(compacted[ev.deviceId] || 0)) delete state.syncedEvents[id];
    }
    if (!serverConfirmed) return;
    for (const [id, ev] of Object.entries(state.pendingEvents)) {
      if (ev.originSeq <= Number(compacted[ev.deviceId] || 0)) delete state.pendingEvents[id];
    }
  }

  function advanceOriginFallback(state, originHead) {
    let maxOwn = Number(state.snapshot?.vectorClock?.[state.deviceId] || 0);
    for (const ev of mergedEvents(state)) {
      if (ev.deviceId === state.deviceId && ev.originSeq > maxOwn) maxOwn = ev.originSeq;
    }
    const headFloor = Number.isSafeInteger(originHead) ? originHead + 1 : 0;
    state.nextOriginSeq = Math.max(state.nextOriginSeq, headFloor, maxOwn + 1);
  }

  function restoreRejectedEdit(coreCall, state, eventId, wallNowMs, idGenerator = makeEventId) {
    const out = coreCall("eventLog.engine.restoreRejected.v1", {
      state: normalizeEngineState(state),
      eventId,
      newEventId: idGenerator(),
      nowMs: Math.max(Math.trunc(wallNowMs), 1)
    });
    applyMutatedState(state, out.state);
    return out.restoredEvent;
  }

  function dismissRejectedEdit(coreCall, state, eventId) {
    const out = coreCall("eventLog.engine.dismissRejected.v1", {
      state: normalizeEngineState(state),
      eventId
    });
    applyMutatedState(state, out.state);
    return Boolean(out.dismissed);
  }

  function rotateDeviceId(coreCall, state, newDeviceId) {
    const out = coreCall("eventLog.engine.rotateDeviceId.v1", {
      state: normalizeEngineState(state),
      newDeviceId
    });
    applyMutatedState(state, out.state);
    return out.rebasedCount;
  }

  // Each tab keeps the sealed rows it projected last, so an action does not parse every sealed month again.
  let sealedRows = { key: null, rows: [] };
  const MAX_CORE_INPUT_BYTES = 16 * 1024 * 1024;
  // Leaves room for the snapshot and the events in each projection call.
  const MAX_PROJECTED_SEGMENT_CHARS = 4 * 1024 * 1024;

  /** The sealed months that a snapshot refers to but the stored segments do not contain. */
  function missingSegmentRefs(snapshot, segments) {
    return Object.values(snapshot?.historySegments ?? {}).filter(ref => !Object.hasOwn(segments, ref.segmentId));
  }

  /** `segments` maps a segment ID to its JSON text. */
  function reduceState(coreCall, state, nowMs, segments = {}) {
    const input = { events: mergedEvents(state), nowMs: Math.trunc(nowMs) };
    if (state.snapshot) input.snapshot = state.snapshot;
    const projection = coreCall("eventLog.reduce.v1", input);
    // Without every sealed month, show the recent history. The next sync fetches the missing months.
    if (!projection.historySegments?.length || missingSegmentRefs(state.snapshot, segments).length) return projection;
    const restored = restoreRequiredSegments(coreCall, input, projection, segments);
    const sealed = sealedHistory(coreCall, input, restored.historySegments ?? [], segments);
    // Sealing archives only sessions that ended before every retained session started.
    return { ...restored, history: [...sealed, ...restored.history] };
  }

  /**
   * Gives Core the sealed months that a late event reaches, until it asks for no more. When they do not
   * fit in one request, the last projection stays valid and the event waits.
   */
  function restoreRequiredSegments(coreCall, input, projection, segments) {
    let required = projection.historyRequiredSegmentIds ?? [];
    while (required.length) {
      const request = { ...input, segments: required.map(id => JSON.parse(segments[id])) };
      if (new TextEncoder().encode(JSON.stringify(request)).length > MAX_CORE_INPUT_BYTES) return projection;
      const supplied = required.length;
      projection = coreCall("eventLog.reduce.v1", request);
      required = projection.historyRequiredSegmentIds ?? [];
      if (required.length && required.length <= supplied) throw new Error("Core asks for the same sealed months again.");
    }
    return projection;
  }

  /** The rows of the months that are still sealed, oldest first. */
  function sealedHistory(coreCall, { snapshot, events }, historySegments, segments) {
    const key = JSON.stringify([historySegments, renamingInputs(snapshot, events)]);
    if (sealedRows.key !== key) {
      const batches = segmentBatches(historySegments, segments);
      const rows = batches.flatMap(expectedRefs => coreCall("eventLog.projectSegments.v1", {
        segments: expectedRefs.map(ref => JSON.parse(segments[ref.segmentId])),
        expectedRefs, historySegments, snapshot, events
      }).history);
      if (batches.length > 1) rows.sort(compareHistoryRows);
      sealedRows = { key, rows };
    }
    return sealedRows.rows.map(row => ({ ...row }));
  }

  /** Only renames change sealed rows. They depend on the tasks and on the task events around them. */
  function renamingInputs(snapshot, events) {
    const taskEvents = events.filter(event => event.action.type.startsWith("task."));
    const renaming = Object.keys(snapshot.renames ?? {}).length > 0
      || taskEvents.some(event => event.action.type === "task.rename");
    return renaming && [snapshot.renames, snapshot.tasks, snapshot.vectorClock, taskEvents];
  }

  function segmentBatches(historySegments, segments) {
    const batches = [];
    let chars = Infinity;
    for (const ref of historySegments) {
      const length = segments[ref.segmentId].length;
      if (chars + length > MAX_PROJECTED_SEGMENT_CHARS) {
        batches.push([]);
        chars = 0;
      }
      batches.at(-1).push(ref);
      chars += length;
    }
    return batches;
  }

  /** The order in which Core returns history rows. */
  function compareHistoryRows(left, right) {
    const [a, b] = left.endedAt === right.endedAt ? [left.timerId, right.timerId] : [left.endedAt, right.endedAt];
    return a < b ? -1 : Number(a > b);
  }

  /**
   * The log completes every session that ran out. This device's own session stays open until the
   * device ends it itself: that end gives the signal, the finish event and the automatic break.
   */
  function keepOwnSessionOpen(coreCall, state, projection, segments = {}) {
    const timer = projection.canonicalTimer;
    if (timer?.status !== "completed" || !endsOnThisDevice(state, timer)) return projection;
    return reduceState(coreCall, state, Date.parse(timer.lastIntent.occurredAt), segments);
  }

  /** Whether this device started the session and the log has no end or pause of it. */
  function endsOnThisDevice(state, timer) {
    return timer?.startedByDeviceId === state.deviceId && ["start", "resume"].includes(timer.lastIntent?.type);
  }

  function reduceForOwner(coreCall, state, nowMs, segments = {}) {
    return keepOwnSessionOpen(coreCall, state, reduceState(coreCall, state, nowMs, segments), segments);
  }

  function buildIrohHello(state, roomId, keyEpoch = undefined) {
    const hello = {
      type: "event_log_hello",
      roomId,
      deviceId: state.deviceId,
      vectorClock: currentVectorClock(state),
      compactedClock: cloneJson(state.snapshot?.vectorClock || {})
    };
    if (keyEpoch !== undefined) hello.keyEpoch = keyEpoch;
    return hello;
  }

  function buildIrohDelta(coreCall, state, roomId, remoteHello, keyEpoch = undefined) {
    const payload = { state: normalizeEngineState(state), roomId, remoteHello };
    if (keyEpoch !== undefined) payload.keyEpoch = keyEpoch;
    return coreCall("eventLog.engine.buildIrohDelta.v1", payload).delta;
  }

  function isFullSnapshot(snap) {
    return snap == null || (Number.isSafeInteger(snap.version) && Number.isSafeInteger(snap.compactedUpToSeq));
  }

  function applyIrohDelta(coreCall, state, delta, nowMs) {
    if (coreCall && isFullSnapshot(state.snapshot) && isFullSnapshot(delta.snapshot)) {
      const normalizedDelta = {
        type: delta.type || "event_log_delta",
        roomId: delta.roomId || "",
        deviceId: delta.deviceId || "",
        snapshot: delta.snapshot ?? null,
        events: delta.events || [],
        vectorClock: delta.vectorClock || {},
        compactedClock: delta.compactedClock || {}
      };
      const out = coreCall("eventLog.engine.applyIrohDelta.v1", {
        state: normalizeEngineState(state),
        delta: normalizedDelta,
        nowMs: Math.max(Math.trunc(nowMs), 1)
      });
      if (out && out.state) {
        applyMutatedState(state, out.state);
        return out.acceptedCount;
      }
    }
    return applyIrohDeltaFallback(coreCall, state, delta, nowMs);
  }

  function applyIrohDeltaFallback(coreCall, state, delta, nowMs) {
    if (delta.snapshot) {
      state.snapshot = state.snapshot && coreCall && isFullSnapshot(state.snapshot) && isFullSnapshot(delta.snapshot)
        ? coreCall("eventLog.mergeSnapshots.v1", { left: state.snapshot, right: delta.snapshot }).snapshot
        : cloneJson(delta.snapshot);
      if (state.snapshot?.compactedAtMs > state.maxAtMs) state.maxAtMs = state.snapshot.compactedAtMs;
      pruneCoveredFallback(state, false);
    }
    const compacted = state.snapshot?.vectorClock || {};
    let accepted = 0;
    for (const ev of delta.events || []) {
      if (ev.originSeq <= Number(compacted[ev.deviceId] || 0)) continue;
      if (!state.syncedEvents[ev.id]) accepted += 1;
      state.syncedEvents[ev.id] = cloneJson(ev);
      if (ev.atMs > state.maxAtMs) state.maxAtMs = ev.atMs;
    }
    advanceOriginFallback(state, null);
    if (delta.deviceId) {
      state.peerCursors[delta.deviceId] = { vectorClock: cloneJson(delta.vectorClock || {}), lastSeenAtMs: Math.trunc(nowMs) };
    }
    return accepted;
  }

  function maybeCompactLocalLog(coreCall, state, nowMs, policy = {}) {
    const out = coreCall("eventLog.engine.maybeCompact.v1", {
      state: normalizeEngineState(state),
      nowMs: Math.max(Math.trunc(nowMs), 1),
      policy
    });
    applyMutatedState(state, out.state);
    return Boolean(out.compacted);
  }

  function commandToEventAction(command, finishTimerByCommandId) {
    const type = command.type;
    if (type === "start") {
      const action = {
        type: "timer.start",
        timerId: command.timerId,
        phase: command.phase,
        plannedDurationMs: command.plannedDurationMs
      };
      if (command.taskId) action.taskId = command.taskId;
      if (command.openEnded === true) action.openEnded = true;
      const afterTimerId = command.dependsOnCommandId ? finishTimerByCommandId.get(command.dependsOnCommandId) : null;
      if (afterTimerId) action.afterTimerId = afterTimerId;
      return action;
    }
    if (type === "pause" || type === "resume" || type === "cancel") {
      return { type: `timer.${type}`, timerId: command.timerId, observedElapsedMs: command.observedElapsedMs };
    }
    if (type === "finish" || type === "clear") return { type: `timer.${type}`, timerId: command.timerId };
    if (type === "retarget") return { type: "timer.retarget", timerId: command.timerId, taskId: command.taskId ?? null };
    throw new Error(`Unsupported timer command for event log: ${type}`);
  }

  function planToEventActions(plan, intent = null) {
    const operations = plan?.durableOperations || { commands: plan?.durableCommands || plan?.commands || [] };
    const actions = [];
    let renameNewTaskId = null;
    if (intent?.kind === "renameTask") {
      const upsert = (operations.taskOperations || []).find((op) => op.type === "upsert");
      if (!upsert) throw new Error("Rename plan missing target task.");
      renameNewTaskId = upsert.taskId;
      actions.push({ type: "task.rename", taskId: intent.taskId, newTaskId: upsert.taskId, title: upsert.title });
    } else {
      for (const op of operations.taskOperations || []) {
        if (op.type === "upsert") actions.push({ type: "task.upsert", taskId: op.taskId, title: op.title });
        else if (op.type === "delete") actions.push({ type: "task.delete", taskId: op.taskId });
        else throw new Error(`Unsupported task operation for event log: ${op.type}`);
      }
    }
    for (const op of operations.durationOperations || []) {
      actions.push({ type: "pref.duration", phase: op.phase, durationMs: op.durationMs });
    }
    for (const op of operations.autoStartOperations || []) {
      actions.push({ type: "pref.autoStart", enabled: op.enabled === true });
    }
    for (const op of operations.selectedTaskOperations || []) {
      if (renameNewTaskId && op.taskId === renameNewTaskId) continue;
      actions.push({ type: "pref.selectedTask", taskId: op.taskId ?? null });
    }
    const commands = operations.commands || [];
    const finishTimerByCommandId = new Map(
      commands.filter((cmd) => cmd.type === "finish").map((cmd) => [cmd.id, cmd.timerId])
    );
    for (const command of commands) {
      if (renameNewTaskId && command.type === "retarget" && command.taskId === renameNewTaskId) continue;
      actions.push(commandToEventAction(command, finishTimerByCommandId));
    }
    return actions;
  }

  return Object.freeze({
    createEmptyState,
    currentVectorClock,
    recordLocalAction,
    buildSyncRequest,
    applySyncResponse,
    restoreRejectedEdit,
    dismissRejectedEdit,
    rotateDeviceId,
    missingSegmentRefs,
    reduceState,
    keepOwnSessionOpen,
    reduceForOwner,
    buildIrohHello,
    buildIrohDelta,
    applyIrohDelta,
    maybeCompactLocalLog,
    planToEventActions
  });
});
