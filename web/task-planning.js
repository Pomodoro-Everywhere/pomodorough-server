(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughTaskPlanning = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const KEY = "taskPlanning";
  const TASK_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  const EDIT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  function boardKey(ownerId) {
    return "pomodorough.board." + (ownerId || "local");
  }

  function migrate(host, ownerId) {
    let saved;
    try {
      saved = JSON.parse(host.localStorage?.getItem(boardKey(ownerId)) || "{}");
    } catch (error) {
      host.console.warn("Task display preferences unavailable", error.name);
    }
    const order = Array.isArray(saved?.order) ? saved.order.filter((id) => typeof id === "string") : [];
    const board = { ownerId, version: 0, order, pins: {}, estimates: {}, edits: {}, pending: {} };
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
    // A full snapshot can lose acknowledged rows when account history is replaced.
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

  // The same transaction guards both account incarnation and the outbox.
  // Never persist an in-memory board over a newer edit from another tab.
  async function update(client, context, mutate) {
    const { state, syncStorage, use, host } = client;
    const ownerId = context.ownerId ?? null;
    const board = await syncStorage.guardedMutation(use.database(), [], (transaction, outcome, abort) => {
      const store = transaction.objectStore("meta");
      const request = store.get(KEY);
      request.onsuccess = () => {
        try {
          context.assertCurrent();
          const stored = request.result?.value;
          const value = stored || migrate(host, ownerId);
          if (value.ownerId !== ownerId) throw new syncStorage.AccountOwnershipError();
          if (mutate) mutate(value);
          if (!stored || mutate) {
            value.version++;
            store.put({ key: KEY, value });
          }
          outcome.value = value;
        } catch (error) {
          abort(error);
        }
      };
    }, { ...context, expectedUserId: ownerId });
    context.assertCurrent();
    if (state.taskPlanning?.ownerId !== ownerId || state.taskPlanning.version <= board.version) {
      state.taskPlanning = board;
    }
    return board;
  }

  async function synchronize(client, context) {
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

  return Object.freeze({ boardKey, migrate, changeCompletion, batch, accept, update, synchronize });
});
