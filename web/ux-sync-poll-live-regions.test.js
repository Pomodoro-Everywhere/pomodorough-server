"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { loadCore, snapshot, seedMeta, nowMs } = require("./test/account-ownership-fixture.js");
const fs = require("node:fs");
const path = require("node:path");
const { createI18n } = require("./i18n.js");
const { viewFixture, settle, rowFor } = require("./test/ux-view-fixture.js");
const { accountUser } = require("./test/incarnation-fixture.js");

// R55-W04: every 15 seconds the page asks the server for changes made
// elsewhere, and every cycle ends with a full render. Before the fix each
// cycle set the sync status to "Syncing" and back to "In sync", rewrote the
// task and history counts, and replaced every task row inside the polite task
// list, so a screen reader announced the status and the whole list every 15
// seconds although nothing had changed. With the rename editor open, the kept
// row's stat cells were replaced on every render. A cycle that changes nothing
// the person sees now changes nothing in any live region; a real change is
// announced once.

const THREE = ["Alpha", "Mid task", "Zulu"];
const LIVE_REGIONS = "[aria-live], [role=status], [role=alert], output";
const catalogs = Object.fromEntries(["en", "ar-XB"].map((locale) => [locale,
  JSON.parse(fs.readFileSync(path.join(__dirname, "locales", `${locale}.json`), "utf8"))]));

// The page on the real view, storage, actions and synchronization modules,
// with THREE stored at server revision 3. `reply` answers the next request to
// the server; the default answer is the stored state, unchanged.
async function pollFixture(t) {
  const { core } = await loadCore();
  const current = await viewFixture(t, null, { core });
  const tasks = [];
  for (const title of THREE) tasks.push({ id: (await current.use.sharedTaskIdentity(title)).id, title });
  current.server = { ...snapshot("account-A"), tasks };
  await seedMeta(current.use.database(), { snapshot: current.server });
  await current.use.reloadPersistedState();
  current.view.render();
  current.requests = [];
  current.reply = (body) => ({ ok: true, status: 200, json: async () => syncResponse(current.server, body) });
  current.use.postMutation = async (url, body) => {
    // The status as the page shows it when the request leaves. The stub does
    // not render it: synchronization must have rendered it itself
    // (R55-W04 L3).
    current.requests.push({ url, body: typeof body === "string" ? JSON.parse(body) : body,
      statusWhileSent: statusOf(current) });
    return { response: current.reply(current.requests.at(-1).body), timing: null };
  };
  return current;
}

// The server's answer: its state, and every operation of the batch applied.
function syncResponse(server, body) {
  const applied = (operations, key) => (operations || []).map((operation) => ({ [key]: operation.id, outcome: "applied", reason: "" }));
  const response = { ...server, accountIncarnation: accountUser("account-A").accountIncarnation,
    serverHlcWallMs: nowMs, serverHlcCounter: 0,
    acknowledgements: applied(body?.commands, "commandId"),
    taskAcknowledgements: applied(body?.taskOperations, "operationId"),
    durationAcknowledgements: applied(body?.durationOperations, "operationId"),
    autoStartAcknowledgements: applied(body?.autoStartOperations, "operationId"),
    selectedTaskAcknowledgements: applied(body?.selectedTaskOperations, "operationId") };
  delete response.user;
  return response;
}

// The cycle that the session's 15-second poll starts (pollRemoteState).
async function poll(current) {
  await current.use.syncNow(true);
  await settle();
}

const statusOf = (current) => [current.elements.syncStatus.dataset.state, current.elements.syncStatusText.textContent];
const rowOf = (current, title) => rowFor(current.elements, current.state.tasks.find((task) => task.title === title).id);
const rowTitle = (row) => row.querySelector(".task-name")?.textContent;

// Node identity: deepEqual would compare two nodes by their fields.
function assertSameNodes(actual, expected, message) {
  assert.equal(actual.length, expected.length, message);
  actual.forEach((node, index) => assert.equal(node, expected[index], `${message} (${index})`));
}

// Every mutation inside every live region of the page, by region.
function watchLiveRegions(current) {
  const records = [];
  const observer = new current.window.MutationObserver((batch) => records.push(...batch));
  for (const region of current.document.querySelectorAll(LIVE_REGIONS)) {
    observer.observe(region, { subtree: true, childList: true, attributes: true, characterData: true });
  }
  return {
    records() {
      records.push(...observer.takeRecords());
      return records.map((record) => {
        const region = record.target.closest?.(LIVE_REGIONS) || record.target.parentElement.closest(LIVE_REGIONS);
        return { region: region.id || region.className, type: record.type, attribute: record.attributeName,
          added: [...record.addedNodes], removed: [...record.removedNodes] };
      });
    },
    stop() { observer.disconnect(); }
  };
}

test("R55-W04 a poll that changes nothing mutates no live region and never shows Syncing", async (t) => {
  const current = await pollFixture(t);
  assert.deepEqual(statusOf(current), ["synced", "In sync"]);
  const rows = [...current.elements.taskList.children];
  const live = watchLiveRegions(current);
  await poll(current);
  assert.equal(current.requests.length, 1, "the poll asked the server");
  assert.deepEqual(current.requests[0].statusWhileSent, ["synced", "In sync"], "a pull-only poll does not show Syncing");
  assert.deepEqual(live.records(), [], "no live region changed");
  assert.deepEqual(statusOf(current), ["synced", "In sync"]);
  assertSameNodes([...current.elements.taskList.children], rows, "every row is the same node");
  live.stop();
});

test("R55-W04 a poll that brings a change from elsewhere announces only that change, once", async (t) => {
  const current = await pollFixture(t);
  const [, mid, zulu] = [...current.elements.taskList.children];
  const yankee = { id: (await current.use.sharedTaskIdentity("Yankee")).id, title: "Yankee" };
  current.server = { ...current.server, revision: 4, tasks: [...current.server.tasks.slice(1), yankee] };
  const live = watchLiveRegions(current);
  await poll(current);
  const records = live.records();
  assert.deepEqual(records.filter((record) => record.region === "syncStatus"), [], "the status did not flicker");
  const list = records.filter((record) => record.region === "task-board");
  assert.deepEqual(list.flatMap((record) => record.added).map(rowTitle), ["Yankee"], "only the new row is added");
  assert.deepEqual(list.flatMap((record) => record.removed).map(rowTitle), ["Alpha"], "only the deleted row is removed");
  assert.deepEqual(records.map((record) => record.region).filter((region) => region !== "task-board"), [],
    "nothing else changed, the unchanged task count included");
  assert.deepEqual([...current.elements.taskList.children].map(rowTitle), ["Mid task", "Yankee", "Zulu"]);
  assertSameNodes([...current.elements.taskList.children], [mid, rowOf(current, "Yankee"), zulu], "kept rows are the same nodes");
  assert.equal(current.elements.taskCount.textContent, "03");
  assert.deepEqual(statusOf(current), ["synced", "In sync"]);
  live.stop();
});

test("R55-W04 a poll that brings a focus session from elsewhere replaces only that task's row", async (t) => {
  const current = await pollFixture(t);
  const [alpha, mid, zulu] = [...current.elements.taskList.children];
  const completedAt = new Date(nowMs - 60_000).toISOString();
  current.server = { ...current.server, revision: 4, history: [{ id: "w04-history", timerId: "w04-timer",
    commandId: "w04-finish", taskId: zulu.dataset.taskId, phase: "focus", status: "completed",
    plannedDurationMs: 1_500_000, completedAt, endedAt: completedAt }] };
  const live = watchLiveRegions(current);
  await poll(current);
  const list = live.records().filter((record) => record.region === "task-board");
  assertSameNodes(list.flatMap((record) => record.removed), [zulu], "only the changed row leaves");
  assertSameNodes(list.flatMap((record) => record.added), [rowOf(current, "Zulu")], "and comes back once, with its counts");
  assertSameNodes([...current.elements.taskList.children].slice(0, 2), [alpha, mid], "the other rows stay");
  assert.notEqual(rowOf(current, "Zulu").querySelector(".task-stat").textContent, zulu.querySelector(".task-stat").textContent);
  live.stop();
});

// Each local change that a poll sends, and the server state that applies it.
// A new task also selects it; a deletion is a task operation alone.
const LOCAL_CHANGES = {
  "a new task": async (current) => {
    assert.equal(await current.use.addTask("Local task"), true);
    const added = rowOf(current, "Local task").dataset.taskId;
    return { selectedTaskId: added, tasks: [...current.server.tasks, { id: added, title: "Local task" }] };
  },
  "a deleted task": async (current) => {
    const zulu = current.state.tasks.find((task) => task.title === "Zulu");
    assert.equal(await current.use.deleteTask(zulu), true);
    return { tasks: current.server.tasks.filter((task) => task.id !== zulu.id) };
  }
};

for (const [name, change] of Object.entries(LOCAL_CHANGES)) {
  test(`R55-W04 a poll that sends ${name} shows Syncing, then Synced just now, each once`, async (t) => {
    const current = await pollFixture(t);
    current.server = { ...current.server, revision: 4, ...await change(current) };
    const rows = [...current.elements.taskList.children];
    const live = watchLiveRegions(current);
    await poll(current);
    assert.equal(current.requests[0].body.taskOperations.length, 1, "the poll sent the change");
    assert.deepEqual(current.requests[0].statusWhileSent, ["syncing", "Syncing"], "sending shows Syncing");
    assert.deepEqual(statusOf(current), ["synced", "Synced just now"], "the acknowledged send shows when it synced");
    const texts = live.records().filter((record) => record.region === "syncStatus" && record.type === "childList")
      .map((record) => record.added.map((node) => node.textContent).join(""));
    assert.deepEqual(texts, ["Syncing", "Synced just now"], "each state is written once");
    assertSameNodes([...current.elements.taskList.children], rows, "the acknowledged rows stay in place");
    live.stop();
  });
}

test("R55-W04 a failed poll shows Retrying sync until a poll succeeds, without Syncing", async (t) => {
  const current = await pollFixture(t);
  current.reply = () => ({ ok: false, status: 503, json: async () => ({}) });
  const live = watchLiveRegions(current);
  await poll(current);
  assert.deepEqual(current.requests[0].statusWhileSent, ["synced", "In sync"]);
  assert.deepEqual(statusOf(current), ["error", "Retrying sync"], "the failure is shown");
  assert.deepEqual(live.records().map((record) => [record.region, record.type, record.attribute]),
    [["syncStatus", "attributes", "data-state"], ["syncStatus", "childList", null]], "and announced once");
  const afterFailure = live.records().length;
  await poll(current);
  assert.equal(current.requests[1].statusWhileSent[1], "Retrying sync", "a later pull keeps the failure shown");
  assert.equal(live.records().length, afterFailure, "a second failure announces nothing new");
  current.reply = (body) => ({ ok: true, status: 200, json: async () => syncResponse(current.server, body) });
  await poll(current);
  assert.deepEqual(statusOf(current), ["synced", "In sync"], "a successful poll clears the failure");
  live.stop();
});

test("R55-W04 a poll that changes nothing keeps the open editor's row, stat cells and caret", async (t) => {
  const current = await pollFixture(t);
  const button = rowOf(current, "Mid task").querySelector(".task-rename");
  button.focus();
  button.click();
  const input = current.elements.taskList.querySelector(".task-rename-input");
  input.value = "Mid task draft";
  input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
  input.setSelectionRange(3, 7, "backward");
  const row = input.closest(".task-row");
  const cells = [...row.querySelectorAll(".task-stat")];
  assert.ok(cells.length > 0, "the row shows its counts");
  const live = watchLiveRegions(current);
  await poll(current);
  assert.deepEqual(live.records(), [], "no live region changed, the stat cells included");
  assertSameNodes([...row.querySelectorAll(".task-stat")], cells, "the stat cells are the same nodes");
  assert.equal(current.document.activeElement, input, "the editor keeps focus");
  assert.equal(input.value, "Mid task draft");
  assert.deepEqual([input.selectionStart, input.selectionEnd, input.selectionDirection], [3, 7, "backward"]);
  live.stop();
});

// Several labels share one data-state ("Retrying sync" and "Retrying / N
// queued"; a label in another language), so the label is written on its own
// change, not only on a change of state (R55-W04 L1).
test("R55-W04 a new label within the same sync state is written (language switch)", async (t) => {
  const current = await pollFixture(t);
  assert.deepEqual(statusOf(current), ["synced", "In sync"]);
  current.use.setI18nForTest(createI18n({ catalogs, locale: "ar-XB" }));
  t.after(() => current.use.setI18nForTest(createI18n({ catalogs, locale: "en" })));
  current.view.renderSyncStatus();
  assert.deepEqual(statusOf(current), ["synced", catalogs["ar-XB"]["sync.inSync"]]);
});

// A selected task chosen here is a change the server has not seen, like a
// new task: sending it shows Syncing (R55-W04 L2).
test("R55-W04 a poll that sends only the selected task shows Syncing", async (t) => {
  const current = await pollFixture(t);
  const zulu = current.state.tasks.find((task) => task.title === "Zulu");
  await current.use.issueSelectedTaskOperation(zulu.id);
  await settle();
  current.requests = [];
  current.server = { ...current.server, revision: 4, selectedTaskId: zulu.id };
  await poll(current);
  const { body, statusWhileSent } = current.requests[0];
  assert.equal(body.selectedTaskOperations.length, 1);
  assert.deepEqual([body.commands, body.taskOperations, body.durationOperations, body.autoStartOperations]
    .map((operations) => operations?.length ?? 0), [0, 0, 0, 0], "the batch carries only the selected task");
  assert.deepEqual(statusWhileSent, ["syncing", "Syncing"]);
  assert.deepEqual(statusOf(current), ["synced", "Synced just now"]);
});

// The open editor's row is the anchor that the other rows are placed around,
// so it never leaves the list while they move (R55-W04 L4).
for (const order of [[2, 0, 1], [1, 2, 0], [2, 1, 0], [0, 2, 1]]) {
  test(`R55-W04 the open editor survives the order ${order.map((index) => THREE[index]).join(", ")}`, async (t) => {
    const current = await pollFixture(t);
    rowOf(current, "Mid task").querySelector(".task-rename").click();
    const input = current.elements.taskList.querySelector(".task-rename-input");
    input.focus();
    input.value = "Mid draft";
    input.dispatchEvent(new current.window.Event("input", { bubbles: true }));
    input.setSelectionRange(2, 5, "backward");
    const editorRow = input.closest(".task-row");
    const observer = new current.window.MutationObserver(() => {});
    observer.observe(current.elements.taskList, { childList: true });
    current.state.tasks = order.map((index) => current.state.tasks[index]);
    current.view.renderTasks();
    const removed = observer.takeRecords().flatMap((record) => [...record.removedNodes]);
    observer.disconnect();
    assert.equal(removed.includes(editorRow), false, "the editor row never left the list");
    assert.deepEqual([...current.elements.taskList.children].map((row) => row.dataset.taskId),
      current.state.tasks.map((task) => task.id), "the rows follow the new order");
    assert.equal(input.closest(".task-row"), editorRow);
    assert.equal(current.document.activeElement, input, "the editor keeps focus");
    assert.deepEqual([input.value, input.selectionStart, input.selectionEnd, input.selectionDirection],
      ["Mid draft", 2, 5, "backward"]);
  });
}

// The empty-list item has no task id. It is kept like a row while the list
// stays empty, and the first task replaces it (R55-W04 L5).
test("R55-W04 the empty-list item is kept while empty and replaced by the first task", async (t) => {
  const current = await pollFixture(t);
  const tasks = current.state.tasks;
  current.state.tasks = [];
  current.view.renderTasks();
  const [empty] = current.elements.taskList.children;
  assert.equal(empty.className, "task-empty");
  const live = watchLiveRegions(current);
  current.view.renderTasks();
  assert.deepEqual(live.records(), [], "an unchanged empty list changes nothing");
  assertSameNodes([...current.elements.taskList.children], [empty], "the empty item is the same node");
  current.state.tasks = tasks.slice(0, 1);
  current.view.renderTasks();
  assert.deepEqual([...current.elements.taskList.children].map(rowTitle), ["Alpha"]);
  assert.equal(empty.isConnected, false, "the first task replaced the empty item");
  live.stop();
});

// R55-W21: "Retrying sync" says that a request failed and will be sent
// again. Before the fix the retry timer ran a sync that, with nothing to
// send, sent no request and cleared the failure anyway.
async function failedPoll(current) {
  current.reply = () => ({ ok: false, status: 503, json: async () => ({}) });
  const scheduled = current.callbacks.length;
  await poll(current);
  assert.deepEqual(statusOf(current), ["error", "Retrying sync"]);
  const retries = current.callbacks.slice(scheduled);
  assert.equal(retries.length, 1, "the failure schedules one retry");
  return retries[0];
}

async function runRetry(current, retry) {
  await retry.callback();
  await settle();
}

test("R55-W21 the retry after a failed poll asks the server, and only its answer ends Retrying sync", async (t) => {
  const current = await pollFixture(t);
  const sent = current.requests.length;
  const firstRetry = current.callbacks.length;
  await runRetry(current, await failedPoll(current));
  assert.equal(current.requests.length, sent + 2, "the retry sent a request");
  assert.deepEqual(statusOf(current), ["error", "Retrying sync"], "a failed retry keeps the failure shown");
  const [secondRetry] = current.callbacks.slice(firstRetry + 1);
  assert.ok(secondRetry.delay > current.callbacks[firstRetry].delay, "the next retry waits longer");
  current.reply = (body) => ({ ok: true, status: 200, json: async () => syncResponse(current.server, body) });
  await runRetry(current, secondRetry);
  assert.equal(current.requests.length, sent + 3);
  assert.deepEqual(statusOf(current), ["synced", "In sync"], "the answer ends the failure");
});

test("R55-W21 a sync with nothing to send keeps Retrying sync", async (t) => {
  const current = await pollFixture(t);
  await failedPoll(current);
  const sent = current.requests.length;
  await current.use.syncNow(false);
  await settle();
  assert.equal(current.requests.length, sent, "nothing was sent");
  assert.equal(current.state.retrying, true);
  assert.deepEqual(statusOf(current), ["error", "Retrying sync"]);
});

// The request's own ownership answer is terminal too (R55-W04 mutant M19).
test("R55-W21 an ownership answer after a failed poll ends Retrying sync", async (t) => {
  const current = await pollFixture(t);
  await failedPoll(current);
  const revalidations = [];
  current.use.queueSessionRevalidation = (context) => revalidations.push(context);
  current.reply = () => ({ ok: false, status: 409, json: async () => ({ error: "account incarnation changed" }) });
  await poll(current);
  assert.equal(revalidations.length, 1, "the session is checked again");
  assert.equal(current.state.retrying, false, "the retry ended");
  assert.notEqual(statusOf(current)[1], "Retrying sync");
});
