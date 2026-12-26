(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughTypedStart = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const taskPlanning = typeof module === "object" && module.exports
    ? require("./task-planning.js") : globalThis.PomodoroughTaskPlanning;
  const accountOperation = typeof module === "object" && module.exports
    ? require("./account-operation.js") : globalThis.PomodoroughAccountOperation;

  function parseTasks(state) {
    const seen = new Set();
    const tasks = [];
    const edits = state.taskPlanning?.edits || {};
    for (const task of state.tasks || []) {
      if (!task?.id || seen.has(task.id)) continue;
      seen.add(task.id);
      tasks.push({ id: task.id, title: task.title, done: edits[task.id]?.done === true });
    }
    return tasks;
  }

  // DESIGN 8: Core start.parse.v1 owns the grammar. Return null before Core is
  // ready so the client never guesses what typed text means while Core loads.
  function parse(syncStorage, state, use, text) {
    if (!state?.ready || typeof syncStorage?.parseStart !== "function") return null;
    const tasks = parseTasks(state);
    const selectedTaskId = tasks.some((item) => item.id === state.selectedTaskId)
      ? state.selectedTaskId : null;
    const nextBreakPhase = use.nextBreakPhase();
    const timerStatus = state.readModel?.canonical?.status ?? state.timer?.status ?? "idle";
    return syncStorage.parseStart({
      text: String(text || ""), tasks, selectedTaskId, nextBreakPhase, timerStatus
    });
  }

  function noneReasonText(reason, use) {
    switch (reason) {
      case "missingTitle": return use.tr("typedStart.missingTitle", {}, "Type a task name");
      case "invalidTitle": return use.tr("notice.taskTooLong", {}, "Task name is too long.");
      case "timerActive": return use.tr("typedStart.timerActive", {}, "A timer is already running.");
      case "noActiveTimer": return use.tr("typedStart.noActiveTimer", {}, "No timer is running.");
      default: return "";
    }
  }

  function focusPreviewText(parsed, state, use) {
    const durationMs = parsed.plannedDurationMs ?? state.durationsMs.focus;
    const minutes = Math.round(durationMs / 60_000);
    const kind = parsed.openEnded ? use.tr("flow.label", {}, "Flow") : use.phaseLabel("focus");
    if (parsed.task) {
      return use.tr("typedStart.previewFocusTask", { kind, minutes, task: parsed.task.title },
        `${kind} ${minutes} min, ${parsed.task.title}`);
    }
    return use.tr("typedStart.previewFocus", { kind, minutes }, `${kind} ${minutes} min`);
  }

  function breakPreviewText(parsed, state, use) {
    const durationMs = parsed.plannedDurationMs ?? use.breakLengthMs(parsed.phase);
    const minutes = Math.round(durationMs / 60_000);
    const phase = use.phaseLabel(parsed.phase);
    return use.tr("typedStart.previewBreak", { phase, minutes }, `${phase}, ${minutes} min`);
  }

  function previewText(parsed, { state, use }) {
    if (!parsed) return "";
    switch (parsed.action) {
      case "startFocus": return focusPreviewText(parsed, state, use);
      case "startBreak": return breakPreviewText(parsed, state, use);
      case "plan":
        return parsed.position === "first"
          ? use.tr("typedStart.previewNext", { task: parsed.task.title }, `Next: ${parsed.task.title}`)
          : use.tr("typedStart.previewPlan", { task: parsed.task.title }, `Add to today: ${parsed.task.title}`);
      case "pause": return use.tr("timer.pause", {}, "Pause");
      case "resume": return use.tr("timer.resume", {}, "Resume");
      case "finish": return use.tr("action.finish", {}, "Finish");
      case "cancel": return use.tr("action.cancel", {}, "Cancel");
      case "skip": return use.tr("typedStart.previewSkip", {}, "Skip");
      default: return noneReasonText(parsed.reason, use);
    }
  }

  async function reopenIfDone(view, taskId, context) {
    if (!taskId || view.state.taskPlanning?.edits?.[taskId]?.done !== true) return;
    await taskPlanning.update(view, context, (board) => {
      taskPlanning.changeCompletion(board, taskId, false, view.host.crypto.randomUUID(), Date.now());
    });
    if (accountOperation.isCurrent(context)) view.use.scheduleSync(0, false, context);
  }

  async function ensurePlannedToday(view, taskId, context) {
    if (!taskId) return true;
    const today = todayKey();
    if (view.state.taskPlanning?.plans?.[taskId]?.day === today) return true;
    const action = { type: "plan", taskId, position: "last", anchorTaskId: null };
    if (typeof view.mutateDayPlan === "function") return Boolean(await view.mutateDayPlan(action));
    await taskPlanning.mutatePlan(view, context, action, today);
    return true;
  }

  async function executeStartFocus(view, parsed) {
    const context = view.use.captureAccountContext();
    let taskId = null;
    if (parsed.task) {
      await view.flushTaskDeletion?.();
      const attempt = view.taskTitleAttempt?.();
      if (parsed.task.isNew) {
        if (!await view.use.addTask(parsed.task.title)) return false;
        view.clearBlankTaskTitle?.(attempt);
        taskId = view.state.selectedTaskId || parsed.task.taskId;
      } else {
        await reopenIfDone(view, parsed.task.taskId, context);
        if (view.state.selectedTaskId !== parsed.task.taskId) {
          if (!await view.use.issueSelectedTaskOperation(parsed.task.taskId)) return false;
        }
        taskId = parsed.task.taskId;
      }
      if (!await ensurePlannedToday(view, taskId, context)) return false;
    }
    if (view.state.selectedPhase !== "focus") await view.use.issuePhaseSelection("focus");
    view.use.primeCompletionAlerts({ requestPermission: false });
    const options = {};
    if (parsed.plannedDurationMs != null) options.plannedDurationMs = parsed.plannedDurationMs;
    if (parsed.openEnded === true) options.openEnded = true;
    return view.use.issueCommand("start", options);
  }

  async function executeStartBreak(view, parsed) {
    if (view.state.selectedPhase !== parsed.phase) await view.use.issuePhaseSelection(parsed.phase);
    view.use.primeCompletionAlerts({ requestPermission: false });
    const options = parsed.plannedDurationMs != null ? { plannedDurationMs: parsed.plannedDurationMs } : {};
    return view.use.issueCommand("start", options);
  }

  function todayKey() {
    const now = new Date();
    return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  }

  async function executePlan(view, parsed) {
    if (!parsed.task) return false;
    await view.flushTaskDeletion?.();
    const attempt = view.taskTitleAttempt?.();
    const context = view.use.captureAccountContext();
    if (parsed.task.isNew) {
      if (!await view.use.issueTaskOperation("upsert", { title: parsed.task.title })) return false;
      view.clearBlankTaskTitle?.(attempt);
      view.clearTaskNotice?.();
    } else {
      await reopenIfDone(view, parsed.task.taskId, context);
    }
    const action = {
      type: "plan", taskId: parsed.task.taskId, position: parsed.position || "last", anchorTaskId: null
    };
    if (typeof view.mutateDayPlan === "function") await view.mutateDayPlan(action);
    else await taskPlanning.mutatePlan(view, context, action, todayKey());
    view.render?.();
    return true;
  }

  async function execute(view, parsed) {
    if (!parsed || parsed.action === "none" || view.use.controlsBlocked()) return false;
    switch (parsed.action) {
      case "startFocus": return executeStartFocus(view, parsed);
      case "startBreak": return executeStartBreak(view, parsed);
      case "plan": return executePlan(view, parsed);
      case "pause": return view.use.issueCommand("pause");
      case "resume": return view.use.issueCommand("resume");
      case "finish": return view.use.finishTimer(false);
      case "cancel": return view.use.cancelAndClearTimer();
      case "skip": return view.use.issueSkip();
      default: return false;
    }
  }

  const matchSignatures = new WeakMap();

  function renderMatches(document, list, matches, tasks, onPick) {
    if (!list) return;
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const items = (matches || []).map((id) => byId.get(id)).filter(Boolean);
    const hidden = items.length === 0;
    if (list.hidden !== hidden) list.hidden = hidden;
    const signature = items.map((task) => `${task.id}\0${task.title}`).join("\n");
    if (matchSignatures.get(list) === signature) return;
    matchSignatures.set(list, signature);
    list.replaceChildren(...items.map((task) => {
      const li = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "typed-start-match";
      button.dir = "auto";
      button.textContent = task.title;
      button.onclick = () => onPick(task);
      li.append(button);
      return li;
    }));
  }

  function setExpanded(elements, expanded, { focus = false } = {}) {
    const { form, input, toggle } = elements;
    if (form) form.hidden = !expanded;
    if (toggle) {
      toggle.hidden = expanded;
      toggle.setAttribute("aria-expanded", String(expanded));
    }
    if (focus) (expanded ? input : toggle)?.focus?.();
  }

  function wireTypedStartControls(elements, refresh, onSubmit) {
    const { form, input, toggle, close } = elements;
    const open = () => {
      setExpanded(elements, true, { focus: true });
      refresh();
    };
    const collapse = ({ clear = false, focus = false } = {}) => {
      if (clear) {
        input.value = "";
        refresh();
      }
      setExpanded(elements, false, { focus });
    };
    toggle?.addEventListener("click", open);
    close?.addEventListener("click", () => collapse({ clear: true, focus: true }));
    form.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || form.hidden) return;
      event.preventDefault();
      collapse({ clear: true, focus: true });
    });
    input.addEventListener("input", refresh);
    form.addEventListener("submit", (event) => onSubmit(event, collapse));
    return { open, collapse };
  }

  function install(view) {
    const { document, state, syncStorage, use } = view;
    const form = document?.getElementById?.("typedStartForm");
    const input = document?.getElementById?.("typedStartInput");
    if (!form || !input) return null;
    const elements = {
      form, input,
      preview: document.getElementById("typedStartPreview"),
      matches: document.getElementById("typedStartMatches"),
      toggle: document.getElementById("typedStartToggle"),
      close: document.getElementById("typedStartClose")
    };
    let lastParsed = null;
    const setPreview = (next) => {
      if (elements.preview && elements.preview.textContent !== next) elements.preview.textContent = next;
    };
    const refresh = () => {
      const text = input.value;
      const disabled = !state.ready || use.controlsBlocked();
      if (input.disabled !== disabled) input.disabled = disabled;
      if (elements.toggle && elements.toggle.disabled !== disabled) elements.toggle.disabled = disabled;
      lastParsed = text ? parse(syncStorage, state, use, text) : null;
      setPreview(previewText(lastParsed, { state, use }));
      renderMatches(document, elements.matches, lastParsed?.matches, state.tasks || [], (task) => {
        input.value = task.title;
        refresh();
        input.focus();
      });
    };
    const onSubmit = async (event, collapse) => {
      event.preventDefault();
      const fresh = parse(syncStorage, state, use, input.value);
      lastParsed = fresh;
      setPreview(previewText(fresh, { state, use }));
      if (!fresh || fresh.action === "none") return;
      if (await execute(view, fresh)) collapse({ clear: true, focus: false });
    };
    const { open, collapse } = wireTypedStartControls(elements, refresh, onSubmit);
    setExpanded(elements, false);
    return { refresh, open, collapse, parsed: () => lastParsed };
  }

  return Object.freeze({ parse, previewText, execute, install });
});
