(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughTaskPlanning = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const KEY = "taskPlanning";
  const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  const EDIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  const PLAN_DAY = /^\d{4}-\d{2}-\d{2}$/;

  function boardKey(ownerId) {
    return "pomodorough.board." + (ownerId || "local");
  }

  function ensurePlanFields(board) {
    if (!board.plans || typeof board.plans !== "object") board.plans = {};
    if (!board.pendingPlans || typeof board.pendingPlans !== "object") board.pendingPlans = {};
    if (typeof board.planAdopted !== "boolean") board.planAdopted = false;
    return board;
  }

  function migrate(host, ownerId) {
    let saved;
    try {
      saved = JSON.parse(host.localStorage?.getItem(boardKey(ownerId)) || "{}");
    } catch (error) {
      host.console.warn("Task display preferences unavailable", error.name);
    }
    const order = Array.isArray(saved?.order) ? saved.order.filter((id) => typeof id === "string") : [];
    const board = ensurePlanFields({
      ownerId, version: 0, order, pins: {}, estimates: {}, edits: {}, pending: {}
    });
    if (Array.isArray(saved?.done)) {
      for (const id of saved.done) {
        if (TASK_ID.test(id) && !board.edits[id]) changeCompletion(board, id, true, host.crypto.randomUUID(), 0);
      }
    }
    return board;
  }

  function changeCompletion(board, taskId, done, editId, now = Date.now()) {
    const previous = board.edits[taskId];
    const updatedAtMs = previous ? Math.max(now, previous.updatedAtMs + 1) : now;
    board.edits[taskId] = { taskId, done, editId, updatedAtMs };
    board.pending[taskId] = editId;
  }

  function batch(board, tasks) {
    const active = new Set(tasks.map((task) => task.id));
    const pending = Object.keys(board.pending).filter((id) => active.has(id));
    return { changes: pending.slice(0, 256).map((id) => board.edits[id]), more: pending.length > 256 };
  }

  function validateResponse(rows) {
    if (!Array.isArray(rows)) throw new Error("Missing task completion snapshot");
    const acknowledged = new Map();
    for (const row of rows) {
      if (!TASK_ID.test(row?.taskId) || !EDIT_ID.test(row?.editId) || typeof row.done !== "boolean"
        || !Number.isSafeInteger(row.updatedAtMs) || row.updatedAtMs < 0
        || (row.updatedAtMs === 0 && !row.done) || acknowledged.has(row.taskId)) {
        throw new Error("Invalid task completion snapshot");
      }
      acknowledged.set(row.taskId, row);
    }
    return acknowledged;
  }

  function validateAcknowledgements(sent, acknowledged, observed) {
    for (const edit of sent) {
      const winner = acknowledged.get(edit.taskId);
      if (!winner) throw new Error("Missing completion acknowledgement");
      if (winner.updatedAtMs < edit.updatedAtMs || (winner.updatedAtMs === edit.updatedAtMs
        && winner.editId.toLowerCase() < edit.editId.toLowerCase())) {
        throw new Error("Stale completion acknowledgement");
      }
    }
    const known = new Map();
    for (const edit of [...Object.values(observed), ...sent]) known.set(edit.editId.toLowerCase(), edit);
    for (const row of acknowledged.values()) {
      const id = row.editId.toLowerCase();
      const prior = known.get(id);
      if (prior && (prior.taskId !== row.taskId || prior.done !== row.done || prior.updatedAtMs !== row.updatedAtMs)) {
        throw new Error("Conflicting completion edit");
      }
      known.set(id, row);
    }
  }

  // Only the server resolves conflicts. An edit made while the request was
  // in flight remains queued, including edits saved by a different tab.
  function accept(board, sent, rows, observed = board.edits) {
    const acknowledged = validateResponse(rows);
    validateAcknowledgements(sent, acknowledged, observed);
    for (const [id, prior] of Object.entries(observed)) {
      if (!acknowledged.has(id) && !board.pending[id] && board.edits[id]?.editId === prior.editId) {
        delete board.edits[id];
      }
    }
    const submitted = new Map(sent.map((edit) => [edit.taskId, edit.editId]));
    for (const remote of rows) {
      const id = remote.taskId;
      if (board.pending[id] && submitted.get(id) !== board.pending[id]) continue;
      if (board.edits[id]?.editId !== observed[id]?.editId) continue;
      delete board.pending[id];
      board.edits[id] = remote;
    }
  }

  function planTasksInput(tasks, board) {
    const seen = new Set();
    const edits = board?.edits || {};
    const list = [];
    for (const task of tasks || []) {
      if (!task?.id || seen.has(task.id)) continue;
      seen.add(task.id);
      list.push({ id: task.id, done: edits[task.id]?.done === true });
    }
    return list;
  }

  // DESIGN 9: Core decides today/later ordering; never sort or rank in the client.
  function dayPlanList(syncStorage, board, tasks, today) {
    ensurePlanFields(board);
    return syncStorage.planDay({
      today, tasks: planTasksInput(tasks, board), plans: Object.values(board.plans), change: null
    });
  }

  function storePlanResult(board, result) {
    ensurePlanFields(board);
    const nextPlans = {};
    for (const plan of result.plans) nextPlans[plan.taskId] = plan;
    board.plans = nextPlans;
    for (const edit of result.edits) {
      board.plans[edit.taskId] = edit;
      board.pendingPlans[edit.taskId] = edit.editId;
    }
    return result;
  }

  function applyPlanChange(syncStorage, board, tasks, today, action, changeId, nowMs = Date.now()) {
    ensurePlanFields(board);
    const result = syncStorage.planDay({
      today, tasks: planTasksInput(tasks, board), plans: Object.values(board.plans),
      change: { changeId, nowMs, action }
    });
    return storePlanResult(board, result);
  }

  function legacyAdoptInputs(board, tasks, today) {
    const active = new Map((tasks || []).map((task) => [task.id, task]));
    const done = new Set(Object.values(board.edits || {}).filter((row) => row.done).map((row) => row.taskId));
    const pinned = Object.keys(board.pins || {}).filter((id) =>
      board.pins[id] === today && active.has(id) && !done.has(id));
    const rank = new Map((board.order || []).map((id, index) => [id, index]));
    const planned = pinned.sort((a, b) => (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity));
    const estimates = Object.entries(board.estimates || {})
      .filter(([id, count]) => active.has(id) && Number.isInteger(count) && count >= 1 && count <= 12)
      .map(([taskId, estimate]) => ({ taskId, estimate }));
    return { planned, estimates };
  }

  // One-time adoption of legacy local pins, order and estimates. Shared plans
  // win inside Core. Old values stay untouched until this transaction commits.
  function adoptLegacyPlans(syncStorage, board, tasks, today, changeId, nowMs = Date.now()) {
    ensurePlanFields(board);
    if (board.planAdopted) return null;
    const { planned, estimates } = legacyAdoptInputs(board, tasks, today);
    let result = null;
    if (planned.length || estimates.length) {
      result = applyPlanChange(syncStorage, board, tasks, today,
        { type: "adopt", planned, estimates }, changeId, nowMs);
    }
    board.planAdopted = true;
    return result;
  }

  function planBatch(board, baseTasks, localTasks = baseTasks) {
    ensurePlanFields(board);
    const serverKnown = new Set((baseTasks || []).map((task) => task.id));
    const knownAnywhere = new Set([...serverKnown, ...(localTasks || []).map((task) => task.id)]);
    for (const id of Object.keys(board.pendingPlans)) {
      if (!knownAnywhere.has(id)) delete board.pendingPlans[id];
    }
    const pending = Object.keys(board.pendingPlans).filter((id) => serverKnown.has(id) && board.plans[id]);
    return { changes: pending.slice(0, 256).map((id) => board.plans[id]), more: pending.length > 256 };
  }

  function validPlanRow(row) {
    return TASK_ID.test(row?.taskId) && EDIT_ID.test(row?.editId)
      && (row.day === null || (typeof row.day === "string" && PLAN_DAY.test(row.day)))
      && Number.isSafeInteger(row.rank)
      && (row.estimate === null || (Number.isInteger(row.estimate) && row.estimate >= 1 && row.estimate <= 12))
      && Number.isSafeInteger(row.updatedAtMs) && row.updatedAtMs >= 0;
  }

  function validatePlanResponse(rows) {
    if (!Array.isArray(rows)) throw new Error("Missing task plan snapshot");
    const seen = new Set();
    for (const row of rows) {
      if (!validPlanRow(row) || seen.has(row.taskId)) throw new Error("Invalid task plan snapshot");
      seen.add(row.taskId);
    }
    return rows;
  }

  // Merge server winners with still-queued local edits through Core task.plans.v1.
  // Cleared plans (day: null) stay stored so delayed edits cannot revive them.
  function acceptPlans(syncStorage, board, sent, rows, activeTaskIds, nowMs = Date.now()) {
    ensurePlanFields(board);
    const remote = validatePlanResponse(rows);
    const submitted = new Map(sent.map((edit) => [edit.taskId, edit.editId]));
    for (const [id, editId] of submitted) {
      if (board.pendingPlans[id] === editId) delete board.pendingPlans[id];
    }
    const active = new Set(activeTaskIds || []);
    for (const id of Object.keys(board.pendingPlans)) {
      if (!active.has(id)) delete board.pendingPlans[id];
    }
    const queued = Object.keys(board.pendingPlans).map((id) => board.plans[id]).filter(Boolean);
    const taskIds = [...new Set([
      ...activeTaskIds, ...remote.map((row) => row.taskId), ...queued.map((row) => row.taskId)
    ])];
    const maxAt = Math.max(nowMs, ...remote.map((r) => r.updatedAtMs), ...queued.map((r) => r.updatedAtMs));
    const merged = syncStorage.mergeTaskPlans({ taskIds, plans: remote, changes: queued, nowMs: maxAt });
    const nextPlans = {};
    for (const plan of merged) nextPlans[plan.taskId] = plan;
    board.plans = nextPlans;
  }

  function recordEventLogBoardEdits(syncStorage, value, savedEventLog, ownerId, deviceId) {
    const eventLogSync = typeof module === "object" && module.exports
      ? require("./event-log-sync.js") : globalThis.PomodoroughEventLogSync;
    if (savedEventLog && (savedEventLog.ownerId !== ownerId || savedEventLog.state?.deviceId !== deviceId)) {
      throw new syncStorage.AccountOwnershipError();
    }
    const actions = [];
    for (const [taskId, editId] of Object.entries(value.pending || {})) {
      const row = value.edits?.[taskId];
      if (!row || row.editId !== editId) throw new Error("Invalid task completion edit.");
      actions.push({ type: "task.complete", taskId, done: row.done === true });
      delete value.pending[taskId];
    }
    for (const [taskId, editId] of Object.entries(value.pendingPlans || {})) {
      const row = value.plans?.[taskId];
      if (!row || row.editId !== editId) throw new Error("Invalid task plan edit.");
      actions.push({ type: "task.plan", taskId, day: row.day ?? null, rank: row.rank, estimate: row.estimate ?? null });
      delete value.pendingPlans[taskId];
    }
    if (!actions.length) return null;
    const entry = savedEventLog
      ? JSON.parse(JSON.stringify(savedEventLog))
      : { ownerId, state: eventLogSync.createEmptyState(deviceId), rejected: [] };
    const nowMs = Date.now();
    const coreCall = (operation, payload) => syncStorage.callCore(operation, payload);
    const recorded = actions.map((action) => (
      eventLogSync.recordLocalAction(entry.state, action, nowMs, undefined, coreCall)));
    const projection = eventLogSync.reduceState(coreCall, entry.state, recorded[recorded.length - 1].atMs);
    for (const event of recorded) {
      const outcome = projection.outcomes?.[event.id];
      if (outcome?.status !== "applied") throw new Error(outcome?.reason ?? "Event was not applied.");
    }
    return entry;
  }

  function showBoard(state, board, ownerId, edited) {
    const shown = state.taskPlanning;
    // In Sync v2 the event log owns the board, so a late load must not replace the one already shown.
    const keepShown = !edited && Boolean(state.eventLogCutover?.active);
    if (shown?.ownerId !== ownerId || (!keepShown && shown.version <= board.version)) state.taskPlanning = board;
  }

  // The same transaction guards both account incarnation and the outbox.
  // Never persist an in-memory board over a newer edit from another tab.
  async function update(client, context, mutate) {
    const { state, syncStorage, use, host } = client;
    const ownerId = context.ownerId ?? null;
    // A load edits nothing, so it may finish after another step moved the workspace to Sync v2.
    const allowEventLog = !mutate || Boolean(state.eventLogCutover?.active);
    let pendingEventCount = null;
    const board = await syncStorage.guardedMutation(use.database(), [], (transaction, outcome, abort, records) => {
      const marker = records.eventLogCutover?.value;
      if (mutate && marker && !marker.active) { abort(new Error("Event log cutover incomplete.")); return; }
      const store = transaction.objectStore("meta");
      const request = store.get(KEY);
      const eventLogRequest = marker?.active ? store.get("eventLog") : null;
      let boardReady = false;
      let eventLogReady = !eventLogRequest;
      const finish = () => {
        if (!boardReady || !eventLogReady) return;
        try {
          context.assertCurrent();
          const stored = request.result?.value;
          const value = ensurePlanFields(stored || migrate(host, ownerId));
          if (value.ownerId !== ownerId) throw new syncStorage.AccountOwnershipError();
          const before = stored ? JSON.stringify(value) : null;
          if (mutate) mutate(value);
          if (marker?.active && mutate) {
            const entry = recordEventLogBoardEdits(
              syncStorage, value, eventLogRequest.result?.value, ownerId, records.deviceId?.value
            );
            if (entry) {
              store.put({ key: "eventLog", value: entry });
              pendingEventCount = Object.keys(entry.state.pendingEvents || {}).length;
            }
          }
          if (!stored || (mutate && JSON.stringify(value) !== before)) {
            value.version++;
            store.put({ key: KEY, value });
          }
          outcome.value = value;
        } catch (error) {
          abort(error);
        }
      };
      request.onsuccess = () => { boardReady = true; finish(); };
      if (eventLogRequest) eventLogRequest.onsuccess = () => { eventLogReady = true; finish(); };
    }, { ...context, expectedUserId: ownerId, eventLogExchange: allowEventLog });
    context.assertCurrent();
    if (pendingEventCount !== null) state.eventLogPendingCount = pendingEventCount;
    showBoard(state, board, ownerId, Boolean(mutate));
    return board;
  }

  async function mutatePlan(client, context, action, today) {
    const { syncStorage, state, host } = client;
    const changeId = host.crypto.randomUUID();
    const nowMs = Date.now();
    let result = null;
    await update(client, context, (board) => {
      result = applyPlanChange(syncStorage, board, state.tasks, today, action, changeId, nowMs);
    });
    if (result?.edits?.length) client.use.scheduleSync(0, true, context);
    return result;
  }

  async function adopt(client, context, today) {
    const { syncStorage, state, host } = client;
    const changeId = host.crypto.randomUUID();
    const nowMs = Date.now();
    let result = null;
    await update(client, context, (board) => {
      result = adoptLegacyPlans(syncStorage, board, state.tasks, today, changeId, nowMs);
    });
    if (result?.edits?.length) client.use.scheduleSync(0, true, context);
    return result;
  }

  async function handlePlanSyncStatus(client, response, context) {
    if (response.status === 404) return "stop";
    if (response.status === 401) {
      client.use.redirectToLogin();
      return "stop";
    }
    if (response.status === 409) {
      const problem = await response.json().catch(() => ({}));
      context.assertCurrent();
      if (problem?.error === "account incarnation changed") throw new client.syncStorage.AccountOwnershipError();
    }
    if (!response.ok) throw new Error("Task plan sync failed (" + response.status + ")");
    return "ok";
  }

  async function synchronizePlans(client, context) {
    if (client.state.eventLogCutover?.active) return false;
    const board = await update(client, context);
    context.assertCurrent();
    const { changes, more } = planBatch(board, client.state.baseTasks, client.state.tasks);
    const { response } = await client.use.postMutation("/api/v1/task-plans",
      JSON.stringify({ changes }), context.ownerId, context);
    context.assertCurrent();
    if (await handlePlanSyncStatus(client, response, context) !== "ok") return false;
    const payload = await response.json();
    context.assertCurrent();
    const activeIds = [...new Set([...client.state.baseTasks, ...client.state.tasks].map((task) => task.id))];
    await update(client, context, (current) =>
      acceptPlans(client.syncStorage, current, changes, payload.plans, activeIds, Date.now()));
    return more;
  }

  async function synchronize(client, context) {
    if (client.state.eventLogCutover?.active) return false;
    const board = await update(client, context);
    context.assertCurrent();
    const { changes, more } = batch(board, client.state.baseTasks);
    const { response } = await client.use.postMutation("/api/v1/task-completions",
      JSON.stringify({ changes }), context.ownerId, context);
    context.assertCurrent();
    if (response.status === 404) return false;
    if (response.status === 401) {
      client.use.redirectToLogin();
      return false;
    }
    if (response.status === 409) {
      const problem = await response.json().catch(() => ({}));
      context.assertCurrent();
      if (problem?.error === "account incarnation changed") throw new client.syncStorage.AccountOwnershipError();
    }
    if (!response.ok) throw new Error("Task completion sync failed (" + response.status + ")");
    const payload = await response.json();
    context.assertCurrent();
    await update(client, context, (current) => accept(current, changes, payload.completions, board.edits));
    return more;
  }

  return Object.freeze({
    boardKey, ensurePlanFields, migrate, changeCompletion, batch, accept, update, synchronize,
    dayPlanList, applyPlanChange, adoptLegacyPlans, planBatch, validatePlanResponse,
    acceptPlans, mutatePlan, adopt, synchronizePlans
  });
});
