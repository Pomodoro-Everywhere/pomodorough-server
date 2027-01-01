(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory(require("./event-log-sync.js"), require("./sync-core.js"), require("./sync-storage.js"));
  } else {
    root.PomodoroughEventLogExchange = factory(root.PomodoroughEventLogSync, root.PomodoroughSync, root.PomodoroughStorage);
  }
})(globalThis, function (log, sync, storage) {
  "use strict";

  function transact(database, context, change, exchanging = false) {
    const { ownerId } = context;
    sync.accountHeaders(ownerId);
    return storage.guardedMutation(database, [], (transaction, outcome, abort, records) => {
      const deviceId = context.deviceId ?? records.deviceId?.value;
      if (!deviceId || records.deviceId?.value !== deviceId) throw new storage.AccountOwnershipError();
      const meta = transaction.objectStore("meta");
      const planning = meta.get("taskPlanning");
      const sealed = meta.get("eventLogSegments");
      const request = meta.get("eventLog");
      request.onsuccess = () => {
        try {
          context.assertCurrent();
          const saved = request.result?.value;
          if (saved && (saved.ownerId !== ownerId || saved.state.deviceId !== deviceId)) {
            throw new storage.AccountOwnershipError();
          }
          const entry = saved ?? { ownerId, state: log.createEmptyState(deviceId), rejected: [] };
          const marker = records.eventLogCutover?.value;
          if (marker && marker.ownerId !== ownerId) throw new storage.AccountOwnershipError();
          if (!exchanging && !marker?.active) throw new Error("Event log cutover incomplete.");
          outcome.value = change(entry, records, planning.result?.value,
            storage.ownedSegments(sealed.result?.value, ownerId));
          if (outcome.value.recoveredPreferences) {
            for (const name of ["pendingAutoStarts", "pendingDurations", "pendingSelectedTasks"]) {
              transaction.objectStore(name).clear();
            }
            meta.delete("deliveryProof");
            meta.delete("projectionPending");
          }
          if (outcome.value.transferred) meta.put(planning.result);
          if (outcome.value.releaseCutover) meta.delete("eventLogCutover");
          if (outcome.value.cutover) meta.put({ key: "eventLogCutover", value: outcome.value.cutover });
          if (outcome.value.segments) {
            meta.put({ key: "eventLogSegments", value: { ownerId, segments: outcome.value.segments } });
          }
          if (outcome.value.write) meta.put({ key: "eventLog", value: entry });
        } catch (error) { abort(error); }
      };
    }, { ...context, expectedUserId: ownerId, eventLogExchange: true });
  }

  function validatePage(page, request) {
    const valid = n => Number.isSafeInteger(n) && n >= 0;
    if (!valid(page.logEpoch) || !page.logEpoch || !valid(page.baseSeq) || !valid(page.headSeq)
      || page.baseSeq > page.headSeq || !valid(page.serverTimeMs) || !page.serverTimeMs
      || typeof page.hasMore !== "boolean" || typeof page.reset !== "boolean"
      || page.reset !== (page.logEpoch !== request.expectedLogEpoch)
      || (page.reset && !valid(page.originHead ?? 0))
      || (!page.reset && (page.baseSeq < request.afterSeq || page.baseSeq > request.afterSeq && !page.snapshot))) {
      throw new Error("Invalid event log cursor.");
    }
    let cursor = page.baseSeq;
    for (const event of page.events ?? []) {
      if (!valid(event.seq) || !event.seq || event.seq > page.headSeq
        || event.seq <= cursor && !(page.snapshot && event.seq <= page.baseSeq)) {
        throw new Error("Invalid event log sequence.");
      }
      cursor = Math.max(cursor, event.seq);
    }
    if (page.hasMore !== (cursor < page.headSeq) || page.hasMore && cursor === page.baseSeq) {
      throw new Error("Incomplete event log page.");
    }
    const pending = new Set(request.push.map(event => event.id));
    for (const ack of page.acks ?? []) {
      if (!pending.delete(ack.id)
        || !["accepted", "duplicate", "rejected", "unverified_compacted"].includes(ack.status)) {
        throw new Error("Unexpected event receipt.");
      }
    }
    if (pending.size) throw new Error("Missing event receipt.");
  }

  async function checkResponse(database, context, attempt, response, cancelling) {
    if (response.ok) return;
    const conflict = response.status === 409 ? await response.json().catch(() => null) : null;
    if (conflict?.error === "account incarnation changed") throw new storage.AccountOwnershipError();
    if (cancelling && conflict?.error === "sync v2 required") return true;
    if (attempt && conflict?.error === "revision conflict") {
      await retireAttempt(database, context, attempt, true);
    }
    throw new Error(`Event log sync failed (${response.status}).`);
  }

  function retireAttempt(database, context, attempt, conflict = false) {
    return transact(database, context, (_, records) => {
      const marker = records.eventLogCutover?.value;
      if (!marker?.attempts?.includes(attempt)) return {};
      const attempts = marker.attempts.filter(id => id !== attempt);
      if (!attempts.length && conflict) return { releaseCutover: true };
      return { cutover: { ...marker, attempts } };
    }, true);
  }

  function transferPlanning(state, board, ownerId) {
    if (!board) return false;
    if (board.ownerId !== ownerId) throw new storage.AccountOwnershipError();
    let transferred = false;
    for (const [queue, rows] of [[board.pending, board.edits], [board.pendingPlans, board.plans]]) {
      for (const [taskId, id] of Object.entries(queue ?? {})) {
        const row = rows?.[taskId];
        if (!id || row?.editId !== id || row.taskId !== taskId || !Number.isSafeInteger(row.updatedAtMs)
          || Object.hasOwn(state.pendingEvents, id) || Object.hasOwn(state.syncedEvents, id)) {
          throw new Error("Invalid adopted planning edit.");
        }
        const action = queue === board.pending
          ? { type: "task.complete", taskId, done: row.done }
          : { type: "task.plan", taskId, day: row.day, rank: row.rank, estimate: row.estimate };
        // Imported edits must not outrank later changes already received from other devices.
        const atMs = Math.max(1, row.updatedAtMs);
        state.pendingEvents[id] = { id, deviceId: state.deviceId, originSeq: state.nextOriginSeq++, atMs, action };
        state.maxAtMs = Math.max(state.maxAtMs, atMs);
        delete queue[taskId];
        transferred = true;
      }
    }
    return transferred;
  }

  function exchangePage(database, context, postMutation, coreCall, cutoverRevision, options = null) {
    const run = () => exchangeLocked(database, context, postMutation, coreCall, cutoverRevision, options);
    // Browser locks expire on tab death, so a crashed tab cannot strand an attempt.
    const locks = globalThis.window?.navigator?.locks;
    return locks ? locks.request(`event-log:${database.name}`, () => run()) : run();
  }

  function needsPreferenceMigration(settings = {}) {
    return settings.pendingDurationOperations?.length
      || (!settings.durationSyncBootstrapped && Object.hasOwn(settings, "durations"))
      || (!settings.autoStartSyncBootstrapped && ("autoStartBreaks" in settings || "autoStartBreaksExplicit" in settings))
      || (!settings.selectedTaskSyncBootstrapped && ("selectedTaskId" in settings || "selectedTaskIdExplicit" in settings));
  }

  function pendingLegacy(records) {
    return records.outgoing || needsPreferenceMigration(records.settings?.value)
      || ["commands", "taskOperations", "durationOperations", "autoStartOperations", "selectedTaskOperations"]
        .some(key => records[key].length);
  }

  function beginAttempt(marker, ownerId, revision) {
    // Without Web Locks, bound orphan lifetimes. Only a confirmed revision conflict can reopen v1.
    const now = Date.now();
    const attempts = globalThis.window?.navigator?.locks ? [] :
      (marker?.attempts ?? []).filter(id => marker.expires?.[id] > now && marker.expires[id] <= now + 120_000);
    const expires = Object.fromEntries(attempts.map(id => [id, marker.expires[id]]));
    const attempt = crypto.randomUUID();
    expires[attempt] = now + 120_000;
    return { ownerId, revision, attempt, attempts: [...attempts, attempt], expires };
  }

  function stateForSyncRequest(entry) {
    if (!entry.healingStaging) return entry.state;
    return {
      ...entry.state,
      lastSeq: entry.healingStaging.lastSeq,
      snapshot: entry.healingStaging.snapshot,
      syncedEvents: entry.healingStaging.syncedEvents
    };
  }

  function applyPageToEntry(entry, page, request, records, board, context, coreCall, recovering, segments) {
    const { state } = entry;
    const expectedAfterSeq = entry.healingStaging ? entry.healingStaging.lastSeq : state.lastSeq;
    if (expectedAfterSeq !== request.afterSeq || state.logEpoch !== request.expectedLogEpoch) {
      throw new Error("Another tab advanced the event log.");
    }
    const sent = new Map(request.push.map(event => [event.id, event]));
    const target = entry.healingStaging ? { ...state, lastSeq: entry.healingStaging.lastSeq, snapshot: entry.healingStaging.snapshot, syncedEvents: { ...entry.healingStaging.syncedEvents } } : state;
    const result = log.applySyncResponse(target, page, coreCall);
    const recoveredPreferences = recovering && recoverPreferences(target, records, page);
    const transferred = !result.hasMore && transferPlanning(target, board, context.ownerId);
    for (const ack of result.rejected) entry.rejected.push({ ...ack, event: ack.event ?? sent.get(ack.id) });
    const divergence = result.fingerprintMismatch ?? null;
    let healedRefetch = false;
    if (entry.healingStaging) {
      if (!result.hasMore) {
        Object.assign(state, target);
        entry.healingStaging = null;
        entry.divergenceHealing = Boolean(divergence || !page.fingerprint);
      } else {
        entry.healingStaging = { lastSeq: target.lastSeq, snapshot: target.snapshot, syncedEvents: target.syncedEvents };
        for (const id of Object.keys(state.pendingEvents)) {
          if (Object.hasOwn(target.syncedEvents, id)) state.syncedEvents[id] = target.syncedEvents[id];
        }
        Object.assign(state, {
          logEpoch: target.logEpoch, nextOriginSeq: target.nextOriginSeq, maxAtMs: target.maxAtMs,
          pendingEvents: target.pendingEvents, rejectedEvents: target.rejectedEvents,
          peerCursors: target.peerCursors, restampAttempts: target.restampAttempts
        });
      }
    } else if (divergence && !entry.divergenceHealing) {
      entry.lastDivergence = divergence;
      entry.divergenceHealing = true;
      entry.healingStaging = { lastSeq: 0, snapshot: null, syncedEvents: {} };
      healedRefetch = true;
    } else if (!divergence && !result.hasMore && page.fingerprint) {
      entry.divergenceHealing = false;
    }
    const projection = log.reduceState(coreCall, state, page.serverTimeMs, segments);
    return { result, recoveredPreferences, transferred, divergence, healedRefetch, projection };
  }

  function migrateLegacyRejected(entry) {
    if (!Array.isArray(entry.rejected) || !entry.rejected.length) return;
    if (!Array.isArray(entry.state.rejectedEvents)) entry.state.rejectedEvents = [];
    const known = new Set(entry.state.rejectedEvents.map(item => item.id));
    for (const item of entry.rejected) {
      if (!item?.id || known.has(item.id)) continue;
      known.add(item.id);
      entry.state.rejectedEvents.push({
        id: item.id, status: item.status || "rejected", code: item.code ?? null,
        reason: item.reason ?? null, event: item.event ?? null,
        rejectedAtMs: Number(item.rejectedAtMs || item.event?.atMs || entry.state.maxAtMs || 1),
        logEpoch: Number(item.logEpoch || entry.state.logEpoch || 1)
      });
    }
  }

  async function exchangeLocked(database, context, postMutation, coreCall, cutoverRevision, options = null) {
    const { request, cutover, sealed } = await transact(database, context, (entry, records, board, segments) => {
      const wantFingerprint = Boolean(options?.includeFingerprint);
      const source = stateForSyncRequest(entry);
      const sealed = { snapshot: source.snapshot, segments, fetchSegment: options?.fetchSegment };
      const request = log.buildSyncRequest(source, undefined, { includeFingerprint: wantFingerprint });
      const marker = records.eventLogCutover?.value;
      if (marker?.active && cutoverRevision !== undefined) throw new Error("Event log already active.");
      cutoverRevision = marker?.revision ?? cutoverRevision;
      if (!marker?.active && cutoverRevision === undefined) throw new Error("Missing cutover revision.");
      if (cutoverRevision !== undefined) {
        if (board && board.ownerId !== context.ownerId) throw new storage.AccountOwnershipError();
        // Fence the archived request on the server before reopening the legacy queue.
        const planning = Object.keys(board?.pending ?? {}).length || Object.keys(board?.pendingPlans ?? {}).length;
        if (!Number.isSafeInteger(cutoverRevision) || cutoverRevision < 0 || request.push.length
          || (pendingLegacy(records) && !marker)
          || (!marker && (planning || (records.snapshot?.value?.revision ?? 0) !== cutoverRevision))) {
          throw new Error("Drain pending changes before cutover.");
        }
        request.cutoverRevision = cutoverRevision;
        if (pendingLegacy(records)) request.cancelCutover = true;
        return { request, sealed, cutover: beginAttempt(marker, context.ownerId, cutoverRevision) };
      }
      return { request, sealed };
    }, true);
    try {
      return await sendPage(database, context, postMutation, coreCall, request, cutover, sealed);
    } catch (error) {
      // Account changes invalidate the transaction context. Let its attempt expire.
      if (cutover && !(error instanceof storage.AccountOwnershipError)) {
        try {
          await retireAttempt(database, context, cutover.attempt);
        } catch (cleanup) {
          // Bootstrap can take ownership mid-request. Its lock also prevents cleanup.
          if (!(cleanup instanceof storage.BootstrapGateError || cleanup instanceof storage.AccountOwnershipError)) {
            throw new AggregateError([error, cleanup], error.message);
          }
        }
      }
      throw error;
    }
  }

  function recoverPreferences(state, records, page) {
    if (records.outgoing || records.commands.length || records.taskOperations.length
      || needsPreferenceMigration(records.settings?.value)) {
      throw new Error("Account already switched. Recover pending legacy changes before continuing.");
    }
    const actions = {
      autoStartOperations: row => ({ type: "pref.autoStart", enabled: row.enabled }),
      durationOperations: row => ({ type: "pref.duration", phase: row.phase, durationMs: row.durationMs }),
      selectedTaskOperations: row => ({ type: "pref.selectedTask", taskId: row.taskId })
    };
    for (const [domain, action] of Object.entries(actions)) {
      const proof = new Set(records.deliveryProof?.value?.[domain]);
      const rows = records[domain].sort((a, b) => a.hlcWallMs - b.hlcWallMs || a.hlcCounter - b.hlcCounter);
      let previous = 0;
      for (const row of rows) {
        const { id, deviceId } = row;
        if (!proof.has(id) || deviceId !== state.deviceId || Object.hasOwn(state.syncedEvents, id)
          || Object.hasOwn(state.pendingEvents, id)) throw new Error("Unverified legacy preference.");
        const atMs = Math.max(previous + 1, row.hlcWallMs || Date.parse(row.occurredAt));
        if (!Number.isSafeInteger(atMs) || atMs > page.serverTimeMs + 300_000) {
          throw new Error("Invalid offline preference timestamp.");
        }
        previous = atMs;
        if (page.hasMore) continue;
        state.pendingEvents[id] = { id, deviceId, originSeq: state.nextOriginSeq++, atMs, action: action(row) };
        state.maxAtMs = Math.max(state.maxAtMs, atMs);
      }
    }
    return !page.hasMore;
  }

  /**
   * Bodies of the sealed months that this device lacks. Core checks each one before it is stored.
   * The server keeps every segment until an account reset, so a failed read only needs the next sync.
   */
  async function fetchSegments(page, { snapshot, segments, fetchSegment }, coreCall) {
    const refs = log.missingSegmentRefs(page.reset || page.snapshot ? page.snapshot : snapshot, segments);
    const fetched = {};
    for (const ref of refs) {
      const body = await fetchSegment(ref.segmentId);
      coreCall("eventLog.projectSegments.v1", { segments: [JSON.parse(body)], expectedRefs: [ref] });
      fetched[ref.segmentId] = body;
    }
    return fetched;
  }

  /** The segments that the log still refers to, or null when the stored ones already match. */
  function changedSegments(entry, stored, available) {
    const kept = {};
    for (const snapshot of [entry.state.snapshot, entry.healingStaging?.snapshot]) {
      for (const id of Object.keys(snapshot?.historySegments ?? {})) {
        if (Object.hasOwn(available, id)) kept[id] = available[id];
      }
    }
    const ids = Object.keys(kept);
    const same = ids.length === Object.keys(stored).length && ids.every(id => Object.hasOwn(stored, id));
    return same ? null : kept;
  }

  async function sendPage(database, context, postMutation, coreCall, request, cutover, sealed, recovering = false) {
    context.assertCurrent();
    const { response, timing } = await postMutation("/api/v2/sync", JSON.stringify(request), context.ownerId, context);
    if (await checkResponse(database, context, cutover?.attempt, response, request.cancelCutover)) {
      const { cancelCutover, cutoverRevision, ...pull } = request;
      return sendPage(database, context, postMutation, coreCall, pull, cutover, sealed, true);
    }
    const page = await response.json();
    sync.assertResponseAccount(page, context.ownerId);
    validatePage(page, request);
    if (recovering && (page.reset || page.logEpoch !== 1)) {
      throw new Error("Account reset. Review offline changes before replay.");
    }
    const fetched = await fetchSegments(page, sealed, coreCall);
    context.assertCurrent();
    const outcome = await transact(database, context, (entry, records, board, stored) => {
      if (cutover && pendingLegacy(records) && !recovering) {
        throw new Error("Account already switched. Recover pending legacy changes before continuing.");
      }
      if (records.eventLogCutover?.value.revision !== cutover?.revision) {
        throw new Error("Another tab changed the cutover state.");
      }
      const segments = { ...stored, ...fetched };
      const applied = applyPageToEntry(entry, page, request, records, board, context, coreCall, recovering, segments);
      const { state } = entry;
      return { write: true, segments: changedSegments(entry, stored, segments), transferred: applied.transferred,
        cutover: cutover && applied.result.hasMore ? { ...cutover, attempts: [] } : { ownerId: context.ownerId, active: true },
        recoveredPreferences: applied.recoveredPreferences, projection: applied.projection,
        more: applied.result.hasMore || applied.healedRefetch || applied.result.retrySuggested || Object.keys(state.pendingEvents).length > 0,
        healedRefetch: applied.healedRefetch,
        rejected: entry.rejected, lastSeq: state.lastSeq, logEpoch: state.logEpoch,
        serverTimeMs: page.serverTimeMs, timing: timing ?? null,
        divergence: applied.divergence, restampedCount: applied.result.restampedCount || 0 };
    }, true);
    if (outcome.divergence && typeof postMutation === "function") {
      const report = JSON.stringify({
        deviceId: request.deviceId, logEpoch: outcome.divergence.logEpoch, headSeq: outcome.divergence.headSeq,
        expectedFingerprint: outcome.divergence.expected, localFingerprint: outcome.divergence.actual
      });
      Promise.resolve(postMutation("/api/v2/sync/divergence", report, context.ownerId, context)).catch(() => {});
    }
    return outcome;
  }

  function restoreRejected(database, context, coreCall, eventId, nowMs) {
    return transact(database, context, (entry, records, board, segments) => {
      migrateLegacyRejected(entry);
      const restored = log.restoreRejectedEdit(coreCall, entry.state, eventId, nowMs);
      entry.rejected = entry.rejected.filter(item => item.id !== eventId);
      const projection = log.reduceState(coreCall, entry.state, restored.atMs, segments);
      return { write: true, event: restored, projection, rejected: entry.rejected };
    });
  }

  function dismissRejected(database, context, coreCall, eventId) {
    return transact(database, context, (entry) => {
      migrateLegacyRejected(entry);
      const dismissed = log.dismissRejectedEdit(coreCall, entry.state, eventId);
      entry.rejected = entry.rejected.filter(item => item.id !== eventId);
      return { write: true, dismissed, rejected: entry.rejected };
    });
  }

  function commitAction(database, context, coreCall, action, nowMs) {
    return transact(database, context, ({ state }, records, board, segments) => {
      const event = log.recordLocalAction(state, action, nowMs, undefined, coreCall);
      // Core can date a late break back to the end of its focus.
      const projection = log.reduceState(coreCall, state, Math.max(nowMs, event.atMs), segments);
      const outcome = projection.outcomes[event.id];
      if (outcome?.status !== "applied") throw new Error(outcome?.reason ?? "Event was not applied.");
      return { write: true, event, projection };
    });
  }

  const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function deterministicUuidV4(raw) {
    const seeds = [0x811c9dc5, 0x9e3779b1, 0x85ebca77, 0xc2b2ae3d];
    const encoded = new TextEncoder().encode(String(raw || ""));
    for (let index = 0; index < encoded.length; index += 1) {
      const byte = encoded[index];
      for (let lane = 0; lane < 4; lane += 1) {
        seeds[lane] = Math.imul(seeds[lane] ^ ((byte + lane * 31) & 0xff), 0x01000193) >>> 0;
      }
    }
    const bytes = new Uint8Array(16);
    for (let lane = 0; lane < 4; lane += 1) {
      const value = seeds[lane];
      bytes[lane * 4] = (value >>> 24) & 0xff;
      bytes[lane * 4 + 1] = (value >>> 16) & 0xff;
      bytes[lane * 4 + 2] = (value >>> 8) & 0xff;
      bytes[lane * 4 + 3] = value & 0xff;
    }
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  function normalizeEditId(item) {
    if (!item) return item;
    if (typeof item.editId === "string" && UUID_V4_RE.test(item.editId)) {
      const lower = item.editId.toLowerCase();
      return lower === item.editId ? item : { ...item, editId: lower };
    }
    return { ...item, editId: deterministicUuidV4(item.editId || item.taskId) };
  }

  function projectToSnapshot(coreCall, entry, nowMs, user = null, segments = {}) {
    const projection = log.reduceForOwner(coreCall, entry.state, nowMs, segments);
    const edits = Object.fromEntries(
      (projection.taskCompletions || []).map((item) => [item.taskId, normalizeEditId(item)])
    );
    const plans = Object.fromEntries(
      (projection.taskPlans || []).map((item) => [item.taskId, normalizeEditId(item)])
    );
    return {
      projection,
      snapshot: {
        revision: 0,
        canonicalTimer: projection.canonicalTimer ?? null,
        history: Array.isArray(projection.history) ? projection.history : [],
        tasks: Array.isArray(projection.tasks) ? projection.tasks : [],
        durationsMs: projection.durationsMs,
        autoStartBreaks: projection.autoStartBreaks === true,
        selectedTaskId: projection.selectedTaskId ?? null,
        user
      },
      taskPlanning: { ownerId: entry.ownerId ?? null, version: 1, edits, pending: {}, plans, pendingPlans: {} },
      lastSeq: Number(entry.state.lastSeq || 0),
      logEpoch: Number(entry.state.logEpoch || 1),
      pendingCount: Object.keys(entry.state.pendingEvents || {}).length
    };
  }

  return Object.freeze({
    exchangePage, commitAction, projectToSnapshot, restoreRejected, dismissRejected,
    transact: (db, context, change) => transact(db, context, change)
  });
});
