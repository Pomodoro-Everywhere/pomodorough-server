(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PomodoroughEventLogSync = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const DEFAULT_PULL_LIMIT = 500;
  const MAX_PUSH_BATCH = 500;
  const DEFAULT_COMPACT_TRIGGER = 1000;
  const DEFAULT_MIN_TAIL = 200;
  const DEFAULT_MAX_UNCOMPACTED = 5000;
  const DEFAULT_ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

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
      peerCursors: {}
    };
  }

  function currentVectorClock(state) {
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

  function mergedEvents(state) {
    const byId = new Map();
    for (const ev of Object.values(state.syncedEvents)) byId.set(ev.id, ev);
    for (const ev of Object.values(state.pendingEvents)) byId.set(ev.id, ev);
    return Array.from(byId.values());
  }

  function orderedPending(state) {
    return Object.values(state.pendingEvents).sort((a, b) => a.originSeq - b.originSeq);
  }

  function recordLocalAction(state, action, wallNowMs, idGenerator = makeEventId) {
    const atMs = Math.max(Math.trunc(wallNowMs), state.maxAtMs + 1, 1);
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

  function buildSyncRequest(state, limit = DEFAULT_PULL_LIMIT) {
    return {
      deviceId: state.deviceId,
      afterSeq: state.lastSeq,
      expectedLogEpoch: state.logEpoch,
      limit,
      push: orderedPending(state).slice(0, MAX_PUSH_BATCH)
    };
  }

  function advanceNextOriginSeq(state) {
    let maxOwn = Number(state.snapshot?.vectorClock?.[state.deviceId] || 0);
    for (const ev of Object.values(state.syncedEvents)) {
      if (ev.deviceId === state.deviceId && ev.originSeq > maxOwn) maxOwn = ev.originSeq;
    }
    for (const ev of Object.values(state.pendingEvents)) {
      if (ev.deviceId === state.deviceId && ev.originSeq > maxOwn) maxOwn = ev.originSeq;
    }
    if (maxOwn + 1 > state.nextOriginSeq) state.nextOriginSeq = maxOwn + 1;
  }

  function confirmServerCheckpoint(state, delivered) {
    // Peer and local checkpoints cannot confirm delivery to the server.
    if (!delivered) return;
    for (const event of Object.values(state.pendingEvents)) {
      if (event.originSeq <= delivered[event.deviceId]) delete state.pendingEvents[event.id];
    }
  }

  function replaceEpoch(state, response) {
    const accepted = new Set((response.acks || []).filter(ack => ack.status === "accepted").map(ack => ack.id));
    const displaced = [];
    for (const event of orderedPending(state)) {
      if (accepted.has(event.id)) continue;
      displaced.push({ id: event.id, status: "rejected", reason: "log epoch mismatch", event });
      delete state.pendingEvents[event.id];
    }
    state.peerCursors = {};
    return displaced;
  }

  function applySyncResponse(state, response, coreCall = null) {
    const replaced = response.reset && Number(response.logEpoch ?? state.logEpoch) !== state.logEpoch;
    const displaced = replaced ? replaceEpoch(state, response) : [];
    if (response.reset) {
      if (replaced || !response.hasMore) state.nextOriginSeq = Number(response.originHead ?? 0) + 1;
      state.snapshot = response.snapshot ? cloneJson(response.snapshot) : null;
      state.syncedEvents = {};
      pruneCoveredEvents(state);
      state.logEpoch = Number(response.logEpoch || state.logEpoch);
      state.lastSeq = Number(response.baseSeq || 0);
    } else if (response.snapshot != null) {
      state.snapshot =
        state.snapshot && coreCall
          ? coreCall("eventLog.mergeSnapshots.v1", { left: state.snapshot, right: response.snapshot }).snapshot
          : cloneJson(response.snapshot);
      state.logEpoch = Number(response.logEpoch || state.logEpoch);
      state.lastSeq = Math.max(state.lastSeq, Number(response.baseSeq || 0));
      pruneCoveredEvents(state);
    }
    confirmServerCheckpoint(state, response.snapshot?.vectorClock);
    if (state.snapshot?.compactedAtMs > state.maxAtMs) {
      state.maxAtMs = state.snapshot.compactedAtMs;
    }
    for (const ev of response.events || []) {
      state.syncedEvents[ev.id] = cloneJson(ev);
      const pending = state.pendingEvents[ev.id];
      if (pending && pending.deviceId === ev.deviceId && pending.originSeq === ev.originSeq) {
        delete state.pendingEvents[ev.id];
      }
      if (ev.seq > state.lastSeq) state.lastSeq = ev.seq;
      if (ev.atMs > state.maxAtMs) state.maxAtMs = ev.atMs;
    }
    const rejected = applyReceipts(state, response, displaced);
    advanceNextOriginSeq(state);
    return { rejected, hasMore: Boolean(response.hasMore), headSeq: Number(response.headSeq || state.lastSeq) };
  }

  function applyReceipts(state, response, displaced) {
    const rejected = new Map(displaced.map(ack => [ack.id, ack]));
    const compacted = state.snapshot?.vectorClock || {};
    for (const ack of response.acks || []) {
      const pending = state.pendingEvents[ack.id];
      if (pending && (ack.status === "accepted" || ack.status === "duplicate")) {
        if (pending.originSeq > Number(compacted[pending.deviceId] || 0) && !state.syncedEvents[ack.id]) {
          state.syncedEvents[ack.id] = cloneJson(pending);
        }
      }
      if (ack.status === "rejected") {
        delete state.pendingEvents[ack.id];
        rejected.set(ack.id, { ...rejected.get(ack.id), ...ack });
      }
    }
    return [...rejected.values()];
  }

  function reduceState(coreCall, state, nowMs, includeFingerprint = false) {
    const input = { events: mergedEvents(state), nowMs: Math.trunc(nowMs) };
    if (includeFingerprint) input.includeFingerprint = true;
    if (state.snapshot) input.snapshot = state.snapshot;
    return coreCall("eventLog.reduce.v1", input);
  }

  function buildIrohHello(state, roomId) {
    return {
      type: "event_log_hello",
      roomId,
      deviceId: state.deviceId,
      vectorClock: currentVectorClock(state),
      compactedClock: cloneJson(state.snapshot?.vectorClock || {})
    };
  }

  function buildIrohDelta(coreCall, state, roomId, remoteHello) {
    const localClock = currentVectorClock(state);
    const localCompactedClock = cloneJson(state.snapshot?.vectorClock || {});
    const plan = coreCall("eventLog.planPeerDelta.v1", {
      localClock,
      localCompactedClock,
      remoteClock: remoteHello.vectorClock || {},
      remoteCompactedClock: remoteHello.compactedClock || {}
    });
    const events = mergedEvents(state)
      .filter((ev) => {
        const floor = plan.sendAfter?.[ev.deviceId];
        return floor !== undefined && ev.originSeq > floor;
      })
      .sort((a, b) => a.deviceId.localeCompare(b.deviceId) || a.originSeq - b.originSeq || a.id.localeCompare(b.id));
    return {
      type: "event_log_delta",
      roomId,
      deviceId: state.deviceId,
      snapshot: plan.sendSnapshot ? cloneJson(state.snapshot) : null,
      events,
      vectorClock: localClock,
      compactedClock: localCompactedClock
    };
  }

  function applyIrohDelta(coreCall, state, delta, nowMs) {
    if (delta.snapshot) {
      state.snapshot = state.snapshot
        ? coreCall("eventLog.mergeSnapshots.v1", { left: state.snapshot, right: delta.snapshot }).snapshot
        : cloneJson(delta.snapshot);
      if (state.snapshot?.compactedAtMs > state.maxAtMs) {
        state.maxAtMs = state.snapshot.compactedAtMs;
      }
      pruneCoveredEvents(state);
    }
    for (const ev of delta.events || []) {
      const compactedSeq = Number(state.snapshot?.vectorClock?.[ev.deviceId] || 0);
      if (ev.originSeq <= compactedSeq) continue;
      state.syncedEvents[ev.id] = cloneJson(ev);
      if (ev.atMs > state.maxAtMs) state.maxAtMs = ev.atMs;
    }
    advanceNextOriginSeq(state);
    if (delta.deviceId) {
      state.peerCursors[delta.deviceId] = {
        vectorClock: cloneJson(delta.vectorClock || {}),
        lastSeenAtMs: Math.trunc(nowMs)
      };
    }
  }

  function pruneCoveredEvents(state) {
    const compacted = state.snapshot?.vectorClock || {};
    for (const [id, ev] of Object.entries(state.syncedEvents)) {
      if (ev.originSeq <= Number(compacted[ev.deviceId] || 0)) delete state.syncedEvents[id];
    }
  }

  function computePeerSafeClock(state, nowMs, policy) {
    const activeWindow = policy.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS;
    const activePeers = Object.values(state.peerCursors).filter(
      (peer) => peer.lastSeenAtMs >= nowMs - activeWindow
    );
    const localClock = currentVectorClock(state);
    const safeClock = {};
    for (const [dev, seq] of Object.entries(localClock)) {
      let bound = seq;
      for (const peer of activePeers) {
        bound = Math.min(bound, Number(peer.vectorClock?.[dev] || 0));
      }
      safeClock[dev] = bound;
    }
    return safeClock;
  }

  function maybeCompactLocalLog(coreCall, state, nowMs, policy = {}) {
    const trigger = policy.triggerRowCount ?? DEFAULT_COMPACT_TRIGGER;
    const minTail = policy.minTailEvents ?? DEFAULT_MIN_TAIL;
    const hardCap = policy.maxUncompactedRows ?? DEFAULT_MAX_UNCOMPACTED;
    const allSynced = Object.values(state.syncedEvents).sort((a, b) => a.atMs - b.atMs || a.id.localeCompare(b.id));
    if (allSynced.length < trigger || allSynced.length <= minTail) return false;
    const tailFloorIndex = allSynced.length - minTail;
    const forceCompact = allSynced.length >= hardCap;
    const safeClock = forceCompact ? null : computePeerSafeClock(state, nowMs, policy);
    const compactable = allSynced.slice(0, tailFloorIndex).filter(
      (ev) => forceCompact || ev.originSeq <= Number(safeClock?.[ev.deviceId] || 0)
    );
    if (compactable.length === 0) return false;
    const input = { events: compactable, compactedUpToSeq: state.lastSeq, nowMs: Math.trunc(nowMs) };
    if (state.snapshot) input.snapshot = state.snapshot;
    state.snapshot = coreCall("eventLog.compact.v1", input).snapshot;
    pruneCoveredEvents(state);
    return true;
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
    reduceState,
    buildIrohHello,
    buildIrohDelta,
    applyIrohDelta,
    maybeCompactLocalLog,
    planToEventActions
  });
});
