(function (root, factory) {
  "use strict";

  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PomodoroughSync = api;
})(typeof globalThis === "object" ? globalThis : this, function () {
  "use strict";

  const STRATEGIES = new Set(["keep_remote", "replace_remote", "merge"]);
  const PHASES = new Set(["focus", "short_break", "long_break"]);
  const TIMER_STATUSES = new Set(["running", "paused", "completed", "cancelled", "superseded"]);
  const HISTORY_STATUSES = new Set(["completed", "cancelled", "superseded"]);
  const ACK_OUTCOMES = new Set(["applied", "ignored", "rejected"]);
  const RESOLUTION_OPERATION_LIMIT = 4096;
  const MAX_CLOCK_SKEW_MS = 5 * 60_000;
  const MAX_CLOCK_UNCERTAINTY_MS = 30_000;
  const LEGACY_EPOCH = new Date(0).toISOString();

  function confirmationFor(strategy, tr = (_key, _values, fallback) => fallback) {
    switch (strategy) {
      case "replace_remote":
        return {
          title: tr("bootstrap.keepLocal.confirmTitle", {}, "Use this device?"),
          message: tr("bootstrap.keepLocal.confirmMessage", {}, "Account timer, history, tasks, settings, and queued changes will be replaced by this device's data."),
          confirmLabel: tr("bootstrap.keepLocal", {}, "Use this device")
        };
      case "keep_remote":
        return {
          title: tr("bootstrap.keepRemote.confirmTitle", {}, "Use account history?"),
          message: tr("bootstrap.keepRemote.confirmMessage", {}, "This device's timer, history, tasks, settings, and queued changes will be replaced by account data."),
          confirmLabel: tr("bootstrap.keepRemote", {}, "Use account history")
        };
      case "merge":
        return {
          title: tr("bootstrap.keepBoth.confirmTitle", {}, "Merge changes?"),
          message: tr("bootstrap.keepBoth.confirmMessage", {}, "Queued local changes will be merged into account data. Conflicts or rejected changes are possible."),
          confirmLabel: tr("bootstrap.keepBoth", {}, "Merge changes")
        };
      default:
        throw new Error(`Unknown bootstrap strategy: ${strategy}`);
    }
  }

  function canSubmitResolution(mode, confirmed) {
    return mode === "auto" || mode === "choose" && confirmed === true;
  }

  function requiresBootstrapResolution(input) {
    return input.blocked === true
      || input.persistedGate === true
      || Boolean(input.pending)
      || Boolean(input.currentUserId && input.localOwnerId !== input.currentUserId);
  }

  function canExposeOwnerState(input) {
    return input.sessionValidated === true
      && Boolean(input.localOwnerId)
      && input.localOwnerId === input.currentUserId;
  }

  function canUseCachedOwnerOffline(input) {
    return input.sessionValidated !== true
      && Boolean(input.cachedUserId)
      && input.cachedUserId === input.localOwnerId
      && input.gateOwned === true
      && !input.pending;
  }

  function validAccountIncarnation(value) {
    return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  }

  function accountOwnerId(user) {
    if (user == null) return null;
    if (typeof user.id !== "string" || !user.id) throw new TypeError("Invalid account identity.");
    if (!Object.prototype.hasOwnProperty.call(user, "accountIncarnation")) return user.id;
    if (!validAccountIncarnation(user.accountIncarnation)) throw new TypeError("Invalid account incarnation.");
    return `account:v1:${user.accountIncarnation}`;
  }

  function authenticatedOwnerId(user) {
    if (!validAccountIncarnation(user?.accountIncarnation)) {
      throw new Error("Account incarnation unavailable. Reconnect before reconciling retained local work.");
    }
    return accountOwnerId(user);
  }

  function accountHeaders(ownerId) {
    if (typeof ownerId !== "string" || !ownerId.startsWith("account:v1:")
      || !validAccountIncarnation(ownerId.slice(11))) throw new Error("Validated account incarnation required.");
    return { "X-Pomodorough-Account-Incarnation": ownerId.slice(11) };
  }

  function assertResponseAccount(payload, expectedOwnerId) {
    if (accountOwnerId({ id: "response", accountIncarnation: payload?.accountIncarnation }) !== expectedOwnerId) {
      throw new Error("Response account incarnation changed. Retained local work was not applied.");
    }
  }

  function pendingMatchesUser(pending, userId) {
    return Boolean(pending && userId && pending.userId === userId);
  }

  function isResolutionStrategy(strategy) {
    return STRATEGIES.has(strategy);
  }

  function pendingResolutionCanSubmit(pending, userId) {
    return pendingMatchesUser(pending, userId) && isResolutionStrategy(pending.payload?.strategy);
  }

  function bootstrapDialogView(input) {
    const chooser = input.planMode === "choose";
    const failed = Boolean(input.error);
    const choosing = chooser && !input.strategy && !input.pending && !failed;
    const confirming = chooser && Boolean(input.strategy) && !failed;
    return {
      open: input.blocked === true && input.authenticated === true && (choosing || confirming || failed),
      choosing,
      confirming,
      failed,
      busy: input.submitting === true
    };
  }

  function bootstrapDependencies(operations) {
    if (Array.isArray(operations.timerDependencies)) return operations.timerDependencies;
    const derived = [];
    for (const command of operations.commands || []) {
      if (command && typeof command.dependsOnCommandId === "string" && command.dependsOnCommandId) {
        derived.push({ operationId: command.id, dependsOnOperationId: command.dependsOnCommandId });
      }
    }
    return derived;
  }

  function resolutionOperations(strategy, operations) {
    if (!STRATEGIES.has(strategy)) throw new Error(`Unknown bootstrap strategy: ${strategy}`);
    const includesAutoStart = Object.prototype.hasOwnProperty.call(operations, "autoStartOperations");
    if (strategy === "keep_remote") {
      const result = { commands: [], taskOperations: [], durationOperations: [], selectedTaskOperations: [] };
      if (includesAutoStart) result.autoStartOperations = [];
      return result;
    }
    const storage = typeof module === "object" && module.exports ? require("./sync-storage.js") : globalThis.PomodoroughStorage;
    const workspaceCore = typeof module === "object" && module.exports ? require("./workspace-core.js") : globalThis.PomodoroughWorkspaceCore;
    const deviceId = operations.deviceId || operations.commands?.[0]?.deviceId || "legacy-web";
    const queues = {
      commands: operations.commands || [],
      taskOperations: operations.taskOperations || [],
      durationOperations: operations.durationOperations || [],
      autoStartOperations: operations.autoStartOperations || [],
      selectedTaskOperations: operations.selectedTaskOperations || []
    };
    const request = workspaceCore.batchRequest(queues, deviceId, bootstrapDependencies(operations), "commands", strategy, null);
    const plan = storage.callWorkspaceCore("sync.batchPlan.v1", request);
    if (plan.status !== "planned") {
      throw new Error(`Bootstrap ${plan.status} exceeds Core aggregate limits. Retained work needs recovery.`);
    }
    const selected = workspaceCore.selectedRecords(plan, queues);
    const result = {
      commands: selected.commands.map(timerRequestCommand),
      taskOperations: selected.taskOperations.map(taskRequestOperation),
      durationOperations: selected.durationOperations.map(durationRequestOperation),
      selectedTaskOperations: selected.selectedTaskOperations.map(selectedTaskRequestOperation)
    };
    if (includesAutoStart) {
      result.autoStartOperations = selected.autoStartOperations.map(autoStartRequestOperation);
    }
    return result;
  }

  function buildResolutionPayload(input) {
    const operations = resolutionOperations(input.strategy, input);
    const payload = {
      requestId: input.requestId,
      deviceId: input.deviceId,
      expectedRevision: input.expectedRevision,
      strategy: input.strategy,
      commands: operations.commands,
      taskOperations: operations.taskOperations,
      durationOperations: operations.durationOperations,
      selectedTaskOperations: operations.selectedTaskOperations
    };
    if (Object.prototype.hasOwnProperty.call(operations, "autoStartOperations")) {
      payload.autoStartOperations = operations.autoStartOperations;
    }
    return payload;
  }

  function queueIds(input) {
    return {
      commands: (input.commands || []).map((item) => item.id),
      taskOperations: (input.taskOperations || []).map((item) => item.id),
      durationOperations: (input.durationOperations || []).map((item) => item.id),
      autoStartOperations: (input.autoStartOperations || []).map((item) => item.id),
      selectedTaskOperations: (input.selectedTaskOperations || []).map((item) => item.id)
    };
  }

  function createPendingResolution(input) {
    const payload = buildResolutionPayload(input);
    const queued = queueIds(input);
    if (input.strategy !== "keep_remote") {
      queued.commands = payload.commands.map((item) => item.id);
    }
    return {
      userId: input.userId,
      payload,
      queueIds: queued
    };
  }

  function resolutionLimitViolation(payload, limit = RESOLUTION_OPERATION_LIMIT) {
    const fields = ["commands", "taskOperations", "durationOperations", "autoStartOperations", "selectedTaskOperations"];
    for (const field of fields) {
      const count = Array.isArray(payload?.[field]) ? payload[field].length : 0;
      if (count > limit) return { field, count, limit };
    }
    for (const field of fields) {
      const items = Array.isArray(payload?.[field]) ? payload[field] : [];
      for (let index = 0; index < items.length; index += 1) {
        if (!items[index] || typeof items[index].id !== "string") return null;
      }
    }
    const storage = typeof module === "object" && module.exports ? require("./sync-storage.js") : globalThis.PomodoroughStorage;
    const workspaceCore = typeof module === "object" && module.exports ? require("./workspace-core.js") : globalThis.PomodoroughWorkspaceCore;
    const request = workspaceCore.savedBatchRequest({
      commands: payload?.commands || [],
      taskOperations: payload?.taskOperations || [],
      durationOperations: payload?.durationOperations || [],
      autoStartOperations: payload?.autoStartOperations || [],
      selectedTaskOperations: payload?.selectedTaskOperations || []
    }, "merge");
    const plan = storage.callWorkspaceCore("sync.batchPlan.v1", request);
    if (plan.status === "oversized_saved") {
      return { field: "total", count: plan.total, limit: 8192 };
    }
    return null;
  }

  function durationRequestOperation(operation) {
    const occurredAt = Number(operation.hlcWallMs) === 0 && Number(operation.hlcCounter) === 0
      ? LEGACY_EPOCH
      : operation.occurredAt;
    return {
      id: operation.id,
      phase: operation.phase,
      durationMs: operation.durationMs,
      occurredAt,
      hlcWallMs: operation.hlcWallMs,
      hlcCounter: operation.hlcCounter
    };
  }

  function taskRequestOperation(operation) {
    const result = {
      id: operation.id,
      taskId: operation.taskId,
      type: operation.type,
      occurredAt: operation.occurredAt,
      hlcWallMs: operation.hlcWallMs,
      hlcCounter: operation.hlcCounter
    };
    // Upsert and rename carry a title: a rename's is the new title. A delete
    // has none on the wire.
    if (operation.type === "upsert" || operation.type === "rename") result.title = operation.title;
    return result;
  }

  function timerRequestCommand(command) {
    const result = {
      id: command.id,
      deviceSequence: command.deviceSequence,
      timerId: command.timerId,
      type: command.type,
      phase: command.phase,
      plannedDurationMs: command.plannedDurationMs,
      occurredAt: command.occurredAt,
      hlcWallMs: command.hlcWallMs,
      hlcCounter: command.hlcCounter,
      observedElapsedMs: command.observedElapsedMs
    };
    if (command.type === "retarget") {
      result.taskId = command.taskId === null ? null : command.taskId;
      return result;
    }
    if (command.type === "start" && command.phase === "focus" && command.openEnded === true) {
      result.openEnded = true;
    }
    if (command.taskId) result.taskId = command.taskId;
    return result;
  }

  function validRetargetTaskId(taskId) {
    return taskId === null || typeof taskId === "string" && taskId.length > 0;
  }

  function retargetRequestFields(taskId) {
    if (!validRetargetTaskId(taskId)) throw new Error("Retarget requires an explicit taskId or null.");
    return taskId === null ? { taskId: null } : { taskId };
  }

  function emptyNeverSent() {
    return {
      commands: [], taskOperations: [], durationOperations: [],
      autoStartOperations: [], selectedTaskOperations: []
    };
  }

  function neverSentForQueues(proof, local, sent) {
    const sentIds = {
      commands: new Set((sent?.commands || []).map((item) => item.id)),
      taskOperations: new Set((sent?.taskOperations || []).map((item) => item.id)),
      durationOperations: new Set((sent?.durationOperations || []).map((item) => item.id)),
      autoStartOperations: new Set((sent?.autoStartOperations || []).map((item) => item.id)),
      selectedTaskOperations: new Set((sent?.selectedTaskOperations || []).map((item) => item.id))
    };
    const pick = (queue, items) => {
      const localIds = new Set((items || []).map((item) => item.id));
      return [...(proof?.[queue] || [])].filter((id) => localIds.has(id) && !sentIds[queue].has(id));
    };
    return {
      commands: pick("commands", local?.commands),
      taskOperations: pick("taskOperations", local?.taskOperations),
      durationOperations: pick("durationOperations", local?.durationOperations),
      autoStartOperations: pick("autoStartOperations", local?.autoStartOperations),
      selectedTaskOperations: pick("selectedTaskOperations", local?.selectedTaskOperations)
    };
  }

  function sendableTimerCommands(commands, limit) {
    return buildSyncBatch({ commands }, limit).commands;
  }

  function autoStartRequestOperation(operation) {
    return {
      id: operation.id,
      enabled: operation.enabled,
      occurredAt: operation.occurredAt,
      hlcWallMs: operation.hlcWallMs,
      hlcCounter: operation.hlcCounter
    };
  }

  function selectedTaskRequestOperation(operation) {
    return {
      id: operation.id,
      taskId: operation.taskId ?? null,
      occurredAt: operation.occurredAt,
      hlcWallMs: operation.hlcWallMs,
      hlcCounter: operation.hlcCounter
    };
  }

  function compareStrings(left, right) {
    const leftValue = String(left || "");
    const rightValue = String(right || "");
    return leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0;
  }

  function clockComponent(value) {
    return Number.isSafeInteger(value) && value >= 0 ? value : -1;
  }

  function compareTimerCommands(left, right) {
    return clockComponent(left.hlcWallMs) - clockComponent(right.hlcWallMs)
      || clockComponent(left.hlcCounter) - clockComponent(right.hlcCounter)
      || compareStrings(left.deviceId, right.deviceId)
      || compareStrings(left.id, right.id);
  }

  function buildSyncBatch(input, limit = 256) {
    const storage = typeof module === "object" && module.exports ? require("./sync-storage.js") : globalThis.PomodoroughStorage;
    const mode = limit === Infinity ? "merge" : "sync";
    const limits = mode === "sync" ? { perDomain: limit, total: 512 } : { perDomain: 4096, total: 8192 };
    return storage.selectWorkspaceBatch(input, input.deviceId || input.commands?.[0]?.deviceId || "legacy-web",
      input.batchNextDomain || "commands", limits, mode).sent;
  }


  function exactAcknowledgements(payload, field, sentItems, idField) {
    const acknowledgements = payload[field];
    if (sentItems === undefined && acknowledgements == null) {
      return { acknowledgements: [], acknowledgedIds: new Set() };
    }
    if (!Array.isArray(acknowledgements)) {
      throw new Error(`Sync response omitted ${field}.`);
    }
    const expectedItems = sentItems || [];
    const expectedIds = new Set(expectedItems.map((item) => item.id));
    if (expectedIds.size !== expectedItems.length || acknowledgements.length !== expectedIds.size) {
      throw new Error(`Sync response returned an invalid ${field} set.`);
    }
    const acknowledgedIds = new Set();
    for (const acknowledgement of acknowledgements) {
      const id = acknowledgement?.[idField];
      if (typeof id !== "string" || !expectedIds.has(id) || acknowledgedIds.has(id)
        || !ACK_OUTCOMES.has(acknowledgement.outcome) || typeof acknowledgement.reason !== "string") {
        throw new Error(`Sync response returned an invalid ${field} set.`);
      }
      acknowledgedIds.add(id);
    }
    return { acknowledgements, acknowledgedIds };
  }

  function validateAcknowledgements(payload, sent) {
    return {
      commands: exactAcknowledgements(payload, "acknowledgements", sent.commands, "commandId"),
      tasks: exactAcknowledgements(payload, "taskAcknowledgements", sent.taskOperations, "operationId"),
      durations: exactAcknowledgements(payload, "durationAcknowledgements", sent.durationOperations, "operationId"),
      autoStart: exactAcknowledgements(payload, "autoStartAcknowledgements", sent.autoStartOperations, "operationId"),
      selectedTask: exactAcknowledgements(payload, "selectedTaskAcknowledgements", sent.selectedTaskOperations, "operationId")
    };
  }

  function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
  }

  function parseDateTime(value) {
    if (typeof value !== "string") return null;
    const match = value.match(/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?([Zz]|([+-])(\d{2}):(\d{2}))$/);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    const fraction = match[7] || "";
    const offsetHour = match[10] === undefined ? 0 : Number(match[10]);
    const offsetMinute = match[11] === undefined ? 0 : Number(match[11]);
    const leapYear = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const daysInMonth = [31, leapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    const valid = month >= 1 && month <= 12
      && day >= 1 && day <= daysInMonth[month - 1]
      && hour <= 23
      && minute <= 59
      && second <= 59
      && offsetHour <= 23
      && offsetMinute <= 59;
    if (!valid) return null;
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    date.setUTCHours(hour, minute, second, 0);
    const offsetDirection = match[9] === "+" ? 1 : match[9] === "-" ? -1 : 0;
    return {
      seconds: date.getTime() / 1000 - offsetDirection * (offsetHour * 60 + offsetMinute) * 60,
      fraction: fraction.replace(/0+$/, "")
    };
  }

  function validDateTime(value) {
    return parseDateTime(value) !== null;
  }

  function dateTimeMs(value) {
    const parsed = parseDateTime(value);
    if (!parsed) return null;
    const milliseconds = Number((parsed.fraction || "").padEnd(3, "0").slice(0, 3)) || 0;
    const result = parsed.seconds * 1000 + milliseconds;
    return Number.isSafeInteger(result) ? result : null;
  }

  function validClockSample(sample) {
    if (!isObject(sample)
      || !Number.isSafeInteger(sample.offsetMs)
      || !validInteger(sample.uncertaintyMs, 0, MAX_CLOCK_UNCERTAINTY_MS)
      || !validInteger(sample.sampledAtWallMs, 1)
      || !validInteger(sample.requestSequence, 1)
      || !validInteger(sample.receivedAtWallMs, 1)) {
      return false;
    }
    if (sample.receivedAtWallMs < sample.sampledAtWallMs) return false;
    const sampledServerTimeMs = sample.sampledAtWallMs + sample.offsetMs;
    return Number.isSafeInteger(sampledServerTimeMs) && sampledServerTimeMs > 0;
  }

  function validInteger(value, minimum, maximum = Number.MAX_SAFE_INTEGER) {
    return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
  }

  // An open-ended focus may run past its plan, up to four hours. Every other
  // session stops at its planned time.
  function validSessionElapsed(elapsedMs, session) {
    const openEnded = session.openEnded === true && session.phase === "focus";
    return validInteger(elapsedMs, 0, openEnded ? 14_400_000 : session.plannedDurationMs);
  }

  function validateCanonicalTimer(timer) {
    if (timer === null) return;
    if (!isObject(timer)
      || typeof timer.id !== "string" || !timer.id
      || !PHASES.has(timer.phase)
      || !TIMER_STATUSES.has(timer.status)
      || !validInteger(timer.plannedDurationMs, 60_000, 14_400_000)
      || !validSessionElapsed(timer.elapsedAtAnchorMs, timer)
      || !validDateTime(timer.anchorAt)
      || timer.startedByDeviceId !== undefined && (typeof timer.startedByDeviceId !== "string"
        || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(timer.startedByDeviceId))
      || timer.openEnded !== undefined && (timer.openEnded !== true || timer.phase !== "focus")
      || timer.startedAt !== undefined && !validDateTime(timer.startedAt)
      || timer.startEstimated !== undefined && typeof timer.startEstimated !== "boolean"
      || timer.taskId !== undefined && typeof timer.taskId !== "string") {
      throw new Error("Bootstrap response returned an invalid canonicalTimer.");
    }
    if (timer.lastIntent !== undefined && (!isObject(timer.lastIntent)
      || typeof timer.lastIntent.type !== "string"
      || typeof timer.lastIntent.commandId !== "string"
      || !validDateTime(timer.lastIntent.occurredAt))) {
      throw new Error("Bootstrap response returned an invalid canonicalTimer.");
    }
  }

  // A row stored before Core recorded elapsed time has no elapsedMs, and an
  // explicit null means the same. Core decides what such a row ran; the client
  // keeps it absent instead of writing a default.
  function validHistoryElapsed(item) {
    if (item.elapsedMs === undefined || item.elapsedMs === null) return true;
    return validSessionElapsed(item.elapsedMs, item);
  }

  function validateHistory(history) {
    if (!Array.isArray(history)) throw new Error("Bootstrap response omitted history.");
    const ids = new Set();
    const timerIds = new Set();
    for (const item of history) {
      if (!isObject(item)
        || typeof item.id !== "string" || !item.id
        || typeof item.timerId !== "string" || !item.timerId
        || ids.has(item.id)
        || timerIds.has(item.timerId)
        || !PHASES.has(item.phase)
        || !HISTORY_STATUSES.has(item.status)
        || !validInteger(item.plannedDurationMs, 60_000, 14_400_000)
        || item.status === "completed" && !validDateTime(item.completedAt)
        || item.status !== "completed" && !validDateTime(item.endedAt)
        || item.taskId !== undefined && typeof item.taskId !== "string"
        || item.commandId !== undefined && typeof item.commandId !== "string"
        || item.completedAt !== undefined && !validDateTime(item.completedAt)
        || item.endedAt !== undefined && !validDateTime(item.endedAt)
        || item.startedAt !== undefined && !validDateTime(item.startedAt)
        || item.startEstimated !== undefined && typeof item.startEstimated !== "boolean"
        || item.openEnded !== undefined && (item.openEnded !== true || item.phase !== "focus")
        || !validHistoryElapsed(item)) {
        throw new Error("Bootstrap response returned invalid history.");
      }
      ids.add(item.id);
      timerIds.add(item.timerId);
    }
  }

  function validateTasks(tasks) {
    if (!Array.isArray(tasks)) throw new Error("Bootstrap response omitted tasks.");
    for (const task of tasks) {
      if (!isObject(task) || typeof task.id !== "string" || !task.id || typeof task.title !== "string") {
        throw new Error("Bootstrap response returned invalid tasks.");
      }
    }
  }

  function validateDurations(durationsMs) {
    if (!isObject(durationsMs)) throw new Error("Bootstrap response omitted durationsMs.");
    for (const phase of PHASES) {
      if (!validInteger(durationsMs[phase], 60_000, 10_800_000) || durationsMs[phase] % 60_000 !== 0) {
        throw new Error("Bootstrap response returned invalid durationsMs.");
      }
    }
  }

  // Receiver rule for the canonical HLC head (R55-S09): both canonical fields or
  // neither; each a safe non-negative integer; never above the server pair. A
  // field missing beside its partner reads undefined and fails the integer check.
  // Clock merge and skew checks stay on serverHlcWallMs/serverHlcCounter.
  function validateCanonicalHead(payload) {
    if (!Object.prototype.hasOwnProperty.call(payload, "canonicalHlcWallMs")
      && !Object.prototype.hasOwnProperty.call(payload, "canonicalHlcCounter")) return;
    const wallMs = payload.canonicalHlcWallMs;
    const counter = payload.canonicalHlcCounter;
    if (!validInteger(wallMs, 0) || !validInteger(counter, 0)
      || wallMs > payload.serverHlcWallMs
      || wallMs === payload.serverHlcWallMs && counter > payload.serverHlcCounter) {
      throw new Error("Bootstrap response returned an invalid canonical HLC head.");
    }
  }

  // The head to install from a validated response: the canonical pair when the
  // server sends it, otherwise the server pair (older server).
  function responseCanonicalHead(payload) {
    if (Object.prototype.hasOwnProperty.call(payload, "canonicalHlcWallMs")) {
      return { wallMs: payload.canonicalHlcWallMs, counter: payload.canonicalHlcCounter };
    }
    return { wallMs: Number(payload.serverHlcWallMs), counter: Number(payload.serverHlcCounter) };
  }

  function validateCanonicalResponse(payload, sent) {
    if (!isObject(payload)) throw new Error("Bootstrap response was not an object.");
    const acknowledgements = validateAcknowledgements(payload, sent);
    if (!validInteger(payload.revision, 0)) throw new Error("Bootstrap response omitted revision.");
    if (!Object.prototype.hasOwnProperty.call(payload, "canonicalTimer")) {
      throw new Error("Bootstrap response omitted canonicalTimer.");
    }
    validateCanonicalTimer(payload.canonicalTimer);
    validateHistory(payload.history);
    validateTasks(payload.tasks);
    validateDurations(payload.durationsMs);
    if (typeof payload.autoStartBreaks !== "boolean") {
      throw new Error("Bootstrap response omitted autoStartBreaks.");
    }
    if (!Object.prototype.hasOwnProperty.call(payload, "selectedTaskId")
      || payload.selectedTaskId !== null && (typeof payload.selectedTaskId !== "string" || !payload.selectedTaskId)) {
      throw new Error("Bootstrap response returned an invalid selectedTaskId.");
    }
    if (!validDateTime(payload.serverTime)) throw new Error("Bootstrap response omitted serverTime.");
    if (!validInteger(payload.serverHlcWallMs, 1) || !validInteger(payload.serverHlcCounter, 0)) {
      throw new Error("Bootstrap response returned an invalid server HLC.");
    }
    const serverTimeMs = dateTimeMs(payload.serverTime);
    if (payload.serverHlcWallMs < serverTimeMs || payload.serverHlcWallMs > serverTimeMs + MAX_CLOCK_SKEW_MS) {
      throw new Error("Bootstrap response returned a server HLC inconsistent with serverTime.");
    }
    validateCanonicalHead(payload);
    return acknowledgements;
  }

  async function postJSONWithCsrfRetry(input) {
    const now = input.now || Date.now;
    const fetcher = input.fetcher;
    const send = async (csrfToken) => {
      input.assertCurrent?.();
      const requestSequence = await input.nextRequestSequence();
      input.assertCurrent?.();
      const requestAtMs = now();
      input.assertCurrent?.();
      const response = await fetcher(input.url, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          ...input.headers,
          "Content-Type": "application/json",
          "X-CSRF-Token": csrfToken
        },
        body: input.body
      });
      input.assertCurrent?.();
      const receivedAtMs = now();
      input.assertCurrent?.();
      input.onTiming?.({ requestAtMs, receivedAtMs, requestSequence });
      return response;
    };
    let response = await send(input.csrfToken);
    input.assertCurrent?.();
    if (response.status !== 403) return response;
    input.assertCurrent?.();
    const refreshedToken = await input.refreshCsrf();
    input.assertCurrent?.();
    if (typeof refreshedToken !== "string" || !refreshedToken) {
      throw new Error("CSRF refresh failed.");
    }
    response = await send(refreshedToken);
    input.assertCurrent?.();
    return response;
  }

  return Object.freeze({
    accountOwnerId,
    authenticatedOwnerId,
    validAccountIncarnation,
    accountHeaders,
    assertResponseAccount,
    autoStartRequestOperation,
    bootstrapDialogView,
    buildResolutionPayload,
    buildSyncBatch,
    canExposeOwnerState,
    canSubmitResolution,
    canUseCachedOwnerOffline,
    compareTimerCommands,
    confirmationFor,
    createPendingResolution,
    durationRequestOperation,

    isResolutionStrategy,
    pendingMatchesUser,
    pendingResolutionCanSubmit,
    postJSONWithCsrfRetry,
    requiresBootstrapResolution,
    RESOLUTION_OPERATION_LIMIT,
    resolutionLimitViolation,
    sendableTimerCommands,
    selectedTaskRequestOperation,
    taskRequestOperation,
    timerRequestCommand,
    validRetargetTaskId,
    retargetRequestFields,
    emptyNeverSent,
    neverSentForQueues,
    validClockSample,
    validDateTime,
    validateCanonicalResponse,
    validateAcknowledgements,
    responseCanonicalHead
  });
});
