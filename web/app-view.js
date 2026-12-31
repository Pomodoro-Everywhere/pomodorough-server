(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughAppView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const timerPreferences = typeof module === "object" && module.exports
    ? require("./timer-preferences.js") : globalThis.PomodoroughTimerPreferences;
  const historyView = typeof module === "object" && module.exports
    ? require("./history-view.js") : globalThis.PomodoroughHistoryView;
  const taskPlanning = typeof module === "object" && module.exports
    ? require("./task-planning.js") : globalThis.PomodoroughTaskPlanning;
  const accountOperation = typeof module === "object" && module.exports
    ? require("./account-operation.js") : globalThis.PomodoroughAccountOperation;
  const sessionModule = typeof module === "object" && module.exports
    ? require("./app-session.js") : globalThis.PomodoroughAppSession;
  const dialFace = typeof module === "object" && module.exports
    ? require("./dial-face.js") : globalThis.PomodoroughDialFace;
  const syncAttention = typeof module === "object" && module.exports
    ? require("./sync-attention.js") : globalThis.PomodoroughSyncAttention;
  const deviceRole = typeof module === "object" && module.exports
    ? require("./device-role.js") : globalThis.PomodoroughDeviceRole;
  const typedStart = typeof module === "object" && module.exports
    ? require("./typed-start.js") : globalThis.PomodoroughTypedStart;
  const todayView = typeof module === "object" && module.exports
    ? require("./today-view.js") : globalThis.PomodoroughTodayView;
  const mountainsView = typeof module === "object" && module.exports
    ? require("./mountains-view.js") : globalThis.PomodoroughMountainsView;

  const DIAL_CIRCUMFERENCE = dialFace.ringCircumference();
  const SKY_TRANSITION = dialFace.skyTransition();
  const PENDING_LOGOUT_KEY = "pomodoroughPendingLogout";

  function timingMs(name, fallback) {
    try {
      const runtime = typeof globalThis !== "undefined" ? globalThis.PomodoroughAppRuntime : null;
      const value = runtime?.TIMING_MS?.[name] ?? runtime?.timingMs?.(name, fallback);
      if (Number.isFinite(value)) return value;
    } catch { /* timing config never blocks view */ }
    return fallback;
  }

  function reportFrontendError(error, operation) {
    try {
      const reporter = typeof globalThis !== "undefined"
        ? globalThis.PomodoroughSentryClient?.reportFrontendError
        : null;
      if (typeof reporter === "function") reporter(error, operation);
    } catch { /* error monitoring must never break the app */ }
  }

  function bindActions(owner, names) {
    return Object.fromEntries(names.map((name) => {
      owner[name] = owner[name].bind(owner);
      return [name, owner[name]];
    }));
  }

  // Undo window for a deferred task delete. The window has no time limit: the
  // delete reaches core when the user dismisses the undo, deletes, adds, or
  // renames another task, leaves the Tasks screen, or the page hides or unloads.

  // Notice kinds let a later success clear only the failure it answers. They
  // reuse the operation tags the actions module reports failures with.
  const DURATION_NOTICE = "actions.duration.save-failed";
  // The range notice is the view's own: an entry inside the field range
  // answers it even when core has nothing to save.
  const DURATION_RANGE_NOTICE = "view.duration.range";
  const TASK_NOTICE = "actions.task.save-failed";
  // The two task-title refusals of Core's task.identity.v1, as the whole
  // message: another failure that only quotes one of them is not a refusal.
  const CORE_REFUSED_TASK_TITLE = /^invalid shared-core input: task title (is empty after normalization|exceeds \d+ UTF-8 bytes)$/;
  // The notice for a rename title that Core refused. It is the view's own,
  // not a failed save: nothing was sent, and the end of the edit answers it.
  const TASK_TITLE_NOTICE = "view.task.title";
  // The notice for every blank task name: a blank rename draft, which the
  // view refuses before Core is asked, and a blank name in the composer
  // (R55-W20). Only a task title that is saved answers it: a rename that
  // lands (answerBlankTaskTitle) or an added task.
  const TASK_BLANK_TITLE_NOTICE = "view.task.blank-title";
  // The sentence for each refusal, in the composer's words (addTask).
  const TASK_TITLE_REFUSAL_NOTICE = Object.freeze({
    empty: ["notice.taskPrintable", "Enter a printable task name."],
    tooLong: ["notice.taskTooLong", "Task name is too long."]
  });

  // Which of Core's two title refusals a failure of task.identity.v1 is, or
  // null for every other failure, a refusal that a newer Core adds included.
  function refusedTaskTitle(error) {
    const refused = CORE_REFUSED_TASK_TITLE.exec(String(error?.message || ""));
    if (!refused) return null;
    return refused[1] === "is empty after normalization" ? "empty" : "tooLong";
  }

  // The controls of a task row, by class. A render rebuilds the row, so a
  // control is known by its class and its row's task, not by its node.
  const TASK_CONTROLS = Object.freeze(["task-more", "task-start", "task-next", "task-complete", "task-pin", "task-move-up", "task-move-down", "task-estimate", "task-focus", "task-delete", "task-rename", "task-rename-input", "task-rename-save", "task-rename-cancel"]);

  // Whether two task controls (taskControlAt) are the same control of the
  // same task; null is no control.
  function sameTaskControl(first, second) {
    if (!first || !second) return false;
    return first.control === second.control && first.taskId === second.taskId;
  }

  function taskEntryTarget(document, elements) {
    const input = elements.typedStartInput || document?.getElementById?.("typedStartInput");
    if (input && !input.closest?.("[hidden], [inert]")) return input;
    const toggle = elements.typedStartToggle || document?.getElementById?.("typedStartToggle");
    if (toggle && !toggle.closest?.("[hidden], [inert]")) return toggle;
    return elements.taskInput || input || elements.timerToggle || null;
  }

  // Share of a timer element that must be inside the viewport before the
  // dock stops repeating it; below 1 so sub-pixel rounding does not flicker.
  const TIMER_DOCK_ON_SCREEN_RATIO = 0.99;
  // A dock taller than this share of the viewport would cover too much of the
  // page at the bottom edge, so it sits inline at the end of the Timer content.
  const TIMER_DOCK_MAX_VIEWPORT_SHARE = 1 / 3;

  // Sticky bars overlay the scrolling page, so the scroller reserves their
  // measured height: focus and anchor scrolling then stop clear of them.
  function reserveScrollEdge(document, edge, bar, inset = 0) {
    const root = document?.documentElement;
    if (!root?.style) return;
    const height = bar && !bar.hidden ? bar.getBoundingClientRect?.().height || 0 : 0;
    root.style[edge] = height > 0 ? `${height + inset}px` : "";
  }

  const updates = new WeakMap();

  function motionAllowed(element) {
    const page = element?.ownerDocument;
    return typeof element?.animate === "function" && !page?.hidden
      && !page?.defaultView?.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  }

  function animateUpdate(element, from = { opacity: 0.55 }) {
    if (!motionAllowed(element)) return;
    updates.get(element)?.cancel?.();
    updates.set(element, element.animate([from, {}], { duration: 200, easing: "ease-out" }));
  }

  function setTextOnChange(element, text, animate = true) {
    if (!element || element.textContent === text) return;
    element.textContent = text;
    if (animate && text) animateUpdate(element);
  }

  // Measure only when a visible list actually changes. Keep the live editor
  // in place and animate the other rows from their previous positions.
  function taskPositions(list, rows) {
    if (!motionAllowed(list) || !list.getClientRects().length) return null;
    const current = Array.from(list.children);
    if (current.length === rows.length && current.every((row, index) => rows[index] === row)) return null;
    return new Map(current.map((row) => [row.dataset.taskId, { row, top: row.getBoundingClientRect().top }]));
  }

  function animateTasks(previous, rows, kept) {
    if (!previous) return;
    const tops = rows.map((row) => row.getBoundingClientRect().top);
    rows.forEach((row, index) => {
      if (row === kept) return;
      const before = previous.get(row.dataset.taskId);
      const shift = before && before.top - tops[index];
      if (shift) animateUpdate(row, { translate: "0 " + shift + "px" });
      else if (before?.row !== row) animateUpdate(row);
    });
  }

  function replaceHistory(list, rows) {
    const changed = motionAllowed(list) && (list.children.length !== rows.length
      || rows.some((row, index) => !row.isEqualNode(list.children[index])));
    list.replaceChildren(...rows);
    if (changed) animateUpdate(list);
  }

  const ENDED_TIMER_STATUSES = new Set(["completed", "cancelled", "superseded"]);

  // A completed run whose recorded time is below its plan was finished early.
  function historyFinishedEarly(item) {
    return item.status === "completed" && Number.isFinite(item.elapsedMs)
      && item.elapsedMs < item.plannedDurationMs;
  }

  function dialTickCountForTimer(timer) {
    return Math.max(1, Math.ceil((timer?.plannedDurationMs || 0) / 60_000));
  }

  function renderDialTickMarks(document, elements, count = 60) {
    if (!elements?.dialTicks) return;
    const total = Math.max(1, Math.min(240, Math.round(count) || 0));
    const existingCount = elements.dialTicks.childElementCount ?? elements.dialTicks.children?.length ?? 0;
    if (elements.dialTicks._pomodoroughTickCount === total && existingCount === total) {
      if (elements.dialProgress?.style && elements.dialProgress.style.strokeDasharray !== String(DIAL_CIRCUMFERENCE)) {
        elements.dialProgress.style.strokeDasharray = String(DIAL_CIRCUMFERENCE);
      }
      return;
    }
    elements.dialTicks.replaceChildren();
    const namespace = "http://www.w3.org/2000/svg";
    const fragment = document.createDocumentFragment();
    for (const { major, land, ...ends } of dialFace.tickLines(total)) {
      const line = document.createElementNS(namespace, "line");
      for (const [name, value] of Object.entries(ends)) line.setAttribute(name, String(value));
      if (major) line.classList.add("major");
      if (land) line.classList.add("land");
      fragment.append(line);
    }
    elements.dialTicks.append(fragment);
    elements.dialTicks._pomodoroughTickCount = total;
    if (elements.dialProgress?.style) {
      elements.dialProgress.style.strokeDasharray = String(DIAL_CIRCUMFERENCE);
      if (!elements.dialProgress.style.strokeDashoffset) {
        elements.dialProgress.style.strokeDashoffset = String(DIAL_CIRCUMFERENCE);
      }
    }
  }

  const manifest = Object.freeze({
    name: "view",
    externals: ["host", "syncCore", "syncStorage", "elements"],
    requires: [
      "controlsBlocked", "tr", "phaseLabel", "phaseShortLabel", "timerStatusLabel",
      "phaseConfig", "emptyTimer", "selectedDurationMs", "elapsedFor", "positiveNumber",
      "clampNumber", "completedFocusCountForDay", "longBreakProgress", "nextBreakPhase", "breakLengthMs", "historyDateMs",
      "activeCompletionAlertTimerId", "updateTimerCompletion", "startCompletionAlert",
      "issueDurationOperation", "issueAutoStartOperation", "issueSelectedTaskOperation", "issueTaskOperation",
      "persistSettings", "addTask", "deleteTask", "renameTask", "primeCompletionAlerts", "issueCommand",
      "finishTimer", "cancelAndClearTimer", "stopCompletionAlert", "logout", "deleteAccount",
      "closeRevisionStreamForIdentityChange", "clearLocalData", "redirectToLogin",
      "chooseBootstrapStrategy", "retryBootstrapResolution", "handleOnline", "handleOffline",
      "database", "tabId", "needsBootstrapResolution", "scheduleSync", "getWorkspaceReadModel", "issuePhaseSelection", "issueSkip",
      "quarantineAccountMismatch", "retryPendingLogout", "captureAccountContext", "captureDatabaseContext",
      "armSavedClaimRecovery", "cancelSavedClaimRecovery", "discardSavedClaimRecovery",
      "markPendingTaskDeletion", "clearPendingTaskDeletion", "enableBrowserPush", "receivePushMessage",
      "replayPendingTaskDeletions", "workspaceOwnerId", "sharedTaskIdentity"
    ],
    provides: [
      "render", "renderScreens", "activateScreen", "applyInitialRoute", "handleScreenKeydown", "setupScreenNavigation",
      "renderDurations", "renderVersion", "renderTaskSelector", "displayTimer", "timerDisplayView",
      "renderTimerClock", "renderTimerInstruction", "renderTimerControls", "renderCompletionLimit", "renderDialTicks", "renderTimer", "resumeWakeLock",
      "watchTimerDock", "renderTimerDock",
      "arrivalHistoryItems", "historyTaskContext", "historyStatusLabel", "renderHistory",
      "renderTasks", "planDroppedToToday", "unplanDroppedToLater",
      "flushTaskDeletion", "afterTaskDeletion", "undoTaskDeletion", "dismissTaskDeletion", "formatTaskDuration", "formatHistoryDate", "renderProfile", "hideUnreachableAvatar",
      "showBlankTaskTitleNotice", "taskTitleAttempt", "answerBlankTaskTitle",
      "renderSyncStatus", "runSyncAttention", "openSettings", "renderConflict", "renderBootstrapDialog", "renderDeviceMark", "showNotice", "dismissNotice",
      "clearNotice", "retryNotice", "renderNotice",
      "createDialTicks", "dialTickCountFor", "commitDurationInput", "stepDuration", "setupPreferenceEvents", "setupTaskEvents",
      "setupTimerEvents", "setupAccountEvents", "resetBootstrapChoice", "focusBootstrapDialog", "refocusBootstrapAfterCancel",
      "setupBootstrapEvents", "setupConnectivityEvents", "setupInstallEvents", "setupSettingsEvents", "setupEvents"
    ],
    emits: [],
    listens: []
  });

  // A field without a min or max attribute is not bounded on that side.
  function fieldBound(attribute, unbounded) {
    const bound = attribute === undefined || attribute === null || attribute === "" ? Number.NaN : Number(attribute);
    return Number.isFinite(bound) ? bound : unbounded;
  }

  class ViewPart {
    constructor(state, external, use) {
      Object.assign(this, { state, use, document: external.host.document }, external);
    }

    actions(names) {
      return bindActions(this, names);
    }
  }

  function activeFocus(timer) {
    return timer?.phase === "focus" && ["running", "paused"].includes(timer.status);
  }

  // The question belongs to the displayed timer and workspace, even if
  // another tab changes the selection while the dialog is open.
  function assignFocus(view, title, apply) {
    const { state, use, document } = view;
    const dialog = document?.getElementById?.("assignmentDialog");
    if (!dialog || !activeFocus(state.timer)) return apply();
    if (dialog.open) return null;
    const context = use.captureAccountContext();
    const { id, taskId } = state.timer;
    const previous = state.tasks.find((item) => item.id === taskId)?.title || use.tr("pattern.noTask", {}, "No task");
    const elapsed = Math.floor(Math.max(0, use.elapsedFor()) / 1000);
    const time = Math.floor(elapsed / 60) + ":" + String(elapsed % 60).padStart(2, "0");
    const detail = document.getElementById("assignmentDetail");
    if (detail) detail.textContent = use.tr("tasks.move", { previous, time, title },
      `Switching moves this entire session (${time} so far) from “${previous}” to “${title}”. Use next keeps this session unchanged.`);
    const current = () => accountOperation.isCurrent(context) && !use.controlsBlocked()
      && activeFocus(state.timer) && state.timer.id === id && state.timer.taskId === taskId;
    return new Promise((resolve, reject) => {
      dialog.returnValue = "";
      dialog.onclose = () => {
        dialog.onclose = null;
        if (!current() || !["next", "current"].includes(dialog.returnValue)) return resolve(null);
        try { resolve(apply({ next: dialog.returnValue === "next", current })); }
        catch (error) { reject(error); }
      };
      dialog.showModal();
    });
  }

  function selectTask(view, id) {
    const title = view.state.tasks.find((item) => item.id === id)?.title || view.use.tr("pattern.noTask", {}, "No task");
    return assignFocus(view, title, (choice) => choice
      ? view.use.issueSelectedTaskOperation(id, undefined, choice) : view.use.issueSelectedTaskOperation(id));
  }

  function addSelectedTask(view, title) {
    if (!title.trim()) return view.use.addTask(title);
    return assignFocus(view, title, (choice) => choice ? view.use.addTask(title, choice) : view.use.addTask(title));
  }

  class PreferenceView extends ViewPart {
    // `notice` presents duration feedback; `screenObservers` run after the
    // visible screen changes so other parts can settle screen-bound state.
    constructor(state, external, use, { notice = null, screenObservers = [] } = {}) {
      super(state, external, use);
      this.notice = notice;
      this.screenObservers = screenObservers;
      this.durations = this.elements.durationForm?.querySelector?.(".durations");
      this.durationPreview = this.durations?.querySelector(".duration-preview");
    }

    actions() {
      return super.actions([
        "renderScreens", "activateScreen", "applyInitialRoute", "handleScreenKeydown", "renderDurations",
        "renderVersion", "renderTaskSelector", "renderDeviceMark", "createDialTicks",
        "dialTickCountFor", "commitDurationInput", "stepDuration"
      ]);
    }

    renderDeviceMark() {
      const { state, elements } = this;
      if (elements.deviceMark) elements.deviceMark.textContent = state.deviceId.slice(-4).toUpperCase();
    }

    renderScreens() {
      const { state, elements, use } = this;
      const screen = todayView.normalizeScreen(state.activeScreen);
      state.activeScreen = screen;
      const onToday = screen === "today";
      const onMountains = screen === "mountains";
      const onSettings = screen === "settings";
      if (elements.todayScreen) elements.todayScreen.hidden = !onToday;
      if (elements.mountainsScreen) elements.mountainsScreen.hidden = !onMountains;
      if (elements.settingsScreen) elements.settingsScreen.hidden = !onSettings;
      if (elements.todayBar) elements.todayBar.hidden = onSettings;
      if (elements.todayDate) elements.todayDate.hidden = !onToday;
      if (elements.subScreenBar) elements.subScreenBar.hidden = !onSettings;
      if (elements.settingsButton) elements.settingsButton.hidden = onSettings;
      for (const button of elements.screenButtons || []) {
        const selected = button.dataset?.screenButton === screen;
        button.setAttribute("aria-selected", String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
      if (elements.todayDate) setTextOnChange(elements.todayDate, todayView.formatTodayDate(), false);
      if (elements.subScreenTitle && onSettings) {
        const title = typeof use.tr === "function" ? use.tr("settings.title", {}, "Settings") : "Settings";
        setTextOnChange(elements.subScreenTitle, title, false);
      }
    }

    activateScreen(target, focus = false) {
      const { state, elements } = this;
      const raw = typeof target === "string" ? target : target?.dataset?.screenButton;
      state.activeScreen = todayView.normalizeScreen(raw);
      this.renderScreens();
      for (const observer of this.screenObservers) observer(state.activeScreen);
      if (focus) {
        if (state.activeScreen === "today") {
          const tab = typeof target !== "string" && target?.dataset?.screenButton === "today" ? target : null;
          (tab || elements.timerToggle)?.focus?.();
        } else if (state.activeScreen === "mountains") {
          (elements.mountainsTab || elements.backToToday)?.focus?.();
        } else {
          elements.backToToday?.focus?.();
        }
      }
      this.host.scrollTo?.({ top: 0, behavior: "instant" });
    }

    applyInitialRoute() {
      const route = todayView.resolveRoute(this.host.location);
      this.activateScreen(route.screen, false);
      if (route.focus === "tasks") taskEntryTarget(this.document, this.elements)?.focus?.();
      else if (route.focus === "timer") this.document?.getElementById?.("timer-workbench")?.focus?.();
    }

    handleScreenKeydown(event) {
      const buttons = this.elements.screenButtons || [];
      if (buttons.length < 2) return;
      const current = buttons.indexOf(event.currentTarget);
      if (current < 0) return;
      const rtl = this.document?.documentElement?.dir === "rtl";
      const step = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 }[event.key];
      let next = -1;
      if (step !== undefined) next = (current + step + buttons.length) % buttons.length;
      else if (event.key === "Home") next = 0;
      else if (event.key === "End") next = buttons.length - 1;
      if (next < 0) return;
      event.preventDefault();
      this.activateScreen(buttons[next], true);
    }

    renderDurations() {
      const { state, use, elements, document } = this;
      const status = state.ready ? use.getWorkspaceReadModel().canonical.status : state.timer.status;
      const active = ["running", "paused"].includes(status);
      const blocked = use.controlsBlocked();
      this.personalization?.refresh(blocked || active);
      this.renderDurationPanel(status);
      for (const button of elements.phaseButtons) {
        const selected = button.dataset.phase === state.selectedPhase;
        button.setAttribute("aria-pressed", String(selected));
        button.disabled = blocked || active;
      }
      for (const input of elements.durationInputs) {
        const minutes = String(state.durationsMs[input.name] / 60_000);
        if (document.activeElement !== input && input.value !== minutes) {
          input.value = minutes;
          animateUpdate(input);
        }
        input.disabled = blocked || active;
      }
      for (const button of elements.stepButtons) this.renderStepButton(button, blocked || active);
      elements.autoStartBreaks.checked = state.autoStartBreaks;
      elements.autoStartBreaks.disabled = blocked;
      this.renderVersion();
    }

    renderDurationPanel() {
      if (!this.durations) return;
      const minutes = this.elements.durationInputs.map((input) => this.state.durationsMs[input.name] / 60_000);
      setTextOnChange(this.durationPreview, minutes.join(" · "));
    }

    appVersion() {
      const meta = this.document.querySelector?.('meta[name="pomodorough-version"]');
      return meta?.content?.trim() || "unknown";
    }

    renderVersion() {
      const { use, elements } = this;
      if (!elements.appVersion) return;
      const version = this.appVersion();
      elements.appVersion.textContent = use.tr(
        "pattern.version", { version }, `Version ${version}`
      );
    }

    renderTaskSelector() {
      const { state, use, elements, document } = this;
      const selectedTaskId = state.selectedTaskId || "";
      const selectedTaskAvailable = state.tasks.some((task) => task.id === selectedTaskId);
      const options = [];
      const noTask = document.createElement("option");
      noTask.value = "";
      noTask.textContent = use.tr("pattern.noTask", {}, "No task");
      options.push(noTask);
      if (selectedTaskId && !selectedTaskAvailable) {
        const unavailable = document.createElement("option");
        unavailable.value = selectedTaskId;
        unavailable.textContent = use.tr("pattern.taskUnavailable", {}, "Selected task unavailable");
        unavailable.disabled = true;
        options.push(unavailable);
      }
      for (const task of state.tasks) {
        const option = document.createElement("option");
        option.value = task.id;
        option.textContent = task.title;
        options.push(option);
      }
      const create = document.createElement("option");
      create.value = "create-task";
      create.textContent = use.tr("tasks.new", {}, "New task");
      options.push(create);
      const previous = elements.taskSelector.value;
      elements.taskSelector.replaceChildren(...options);
      elements.taskSelector.value = selectedTaskId;
      if (elements.taskSelector.value !== previous) animateUpdate(elements.taskSelector);
      elements.taskSelector.disabled = use.controlsBlocked();
    }

    dialTickCountFor(timer) {
      return dialTickCountForTimer(timer);
    }

    createDialTicks(count = 60) {
      renderDialTickMarks(this.document, this.elements, count);
    }

    // A step button at its field's bound is disabled. When it held the focus,
    // the focus moves to its field so the keyboard user keeps a place.
    renderStepButton(button, unavailable) {
      const target = this.durationStepTarget(button);
      const disabled = unavailable || !target || target.next === target.base;
      if (disabled && this.document.activeElement === button) target?.input.focus();
      button.disabled = disabled;
    }

    // The stepper keeps to the field's own min and max, which are the minute
    // bounds core accepts, so a step never sends an out-of-range value. A
    // field without a whole number steps from the saved duration.
    durationStepTarget(button) {
      const input = this.document.getElementById(button.dataset.for);
      if (!input) return null;
      const step = Number(button.dataset.step);
      const typed = String(input.value).trim() === "" ? Number.NaN : Number(input.value);
      const base = Number.isInteger(typed) ? typed : this.state.durationsMs[input.name] / 60_000;
      const stepped = base + (Number.isFinite(step) ? step : 0);
      const next = Math.min(fieldBound(input.max, Infinity), Math.max(fieldBound(input.min, -Infinity), stepped));
      return { input, base, next };
    }

    stepDuration(button) {
      const target = this.durationStepTarget(button);
      if (!target || target.next === target.base) return;
      target.input.value = String(target.next);
      animateUpdate(target.input);
      this.commitDurationInput(target.input);
    }

    // Core decides whether a duration is saved and always receives the entry.
    // The field's own constraints (min, max, whole minutes) are read before
    // the attempt only to word the feedback for an entry core did not save.
    commitDurationInput(input) {
      const { use } = this;
      const context = use.captureAccountContext();
      const outsideFieldRange = this.durationEntryOutsideFieldRange(input);
      use.issueDurationOperation(input.name, Number(input.value) * 60_000).then((saved) => {
        if (!saved && accountOperation.isCurrent(context)) this.renderDurations();
        if (!accountOperation.isCurrent(context)) return;
        if (!saved && outsideFieldRange) this.rejectDurationEntry(input);
        else this.settleDurationEntry(input, saved);
      });
    }

    durationEntryOutsideFieldRange(input) {
      return String(input.value).trim() === "" || input.validity?.valid === false;
    }

    // A focused field keeps the rejected entry and is marked invalid; a field
    // without focus already shows the saved duration again.
    rejectDurationEntry(input) {
      const { use } = this;
      const values = { phase: use.phaseLabel(input.name), min: input.min, max: input.max };
      if (this.durationEntryOutsideFieldRange(input)) input.setAttribute?.("aria-invalid", "true");
      else input.removeAttribute?.("aria-invalid");
      this.notice?.showNotice(use.tr(
        "notice.durationRange", values,
        `${values.phase} length was not changed: enter a whole number of minutes from ${values.min} to ${values.max}.`
      ), { kind: DURATION_RANGE_NOTICE });
      // The notice moves the page down, which can put the field under the
      // timer dock. The sticky bars reserve their heights, so the nearest
      // scroll stops the focused field clear of them.
      if (this.document.activeElement === input) input.scrollIntoView?.({ block: "nearest" });
    }

    // An entry inside the field range is not marked invalid and answers the
    // range notice, whether core saved it or it already was the saved
    // duration. Only a saved entry answers a failed save; a save that fails
    // again keeps the notice the actions module showed.
    settleDurationEntry(input, saved) {
      input.removeAttribute?.("aria-invalid");
      this.notice?.clearNotice(DURATION_RANGE_NOTICE);
      if (saved) this.notice?.clearNotice(DURATION_NOTICE);
    }
  }

  // The SVG origin is the dial center. Counter-rotation keeps the crescent
  // upright while its center and glow follow the same circular arc. A
  // direction of 1 sets the light; -1 raises it.
  function orbitLight({ symbol, x, y }, direction) {
    const { keyframes, options } = dialFace.orbitKeyframes({ x, y }, direction);
    symbol.animate?.(keyframes, options);
  }

  // The fourth dot adds a wide, delayed fan below the countdown. All rays
  // start at the center of the earned dot and bend down under gravity.
  function focusFirework(dot) {
    const document = dot.ownerDocument;
    const svg = (name) => document.createElementNS("http://www.w3.org/2000/svg", name);
    const burst = svg("svg");
    burst.setAttribute("class", "firework");
    burst.setAttribute("viewBox", "-50 -50 100 100");
    burst.setAttribute("aria-hidden", "true");
    const finale = !dot.nextElementSibling;
    if (finale) burst.classList.add("finale");
    for (const rays of finale ? [16, 24] : [16]) {
      const wide = rays === 24;
      for (let i = 0; i < rays; i++) {
        const angle = (i + .5) * 2 * Math.PI / rays;
        const distance = (i % 2 ? 32 : 46) * (wide ? 2.7 : 1);
        const x = distance * Math.cos(angle);
        const height = Math.sin(angle);
        const y = distance * height * (wide ? .31 : (height < 0 ? .56 : 1));
        const spark = svg("path");
        if (wide) spark.classList.add("fan");
        spark.setAttribute("d", `M0 0 Q${x * .64} ${y * .64 - 6} ${x} ${y + (wide ? 18 : 7)}`);
        spark.setAttribute("pathLength", "100");
        burst.append(spark);
      }
    }
    const clear = (event) => { if (event.target === burst) burst.remove(); };
    burst.addEventListener("animationend", clear);
    burst.addEventListener("animationcancel", clear);
    dot.append(burst);
    return burst;
  }

  class TimerView extends ViewPart {
    constructor(state, external, use) {
      super(state, external, use);
      const dial = this.elements.dial;
      dialFace.drawFace(dial?.querySelector?.(".dial-face"));
      dialFace.applyMotion(dial);
      // The page shares the dial's transition time when a break turns it to night.
      dialFace.applyMotion(this.document?.documentElement);
      this.watchDialLabels(dial);
      this.sun = dial?.querySelector?.(".sun");
      this.moon = dial?.querySelector?.(".moon");
      this.daylight = dial?.querySelector?.(".daylight");
      this.stars = dial?.querySelector?.(".stars");
      this.reducedMotion = this.host.matchMedia?.("(prefers-reduced-motion: reduce)");
      this.reducedMotion?.addEventListener?.("change", () => {
        for (const animation of this.skyOrbits()) animation.cancel();
        for (const ticks of dial?.querySelectorAll?.(".dial-ticks") || []) {
          for (const animation of ticks.getAnimations?.() || []) animation.cancel();
          if (ticks !== this.elements.dialTicks) ticks.remove();
        }
        this.firework?.remove();
        if (this.sky) this.renderSky(this.sky, this.sky.phase);
      });
      this.originalDocumentTitle = String(this.document?.title ?? "");
      this.wakeLockSentinel = null;
      this.wakeLockRequest = null;
      this.wakeLockDenied = false;
      this.wakeLockWarned = false;
      this.timerDockObserver = null;
      this.timerDockOnScreen = new Map();
      this.timerDockRoomWatched = false;
      this.bottomTabsHeight = 0;
      this.timerDockWaiting = false;
      this.timerDockReserves = null;
      this.timerDockInline = false;
      this.timerDockActive = false;
      this.timerDockEdgeHeight = null;
      this.timerDockMeasureDue = true;
      this.popOut = this.document?.getElementById?.("popOut");
      this.popOut?.addEventListener("click", () => this.openFloatingTimer());
    }

    actions() {
      return super.actions([
        "displayTimer", "timerDisplayView", "renderTimerClock", "renderTimerInstruction",
        "renderTimerControls", "renderCompletionLimit", "renderDialTicks", "renderTimer", "resumeWakeLock",
        "watchTimerDock", "renderTimerDock"
      ]);
    }

    // The dock repeats the countdown and the primary control at the bottom of
    // the viewport while either original is not fully on screen. Observing
    // again reports fresh geometry after the Timer screen returns; until that
    // report the dock stays hidden.
    watchTimerDock() {
      const { host, elements } = this;
      if (!elements.timerDock) return;
      const originals = [elements.timerToggle, elements.timerDisplay];
      this.timerDockOnScreen.clear();
      this.timerDockMeasureDue = true;
      this.watchTimerDockRoom();
      this.measureBottomTabs();
      if (typeof host.IntersectionObserver !== "function") {
        // No geometry reports: keep the dock up on the Timer screen.
        for (const original of originals) this.timerDockOnScreen.set(original, false);
        this.renderTimerDock();
        return;
      }
      this.timerDockObserver ??= new host.IntersectionObserver(
        (entries) => this.recordTimerDockGeometry(entries), {
          threshold: TIMER_DOCK_ON_SCREEN_RATIO,
          rootMargin: `0px 0px -${this.bottomTabsHeight}px 0px`
        }
      );
      for (const original of originals) {
        this.timerDockObserver.unobserve(original);
        this.timerDockObserver.observe(original);
      }
      this.renderTimerDock();
    }

    // Fixed bottom bars no longer exist on the Today screen; keep the CSS
    // custom property at 0px so dock observations cover the full viewport.
    measureBottomTabs() {
      if (this.bottomTabsHeight === 0) return false;
      this.bottomTabsHeight = 0;
      this.document.documentElement.style.setProperty("--bottom-tabs", "0px");
      this.timerDockObserver?.disconnect();
      this.timerDockObserver = null;
      return true;
    }

    // Scrolling and resizing move the Timer panel against the bottom edge.
    // A new text size changes the dock's size without a resize; the observer
    // reports it before the next paint. Its report only asks for a new
    // measurement at the bottom edge, so a size that the place itself
    // changes cannot move the dock back.
    watchTimerDockRoom() {
      if (this.timerDockRoomWatched) return;
      this.timerDockRoomWatched = true;
      const resize = () => {
        this.timerDockMeasureDue = true;
        if (this.measureBottomTabs()) this.watchTimerDock();
        else this.renderTimerDock();
      };
      if (typeof this.host.ResizeObserver === "function") {
        const observer = new this.host.ResizeObserver(resize);
        observer.observe(this.elements.timerDock);
      }
      this.host.addEventListener?.("scroll", () => this.renderTimerDock(), { passive: true });
      this.host.addEventListener?.("resize", resize, { passive: true });
    }

    recordTimerDockGeometry(entries) {
      for (const entry of entries) {
        this.timerDockOnScreen.set(entry.target, entry.intersectionRatio >= TIMER_DOCK_ON_SCREEN_RATIO);
      }
      this.renderTimerDock();
    }

    timerDockPanel() {
      const screen = todayView.normalizeScreen(this.state.activeScreen);
      if (screen === "mountains") return this.elements.mountainsScreen;
      if (screen === "settings") return this.elements.settingsScreen;
      return this.elements.todayScreen;
    }

    // Until the current panel reaches the dock's
    // place at the bottom edge, that strip holds the screen tabs or the
    // masthead, and the dock waits instead of lying over them.
    timerDockWaits(dock) {
      const panelTop = this.timerDockPanel().getBoundingClientRect?.().top;
      const dockHeight = dock.getBoundingClientRect?.().height;
      const viewportHeight = this.document.documentElement?.clientHeight;
      if (![panelTop, dockHeight, viewportHeight].every(Number.isFinite)) return false;
      return panelTop > viewportHeight - dockHeight - this.bottomTabsHeight;
    }

    // The dock's height at the bottom edge decides its place. The inline
    // height is never used: the choice changes it, so reading it could flip
    // the place on every render (as in IOS18-01). The viewport height does
    // not depend on the place either. Away from the Timer content the dock is
    // measured on every render; inline it is measured again only when a
    // resize, a new label or its own new size can change its height.
    timerDockOversized(dock) {
      const viewportHeight = this.document.documentElement?.clientHeight;
      if (!this.timerDockInline || this.timerDockMeasureDue || this.timerDockEdgeHeight === null) {
        const shown = !this.timerDockInline && !dock.hidden;
        this.timerDockEdgeHeight = shown ? dock.getBoundingClientRect?.().height : this.measureTimerDockAtEdge(dock);
        this.timerDockMeasureDue = false;
      }
      const height = this.timerDockEdgeHeight;
      if (![height, viewportHeight].every(Number.isFinite) || viewportHeight <= 0) return false;
      return height > viewportHeight * TIMER_DOCK_MAX_VIEWPORT_SHARE;
    }

    // Shows the dock at the bottom edge only long enough to read its height.
    // Everything happens inside one task, so nothing is painted in between.
    measureTimerDockAtEdge(dock) {
      const { inline, hidden } = { inline: this.timerDockInline, hidden: dock.hidden };
      if (inline) this.placeTimerDock(dock, false);
      dock.hidden = false;
      const height = dock.getBoundingClientRect?.().height;
      dock.hidden = hidden;
      if (inline) this.placeTimerDock(dock, true);
      return height;
    }

    // Inline, the dock is the last part of the current panel; otherwise it is
    // the last element of the page, where it sticks to the bottom edge.
    // Moving an element drops its focus, so a focused control takes it back.
    placeTimerDock(dock, inline) {
      const { document } = this;
      const home = inline ? this.timerDockPanel() : document.body;
      const focused = dock.contains?.(document.activeElement) ? document.activeElement : null;
      this.timerDockInline = inline;
      dock.classList?.toggle("timer-dock-inline", inline);
      if (home && home.lastElementChild !== dock) home.append?.(dock);
      if (focused && document.activeElement !== focused) focused.focus?.({ preventScroll: true });
    }

    renderTimerDock() {
      const { state, elements, document } = this;
      const dock = elements.timerDock;
      if (!dock) return;
      const onTimer = todayView.normalizeScreen(state.activeScreen) === "today";
      if (elements.timerDockReturn.hidden !== onTimer) {
        elements.timerDockReturn.hidden = onTimer;
        elements.timerDockDisplay.hidden = !onTimer;
        this.timerDockMeasureDue = true;
      }
      const asking = Boolean(this.breaks?.breakEnded());
      const inline = !asking && (onTimer || this.timerDockActive) && this.timerDockOversized(dock);
      if (this.timerDockInline !== inline || (inline && dock.parentElement !== this.timerDockPanel())) {
        this.placeTimerDock(dock, inline);
      }
      const originalOffScreen = [...this.timerDockOnScreen.values()].includes(false);
      // An inline dock is part of the page flow. Showing it only while an
      // original is off screen would move the page and flip that report.
      const hidden = asking || (onTimer ? !inline && !originalOffScreen : !this.timerDockActive);
      const focused = dock.contains?.(document.activeElement);
      if (dock.hidden !== hidden) dock.hidden = hidden;
      this.renderTimerDockEdge(dock, { atEdge: !hidden && !inline, focused });
    }

    // At the bottom edge the dock waits while the strip there still holds the
    // screen tabs; otherwise it overlays the page and reserves its measured
    // height, which a resize can change.
    renderTimerDockEdge(dock, { atEdge, focused }) {
      const waits = atEdge && this.timerDockWaits(dock);
      const reserves = atEdge && !waits;
      const reserved = reserves ? this.timerDockEdgeHeight + this.bottomTabsHeight : null;
      if (focused && (dock.hidden || waits)) {
        const timerControl = this.breaks?.breakEnded() ? this.elements.backToItContinue : this.elements.timerToggle;
        const screen = todayView.normalizeScreen(this.state.activeScreen);
        const target = screen === "settings" ? this.elements.backToToday
          : screen === "mountains" ? (this.elements.mountainsTab || this.elements.backToToday)
            : timerControl;
        target?.focus?.({ preventScroll: true });
      }
      if (this.timerDockReserves === reserved && this.timerDockWaiting === waits) return;
      dock.classList?.toggle?.("timer-dock-waiting", waits);
      this.timerDockWaiting = waits;
      this.timerDockReserves = reserved;
      reserveScrollEdge(this.document, "scrollPaddingBottom", reserves ? dock : null, this.bottomTabsHeight);
    }

    // The 250 ms render loop calls this, so the dock changes only on a difference.
    mirrorTimerDock(view, timer) {
      const { elements } = this;
      if (!elements.timerDockToggle) return;
      this.timerDockActive = view.status === "running" || view.status === "paused";
      const task = this.timerDockActive && timer.phase === "focus" && timer.taskId
        ? this.state.tasks.find((item) => item.id === timer.taskId)?.title : "";
      setTextOnChange(elements.timerDockTask, task || this.use.phaseLabel(timer.phase));
      setTextOnChange(elements.timerDockClock, view.timeText, false);
      // A new label or a clock of another length can change the dock's height
      // at the bottom edge. A clock that only counts keeps its length.
      if (elements.timerDockToggle.textContent !== elements.timerToggle.textContent
        || elements.timerDockDisplay.textContent.length !== String(view.timeText).length) this.timerDockMeasureDue = true;
      setTextOnChange(elements.timerDockToggle, elements.timerToggle.textContent);
      setTextOnChange(elements.timerDockDisplay, view.timeText, false);
      if (elements.timerDockToggle.disabled !== elements.timerToggle.disabled) {
        elements.timerDockToggle.disabled = elements.timerToggle.disabled;
      }
      // A new label can change the dock's height, and the page can move
      // without a scroll: each timer render measures the dock's room again.
      this.renderTimerDock();
    }

    renderDialTicks(timer) {
      const ticks = this.elements.dialTicks;
      const count = dialTickCountForTimer(timer);
      if (this.sky?.ready && this.sky.phase !== timer.phase && !this.reducedMotion?.matches
        && ticks?.animate && ticks.childElementCount !== count) {
        this.crossfadeTicks(ticks);
      }
      renderDialTickMarks(this.document, this.elements, count);
    }

    crossfadeTicks(ticks) {
      const outgoing = ticks.cloneNode(false);
      outgoing.removeAttribute("id");
      const opacity = this.host.getComputedStyle(ticks).opacity;
      outgoing.append(...ticks.children);
      ticks.before(outgoing);
      const fade = outgoing.animate([{ opacity }, { opacity: 0 }], { ...SKY_TRANSITION, fill: "forwards" });
      fade.onfinish = fade.oncancel = () => outgoing.remove();
      for (const animation of ticks.getAnimations()) animation.cancel();
      ticks.animate([{ opacity: 0 }, { opacity: 1 }], SKY_TRANSITION);
    }

    displayTimer() {
      const { state, use } = this;
      if (!state.ready) return state.timer;
      const display = use.getWorkspaceReadModel().display;
      return { ...state.timer, ...display };
    }

    timerDisplayView(timer, status) {
      const model = this.state.ready ? this.state.readModel || this.use.getWorkspaceReadModel() : null;
      const elapsedMs = model?.display.elapsedMs ?? timer.elapsedMs ?? 0;
      const plannedMs = timer.plannedDurationMs || 1_500_000;
      const inFlow = timer?.openEnded === true && timer?.phase === "focus"
        && ["running", "paused"].includes(status) && elapsedMs >= plannedMs;
      if (inFlow) {
        const overtimeMs = Math.max(0, elapsedMs - plannedMs);
        const totalSeconds = Math.floor(overtimeMs / 1000);
        const minutes = Math.floor(totalSeconds / 60);
        const seconds = totalSeconds % 60;
        const timeText = `+${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
        const progress = (overtimeMs % plannedMs) / plannedMs;
        return { remaining: 0, elapsedMs, overtimeMs, inFlow: true, progress, totalSeconds, minutes, seconds, timeText, status };
      }
      const remaining = model?.display.remainingMs ?? plannedMs;
      const progress = Math.min(1, Math.max(0, model?.display.progress ?? 0));
      const totalSeconds = model?.display.remainingSecondsCeil ?? 1500;
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      const timeText = `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
      return { remaining, elapsedMs, overtimeMs: 0, inFlow: false, progress, totalSeconds, minutes, seconds, timeText, status };
    }

    renderDigits(view) {
      const display = this.elements.timerDisplay;
      if (display.textContent === view.timeText) return;
      const previous = display.textContent || "";
      if (!display.ownerDocument || !display.replaceChildren || this.reducedMotion?.matches || view.status !== "running") {
        this.elements.timerDisplay.textContent = view.timeText;
        return;
      }
      const digits = Array.from(view.timeText, (digit, index) => {
        const span = this.document.createElement("span");
        span.textContent = digit;
        if (previous[index] !== digit) span.className = "tick-digit";
        return span;
      });
      display.replaceChildren(...digits);
    }

    renderSessionFeedback(timer, view) {
      const task = this.document?.getElementById?.("runningTask");
      if (task) {
        const active = ["running", "paused"].includes(view.status);
        const id = timer.phase === "focus" ? (active ? timer.taskId : this.state.selectedTaskId) : null;
        const title = id ? this.state.tasks.find((item) => item.id === id)?.title : "";
        setTextOnChange(task, title || "");
      }
      this.personalization?.playFor(timer.phase, view.status, view.remaining, timer.openEnded === true);
      const entry = this.receiptEntry();
      this.renderReceipt(timer, entry);
      this.renderCycle(entry);
      const alert = this.use.activeCompletionAlertTimerId();
      if (alert && this.lastAlert !== undefined && alert !== this.lastAlert) {
        if (this.document?.visibilityState === "visible") this.host.navigator?.vibrate?.(35);
      }
      this.lastAlert = alert || null;
    }

    renderCycle(entry) {
      const { timer, ready, readModel, activeScreen } = this.state;
      const progress = this.elements.longBreakProgress;
      const count = readModel?.cadence?.longBreakProgress ?? 0;
      const dots = progress.children;
      if (this.cycleCount !== count) {
        this.firework?.remove();
        this.cycleCount = count;
        for (let i = 0; i < dots?.length; i++) dots[i].classList.toggle("earned", i < count);
      }
      const label = this.use.tr("timer.pomodoroProgress", { count, total: 4 }, `Pomodoro progress: ${count} of 4 today`);
      if (progress.getAttribute?.("aria-label") !== label) progress.setAttribute("aria-label", label);
      // Only celebrate a focus we saw running or paused. A receipt may arrive
      // after an automatic break starts, and repeated renders keep its timer ID.
      if (ready && activeFocus(timer)) this.earningFocus = timer.id;
      else if (!ready || (timer.status !== "completed" && this.receiptId !== this.earningFocus)) this.earningFocus = null;
      if (!this.earningFocus || entry?.timerId !== this.earningFocus || entry.phase !== "focus" || !count) return;
      this.earningFocus = null;
      if (this.reducedMotion?.matches || this.document.visibilityState !== "visible" || activeScreen !== "timer") return;
      this.firework = focusFirework(dots[count - 1]);
    }

    // An automatic break can replace the focus before its history row arrives.
    // Only carry credit across that transition, never across unrelated timers.
    receiptEntry() {
      const { timer, history } = this.state;
      const completed = timer.status === "completed";
      if (this.receiptTimer !== timer.id) {
        this.receiptTimer = timer.id;
        this.receiptId = timer.phase !== "focus" && timer.status === "running" ? this.lastFocusId : null;
      }
      this.lastFocusId = activeFocus(timer) ? timer.id : null;
      const breakActive = timer.phase !== "focus" && ["running", "paused"].includes(timer.status);
      const id = completed ? timer.id : (breakActive && this.receiptId);
      return id && history.find((row) => row.timerId === id && row.status === "completed");
    }

    receiptProgress(task) {
      const { state, use } = this;
      if (this.receiptHistory !== state.history) {
        this.receiptHistory = state.history;
        this.receiptTotals = historyView.focusSummary(state.history).tasks;
      }
      const count = this.receiptTotals.get(task.id)?.count || 0;
      const tp = state.taskPlanning;
      const total = tp?.plans?.[task.id]?.estimate ?? (!tp?.planAdopted ? tp?.estimates?.[task.id] : null);
      return total ? use.tr("tasks.progress", { count, total }, `${count} of ${total}`)
        : use.tr("tasks.sessions", { count }, `Sessions: ${count}`);
    }

    renderReceipt(timer, entry) {
      const receipt = this.document?.getElementById?.("sessionReceipt");
      if (!receipt || !historyView) return;
      const { state, use } = this;
      if (receipt.hidden !== !entry) receipt.hidden = !entry;
      if (!entry) {
        this.receiptHistory = this.receiptTotals = null;
        setTextOnChange(receipt, "");
        return;
      }
      const time = this.formatDuration(historyView.elapsed(entry));
      const task = state.tasks.find((item) => item.id === entry.taskId);
      const phase = use.phaseLabel(timer.phase);
      const handoff = state.timer.status === "completed"
        ? use.tr("timer.nextPhase", { phase }, `Next: ${phase}`) : phase;
      const pieces = [use.tr("timer.credited", { time }, `${time} logged`)];
      if (task && entry.phase === "focus") pieces.push(task.title, this.receiptProgress(task));
      setTextOnChange(receipt, [...pieces, handoff].join(" · "));
    }

    renderTimerClock(timer, view) {
      const { use, elements } = this;
      this.renderDigits(view);
      this.renderSessionFeedback(timer, view);
      const dateTime = `PT${Math.floor(view.totalSeconds / 60)}M${view.seconds}S`;
      if (elements.timerDisplay.dateTime !== dateTime) elements.timerDisplay.dateTime = dateTime;
      elements.timerDisplay.setAttribute("aria-label", this.timerClockLabel(timer, view));
      const symbol = view.status === "running" ? " ▶︎" : view.status === "paused" ? " ⏸︎" : "";
      const labelBase = view.inFlow ? use.tr("flow.label", {}, "Flow") : use.phaseLabel(timer.phase);
      const phaseText = labelBase.toUpperCase() + symbol;
      if (elements.phaseLabel.textContent !== phaseText) {
        elements.phaseLabel.textContent = phaseText;
        animateUpdate(elements.phaseLabel);
      }
      setTextOnChange(elements.timerDetail, this.timerDetailText(timer, view.status));
      if (elements.dial.dataset.status !== view.status) elements.dial.dataset.status = view.status;
      if (elements.dial.dataset.phase !== timer.phase) elements.dial.dataset.phase = timer.phase;
      if (elements.dial.dataset.flow !== String(Boolean(view.inFlow))) {
        elements.dial.dataset.flow = String(Boolean(view.inFlow));
      }
      const theme = dialFace.themeFor(timer.phase, view.inFlow);
      if (elements.dial.dataset.dialTheme !== theme) elements.dial.dataset.dialTheme = theme;
      const clampedProgress = Math.min(1, Math.max(0, view.progress));
      const offset = String(DIAL_CIRCUMFERENCE * (1 - clampedProgress));
      if (elements.dialProgress.style.strokeDashoffset !== offset) {
        elements.dialProgress.style.strokeDashoffset = offset;
      }
      this.renderSky(view, view.inFlow ? "dusk" : timer.phase);
      this.renderDocumentTitle(timer, view);
    }

    // Only the center stays clear of stars, snow and dark ridges. Spread the shadow
    // wherever a wrapped translation or large text reaches beyond that area.
    watchDialLabels(dial) {
      const board = dial?.querySelector?.(".dial-center");
      if (!board || typeof this.host.ResizeObserver !== "function") return;
      const labels = Array.from(board.children);
      const observer = new this.host.ResizeObserver(() => {
        // The disc fills the dial face's square.
        const diameter = dial.clientWidth;
        if (!diameter) return;
        const top = (dial.clientHeight - diameter) / 2;
        for (const label of labels) {
          const y = (board.offsetTop + board.clientTop + label.offsetTop - top) / diameter;
          const bottom = y + label.offsetHeight / diameter;
          const width = label.offsetWidth / diameter;
          const limit = bottom <= 0.54 ? 0.76 : bottom <= 0.60 ? 0.62 : bottom <= 0.66 ? 0.42 : 0.22;
          label.classList.toggle("clear-sky", y >= 0.26 && bottom <= 0.75 && width <= limit);
        }
      });
      for (const item of [dial, board, ...labels]) observer.observe(item);
    }

    skyOrbits() {
      return [this.sun, this.moon].flatMap((symbol) => symbol?.getAnimations?.() || []);
    }

    changeSky(previous) {
      const orbits = this.skyOrbits();
      if (orbits.length === 2) {
        // A second phase change returns to the same two lights. Reuse the
        // current frame. Reversing at time zero would jump to the other end.
        for (const orbit of orbits) {
          if (orbit.currentTime > 0) orbit.reverse();
          else orbit.cancel();
        }
        return;
      }
      for (const orbit of orbits) orbit.cancel();
      orbitLight(previous, 1);
      orbitLight(this.sky, -1);
    }

    renderSky({ progress, status }, phase) {
      if (phase === "dusk") return this.renderDuskSky(progress, status);
      const focus = phase === "focus";
      const symbol = focus ? this.sun : this.moon;
      if (!symbol) return;
      const active = status === "running" || status === "paused";
      const journey = active && !this.reducedMotion?.matches ? Math.min(1, Math.max(0, progress)) : 0.5;
      const { x, y } = dialFace.lightPosition(journey);
      const transform = `translate(${x.toFixed(2)} ${y.toFixed(2)})`;
      const previous = this.sky;
      this.sky = { phase, symbol, x, y, transform, progress, status, ready: this.state.ready };
      if (previous?.phase === phase && previous.transform === transform) return;
      if (previous?.ready && previous.phase !== phase && !this.reducedMotion?.matches) {
        this.elements.dial.dataset.skyMotion = phase;
        if (previous.symbol && previous.symbol !== symbol) this.changeSky(previous);
      }
      const night = focus ? 0 : dialFace.nightLevel(journey);
      this.daylight.setAttribute("opacity", focus ? 1 : 0);
      symbol.querySelector(".radiance").setAttribute("opacity", dialFace.radianceOpacity(focus, journey));
      symbol.setAttribute("transform", transform);
      this.stars.setAttribute("opacity", night > 0 ? 1 : 0);
      if (!night) return;
      for (const star of this.stars.children) {
        const at = ["cx", "cy"].map((name) => Number(star.getAttribute(name)));
        star.setAttribute("opacity", dialFace.starOpacity(at, { x, y }, night));
      }
    }

    renderDuskSky(progress, status) {
      const previous = this.sky;
      this.sky = { phase: "dusk", symbol: null, x: 0, y: 0, transform: "", progress, status, ready: this.state.ready };
      if (previous?.phase === "dusk") return;
      if (previous?.ready && previous.symbol && !this.reducedMotion?.matches) {
        this.elements.dial.dataset.skyMotion = "dusk";
        for (const orbit of this.skyOrbits()) orbit.cancel();
        orbitLight(previous, 1);
      }
      this.daylight?.setAttribute("opacity", 0);
      this.stars?.setAttribute("opacity", 0);
    }

    // An ended timer has no time left, even one finished early whose Core view
    // still reports remaining time, so its label states the clock without
    // calling it remaining.
    timerClockLabel(timer, view) {
      const { use } = this;
      const values = {
        minutes: view.minutes, seconds: view.seconds,
        phase: use.phaseLabel(timer.phase), status: use.timerStatusLabel(view.status)
      };
      if (view.inFlow) return use.tr(
        "flow.elapsedLabel", values,
        `${values.minutes} minutes ${values.seconds} seconds past plan, Flow, ${values.status}`
      );
      if (ENDED_TIMER_STATUSES.has(view.status)) return use.tr(
        "timer.endedLabel", values,
        `${values.minutes} minutes ${values.seconds} seconds, ${values.phase}, ${values.status}`
      );
      return use.tr(
        "timer.remainingLabel", values,
        `${values.minutes} minutes ${values.seconds} seconds remaining, ${values.phase}, ${values.status}`
      );
    }

    // The tab title mirrors the clock while a run is underway and names the
    // finished phase while the completion alert rings; otherwise it returns
    // to the title the page loaded with. Assigning only on change keeps the
    // 250 ms render loop from touching the DOM title every tick.
    renderDocumentTitle(timer, view) {
      const { state, use, document } = this;
      if (!document) return;
      let title = this.originalDocumentTitle;
      if (use.activeCompletionAlertTimerId()) {
        title = `Done · ${use.phaseLabel(state.timer.phase)} — ${this.originalDocumentTitle}`;
      } else if (view.status === "running" || view.status === "paused") {
        const phase = view.inFlow ? use.tr("flow.label", {}, "Flow") : use.phaseLabel(timer.phase);
        title = `${view.timeText} · ${phase} — ${this.originalDocumentTitle}`;
      }
      if (document.title !== title) document.title = title;
    }

    // Screen Wake Lock is optional. Browsers refuse it while the page is
    // hidden or under power saving; the timer keeps running regardless, so a
    // refusal warns once per session and waits for the next visible tick.
    syncWakeLock(status) {
      const wakeLock = this.host.navigator?.wakeLock;
      if (typeof wakeLock?.request !== "function") return;
      if (status !== "running") {
        this.wakeLockDenied = false;
        this.releaseWakeLock();
        return;
      }
      if (this.wakeLockSentinel || this.wakeLockRequest || this.wakeLockDenied) return;
      this.wakeLockRequest = Promise.resolve().then(() => wakeLock.request("screen")).then(
        (sentinel) => this.adoptWakeLock(sentinel),
        (error) => {
          this.wakeLockDenied = true;
          this.warnWakeLock(error);
        }
      ).finally(() => { this.wakeLockRequest = null; });
    }

    adoptWakeLock(sentinel) {
      const status = this.state.readModel?.display.status || this.state.timer.status;
      if (status !== "running") {
        // The run ended while the request was pending; do not keep the screen on.
        Promise.resolve().then(() => sentinel.release()).catch((error) => this.warnWakeLock(error));
        return;
      }
      this.wakeLockSentinel = sentinel;
      sentinel.addEventListener?.("release", () => {
        if (this.wakeLockSentinel === sentinel) this.wakeLockSentinel = null;
      });
    }

    releaseWakeLock() {
      const sentinel = this.wakeLockSentinel;
      if (!sentinel) return;
      this.wakeLockSentinel = null;
      Promise.resolve().then(() => sentinel.release()).catch((error) => this.warnWakeLock(error));
    }

    resumeWakeLock() {
      this.wakeLockDenied = false;
    }

    warnWakeLock(error) {
      if (this.wakeLockWarned) return;
      this.wakeLockWarned = true;
      this.host.console.warn("Screen wake lock unavailable:", error);
    }

    // After a run completes the dial already shows the next phase and its
    // length, so the detail line names what is next instead of pairing the
    // finished status with a duration that was never run.
    timerDetailText(timer, status) {
      const { use } = this;
      const minutes = Math.round(timer.plannedDurationMs / 60000);
      if (status === "completed") {
        return use.tr("timer.detailNext", { minutes }, `Next / ${minutes} min`);
      }
      if (status === "running" || status === "paused") {
        return use.tr("duration.minutesShort", { count: minutes }, `${minutes} min`);
      }
      const statusLabel = use.timerStatusLabel(status);
      return use.tr("timer.detail", { status: statusLabel, minutes }, `${statusLabel} / ${minutes} min`);
    }

    renderTimerInstruction(timer, status, view = null) {
      const { use, elements } = this;
      if (status === "running") {
        setTextOnChange(elements.timerToggle, use.tr("timer.pause", {}, "Pause"));
      } else if (status === "paused") {
        setTextOnChange(elements.timerToggle, use.tr("timer.resume", {}, "Resume"));
      } else {
        const label = use.phaseLabel(timer.phase).toLowerCase();
        setTextOnChange(elements.timerToggle, use.tr("timer.start", { phase: label }, `Start ${label}`));
      }
      const inFlow = Boolean(view?.inFlow);
      const bank = elements.timerToggle?.closest?.(".action-bank");
      if (bank) bank.dataset.flow = String(inFlow);
      elements.timerToggle?.classList?.toggle?.("action-primary", !inFlow);
      elements.timerToggle?.classList?.toggle?.("action-key", inFlow);
      elements.finishButton?.classList?.toggle?.("action-primary", inFlow);
      elements.finishButton?.classList?.toggle?.("action-key", !inFlow);
      const instruction = inFlow && status === "running"
        ? use.tr("flow.reached", {}, "Planned time reached. Still counting.")
        : status === "running"
          ? this.runningTimerInstruction(timer) : this.terminalTimerInstruction(status);
      setTextOnChange(elements.timerInstruction, instruction);
    }

    runningTimerInstruction(timer) {
      const { state, use } = this;
      const deadline = Date.parse(state.readModel?.canonical?.deadlineAt);
      if (!state.ready || !Number.isFinite(deadline) || timer.remainingMs <= 0) return "";
      const end = new Date(deadline);
      const time = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(end);
      const next = this.upcomingBreak(timer, end);
      if (!next) return use.tr("timer.endsAt", { time }, `Ends at ${time}`);
      const phase = use.phaseLabel(next);
      return use.tr("timer.endsAtNext", { time, phase }, `Ends at ${time} · ${phase} next`);
    }

    // Core's skip destination previews the automatic break only for a
    // focus ending on the local day used to compute its cadence.
    upcomingBreak(timer, end) {
      const { state } = this;
      if (timer.phase !== "focus" || state.completionState?.selection?.explicit) return null;
      if (end.toDateString() !== new Date(state.readModelNowMs).toDateString()) return null;
      const next = state.readModel.cadence?.skipDestination;
      return ["short_break", "long_break"].includes(next) ? next : null;
    }

    terminalTimerInstruction(status) {
      const { use } = this;
      // Only a ringing completion has a sound to stop; after a reload or a
      // dismissal the Stop sound control is hidden, so the text omits it.
      if (status === "completed" && use.activeCompletionAlertTimerId()) return use.tr(
        "timer.instruction.completed", {}, "Run complete. Stop the sound or start another."
      );
      if (status === "completed") return use.tr(
        "timer.instruction.completedQuiet", {}, "Run complete. Start another."
      );
      if (status === "cancelled") return use.tr(
        "timer.instruction.cancelled", {}, "Run cancelled. Start another."
      );
      if (status === "superseded") return use.tr(
        "timer.instruction.superseded", {}, "Another device is carrying this timer."
      );
      return "";
    }

    renderTimerControls(timer, view) {
      const { use, elements } = this;
      const focusedBankControl = this.focusedTimerBankControl();
      const intents = this.state.readModel?.availableIntents || [];
      const blocked = use.controlsBlocked() || this.state.workspaceBlocked;
      const underway = intents.some((intent) => ["pause", "resume"].includes(intent));
      elements.timerToggle.disabled = blocked || !intents.some((intent) => ["start", "pause", "resume"].includes(intent));
      // An underway timer offers Finish and Cancel; otherwise the bank offers
      // Start and Skip. Inapplicable controls hide instead of dimming.
      elements.finishButton.hidden = !underway;
      elements.finishButton.disabled = blocked || !intents.includes("finish");
      elements.cancelButton.hidden = !underway;
      elements.cancelButton.disabled = blocked || !intents.includes("cancelAndClear");
      this.renderSkipControl(underway, blocked);
      const hint = this.document?.getElementById?.("finishHint");
      if (hint) {
        hint.hidden = !underway || timer.phase !== "focus";
        for (const control of [elements.finishButton, elements.cancelButton]) {
          if (hint.hidden) control.removeAttribute("aria-describedby");
          else control.setAttribute("aria-describedby", "finishHint");
        }
      }
      // Finished timers offer Start only: the clear control stops the
      // completion sound while it rings and never dismisses the terminal
      // timer. The next Start replaces it.
      const ringing = Boolean(use.activeCompletionAlertTimerId());
      elements.clearButton.hidden = !ringing;
      elements.clearButton.disabled = blocked || !ringing;
      use.updateTimerCompletion(this.state.timer, this.state.timer.status,
        this.state.readModel?.canonical.remainingMs ?? view.remaining, blocked,
        this.state.readModel?.canonical.elapsedMs ?? view.elapsedMs);
      this.handOffHiddenTimerFocus(focusedBankControl);
    }

    // Finish, Cancel, Skip and Stop sound hide once they no longer apply. A
    // browser moves focus to the page body at the moment a focused control
    // hides, so the focused control is read before the bank changes.
    focusedTimerBankControl() {
      const { elements, document } = this;
      const bank = [elements.finishButton, elements.cancelButton, elements.skipButton, elements.clearButton];
      return bank.find((control) => control === document.activeElement) ?? null;
    }

    // Keyboard focus follows a control that hid to the primary timer control.
    handOffHiddenTimerFocus(control) {
      if (control?.hidden) this.elements.timerToggle.focus?.();
    }

    renderSkipControl(underway, blocked) {
      const { use, elements } = this;
      // Core names the skip destination; the PWA never derives it locally.
      const destination = this.state.readModel?.cadence?.skipDestination ?? null;
      elements.skipButton.hidden = underway || !destination;
      elements.skipButton.disabled = blocked || !destination;
      if (!destination) return;
      const label = use.phaseLabel(destination).toLowerCase();
      setTextOnChange(elements.skipButton, use.tr("timer.skipTo", { phase: label }, `Skip to ${label}`));
    }

    renderCompletionLimit() {
      const { host, elements } = this;
      const note = elements.completionLimit;
      // The note only matters while alerts can still be lost: permission not
      // granted, or the page running outside an installed PWA.
      const granted = host.Notification?.permission === "granted";
      const installed = host.matchMedia?.("(display-mode: standalone)")?.matches === true
        || host.navigator?.standalone === true;
      note.hidden = granted && installed;
      setTextOnChange(note, granted && this.state.browserPushActive
        ? this.use.tr("timer.completionPush", {},
          "Notifications also arrive while Pomodorough is closed. The completion sound requires an active browser or installed PWA.")
        : this.use.tr("timer.completionLimit", {},
          "Completion sound and notifications require an active browser or installed PWA. Overdue timers reconcile when you reopen it."));
      const enable = this.document?.getElementById?.("enableAlerts");
      if (enable) enable.hidden = host.Notification?.permission !== "default";
    }

    async openFloatingTimer() {
      if (this.floatingTimer) return this.floatingTimer.popup.focus();
      if (this.openingPopup || this.popOut.hidden) return;
      const context = this.use.captureAccountContext();
      const id = this.state.timer.id;
      this.openingPopup = true;
      let popup;
      try {
        popup = await this.host.documentPictureInPicture.requestWindow();
        if (!accountOperation.isCurrent(context) || id !== this.state.timer.id || this.popOut.hidden) return popup.close();
        const doc = popup.document;
        doc.documentElement.lang = this.document.documentElement.lang;
        doc.documentElement.dir = this.document.documentElement.dir;
        const style = this.document.querySelector('link[rel="stylesheet"]');
        const copy = style.cloneNode();
        copy.href = style.href;
        doc.head.append(copy);
        doc.body.className = "floating-timer";
        const [phase, task, clock, toggle] = ["strong", "span", "time", "button"].map((tag) => doc.createElement(tag));
        task.dir = "auto";
        toggle.className = "action-primary";
        toggle.addEventListener("click", () => {
          if (accountOperation.isCurrent(context) && id === this.state.timer.id) this.elements.timerToggle.click();
        });
        doc.body.append(phase, task, clock, toggle);
        this.floatingTimer = { popup, phase, task, clock, toggle, id, context };
        popup.addEventListener("pagehide", () => {
          if (this.floatingTimer?.popup === popup) this.floatingTimer = null;
        });
        this.renderTimer();
      } catch (error) {
        popup?.close();
        this.host.console.warn("Floating timer unavailable", error.name);
        this.popOut.hidden = this.popupUnavailable = true;
      } finally {
        this.openingPopup = false;
      }
    }

    mirrorFloatingTimer(timer, view) {
      if (!this.popOut) return;
      this.popOut.hidden = this.popupUnavailable || !this.host.documentPictureInPicture?.requestWindow
        || this.use.controlsBlocked() || !["running", "paused"].includes(view.status);
      const floating = this.floatingTimer;
      if (!floating) return;
      if (this.popOut.hidden || !accountOperation.isCurrent(floating.context) || this.state.timer.id !== floating.id) {
        this.floatingTimer = null;
        return floating.popup.close();
      }
      setTextOnChange(floating.phase, this.use.phaseLabel(timer.phase));
      setTextOnChange(floating.task, this.document.getElementById("runningTask")?.textContent ?? "");
      setTextOnChange(floating.clock, view.timeText, false);
      setTextOnChange(floating.toggle, this.elements.timerToggle.textContent);
      floating.toggle.disabled = this.elements.timerToggle.disabled;
    }

    renderTimer() {
      const { state, use } = this;
      const timer = this.displayTimer();
      const status = state.readModel?.display.status || state.timer.status;
      if (state.timer.status === "completed") use.startCompletionAlert(state.timer);
      const view = this.timerDisplayView(timer, status);
      this.renderDialTicks(timer);
      this.renderTimerClock(timer, view);
      this.renderTimerInstruction(timer, status, view);
      this.renderTimerControls(timer, view);
      this.breaks?.render(timer, status);
      this.mirrorTimerDock(view, timer);
      this.mirrorFloatingTimer(timer, view);
      this.renderCompletionLimit();
      this.syncWakeLock(status);
      this.roles?.render();
      this.typedStart?.refresh();
      todayView.renderNowLine(this.document);
    }
  }

  // DESIGN 5: one suggestion per break, in table order. Every device picks
  // the same one from the timer ID: the sum of its UTF-8 bytes, modulo 3.
  const BREAK_SUGGESTIONS = Object.freeze([
    ["stand", "Stand up. Stretch."],
    ["drink", "Drink some water."],
    ["lookFar", "Look at something far away."]
  ]);

  function breakSuggestionFor(timerId) {
    const sum = new TextEncoder().encode(String(timerId)).reduce((total, byte) => total + byte, 0);
    return BREAK_SUGGESTIONS[sum % BREAK_SUGGESTIONS.length];
  }

  function isBreakPhase(phase) {
    return phase === "short_break" || phase === "long_break";
  }

  // Real breaks: the page takes the break sky while a break runs, shows one
  // suggestion, and asks "Back to it?" once the break has ended. The question
  // sits in place of Start; it never starts anything by itself and never
  // blocks the rest of the app.
  class BreakView extends ViewPart {
    constructor(state, external, use) {
      super(state, external, use);
      this.awaitingTaskChoice = null;
      const { elements } = this;
      elements.backToItContinue?.addEventListener("click", () => this.startFocus());
      elements.backToItSwitch?.addEventListener("click", () => this.chooseTask());
      elements.backToItStop?.addEventListener("click", () => use.cancelAndClearTimer());
    }

    render(timer, status) {
      const resting = isBreakPhase(timer.phase) && (status === "running" || status === "paused");
      this.renderMood(resting ? dialFace.themeFor(timer.phase) : null);
      this.renderSuggestion(resting ? timer.id : null);
      this.renderQuestion(this.breakEnded());
    }

    // The canonical timer, not the displayed next phase, says a break ended.
    breakEnded() {
      const { timer } = this.state;
      return timer?.status === "completed" && isBreakPhase(timer.phase);
    }

    renderMood(theme) {
      const root = this.document?.documentElement;
      if (!root || (root.dataset.dialTheme ?? null) === theme) return;
      if (theme) root.dataset.dialTheme = theme;
      else delete root.dataset.dialTheme;
    }

    renderSuggestion(timerId) {
      const note = this.elements.breakSuggestion;
      if (!note) return;
      if (note.hidden !== !timerId) note.hidden = !timerId;
      if (!timerId) return;
      const [key, english] = breakSuggestionFor(timerId);
      setTextOnChange(note, this.use.tr(`break.suggestion.${key}`, {}, english), false);
    }

    renderQuestion(asking) {
      const { elements, state, use } = this;
      if (!elements.backToIt) return;
      if (elements.backToIt.hidden !== !asking) elements.backToIt.hidden = !asking;
      if (elements.timerToggle.hidden !== asking) elements.timerToggle.hidden = asking;
      if (!asking) {
        this.awaitingTaskChoice = null;
        if (elements.timerTaskPickerRow) delete elements.timerTaskPickerRow.dataset.picking;
        return;
      }
      const task = state.tasks.find((item) => item.id === state.selectedTaskId);
      setTextOnChange(elements.backToItContinue, task
        ? use.tr("break.continueTask", { task: task.title }, `Continue ${task.title}`)
        : use.tr("break.continue", {}, "Continue"), false);
      const inClock = this.document?.body?.dataset?.deviceRole === "dial";
      if (elements.backToItSwitch) elements.backToItSwitch.hidden = inClock;
      if (inClock) this.awaitingTaskChoice = null;
      const blocked = use.controlsBlocked();
      for (const button of [elements.backToItContinue, elements.backToItSwitch, elements.backToItStop]) {
        button.disabled = blocked;
      }
      this.startAfterTaskChoice();
    }

    startFocus() {
      if (!this.breakEnded()) return;
      this.awaitingTaskChoice = null;
      this.use.primeCompletionAlerts({ requestPermission: false });
      this.use.issueCommand("start");
    }

    // Switch task opens the task choice; the focus starts once the selection
    // has really changed, so a dismissed picker starts nothing.
    chooseTask() {
      if (this.document?.body?.dataset?.deviceRole === "dial") return;
      const selector = this.elements.taskSelector;
      if (this.elements.timerTaskPickerRow) this.elements.timerTaskPickerRow.dataset.picking = "true";
      this.awaitingTaskChoice = { from: this.state.selectedTaskId ?? null };
      selector.focus();
      try {
        selector.showPicker?.();
      } catch (error) {
        // Browsers refuse the picker without fresh activation; the focused
        // selector is still the task choice.
        if (error?.name !== "NotAllowedError") throw error;
      }
    }

    startAfterTaskChoice() {
      const waiting = this.awaitingTaskChoice;
      if (!waiting || (this.state.selectedTaskId ?? null) === waiting.from) return;
      this.startFocus();
    }
  }

  // DESIGN 6: "This device is" shows the whole app, a clock or a remote. The
  // role only changes what this page shows; it sends nothing to the
  // workspace, so a change never creates a timer command.
  class DeviceRoleView extends ViewPart {
    constructor(state, external, use, view, breaks) {
      super(state, external, use);
      this.view = view;
      this.breaks = breaks;
      this.role = deviceRole.readRole(this.host);
      this.controlsTimer = null;
      this.installEvents();
      this.apply();
    }

    installEvents() {
      const { elements, document } = this;
      for (const input of this.roleInputs()) {
        input.addEventListener("change", () => { if (input.checked) this.choose(input.value); });
      }
      elements.showAsClock?.addEventListener("click", () => this.choose("dial"));
      elements.roleExit?.addEventListener("click", () => this.choose("full"));
      document?.addEventListener?.("keydown", (event) => this.handleKey(event));
      // Capture sees the tap before any control handles it, so the first tap
      // on a hidden clock only reveals its controls.
      document?.addEventListener?.("click", () => this.revealClockControls(), true);
    }

    roleInputs() {
      return [...(this.document?.querySelectorAll?.('input[name="deviceRole"]') ?? [])];
    }

    handleKey(event) {
      if (this.role !== "dial") return;
      if (event.key === "Escape") this.choose("full");
      else this.revealClockControls();
    }

    choose(role) {
      if (!deviceRole.isRole(role) || role === this.role) return;
      const saved = deviceRole.writeRole(this.host, role);
      const status = this.elements.deviceRoleStatus;
      if (status) {
        status.textContent = saved ? ""
          : this.use.tr("role.failure", {}, "Could not save. This device keeps the role until you reload.");
      }
      this.role = role;
      this.apply();
      if (role === "full") this.elements.timerToggle?.focus?.();
    }

    apply() {
      const { document, elements, view } = this;
      if (!document?.body) return;
      document.body.dataset.deviceRole = this.role;
      for (const input of this.roleInputs()) input.checked = input.value === this.role;
      if (elements.roleExit) elements.roleExit.hidden = this.role === "full";
      if (elements.backToItSwitch) elements.backToItSwitch.hidden = this.role === "dial";
      if (this.role === "dial" && this.breaks) this.breaks.awaitingTaskChoice = null;
      this.hideClockControls();
      if (this.role !== "full" && todayView.normalizeScreen(this.state.activeScreen) !== "today") {
        view.activateScreen("today");
      }
      this.render();
    }

    render() {
      const button = this.elements.showAsClock;
      if (!button) return;
      const offered = deviceRole.offersClock({ role: this.role, timer: this.state.timer, deviceId: this.state.deviceId });
      if (button.hidden !== !offered) button.hidden = !offered;
    }

    revealClockControls() {
      if (this.role !== "dial") return;
      this.document.body.classList.add("clock-controls");
      this.host.clearTimeout?.(this.controlsTimer);
      this.controlsTimer = this.host.setTimeout(() => this.hideClockControls(), deviceRole.CLOCK_CONTROLS_MS);
    }

    hideClockControls() {
      this.host.clearTimeout?.(this.controlsTimer);
      this.controlsTimer = null;
      this.document?.body?.classList.remove("clock-controls");
    }
  }

  // R55-W02: a task's identity comes from its title, so a rename onto the
  // title of another task merges the two in Core, and the merge cannot be
  // undone. This question asks before such a rename is sent. It is an
  // in-page modal outside the task list, so a render of the list leaves it
  // open. Cancel is the focused default, and Escape answers Cancel.
  class TaskMergeQuestion extends ViewPart {
    constructor(state, external, use) {
      super(state, external, use);
      this.refs = null;
      this.answer = null;
      this.account = null;
    }

    // Resolves true when the person chose Merge and false otherwise. A page
    // that cannot build the dialog keeps the two tasks apart. `account` is the
    // account context the rename was made in (closeForeignQuestion).
    ask(renamedTitle, existingTitle, account) {
      const refs = this.dialog();
      this.settle(false);
      if (!refs) return Promise.resolve(false);
      this.fill(refs, renamedTitle, existingTitle);
      return new Promise((resolve) => {
        this.answer = resolve;
        this.account = account;
        if (typeof refs.dialog.showModal === "function") refs.dialog.showModal();
        else refs.dialog.setAttribute("open", "");
        refs.cancel.focus({ preventScroll: true });
      });
    }

    dialog() {
      if (this.refs) return this.refs;
      const id = "taskMergeConfirmation";
      const refs = sessionModule.createConfirmationDialog(this.document, id);
      if (!refs) return null;
      const detail = this.document.createElement("p");
      detail.className = "bootstrap-dialog-message";
      detail.id = `${id}Detail`;
      refs.message.after(detail);
      refs.dialog.setAttribute("aria-describedby", `${id}Message ${id}Detail`);
      refs.cancel.autofocus = true;
      refs.form.addEventListener("submit", (event) => { event.preventDefault(); this.settle(true); });
      refs.cancel.addEventListener("click", () => this.settle(false));
      refs.dialog.addEventListener("cancel", (event) => { event.preventDefault(); this.settle(false); });
      // Chromium fires "close" on a later task. A question asked again before
      // then has reopened the dialog, and that late event is not its answer.
      refs.dialog.addEventListener("close", () => { if (!refs.dialog.open) this.settle(false); });
      refs.dialog.addEventListener("keydown", (event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        this.settle(false);
      });
      // Another tab writes the sign-out marker before its cleanup starts.
      this.host.addEventListener("storage", () => this.closeForeignQuestion());
      this.refs = { ...refs, detail };
      return this.refs;
    }

    // The question belongs to the account it was asked in. Sign-out cleanup
    // and an account switch end that account's scope on this page, so the
    // question closes unanswered and its rename is never sent for the old
    // account. The task list render (an account switch renders) and a storage
    // change (a sign-out in another tab) check it.
    closeForeignQuestion() {
      if (!this.answer || accountOperation.isCurrent(this.account)) return;
      this.settle(false);
    }

    // The question names both tasks in Desktop's words (DSK-16). The merged
    // task keeps the existing task's title, because Core adds no task for an
    // identity that exists.
    fill(refs, renamedTitle, existingTitle) {
      const { use } = this;
      const names = { task: renamedTitle, existing: existingTitle };
      refs.title.textContent = use.tr("tasks.merge.title", {}, "Merge tasks?");
      refs.message.textContent = use.tr("tasks.merge.question", names,
        `A task named \u201c${existingTitle}\u201d already exists. Rename \u201c${renamedTitle}\u201d to it?`);
      refs.detail.textContent = use.tr("tasks.merge.detail", names,
        `The two tasks become one task named \u201c${existingTitle}\u201d, and it keeps the finished focus history of both. They cannot be split again.`);
      refs.confirm.textContent = use.tr("tasks.merge.confirm", {}, "Merge");
      refs.cancel.textContent = use.tr("action.cancel", {}, "Cancel");
    }

    // A modal dialog returns focus to the control that opened it when it
    // closes. Without showModal nothing does, so focus leaves the hidden
    // dialog for the page and the caller places it.
    settle(confirmed) {
      const answer = this.answer;
      if (!answer) return;
      this.answer = null;
      this.account = null;
      const { dialog } = this.refs;
      if (typeof dialog.close === "function") dialog.close();
      else dialog.removeAttribute("open");
      if (dialog.contains(this.document.activeElement)) this.document.activeElement.blur();
      answer(confirmed);
    }
  }

  class ActivityView extends ViewPart {
    // `notice` presents the refusal of a blank rename draft. `mergeQuestion`
    // asks before a rename merges two tasks.
    constructor(state, external, use, { notice = null, mergeQuestion = null } = {}) {
      super(state, external, use);
      this.notice = notice;
      this.mergeQuestion = mergeQuestion;
      this.boardToggle = this.document?.getElementById?.("completedTasks");
      this.backlogToggle = this.document?.getElementById?.("toggleBacklog");
      this.search = this.document?.getElementById?.("taskSearch");
      this.resume = this.document?.getElementById?.("continueTask");
      this.search?.addEventListener("input", () => this.renderTasks());
      this.backlogToggle?.addEventListener("click", () => {
        this.backlogCollapsed = !this.backlogCollapsed;
        this.renderTasks();
      });
      this.boardToggle?.addEventListener?.("click", () => {
        this.expanded = !this.expanded;
        this.renderTasks();
      });
      this.pendingTaskDeletion = null;
      this.taskDeletionSettling = null;
      this.taskRename = null;
      // The workspace the open rename editor was made in (keptTaskRenameRow).
      this.taskRenameOwnerId = null;
      // Renames that were committed and have not settled, each as the
      // identity the task had, the identity it gets (null until Core
      // answers), and whether it was sent. The rows of both tasks take no new
      // rename or delete meanwhile (taskRenameUnsettled), and a sent one
      // moves focus to the new row (renamedTaskIds). commitTaskRename alone
      // adds them, and settleTaskRenameHold alone removes them; a render
      // only reads them.
      this.taskRenamesInFlight = new Set();
      // The blank-title notice last shown (showBlankTaskTitleNotice), as a token
      // that a rename records when it is committed and an add when it is
      // submitted (taskTitleAttempt, answerBlankTaskTitle).
      this.blankTaskTitleNotice = null;
    }

    actions() {
      return super.actions([
        "arrivalHistoryItems", "historyTaskContext", "historyStatusLabel", "renderHistory",
        "renderTasks", "planDroppedToToday", "unplanDroppedToLater",
        "flushTaskDeletion", "afterTaskDeletion", "undoTaskDeletion", "dismissTaskDeletion", "formatTaskDuration",
        "formatHistoryDate", "showBlankTaskTitleNotice", "taskTitleAttempt", "answerBlankTaskTitle"
      ]);
    }

    emptyHistoryItem() {
      const { use, document } = this;
      const empty = document.createElement("li");
      empty.className = "history-empty";
      const title = document.createElement("strong");
      title.textContent = use.tr("history.empty", {}, "No sessions yet");
      empty.append(title);
      return empty;
    }

    historyItemLabel(item, phaseKey, taskTitles = null) {
      const { state, use, document } = this;
      const label = document.createElement("span");
      label.className = "history-phase";
      label.textContent = use.phaseLabel(phaseKey);
      const task = document.createElement("small");
      task.className = "history-task";
      task.textContent = this.historyTaskContext(item, taskTitles || state.tasks);
      const status = document.createElement("small");
      status.className = "history-status";
      status.textContent = use.tr(
        "history.statusSeparator", { status: this.historyStatusLabel(item) },
        ` / ${this.historyStatusLabel(item)}`
      );
      // The " / status" separator continues the phase name, so it follows the
      // phase inline; the task context is a block line below both.
      label.append(status);
      if (item.pending) {
        const pending = document.createElement("small");
        pending.className = "history-pending";
        pending.textContent = use.tr("history.queued", {}, " / queued");
        label.append(pending);
      }
      label.append(task);
      return label;
    }

    historyListItem(item, taskTitles = null) {
      const { use, document } = this;
      const phaseKey = use.phaseConfig()[item.phase] ? item.phase : "focus";
      const dateValue = item.completedAt || item.endedAt || item.occurredAt || item.createdAt;
      const listItem = document.createElement("li");
      listItem.className = "history-item";
      const stamp = document.createElement("span");
      stamp.className = "history-stamp";
      stamp.textContent = use.phaseShortLabel(phaseKey);
      stamp.setAttribute("aria-hidden", "true");
      const date = document.createElement("time");
      date.className = "history-date";
      if (dateValue) date.dateTime = dateValue;
      date.textContent = this.formatHistoryDate(dateValue);
      const duration = document.createElement("span");
      duration.className = "history-duration";
      duration.textContent = this.historyDurationText(item);
      const label = this.historyItemLabel(item, phaseKey, taskTitles);
      if (phaseKey === "focus" && this.document.getElementById?.("historyDay")) {
        label.append(this.repeatButton(item, taskTitles));
      }
      listItem.append(stamp, label, date, duration);
      return listItem;
    }

    // Core records the time a run really took as elapsedMs, and that is the
    // time shown. A row stored before Core recorded it has only the planned
    // length: a completed run spent its minutes, while a cancelled or
    // superseded row is labelled as planned, never as time spent. A row
    // without a status is an older completed row.
    historyDurationText(item) {
      const { use } = this;
      if (Number.isFinite(item.elapsedMs)) {
        if (item.elapsedMs > 0 && item.elapsedMs < 60_000) return this.formatTaskDuration(item.elapsedMs);
        const minutes = Math.round(Math.max(0, item.elapsedMs) / 60000);
        return use.tr("history.minutes", { count: minutes }, `${minutes} min`);
      }
      const durationMs = use.positiveNumber(
        item.plannedDurationMs ?? item.durationMs ?? item.timer?.plannedDurationMs, 0
      );
      const minutes = Math.max(1, Math.round(durationMs / 60000));
      if (!item.status || item.status === "completed") {
        return this.use.tr("history.minutes", { count: minutes }, `${minutes} min`);
      }
      return this.use.tr("history.plannedMinutes", { count: minutes }, `planned ${minutes} min`);
    }

    repeatButton(item, titles) {
      const { use, document, state } = this;
      const id = this.effectiveHistoryTaskId(item);
      const missing = id && !titles.has(id);
      const control = document.createElement("button");
      control.className = "text-button repeat-session";
      control.type = "button";
      control.disabled = Boolean(missing) || use.controlsBlocked() || !state.readModel?.availableIntents?.includes("start");
      control.textContent = missing ? use.tr("history.missing", {}, "Task unavailable")
        : use.tr("history.repeat", {}, "Repeat focus");
      control.setAttribute("aria-label", control.textContent + ", " + this.historyTaskContext(item, titles));
      control.addEventListener("click", () => this.startTask(id));
      return control;
    }

    renderHistory() {
      const { state, elements } = this;
      const today = historyView.dayKey();
      const finished = todayView.finishedSessionsToday(state.history, today);
      todayView.renderFinished(this, finished, this.earlierExpanded, () => {
        this.earlierExpanded = !this.earlierExpanded;
        this.renderHistory();
      });
      if (this.mountains) {
        this.mountains.render();
        return;
      }
      if (!elements.mountainsList) return;
      const rows = this.arrivalHistoryItems(state.history);
      const titles = new Map((state.tasks || []).map((task) => [task.id, task.title]));
      const sorted = rows
        .map((item) => ({ item, timeMs: this.use.historyDateMs(item) }))
        .sort((left, right) => right.timeMs - left.timeMs);
      replaceHistory(elements.mountainsList, sorted.length
        ? sorted.map(({ item }) => this.historyListItem(item, titles))
        : [this.emptyHistoryItem()]);
    }

    arrivalHistoryItems(history) {
      const terminalStatuses = new Set(["completed", "cancelled", "superseded"]);
      return history.filter((item) => !item.status || terminalStatuses.has(item.status));
    }

    effectiveHistoryTaskId(item) {
      return item?.taskId || null;
    }

    historyTaskContext(item, tasks) {
      const { use } = this;
      const taskId = this.effectiveHistoryTaskId(item);
      if (!taskId) return use.tr("history.unassigned", {}, "Unassigned");
      const title = tasks instanceof Map
        ? tasks.get(taskId)
        : tasks.find((candidate) => candidate.id === taskId)?.title;
      return title || use.tr("history.deletedTask", {}, "Deleted task");
    }

    historyStatusLabel(item) {
      const { use } = this;
      if (historyFinishedEarly(item)) return use.tr(
        "history.finishedEarly", {}, "Finished early"
      );
      if (!item.status || item.status === "completed") return use.tr(
        "history.completed", {}, "Completed"
      );
      if (item.status === "cancelled") return use.tr("history.cancelled", {}, "Cancelled");
      return use.tr("history.superseded", {}, "Superseded");
    }

    emptyTaskListItem() {
      const { use, document } = this;
      const empty = document.createElement("p");
      empty.className = "task-empty";
      empty.textContent = use.tr("today.emptyHint", {}, "Type above to start or add a task.");
      return empty;
    }

    taskListItem(task, summary, blocked, meta = {}) {
      const { document, use } = this;
      const row = document.createElement("article");
      row.className = "task-row";
      row.setAttribute("role", "listitem");
      row.dataset.taskId = task.id;
      row.dataset.section = meta.section || "today";
      if (meta.carried) row.dataset.carried = "true";
      if (this.selectedTaskRow === task.id) row.classList.add("is-selected");
      const main = document.createElement("span");
      main.className = "task-main";
      main.append(this.taskTitleCell(task));
      if (meta.day) {
        const future = document.createElement("span");
        future.className = "task-future-day";
        future.textContent = todayView.formatFutureDay(meta.day);
        main.append(future);
      }
      const marks = todayView.createSessionMarks(document, this.use.tr, summary.count, summary.estimate);
      const controls = document.createElement("span");
      controls.className = "task-actions";
      controls.append(...this.taskRowControls(task, blocked, meta));
      row.append(main, marks, controls);
      if (this.board && !this.taskRename && !blocked && meta.section !== "done") {
        this.installTaskDrag(row, task.id);
      }
      row.addEventListener("click", (event) => {
        if (event.target.closest?.("button, input, a, select")) return;
        this.selectedTaskRow = this.selectedTaskRow === task.id ? null : task.id;
        this.renderTasks();
      });
      return row;
    }

    refreshKeptTaskMarks(row, summary) {
      const current = row.querySelector?.(".marks");
      if (!current) return;
      const fresh = todayView.createSessionMarks(this.document, this.use.tr, summary.count, summary.estimate);
      if (!current.isEqualNode(fresh)) current.replaceWith(fresh);
    }

    focusTaskControl(taskId, selector) {
      const row = this.taskRowElement(taskId);
      const target = row?.querySelector(selector);
      if (!target) return;
      if (target.closest?.(".task-extra[hidden]")) {
        this.expandedActions ??= new Set();
        this.expandedActions.add(taskId);
        row.querySelector(".task-more")?.click();
      }
      target.focus({ preventScroll: true });
    }

    installTaskGrip(row, id) {
      const grip = this.document.createElement("span");
      grip.className = "task-grip";
      grip.setAttribute("aria-hidden", "true");
      row.prepend(grip);
      let over;
      const highlight = (target) => {
        over?.classList.remove("drop-target");
        over = target;
        over?.classList.add("drop-target");
      };
      grip.addEventListener("pointerdown", (event) => {
        if (!event.isPrimary || event.button !== 0) return;
        event.preventDefault();
        grip.setPointerCapture(event.pointerId);
      });
      grip.addEventListener("pointermove", (event) => {
        if (!grip.hasPointerCapture(event.pointerId)) return;
        const point = this.document.elementFromPoint(event.clientX, event.clientY);
        const target = point?.closest(".task-row") || point?.closest("#todayPlanSection, #laterPlanSection");
        highlight(target !== row ? target : null);
      });
      grip.addEventListener("lostpointercapture", () => highlight(null));
      grip.addEventListener("pointercancel", () => highlight(null));
      grip.addEventListener("pointerup", (event) => {
        if (!grip.hasPointerCapture(event.pointerId) || !over) return;
        const dropped = over;
        highlight(null);
        if (dropped.dataset?.taskId) this.moveTask(id, dropped.dataset.taskId);
        else if (dropped.id === "todayPlanSection") this.planDroppedToToday(id);
        else if (dropped.id === "laterPlanSection") this.unplanDroppedToLater(id);
      });
    }

    planDroppedToToday(source) {
      if (!source || this.taskRename || !this.board || this.use.controlsBlocked()) return;
      if (this.board.done.includes(source)) return;
      if (typeof this.syncStorage?.planDay === "function") {
        this.mutateDayPlan({ type: "plan", taskId: source, position: "last", anchorTaskId: null });
      }
    }

    unplanDroppedToLater(source) {
      if (!source || this.taskRename || !this.board || this.use.controlsBlocked()) return;
      if (this.board.done.includes(source)) return;
      if (typeof this.syncStorage?.planDay === "function") {
        this.mutateDayPlan({ type: "unplan", taskId: source });
      }
    }

    moveTaskByStep(taskId, delta) {
      if (!this.dayPlan || this.use.controlsBlocked()) return;
      const ids = this.dayPlan.today.map((row) => row.taskId);
      const index = ids.indexOf(taskId);
      const targetIndex = index + delta;
      if (index < 0 || targetIndex < 0 || targetIndex >= ids.length) return;
      this.moveTask(taskId, ids[targetIndex]);
    }

    installTaskDrag(row, id) {
      this.installTaskGrip(row, id);
      row.draggable = true;
      row.addEventListener("dragstart", (event) => {
        event.dataTransfer.setData("application/x-pomodorough-task", id);
        event.dataTransfer.effectAllowed = "move";
      });
      row.addEventListener("dragover", (event) => event.preventDefault());
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const source = event.dataTransfer.getData("application/x-pomodorough-task");
        this.moveTask(source, id);
      });
      row.addEventListener("keydown", (event) => {
        if (!event.altKey || !["ArrowUp", "ArrowDown"].includes(event.key)) return;
        event.preventDefault();
        const neighbor = event.key === "ArrowUp" ? row.previousElementSibling : row.nextElementSibling;
        if (neighbor) this.moveTask(id, neighbor.dataset.taskId);
      });
    }

    moveTask(source, target) {
      if (source === target || this.taskRename || !this.board || this.board.done.includes(source) !== this.board.done.includes(target)) return;
      if (this.use.controlsBlocked()) return;
      if (typeof this.syncStorage?.planDay !== "function") {
        const ids = this.visibleTasks().map((item) => item.id);
        if (!ids.includes(source) || !ids.includes(target)) return;
        const index = ids.indexOf(target);
        ids.splice(ids.indexOf(source), 1);
        ids.splice(index, 0, source);
        this.saveBoard((board) => { board.order = ids; });
        return;
      }
      const plan = this.dayPlan || this.computeDayPlan(this.visibleTasks());
      const todayIds = plan.today.map((row) => row.taskId);
      if (!todayIds.includes(target)) {
        if (todayIds.includes(source)) this.mutateDayPlan({ type: "unplan", taskId: source });
        return;
      }
      const sourceIndex = todayIds.indexOf(source);
      const targetIndex = todayIds.indexOf(target);
      const position = sourceIndex >= 0 && sourceIndex < targetIndex ? "after" : "before";
      this.mutateDayPlan({ type: "plan", taskId: source, position, anchorTaskId: target });
    }

    canStartTask(id, owner) {
      const { state, use } = this;
      return !use.controlsBlocked() && owner === use.workspaceOwnerId()
        && (id === null || state.tasks.some((task) => task.id === id)) && use.getWorkspaceReadModel().availableIntents.includes("start");
    }

    async selectTaskForFocus(id, owner) {
      const { state, use } = this;
      // Recheck the workspace and timer after every operation that can yield to sync.
      if (!this.canStartTask(id, owner)) return false;
      if (state.selectedTaskId !== id && !await use.issueSelectedTaskOperation(id)) return false;
      if (!this.canStartTask(id, owner) || state.selectedTaskId !== id) return false;
      if (state.selectedPhase !== "focus" && !await use.issuePhaseSelection("focus")) return false;
      return this.canStartTask(id, owner) && state.selectedTaskId === id && state.selectedPhase === "focus";
    }

    async startTask(id) {
      const { use, elements } = this;
      const owner = use.workspaceOwnerId();
      if (this.startingTask || !this.canStartTask(id, owner)) return;
      this.startingTask = true;
      try {
        use.primeCompletionAlerts({ requestPermission: false });
        await this.flushTaskDeletion();
        if (!await this.selectTaskForFocus(id, owner)) return;
        if (await use.issueCommand("start", { focusTaskId: id }) && owner === use.workspaceOwnerId()) {
          elements.timerToggle?.focus();
        }
      } finally {
        this.startingTask = false;
      }
    }

    nextTaskButton(task, button) {
      const { state, use } = this;
      const selected = state.selectedTaskId === task.id;
      const label = selected ? use.tr("tasks.upNext", {}, "Next focus") : use.tr("tasks.useNext", {}, "Use next");
      const next = button("task-next", label, label, () => {
        if (state.selectedTaskId === task.id) return;
        const context = use.captureAccountContext();
        const { id } = state.timer;
        const current = () => accountOperation.isCurrent(context) && state.timer.id === id
          && !use.controlsBlocked() && state.tasks.some((row) => row.id === task.id);
        use.issueSelectedTaskOperation(task.id, undefined, { next: true, current });
      });
      next.setAttribute("aria-pressed", String(selected));
      return next;
    }

    taskActionButton(task, blocked, kind, label, action) {
      const control = this.document.createElement("button");
      control.className = kind;
      control.type = "button";
      control.textContent = label;
      control.title = label;
      control.setAttribute("aria-label", `${label}, ${task.title}`);
      control.disabled = blocked;
      control.addEventListener("click", () => {
        if (!this.use.controlsBlocked() && !this.taskRenameUnsettled(task.id)) action();
      });
      return control;
    }

    togglePlanToday(taskId, pinned) {
      if (typeof this.syncStorage?.planDay === "function") {
        this.mutateDayPlan(pinned
          ? { type: "unplan", taskId }
          : { type: "plan", taskId, position: "last", anchorTaskId: null });
        return;
      }
      this.saveBoard((board) => {
        if (pinned) delete board.pins[taskId];
        else board.pins[taskId] = historyView.dayKey();
      });
    }

    taskBoardControls(task, blocked, meta = {}) {
      if (!this.board) return [];
      const done = this.board.done.includes(task.id);
      const button = (kind, title, symbol, action) => this.taskActionButton(task, blocked, kind, symbol || title, action);
      const caption = done ? this.use.tr("tasks.reopen", {}, "Reopen") : this.use.tr("tasks.markDone", {}, "Done");
      const toggle = button("task-complete", caption, caption, () => this.toggleCompletion(task.id, done));
      toggle.setAttribute("aria-pressed", String(done));
      if (done) return [toggle];
      const pinned = meta.section === "today" || this.isPlannedToday(task.id);
      const planLabel = pinned ? this.use.tr("tasks.later", {}, "Later") : this.use.tr("tasks.doToday", {}, "Do today");
      const pin = button("task-pin", planLabel, planLabel, () => this.togglePlanToday(task.id, pinned));
      pin.setAttribute("aria-pressed", String(pinned));
      const controls = [pin, toggle];
      if (meta.canMoveUp) controls.push(button("task-move-up", this.use.tr("tasks.moveUp", {}, "Move up"), null, () => this.moveTaskByStep(task.id, -1)));
      if (meta.canMoveDown) controls.push(button("task-move-down", this.use.tr("tasks.moveDown", {}, "Move down"), null, () => this.moveTaskByStep(task.id, 1)));
      controls.push(button("task-estimate", this.use.tr("tasks.estimate", {}, "Estimate"), null, () => this.estimateTask(task)));
      if (this.state.readModel?.availableIntents?.includes("start")) {
        controls.unshift(button("task-start", this.use.tr("landing.dial.start", {}, "Start"), null, () => this.startTask(task.id)));
      } else controls.unshift(this.nextTaskButton(task, button));
      return controls;
    }

    async toggleCompletion(id, done) {
      const saved = await this.saveBoard((board) =>
        taskPlanning.changeCompletion(board, id, !done, this.host.crypto.randomUUID()));
      if (!saved) return;
      this.use.scheduleSync(0, true);
      if (!done) {
        this.expanded = false;
        this.renderTasks();
        this.boardToggle.focus();
      }
    }

    estimateTask(task) {
      const { use, document } = this;
      const form = document.getElementById("estimateForm");
      const input = document.getElementById("estimateInput");
      const error = document.getElementById("estimateError");
      const context = use.captureAccountContext();
      const editor = { form, input, error, context, task };
      this.estimate = editor;
      document.getElementById("estimateLabel").textContent = use.tr("tasks.howMany", { title: task.title },
        `Focus sessions for ${task.title}. Enter a whole number or leave blank to remove the estimate.`);
      input.value = this.taskEstimate(task.id) || "";
      input.removeAttribute("aria-invalid");
      error.hidden = true;
      form.hidden = false;
      form.onsubmit = (event) => {
        event.preventDefault();
        this.submitEstimate(editor);
      };
      document.getElementById("cancelEstimate").onclick = () => this.closeEstimate(editor);
      input.onkeydown = (event) => {
        if (event.key === "Escape") this.closeEstimate(editor);
      };
      input.focus();
      input.select();
    }

    closeEstimate(editor, restore = true) {
      if (this.estimate !== editor) return;
      this.estimate = null;
      editor.form.hidden = true;
      editor.input.value = "";
      this.document.getElementById("estimateLabel").textContent = "";
      if (restore) this.focusTaskControl(editor.task.id, ".task-estimate");
    }

    async submitEstimate(editor) {
      const { input, error, context, task } = editor;
      if (this.estimate !== editor || editor.saving || this.use.controlsBlocked()) return;
      if (!accountOperation.isCurrent(context) || !this.visibleTasks().some((row) => row.id === task.id)) {
        return this.closeEstimate(editor, false);
      }
      const value = input.value.trim();
      if (value && (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < 1 || +value > 12)) {
        error.textContent = this.use.tr("tasks.invalidEstimate", {}, "Enter a positive whole number.");
        error.hidden = false;
        input.setAttribute("aria-invalid", "true");
        input.focus();
        return;
      }
      editor.saving = true;
      const saved = typeof this.syncStorage?.planDay === "function"
        ? await this.mutateDayPlan({ type: "estimate", taskId: task.id, estimate: value ? +value : null })
        : await this.saveBoard((board) => {
          if (value) board.estimates[task.id] = +value;
          else delete board.estimates[task.id];
        });
      editor.saving = false;
      if (saved) this.closeEstimate(editor);
    }

    taskDeleteButton(task, blocked) {
      const { use, document } = this;
      const remove = document.createElement("button");
      remove.className = "task-delete";
      remove.type = "button";
      remove.textContent = use.tr("action.delete", {}, "Delete");
      remove.setAttribute("aria-label", use.tr(
        "tasks.deleteNamed", { title: task.title }, `Delete ${task.title}`
      ));
      remove.disabled = blocked;
      remove.addEventListener("click", () => this.deferTaskDeletion(task));
      return remove;
    }

    taskFocusButton(task, blocked) {
      const { document, state, use } = this;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "task-focus";
      const switching = activeFocus(state.timer);
      button.textContent = switching ? use.tr("tasks.switch", {}, "Switch current session")
        : use.tr("pattern.nextTask", {}, "Focus task");
      const label = switching
        ? use.tr("tasks.switchNamed", { title: task.title }, `Switch current session to ${task.title}`)
        : use.tr("tasks.focusNamed", { title: task.title }, `Focus task, ${task.title}`);
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-pressed", String(state.selectedTaskId === task.id));
      button.title = use.tr("pattern.nextTask.detail", {}, "During focus, choose whether to switch now or use this task next.");
      button.disabled = blocked;
      button.addEventListener("click", () => {
        if (use.controlsBlocked() || this.taskRenameUnsettled(task.id)) return;
        if (state.selectedTaskId === task.id && (!activeFocus(state.timer) || state.timer.taskId === task.id)) return;
        selectTask(this, task.id);
      });
      return button;
    }

    taskRenameButton(task, blocked) {
      const { use, document } = this;
      const rename = document.createElement("button");
      rename.className = "task-rename";
      rename.type = "button";
      rename.textContent = use.tr("action.rename", {}, "Rename");
      rename.setAttribute("aria-label", use.tr(
        "tasks.renameNamed", { title: task.title }, `Rename ${task.title}`
      ));
      rename.disabled = blocked;
      rename.addEventListener("click", () => this.beginTaskRename(task));
      return rename;
    }

    // While a title is edited, the row's actions become Save and Cancel, so a
    // touch user can finish or abandon the edit without a keyboard.
    // A task with a rename that has not settled keeps its actions
    // focusable but announced as unavailable (aria-disabled), and they do
    // nothing: a disabled button would drop the focus that follows the task
    // to its new row (focusedTaskControl). They open again in place when the
    // rename settles (settleTaskRenameHold).
    taskRowControls(task, blocked, meta = {}) {
      if (this.taskRename?.taskId !== task.id) {
        const buttons = [
          ...this.taskBoardControls(task, blocked, meta), this.taskFocusButton(task, blocked), this.taskRenameButton(task, blocked), this.taskDeleteButton(task, blocked)
        ];
        if (this.taskRenameUnsettled(task.id)) for (const button of buttons) button.setAttribute("aria-disabled", "true");
        return this.board ? this.groupTaskActions(task, buttons) : buttons;
      }
      return [
        this.taskRenameAction(task, "task-rename-save", ["action.save", "Save"],
          ["tasks.saveNamed", `Save the new name for ${task.title}`], () => this.saveTaskRename(task)),
        this.taskRenameAction(task, "task-rename-cancel", ["action.cancel", "Cancel"],
          ["tasks.cancelRenameNamed", `Keep the name ${task.title}`], () => this.cancelTaskRename(task)),
      ];
    }

    groupTaskActions(task, buttons) {
      const primary = buttons.filter((item) => ["task-start", "task-next", "task-pin", "task-complete"].includes(item.className));
      const more = this.document.createElement("button");
      more.type = "button";
      more.className = "task-more";
      more.textContent = "⋯";
      more.title = this.use.tr("tasks.more", { title: task.title }, `More actions for ${task.title}`);
      more.setAttribute("aria-label", more.title);
      const extras = this.document.createElement("span");
      extras.className = "task-extra";
      extras.append(...buttons.filter((item) => !primary.includes(item)));
      const toggle = (open) => {
        more.setAttribute("aria-expanded", String(open));
        extras.hidden = !open;
      };
      toggle(this.expandedActions?.has(task.id) || false);
      more.onclick = () => {
        this.expandedActions ??= new Set();
        if (extras.hidden) this.expandedActions.add(task.id);
        else this.expandedActions.delete(task.id);
        toggle(extras.hidden);
      };
      return [...primary, more, extras];
    }

    taskRenameAction(task, className, [textKey, text], [labelKey, label], activate) {
      const { use, document } = this;
      const button = document.createElement("button");
      button.className = className;
      button.type = "button";
      button.textContent = use.tr(textKey, {}, text);
      button.setAttribute("aria-label", use.tr(labelKey, { title: task.title }, label));
      button.addEventListener("click", activate);
      return button;
    }

    taskTitleCell(task) {
      if (this.taskRename?.taskId === task.id) return this.taskRenameEditor(task);
      const name = this.document.createElement("strong");
      name.className = "task-name";
      name.textContent = task.title;
      if (this.isPlannedToday(task.id)) name.dataset.pinned = this.use.tr("tasks.today", {}, "Today");
      if (this.state.selectedTaskId === task.id && this.state.readModel?.availableIntents?.includes("start")) {
        name.dataset.next = this.use.tr("tasks.upNext", {}, "Next focus");
      }
      return name;
    }

    taskRenameEditor(task) {
      const { use, document } = this;
      this.taskRenameOwnerId = use.workspaceOwnerId();
      const input = document.createElement("input");
      input.className = "task-name task-rename-input";
      input.type = "text";
      input.maxLength = 512;
      input.autocomplete = "off";
      input.value = this.taskRename.draft;
      input.setAttribute("aria-label", use.tr("tasks.renameNamed", { title: task.title }, `Rename ${task.title}`));
      if (this.taskRename.refusal) input.setAttribute("aria-invalid", "true");
      input.addEventListener("input", () => { this.taskRename.draft = input.value; });
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") { event.preventDefault(); this.saveTaskRename(task); }
        else if (event.key === "Escape") { event.preventDefault(); this.cancelTaskRename(task); }
      });
      // Blur neither commits nor cancels: a stray tap must not save a
      // half-typed name. Save, Enter, Cancel and Escape end the edit.
      return input;
    }

    // A rename that has not settled holds the task (taskRowControls).
    beginTaskRename(task) {
      if (this.taskRenameUnsettled(task.id)) return;
      this.taskRename = { taskId: task.id, draft: task.title };
      this.renderTasks();
      const input = this.taskRowElement(task.id)?.querySelector(".task-rename-input");
      input?.focus({ preventScroll: true });
      input?.select?.();
    }

    // Ending the edit also answers the notice of a refused title.
    cancelTaskRename(task) {
      if (this.taskRename?.taskId !== task.id) return;
      this.taskRename = null;
      this.notice.clearNotice(TASK_TITLE_NOTICE);
      this.renderTasks();
      this.focusTaskControl(task.id, ".task-rename");
    }

    // An unchanged title cancels without an intent. Rename follows the
    // composer: a blank draft is refused with the composer's notice, and any
    // other draft is sent as typed, because edge spaces are part of a title.
    // From the end of the edit until the rename settles, the task, and the
    // task it merges into once Core names it, take no new rename or delete
    // (taskRenameUnsettled), so a later action cannot overtake the rename
    // while it waits for its turn (R55-W11). Their controls open again when
    // it settles, whatever the outcome. Only the end of a commit opens the
    // edit again (reopenTaskRename), so a second commit of the task can only
    // follow the first.
    async commitTaskRename(task) {
      const edit = this.taskRename;
      if (!edit || edit.taskId !== task.id) return false;
      const title = edit.draft;
      if (title === task.title || title.trim() === "") return this.endUnsentTaskRename(task, title);
      const rename = { taskId: task.id, renamedTaskId: null, sent: false, blankTitleNotice: this.blankTaskTitleNotice };
      this.taskRenamesInFlight.add(rename);
      try { return await this.settleTaskRename(task, title, rename); }
      finally { this.settleTaskRenameHold(rename); }
    }

    // Ends an edit whose title is not sent: unchanged, or blank.
    endUnsentTaskRename(task, title) {
      this.cancelTaskRename(task);
      if (title === task.title) return false;
      this.showBlankTaskTitleNotice();
      return false;
    }

    // Each blank-title notice is a new attempt with a new token, so a rename
    // committed before it does not answer it (answerBlankTaskTitle).
    showBlankTaskTitleNotice() {
      this.blankTaskTitleNotice = {};
      this.notice.showNotice(this.use.tr("notice.taskPrintable", {}, "Enter a printable task name."), { kind: TASK_BLANK_TITLE_NOTICE });
    }

    // An add records the token when it is submitted, as a rename does when it
    // is committed, so an add that lands late answers only a blank-title
    // notice shown before it was submitted (R55-W19).
    taskTitleAttempt() {
      return { blankTitleNotice: this.blankTaskTitleNotice };
    }

    // A title that Core refuses is not sent: the edit opens again with it.
    // After every wait the commit continues only in the workspace and account
    // it started in (renameScope).
    async settleTaskRename(task, title, rename) {
      const scope = this.renameScope();
      this.cancelTaskRename(task);
      // A row kept only for the edit is gone now, and the render moved focus
      // to a neighbour; presentRemovedTask moves it on if the person did not.
      // Later renders rebuild that neighbour's row, so the control is kept by
      // its class and task (taskControlAt), not by its node (R55-W12 V1).
      const endFocus = this.taskRowElement(task.id) ? null : this.taskControlAt(this.document.activeElement);
      const identity = await this.renamedTaskIdentity(title);
      if (!this.renameScopeCurrent(scope)) return false;
      if (identity.refusal) return this.reopenRefusedTaskRename(task, title, identity.refusal);
      rename.renamedTaskId = identity.id;
      this.showTaskRenameHold(identity.id);
      if (!await this.confirmTaskMerge(task, title, identity.id, scope, endFocus)) return false;
      await this.flushTaskDeletion();
      if (!this.renameScopeCurrent(scope)) return false;
      return this.sendCommittedTaskRename(task, title, rename, scope, endFocus);
    }

    // A rename of the task, or a rename onto it, was committed and has not
    // settled yet.
    taskRenameUnsettled(taskId) {
      return Array.from(this.taskRenamesInFlight)
        .some((rename) => rename.taskId === taskId || rename.renamedTaskId === taskId);
    }

    // The rename settled, sent or not: its tasks' controls open again unless
    // another rename holds them. A sent rename settles as soon as the intent
    // does, so the next action on the renamed task can follow at once.
    settleTaskRenameHold(rename) {
      this.taskRenamesInFlight.delete(rename);
      for (const taskId of [rename.taskId, rename.renamedTaskId]) this.showTaskRenameHold(taskId);
    }

    // Shows the actions of the task's row closed or open, as
    // taskRenameUnsettled says, in place: a render would rebuild the rows and
    // move focus off the node the rename's own render put it on.
    showTaskRenameHold(taskId) {
      const unsettled = this.taskRenameUnsettled(taskId);
      const buttons = this.taskRowElement(taskId)?.querySelectorAll(".task-focus, .task-rename, .task-delete") || [];
      for (const button of buttons) {
        if (unsettled) button.setAttribute("aria-disabled", "true");
        else button.removeAttribute("aria-disabled");
      }
    }

    // The task control `element` is, by its class and its row's task, or null
    // for any other element.
    taskControlAt(element) {
      const control = TASK_CONTROLS.find((name) => element?.classList?.contains(name));
      const taskId = control ? element.closest(".task-row")?.dataset.taskId : null;
      return taskId ? { control, taskId } : null;
    }

    // Core refuses the rename of a task that another device deleted or
    // renamed after the edit began (TaskRemovedError). That refusal is
    // presented, not reported; every other rejection reaches saveTaskRename.
    async sendCommittedTaskRename(task, title, rename, scope, endFocus) {
      try { return await this.sendTaskRename(task, title, rename); }
      catch (error) {
        if (error?.name !== "TaskRemovedError") throw error;
        return this.presentRemovedTask(task, scope, endFocus);
      }
    }

    // The edited task left the workspace: it was deleted, or renamed, which
    // gives it a new identity, elsewhere. The new name cannot be saved, so
    // the notice (an assertive live region) names the task and says why.
    // Focus goes to the task field when it was lost (<body>) or still is
    // where the end of the edit put it (`endFocus`, a neighbour's Delete),
    // because Space or Enter there would act on another task; the task field
    // starts nothing and is where the task can be added again. Focus the
    // person moved, or another open edit, keeps it. A commit whose scope
    // ended presents nothing (renameScope). Resolves the commit as not renamed.
    presentRemovedTask(task, scope, endFocus) {
      const { use, document, elements } = this;
      if (!this.renameScopeCurrent(scope)) return false;
      this.notice.showNotice(use.tr("notice.taskRemovedElsewhere", { title: task.title },
        `Task \u201c${task.title}\u201d was deleted or renamed elsewhere, for example on another device, so the new name was not saved.`), { kind: TASK_NOTICE });
      const active = document.activeElement;
      const focusUnchosen = active === document.body || sameTaskControl(this.taskControlAt(active), endFocus);
      const field = taskEntryTarget(document, elements);
      if (!this.taskRename && focusUnchosen) field?.focus({ preventScroll: true });
      return false;
    }

    // The workspace owner and the signed-in account a rename was committed
    // in, captured together before its first wait. Core's identity answer, the
    // merge question and a pending delete can each outlive them (sign-out,
    // another account). A commit whose scope ended sends nothing and opens no
    // edit, because the task id and the draft belong to the old workspace and
    // an editor opened now would record the new owner (keptTaskRenameRow).
    renameScope() {
      return { ownerId: this.use.workspaceOwnerId(), account: this.use.captureAccountContext() };
    }

    // The owner first, then the account: sign-out cleanup ends the account's
    // scope without a new owner (a sign-out marker from another tab, or the
    // database closed by cleanup).
    renameScopeCurrent(scope) {
      if (scope.ownerId !== this.use.workspaceOwnerId()) return false;
      return accountOperation.isCurrent(scope.account);
    }

    // The task that a rename onto `renamedTaskId` would merge into: another
    // task the list shows. Core's identity decides, never the raw titles. A
    // title that maps to the task's own identity merges nothing. A task whose
    // delete waits for Undo is not shown; the rename flushes that delete
    // first, as adding the title again would.
    taskMergeTarget(task, renamedTaskId) {
      if (renamedTaskId === task.id) return null;
      return this.visibleTasks().find((candidate) => candidate.id === renamedTaskId) || null;
    }

    // A rename that merges two tasks waits for the person's answer, before
    // anything is sent or recorded. Merge puts focus back on the task's Rename
    // button, so the rename's render moves it to the merged row
    // (sendTaskRename). Cancel sends nothing and opens the edit again with the
    // typed title. A commit whose scope (renameScope) ended meanwhile gets
    // neither. A task that the workspace no longer has, before
    // the question or while it was open (another device deleted or renamed
    // it), is not asked about or sent: Core would refuse the rename, and the
    // person is told as for a send that Core refused (presentRemovedTask).
    async confirmTaskMerge(task, title, renamedTaskId, scope, endFocus) {
      const existing = this.taskMergeTarget(task, renamedTaskId);
      if (!existing) return true;
      if (this.taskLeftWorkspace(task)) return this.presentRemovedTask(task, scope, endFocus);
      const merge = await this.mergeQuestion.ask(task.title, existing.title, scope.account);
      if (!this.renameScopeCurrent(scope)) return false;
      if (this.taskLeftWorkspace(task)) return this.presentRemovedTask(task, scope, endFocus);
      if (!merge) return this.reopenTaskRename(task, title, null);
      this.focusTaskControl(task.id, ".task-rename");
      return true;
    }

    // The stored workspace no longer has the task: it was deleted, or renamed
    // to a new identity. A delete waiting for Undo keeps it there.
    taskLeftWorkspace(task) {
      return !this.state.tasks.some((candidate) => candidate.id === task.id);
    }

    // A refused title is the person's to correct, so nothing is reported and
    // no rename is in flight. The notice names the cause, and the editor opens
    // again with the typed title, marked invalid.
    reopenRefusedTaskRename(task, title, refusal) {
      const [key, sentence] = TASK_TITLE_REFUSAL_NOTICE[refusal];
      this.notice.showNotice(this.use.tr(key, {}, sentence), { kind: TASK_TITLE_NOTICE });
      return this.reopenTaskRename(task, title, refusal);
    }

    // Opens the edit again with the typed title; `refusal` marks it invalid.
    // Focus goes to its end unless the person moved it out of the row or
    // opened another edit meanwhile. Resolves the commit as not renamed.
    reopenTaskRename(task, title, refusal) {
      const { document } = this;
      const row = this.taskRowElement(task.id);
      if (this.taskRename || !row) return false;
      const active = document.activeElement;
      const focusOnTask = active === document.body || row.contains(active);
      this.taskRename = { taskId: task.id, draft: title, refusal };
      this.renderTasks();
      const input = this.taskRowElement(task.id)?.querySelector(".task-rename-input");
      if (!focusOnTask || !input) return false;
      input.focus({ preventScroll: true });
      // The notice moves the page down; the nearest scroll keeps the focused
      // input clear of the sticky bars, as for a rejected duration.
      input.scrollIntoView?.({ block: "nearest" });
      return false;
    }

    // The one place a rename is sent and settles. Rename replaces the task
    // identity, so the task's row is a new row. While the rename is in flight
    // a render moves focus from a control of the old row to the same control
    // of the row with the new identity (focusedTaskControl). Only a sent
    // rename moves it, and its entry is removed when the intent settles,
    // whatever the outcome, so it can move focus neither before the rename is
    // sent nor after it settled.
    async sendTaskRename(task, title, rename) {
      rename.sent = true;
      try {
        const renamed = await this.use.renameTask(task, title);
        if (renamed && rename.renamedTaskId && rename.renamedTaskId !== task.id && this.board?.plans?.[task.id]
          && typeof this.syncStorage?.planDay === "function") {
          await this.mutateDayPlan({ type: "rename", taskId: task.id, newTaskId: rename.renamedTaskId });
        }
        return this.answerBlankTaskTitle(rename, renamed);
      } finally { this.settleTaskRenameHold(rename); }
    }

    // A rename that landed saved a printable title, so it answers the
    // blank-title notice if that notice was shown before the rename was
    // committed, whichever task it named. A saved add answers it the same way
    // (taskTitleAttempt). A notice shown later answers a later
    // attempt, and a rename that was refused or failed answers nothing. Every
    // other notice stays: those of the shared task kind (TASK_NOTICE) may name
    // another task or a delete, and a refused title (TASK_TITLE_NOTICE)
    // belongs to an edit that is open again. Dismissing hides the alert
    // region, so it announces nothing more. Resolves as the rename did.
    answerBlankTaskTitle(rename, renamed) {
      if (renamed && rename.blankTitleNotice === this.blankTaskTitleNotice) this.notice.clearNotice(TASK_BLANK_TITLE_NOTICE);
      return renamed;
    }

    // The identities that sent renames in flight give the task, oldest first.
    renamedTaskIds(taskId) {
      return Array.from(this.taskRenamesInFlight)
        .filter((rename) => rename.sent && rename.taskId === taskId).map((rename) => rename.renamedTaskId);
    }

    // The one place that classifies Core's answer for a rename title. Core
    // refuses a title that is empty after normalization or longer than its
    // byte limit; such a title has no identity, and `refusal` names which of
    // the two it is. Any other failure rejects, and saveTaskRename reports it.
    async renamedTaskIdentity(title) {
      try { return { id: (await this.use.sharedTaskIdentity(title)).id, refusal: null }; }
      catch (error) {
        const refusal = refusedTaskTitle(error);
        if (!refusal) throw error;
        return { id: null, refusal };
      }
    }

    // Save and Enter end the edit here. A title that Core refuses opens it
    // again and is not reported. A rename that the intent refuses is
    // reported there and resolves false; one that rejects is reported here.
    saveTaskRename(task) {
      return this.commitTaskRename(task).catch((error) => this.reportRejectedTaskRename(error, task));
    }

    // The rename was not sent, so the task keeps its old name.
    reportRejectedTaskRename(error, task) {
      const { use } = this;
      this.host.console.warn("Pomodorough task rename failed:", error);
      reportFrontendError(error, "actions.task.save-failed");
      const failure = use.tr("notice.taskSaveFailed", {}, "Task change could not be saved.");
      this.notice.showNotice(use.tr("notice.tryAgainAfter", { failure }, `${failure} Try again.`),
        { kind: TASK_NOTICE, subject: { intent: "renameTask", taskId: task.id } });
      return false;
    }

    allTaskRows() {
      const { elements } = this;
      return [elements.taskList, elements.laterTaskList, elements.doneTaskList]
        .filter(Boolean)
        .flatMap((list) => Array.from(list.children));
    }

    taskRowElement(taskId) {
      return this.allTaskRows().find((row) => row.dataset?.taskId === taskId) || null;
    }

    deferTaskDeletion(task) {
      // A rename that has not settled holds the task (taskRowControls).
      if (this.taskRenameUnsettled(task.id)) return Promise.resolve(false);
      // A second delete flushes the first immediately; only one undo is open.
      const flushed = this.flushTaskDeletion();
      this.pendingTaskDeletion = { taskId: task.id, title: task.title, ownerId: this.use.workspaceOwnerId() };
      // Written before any asynchronous step: a page that unloads inside the
      // undo window leaves this marker for the next startup to replay.
      this.use.markPendingTaskDeletion(task);
      this.renderTasks();
      this.showUndoToast(task.title);
      return flushed;
    }

    // Flushing is idempotent: the first caller sends the delete, later callers
    // resolve false. Callers must not report the result as their own; it is
    // the delete's outcome. The promise never rejects, so pagehide, a hidden
    // page, a screen change, Dismiss, a rename and an account action can all
    // flush without a catch of their own.
    flushTaskDeletion() {
      const pending = this.pendingTaskDeletion;
      if (!pending) return Promise.resolve(false);
      this.pendingTaskDeletion = null;
      this.hideUndoToast();
      this.taskDeletionSettling = this.completeTaskDeletion(pending)
        .catch((error) => this.reportRejectedTaskDeletion(error, pending));
      return this.taskDeletionSettling;
    }

    // A delete that rejects instead of resolving false is reported once here.
    // Its row is already back (completeTaskDeletion), so the notice says the
    // task was not deleted.
    reportRejectedTaskDeletion(error, pending) {
      const { use } = this;
      this.host.console.warn("Pomodorough task delete failed:", error);
      reportFrontendError(error, "actions.task.save-failed");
      const failure = use.tr("notice.taskDeleteFailed", {}, "Task could not be deleted.");
      this.notice.showNotice(use.tr("notice.tryAgainAfter", { failure }, `${failure} Try again.`),
        { kind: TASK_NOTICE, subject: { intent: "deleteTask", taskId: pending.taskId } });
      return false;
    }

    // A refused delete leaves the task in the workspace, so its row is shown
    // again. Owner fence: a delete deferred in one workspace is never sent in
    // another; it is dropped with its marker.
    // A delete that settles clears its marker, whatever the outcome and even
    // while the page is hidden: a saved delete needs no replay, and a refused
    // or failed one has shown its notice with the row back, so a later replay
    // would delete the task without a word, perhaps while another tab runs a
    // focus on it. Only a page that dies before the delete settles leaves a
    // marker, which the next startup or foreground replays.
    async completeTaskDeletion(pending) {
      if (pending.ownerId !== this.use.workspaceOwnerId()) {
        this.use.clearPendingTaskDeletion(pending.taskId);
        return false;
      }
      let deleted = false;
      try {
        deleted = await this.use.deleteTask({ id: pending.taskId, title: pending.title });
        return deleted;
      } finally {
        this.use.clearPendingTaskDeletion(pending.taskId);
        if (deleted !== true) this.renderTasks();
      }
    }

    // The undo window belongs to the workspace it was opened in. When the
    // workspace owner changes under it (sign-out in another tab, an expired
    // session, another account) the window closes and nothing is deleted.
    dropForeignTaskDeletion() {
      const pending = this.pendingTaskDeletion;
      if (!pending || pending.ownerId === this.use.workspaceOwnerId()) return;
      this.pendingTaskDeletion = null;
      this.use.clearPendingTaskDeletion(pending.taskId);
      this.hideUndoToast();
    }

    // Sign-out and account deletion replace the workspace. A task delete
    // inside its undo window, or still being saved, completes first, so
    // sign-out counts it with the changes that wait to sync instead of
    // discarding it. A delete that fails does not hold the account action back.
    afterTaskDeletion(action) {
      const settling = this.pendingTaskDeletion ? this.flushTaskDeletion() : this.taskDeletionSettling;
      if (!settling) return action();
      // The settling delete never rejects (flushTaskDeletion reports a
      // rejection once), so it cannot reject the account action.
      return settling.then(() => action());
    }

    // Dismiss ends the undo window without Undo. The toast and its buttons
    // leave the page, so focus returns to the task field.
    dismissTaskDeletion() {
      const focusWasInToast = this.elements.undoToast?.contains(this.document.activeElement) === true;
      const flushed = this.flushTaskDeletion();
      if (focusWasInToast) taskEntryTarget(this.document, this.elements)?.focus?.({ preventScroll: true });
      return flushed;
    }

    undoTaskDeletion() {
      const pending = this.pendingTaskDeletion;
      if (!pending) return false;
      this.pendingTaskDeletion = null;
      this.use.clearPendingTaskDeletion(pending.taskId);
      this.hideUndoToast();
      this.renderTasks();
      this.focusTaskControl(pending.taskId, ".task-delete");
      return true;
    }

    showUndoToast(title) {
      const { use, elements } = this;
      if (!elements.undoToast || !elements.undoToastText) return;
      // The status region is exposed before its text changes, so the change
      // is announced; the hint names the Undo action for screen readers.
      elements.undoToast.hidden = false;
      elements.undoToastText.textContent = use.tr("tasks.deletedNamed", { title }, `Deleted \u201c${title}\u201d`);
      if (elements.undoToastHint) {
        elements.undoToastHint.textContent = use.tr("tasks.undoAvailable", {}, "Undo is available.");
      }
      reserveScrollEdge(this.document, "scrollPaddingTop", elements.noticeStack);
    }

    hideUndoToast() {
      const { elements } = this;
      if (!elements.undoToast) return;
      elements.undoToast.hidden = true;
      if (elements.undoToastText) elements.undoToastText.textContent = "";
      if (elements.undoToastHint) elements.undoToastHint.textContent = "";
      reserveScrollEdge(this.document, "scrollPaddingTop", elements.noticeStack);
    }

    loadBoard() {
      if (!this.boardToggle || !taskPlanning || !historyView || !this.syncStorage?.guardedMutation
        || !this.use.captureAccountContext) return;
      const ownerId = this.use.workspaceOwnerId?.() ?? null;
      if (this.boardOwner !== ownerId) {
        this.boardOwner = ownerId;
        this.expandedActions = new Set();
        this.board = null;
        this.backlogCollapsed = this.expanded = false;
        this.boardToggle.hidden = true;
        if (this.backlogToggle) this.backlogToggle.hidden = true;
        if (this.search) this.search.value = "";
      }
      const stored = this.state.taskPlanning;
      if (stored?.ownerId === ownerId) {
        this.board = { ...stored, done: Object.values(stored.edits).filter((row) => row.done).map((row) => row.taskId) };
        if (!stored.planAdopted && this.state.tasks.length && !this.loadingBoard
          && !this.use.controlsBlocked() && typeof this.syncStorage?.planDay === "function") {
          this.loadingBoard = true;
          this.adoptDayPlan().finally(() => { this.loadingBoard = false; });
        }
      } else {
        this.board = null;
        if (this.loadingBoard || this.use.controlsBlocked()) return;
        this.loadingBoard = true;
        this.saveBoard().finally(() => { this.loadingBoard = false; });
      }
    }

    isPlannedToday(taskId) {
      if (!this.board) return false;
      if (this.dayPlan) return this.dayPlan.today.some((row) => row.taskId === taskId);
      if (this.board.planAdopted) return false;
      return this.board.pins?.[taskId] === historyView?.dayKey();
    }

    taskEstimate(taskId) {
      if (!this.board) return null;
      const planEstimate = this.board.plans?.[taskId]?.estimate;
      if (planEstimate != null) return planEstimate;
      return this.board.planAdopted ? null : (this.board.estimates?.[taskId] ?? null);
    }

    computeDayPlan(tasks) {
      if (!this.board || typeof this.syncStorage?.planDay !== "function") return null;
      return taskPlanning.dayPlanList(this.syncStorage, this.board, tasks, historyView.dayKey());
    }

    async adoptDayPlan() {
      if (this.use.controlsBlocked()) return false;
      const context = this.use.captureAccountContext();
      try {
        await taskPlanning.adopt(this, context, historyView.dayKey());
        context.assertCurrent();
        this.renderTasks();
        return true;
      } catch (error) {
        if (error.name === "AccountOwnershipError") return false;
        this.host.console.warn("Task plan adoption unavailable", error.name);
        return false;
      }
    }

    async mutateDayPlan(action) {
      if (this.use.controlsBlocked()) return false;
      const context = this.use.captureAccountContext();
      try {
        await taskPlanning.mutatePlan(this, context, action, historyView.dayKey());
        context.assertCurrent();
        this.renderTasks();
        return true;
      } catch (error) {
        if (error.name === "AccountOwnershipError") return false;
        this.host.console.warn("Task plan storage unavailable", error.name);
        this.notice.showNotice(this.use.tr("tasks.boardFailure", {}, "Task planning could not be saved. Check browser storage and retry."));
        return false;
      }
    }

    async saveBoard(change) {
      if (this.use.controlsBlocked()) return false;
      const context = this.use.captureAccountContext();
      try {
        await taskPlanning.update(this, context, change);
        context.assertCurrent();
        this.renderTasks();
        return true;
      } catch (error) {
        if (error.name === "AccountOwnershipError") return false;
        this.host.console.warn("Task board storage unavailable", error.name);
        this.notice.showNotice(this.use.tr("tasks.boardFailure", {}, "Task planning could not be saved. Check browser storage and retry."));
        return false;
      }
    }

    visibleTasks() {
      const pendingId = this.pendingTaskDeletion?.taskId;
      const tasks = this.state.tasks.filter((task) => task.id !== pendingId);
      if (!this.board || typeof this.syncStorage?.planDay === "function" || this.board.planAdopted) return tasks;
      const ranks = new Map(this.board.order.map((id, rank) => [id, rank]));
      return tasks.sort((a, b) => (ranks.get(a.id) ?? Infinity) - (ranks.get(b.id) ?? Infinity));
    }

    focusedTaskControl() {
      const { document } = this;
      const active = document.activeElement;
      const control = TASK_CONTROLS.find((name) => active?.classList?.contains(name));
      if (!control) return null;
      const rows = this.allTaskRows();
      const index = rows.findIndex((row) => row.contains(active));
      if (index < 0) return null;
      const candidates = [...rows.slice(index), ...rows.slice(0, index).reverse()].map((row) => row.dataset.taskId);
      const taskIds = [candidates[0], ...this.renamedTaskIds(candidates[0]), ...candidates.slice(1)];
      return { active, control, taskIds: taskIds.filter(Boolean) };
    }

    restoreTaskControlFocus(focus, blocked) {
      const { document, elements } = this;
      if (!focus || blocked || elements.todayScreen?.hidden || elements.tasksScreen?.hidden) return;
      if (document.activeElement !== document.body && document.activeElement !== focus.active) return;
      const rows = new Map(this.allTaskRows().map((row) => [row.dataset.taskId, row]));
      const taskId = focus.taskIds.find((id) => rows.has(id));
      const row = taskId ? rows.get(taskId) : null;
      const fallback = taskEntryTarget(document, elements);
      const target = row?.querySelector(`.${focus.control}`) || row?.querySelector(".task-delete") || fallback;
      if (target?.closest?.(".task-extra[hidden]")) {
        this.expandedActions ??= new Set();
        this.expandedActions.add(taskId);
        row.querySelector(".task-more")?.click();
      }
      if (!target || target.disabled || target.closest?.("[hidden], [inert]")) return;
      target.focus({ preventScroll: true });
    }

    taskGroups(tasks) {
      this.dayPlan = null;
      if (!this.board) return { today: tasks.map((task) => ({ task, carried: false })), later: [], done: [] };
      const doneSet = new Set(this.board.done);
      const byId = new Map(tasks.map((task) => [task.id, task]));
      const done = tasks.filter((task) => doneSet.has(task.id)).map((task) => ({ task }));
      if (typeof this.syncStorage?.planDay === "function") {
        this.dayPlan = this.computeDayPlan(tasks);
        const today = this.dayPlan.today
          .map((row) => ({ task: byId.get(row.taskId), carried: row.carried, estimate: row.estimate }))
          .filter((item) => item.task);
        const later = this.dayPlan.later
          .map((row) => ({ task: byId.get(row.taskId), day: row.day, estimate: row.estimate }))
          .filter((item) => item.task);
        return { today, later, done };
      }
      const todayKey = historyView.dayKey();
      const open = tasks.filter((task) => !doneSet.has(task.id));
      return {
        today: open.filter((task) => this.board.pins[task.id] === todayKey).map((task) => ({ task, carried: false })),
        later: open.filter((task) => this.board.pins[task.id] !== todayKey).map((task) => ({ task, day: null })),
        done
      };
    }

    buildSectionRows(entries, section, blocked, kept, summaries, totals) {
      return entries.map((entry, index) => {
        const task = entry.task;
        const estimate = entry.estimate ?? this.taskEstimate(task.id);
        const stats = (estimate ? totals : summaries).get(task.id);
        const summary = { count: 0, durationMs: 0, ...stats, estimate };
        if (kept?.dataset.taskId === task.id) {
          this.refreshKeptTaskMarks(kept, summary);
          return kept;
        }
        const meta = {
          section, carried: Boolean(entry.carried), day: entry.day || null,
          canMoveUp: section === "today" && index > 0,
          canMoveDown: section === "today" && index < entries.length - 1
        };
        return this.taskListItem(task, summary, blocked, meta);
      });
    }

    renderTasks() {
      const { use, elements } = this;
      this.dropForeignTaskDeletion();
      this.mergeQuestion?.closeForeignQuestion();
      const focus = this.focusedTaskControl();
      const blocked = use.controlsBlocked();
      this.loadBoard();
      const tasks = this.visibleTasks();
      if (this.estimate && (!accountOperation.isCurrent(this.estimate.context)
        || !tasks.some((task) => task.id === this.estimate.task.id))) this.closeEstimate(this.estimate, false);
      const kept = this.keptTaskRenameRow();
      const groups = this.taskGroups(tasks);
      const summaries = tasks.length === 0 ? new Map() : this.taskSummariesToday();
      const totals = this.board ? historyView.focusSummary(this.state.history).tasks : null;
      const todayRows = this.buildSectionRows(groups.today, "today", blocked, kept, summaries, totals);
      const laterRows = this.buildSectionRows(groups.later, "later", blocked, kept, summaries, totals);
      const doneRows = this.expanded ? this.buildSectionRows(groups.done, "done", blocked, kept, summaries, totals) : [];
      if (kept && ![...todayRows, ...laterRows, ...doneRows].includes(kept)) {
        this.reinsertRemovedRenameRow(kept, todayRows, laterRows, doneRows);
      }
      this.placeSectionList(elements.taskList, todayRows.length ? todayRows : [this.emptyTaskListItem()], kept);
      if (elements.laterPlanSection) elements.laterPlanSection.hidden = laterRows.length === 0;
      if (elements.laterTaskList) this.placeSectionList(elements.laterTaskList, laterRows, kept);
      this.renderDoneSection(groups.done.length, doneRows, kept);
      this.restoreTaskControlFocus(focus, blocked);
    }

    renderDoneSection(doneCount, doneRows, kept) {
      const { elements, use } = this;
      if (elements.donePlanSection) elements.donePlanSection.hidden = doneCount === 0;
      if (this.boardToggle) {
        this.boardToggle.hidden = doneCount === 0;
        this.boardToggle.setAttribute("aria-expanded", String(Boolean(this.expanded)));
        setTextOnChange(this.boardToggle, use.tr("tasks.doneCount", { count: doneCount }, `${doneCount} done`), false);
      }
      if (elements.doneTaskList) {
        elements.doneTaskList.hidden = !this.expanded || doneCount === 0;
        this.placeSectionList(elements.doneTaskList, doneRows, kept);
      }
    }

    placeSectionList(list, rows, kept) {
      if (!list) return;
      const shown = this.shownSectionRows(list, rows);
      const positions = taskPositions(list, shown);
      this.placeTaskRowsIn(list, shown, kept);
      animateTasks(positions, shown, kept);
    }

    shownSectionRows(list, rows) {
      const shown = new Map(Array.from(list.children).map((row) => [row.dataset.taskId ?? "", row]));
      return rows.map((row) => {
        const current = shown.get(row.dataset.taskId ?? "");
        return current?.isEqualNode(row) ? current : row;
      });
    }

    placeTaskRowsIn(list, rows, kept) {
      const placed = new Set(rows);
      if (!Array.from(list.children).some((row) => placed.has(row))) {
        list.replaceChildren(...rows);
        return;
      }
      for (const node of Array.from(list.childNodes)) if (!placed.has(node)) node.remove();
      const anchor = kept && rows.includes(kept) ? rows.indexOf(kept) : -1;
      this.placeRowsBeforeAnchor(rows, anchor);
      this.placeRowsAfterAnchor(list, rows, anchor);
    }

    reinsertRemovedRenameRow(kept, todayRows, laterRows, doneRows) {
      const { elements } = this;
      const target = kept.parentNode === elements.laterTaskList ? laterRows
        : (kept.parentNode === elements.doneTaskList ? doneRows : todayRows);
      const siblings = Array.from(kept.parentNode?.children || []);
      const index = siblings.indexOf(kept);
      target.splice(Math.max(0, Math.min(index < 0 ? 0 : index, target.length)), 0, kept);
    }

    // The row of the open rename editor. Every render keeps this row as it
    // is, so the input keeps its value, selection, caret and IME composition
    // while the rest of the list is rebuilt around it. An editor made in
    // another workspace (sign-out, another account) is closed instead.
    keptTaskRenameRow() {
      const row = this.taskRename ? this.taskRowElement(this.taskRename.taskId) : null;
      if (!row?.querySelector(".task-rename-input")) return null;
      if (this.taskRenameOwnerId === this.use.workspaceOwnerId()) return row;
      this.taskRename = null;
      return null;
    }

    // Walks up from the kept row, putting each row directly above the next.
    placeRowsBeforeAnchor(rows, anchor) {
      for (let index = anchor - 1; index >= 0; index -= 1) {
        if (rows[index].nextSibling !== rows[index + 1]) rows[index + 1].before(rows[index]);
      }
    }

    // Walks down from the kept row (or from the top when no row is kept),
    // putting each row directly below the previous one.
    placeRowsAfterAnchor(list, rows, anchor) {
      for (let index = anchor + 1; index < rows.length; index += 1) {
        const row = rows[index];
        const previous = rows[index - 1];
        if (!previous) {
          if (list.firstChild !== row) list.prepend(row);
        } else if (previous.nextSibling !== row) previous.after(row);
      }
    }

    taskSummariesToday() {
      if (!this.state.ready) return new Map();
      const rows = this.use.getWorkspaceReadModel().tasks.completedFocusTodayByTask;
      return new Map(Object.entries(rows).map(([id, row]) => [id,
        { count: row.count, durationMs: row.elapsedMs }]));
    }

    formatTaskDuration(durationMs) {
      const { use } = this;
      const totalMinutes = Math.round(Math.max(0, durationMs) / 60000);
      const hours = Math.floor(totalMinutes / 60);
      const minutes = totalMinutes % 60;
      if (durationMs > 0 && durationMs < 60000) {
        const count = Math.ceil(durationMs / 1000);
        return use.tr("duration.secondsShort", { count }, `${count} s`);
      }
      if (!hours) return use.tr("duration.minutesShort", { count: minutes }, `${minutes} min`);
      if (!minutes) return use.tr("duration.hoursShort", { count: hours }, `${hours} hr`);
      return use.tr(
        "duration.hoursMinutesShort", { hours, minutes }, `${hours} hr ${minutes} min`
      );
    }

    formatHistoryDate(value) {
      const { use } = this;
      const date = new Date(value);
      if (!value || Number.isNaN(date.getTime())) return use.tr(
        "history.timeNotRecorded", {}, "Time not recorded"
      );
      return new Intl.DateTimeFormat(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      }).format(date);
    }
  }

  class AccountView extends ViewPart {
    actions() {
      return super.actions([
        "renderProfile", "hideUnreachableAvatar", "renderSyncStatus", "runSyncAttention", "openSettings",
        "renderConflict", "renderBootstrapDialog",
        "resetBootstrapChoice", "focusBootstrapDialog", "refocusBootstrapAfterCancel"
      ]);
    }

    renderProfile() {
      const { state, use, elements } = this;
      const signedIn = Boolean(state.user) && !state.localOnly && !state.logoutRecoveryRequired;
      elements.profile.hidden = !signedIn;
      const enable = this.document?.getElementById?.("enableSync");
      if (enable) enable.hidden = !state.localOnly;
      const wordmark = state.localOnly && this.document?.querySelector?.(".wordmark");
      if (wordmark) wordmark.href = "/app?local=1";
      // Delete account sits in the rail Account section and follows the
      // masthead profile visibility.
      elements.accountSection.hidden = !signedIn;
      if (!signedIn) return;
      const avatarUrl = state.user.avatarUrl;
      if (avatarUrl && avatarUrl !== this.unreachableAvatarUrl) {
        elements.profileAvatar.src = avatarUrl;
        elements.profileAvatar.alt = use.tr("account.profilePhoto", {}, "Account profile photo");
        elements.profileAvatar.hidden = false;
      } else {
        elements.profileAvatar.removeAttribute("src");
        elements.profileAvatar.hidden = true;
      }
    }

    // The provider photo link can fail offline or after the provider revokes
    // it. Without this the masthead keeps a broken-image glyph until the next
    // sign-in, so remember the failed URL and keep the avatar hidden until the
    // session carries a different one.
    hideUnreachableAvatar() {
      const { state, elements } = this;
      this.unreachableAvatarUrl = state.user?.avatarUrl ?? null;
      elements.profileAvatar.removeAttribute("src");
      elements.profileAvatar.hidden = true;
    }

    pendingCount() {
      const { state } = this;
      return state.pending.length + state.pendingTaskOperations.length
        + state.pendingDurationOperations.length + state.pendingAutoStartOperations.length
        + state.pendingSelectedTaskOperations.length
        + (state.tasks || []).filter((task) => state.taskPlanning?.pending?.[task.id]).length
        + Object.keys(state.taskPlanning?.pendingPlans || {}).length;
    }

    renderSyncStatus() {
      const { state, use, elements, host } = this;
      const count = this.pendingCount();
      let syncState = "synced";
      let label = use.tr("sync.inSync", {}, "In sync");
      if (state.localOnly && !state.conflict && !state.bootstrapBlocked && !state.workspaceBlocked && state.ready) {
        syncState = "local";
        label = use.tr("sync.saved", {}, "Saved on this device");
      } else if (!host.navigator.onLine) {
        syncState = "offline";
        label = count ? use.tr("sync.offlineQueued", { count }, `Offline / ${count} queued`)
          : use.tr("sync.offlineLocal", {}, "Offline / local");
      } else if (state.bootstrapSubmitting) {
        syncState = "syncing";
        label = use.tr("sync.resolvingHistory", {}, "Resolving history");
      } else if (state.bootstrapError || state.bootstrapLimitError) {
        syncState = "error";
        label = use.tr("sync.historyChoiceNeeded", {}, "History choice needed");
      } else if (state.bootstrapBlocked) {
        syncState = "loading";
        label = state.bootstrapPlan?.mode === "choose"
          ? use.tr("sync.chooseHistory", {}, "Choose history")
          : use.tr("sync.checkingHistory", {}, "Checking history");
      } else if (state.conflict) {
        syncState = "conflict";
        label = count ? use.tr("sync.conflictQueued", { count }, `Conflict / ${count} queued`)
          : use.tr("sync.conflict", {}, "Conflict");
      } else if (state.syncing) {
        syncState = "syncing";
        label = use.tr("sync.syncing", {}, "Syncing");
      } else if (state.retrying) {
        syncState = "error";
        label = count ? use.tr("sync.retryingQueued", { count }, `Retrying / ${count} queued`)
          : use.tr("sync.retrying", {}, "Retrying sync");
      } else if (count) {
        syncState = "loading";
        label = use.tr("sync.waiting", { count }, `${count} waiting to sync`);
      } else if (!state.ready) {
        syncState = "loading";
        label = use.tr("sync.checking", {}, "Checking sync");
      }
      if (syncState === "synced" && Date.now() - state.lastSyncAt < 60_000) {
        label = use.tr("sync.justNow", {}, "Synced just now");
      }
      this.showSyncStatus(syncState, label);
    }

    // The status is a status region in Settings: an unchanged state writes
    // nothing. It no longer sits in the notice stack, so it reserves no
    // scroll edge.
    showSyncStatus(syncState, label) {
      const { syncStatus, syncStatusText } = this.elements;
      if (syncStatus.dataset.state !== syncState) syncStatus.dataset.state = syncState;
      setTextOnChange(syncStatusText, label);
      this.renderSyncDetails();
      this.renderSyncAttention();
    }

    // Settings, section Sync: the healthy states live here, never on the page.
    renderSyncDetails() {
      const { state, use, elements } = this;
      const count = this.pendingCount();
      const last = Number.isFinite(state.lastSyncAt) && state.lastSyncAt > 0
        ? use.tr("sync.lastSync", { time: this.formatSyncTime(state.lastSyncAt) },
          `Last sync: ${this.formatSyncTime(state.lastSyncAt)}`)
        : use.tr("sync.neverSynced", {}, "Not synced yet");
      setTextOnChange(elements.syncLastSync, last, false);
      setTextOnChange(elements.syncQueue, use.tr("sync.queueSize", { count },
        `Changes waiting: ${count}`), false);
    }

    formatSyncTime(value) {
      return new Intl.DateTimeFormat(undefined, {
        month: "short", day: "numeric", hour: "numeric", minute: "2-digit"
      }).format(new Date(value));
    }

    syncAttentionKind() {
      const { state } = this;
      const bootstrapChoice = Boolean(state.bootstrapError || state.bootstrapLimitError
        || (state.bootstrapBlocked && state.bootstrapPlan?.mode === "choose"));
      return syncAttention.attentionFor({
        bootstrapChoice,
        changeRefused: Boolean(state.conflict),
        storageFailed: Boolean(state.storageFailure),
        oldestQueuedAtMs: syncAttention.oldestQueuedAtMs(state),
        nowMs: Date.now()
      });
    }

    syncAttentionCopy(kind) {
      const { state, use } = this;
      const copy = {
        bootstrapChoice: [use.tr("sync.attention.choice", {}, "Choose which data to keep before this device syncs."),
          use.tr("sync.attention.choose", {}, "Choose")],
        changeRefused: [use.tr("sync.attention.refused", {}, "A change was refused and will not sync."),
          use.tr("sync.attention.review", {}, "Review")],
        storageFailed: [state.storageFailure, use.tr("sync.attention.reload", {}, "Reload")],
        changesWaiting: [use.tr("sync.attention.waiting", {}, "Some changes have waited more than a day to sync."),
          use.tr("sync.attention.syncNow", {}, "Sync now")]
      };
      return copy[kind];
    }

    // One message at a time, in the page flow below the top bar, with one
    // action. The Settings button carries a dot for the same cases only.
    renderSyncAttention() {
      const { elements } = this;
      if (!elements.syncAttention) return;
      const kind = this.syncAttentionKind();
      // Writing an unchanged hidden still records a mutation on the alert.
      if (elements.syncAttention.hidden !== !kind) elements.syncAttention.hidden = !kind;
      if (elements.settingsDot && elements.settingsDot.hidden !== !kind) elements.settingsDot.hidden = !kind;
      if (elements.syncAttention.dataset.kind === (kind ?? "")) return;
      elements.syncAttention.dataset.kind = kind ?? "";
      const [text, action] = kind ? this.syncAttentionCopy(kind) : ["", ""];
      setTextOnChange(elements.syncAttentionText, text, false);
      setTextOnChange(elements.syncAttentionAction, action, false);
    }

    runSyncAttention() {
      const { elements, use, host } = this;
      const kind = elements.syncAttention?.dataset.kind;
      if (kind === "bootstrapChoice") this.focusBootstrapDialog();
      if (kind === "storageFailed") host.location.reload();
      if (kind === "changesWaiting") use.scheduleSync(0, true);
      if (kind !== "changeRefused") return;
      elements.conflictPanel.scrollIntoView?.({ block: "nearest" });
      elements.conflictDismiss.focus();
    }

    // Settings live in the Timer screen's rail until the Today screen lands.
    openSettings() {
      const { elements } = this;
      if (todayView.normalizeScreen(this.state.activeScreen) === "settings") {
        this.activateScreen("today", true);
        return;
      }
      this.activateScreen("settings", false);
      const attention = Boolean(elements.syncAttention?.dataset.kind);
      if (attention && elements.syncSettings) elements.syncSettings.open = true;
      const target = attention ? elements.syncSettings : elements.durationForm;
      target?.querySelector?.("summary")?.focus();
    }

    renderConflict() {
      const { state, elements, use } = this;
      elements.conflictPanel.hidden = !state.conflict;
      if (state.conflict) elements.conflictReason.textContent = state.conflict;
      const recovery = state.savedClaimRecovery;
      if (!elements.savedClaimRecovery) return;
      elements.savedClaimRecovery.hidden = !recovery;
      if (!recovery) return;
      const names = (recovery.queues || []).join(", ");
      elements.savedClaimRecoveryText.textContent = use.tr("sync.savedClaimBlocked",
        { queues: names || "sync queue" }, state.conflict);
      const armed = recovery.armed === true;
      elements.savedClaimDiscard.textContent = use.tr(armed
        ? "sync.confirmDiscardSavedClaim" : "sync.discardSavedClaim", {},
        armed ? "Confirm discard — queued work stays" : "Discard unrecoverable claim");
      elements.savedClaimCancel.hidden = !armed;
    }

    historyPreview(label, snapshot) {
      const { use } = this;
      const tasks = snapshot.tasks || [];
      const names = tasks.slice(0, 3).map((task) => task.title).join(", ");
      const settings = ["focus", "short_break", "long_break"].map((phase) =>
        use.phaseLabel(phase) + " " + use.tr("history.minutes", { count: snapshot.durationsMs[phase] / 60000 },
          `${snapshot.durationsMs[phase] / 60000} min`));
      const automatic = snapshot.autoStartBreaks
        ? use.tr("bootstrap.auto", {}, "Automatic breaks") : use.tr("bootstrap.manual", {}, "Manual breaks");
      const values = { tasks: tasks.length, sessions: snapshot.history?.length || 0 };
      const totals = use.tr("bootstrap.totals", values, `${values.tasks} tasks · ${values.sessions} sessions`);
      return [label, totals, names, ...settings, automatic].filter(Boolean).join(" · ");
    }

    renderBootstrapSummary(view, limitRecovery) {
      const { state, use, elements } = this;
      const localCount = state.bootstrapPlan?.localHistoryCount
        ?? state.bootstrapClassification?.local.completedHistoryCount ?? 0;
      const remoteCount = state.bootstrapPlan?.remoteHistoryCount
        ?? state.bootstrapClassification?.remote.completedHistoryCount ?? 0;
      elements.bootstrapTitle.textContent = limitRecovery
        ? use.tr("bootstrap.limitTitle", {}, "Local queue too large")
        : use.tr("bootstrap.title", {}, "Choose synchronized state");
      if (limitRecovery) {
        elements.bootstrapSummary.textContent = use.tr(
          "bootstrap.limitSummary", {}, "Upload stopped before any local or remote data changed."
        );
      } else {
        const localRuns = use.tr("bootstrap.localRuns", { count: localCount },
          `${localCount} local completed run${localCount === 1 ? "" : "s"}`);
        const remoteRuns = use.tr("bootstrap.remoteRuns", { count: remoteCount },
          `${remoteCount} remote completed run${remoteCount === 1 ? "" : "s"}`);
        const divergenceNote = use.tr(
          "bootstrap.divergenceNote", {}, "Timers, tasks, or settings may also differ."
        );
        elements.bootstrapSummary.textContent = `${localRuns}; ${remoteRuns}. ${divergenceNote}`;
      }
      const local = state.quarantinedLocal || state;
      if (!limitRecovery && !state.bootstrapOwnershipConfirmation && state.bootstrapPreview?.durationsMs && local.durationsMs) {
        elements.bootstrapSummary.textContent = [
          this.historyPreview(use.tr("bootstrap.device", {}, "This device"), local),
          this.historyPreview(use.tr("bootstrap.account", {}, "Account history"), state.bootstrapPreview)
        ].join("\n");
      }
      elements.bootstrapDialog.setAttribute("aria-busy", String(view.busy));
      if (state.bootstrapOwnershipConfirmation) elements.bootstrapSummary.textContent = use.tr("bootstrap.ownershipChanged", {},
        "Account ownership changed or predates incarnation validation. Retained work cannot be uploaded to this account. Choosing account history discards retained local work. Cancel leaves it untouched.");
      elements.bootstrapChoices.hidden = !view.choosing;
      elements.bootstrapConfirmation.hidden = !view.confirming;
    }

    renderBootstrapActions(view, limitRecovery) {
      const { state, elements, use, host } = this;
      elements.bootstrapError.hidden = !view.failed && !limitRecovery;
      elements.bootstrapRetry.hidden = !view.failed;
      elements.bootstrapSignOut.hidden = !limitRecovery;
      elements.bootstrapSignOut.disabled = state.bootstrapSubmitting || !host.navigator.onLine;
      elements.bootstrapRetry.disabled = state.bootstrapSubmitting || !host.navigator.onLine;
      elements.bootstrapRetry.textContent = state.bootstrapConflict
        ? use.tr("bootstrap.retryRefresh", {}, "Refresh and retry")
        : use.tr("bootstrap.retry", {}, "Retry saved choice");
      if (view.failed || limitRecovery) {
        elements.bootstrapError.textContent = state.bootstrapError || state.bootstrapLimitError;
      }
      this.renderBootstrapSignOutError(limitRecovery);
      for (const button of elements.bootstrapChoiceButtons) {
        button.hidden = (limitRecovery || state.bootstrapOwnershipConfirmation)
          && button.dataset.bootstrapStrategy !== "keep_remote";
        button.disabled = state.bootstrapSubmitting;
      }
      elements.bootstrapConfirm.disabled = state.bootstrapSubmitting;
      elements.bootstrapCancel.disabled = state.bootstrapSubmitting;
    }

    // signOutOffered: the dialog shows a control that runs logout(). The modal
    // covers the main notice, so a refused attempt is repeated here.
    renderBootstrapSignOutError(signOutOffered) {
      const { state, elements } = this;
      const signOutError = elements.bootstrapSignOutError;
      if (!signOutError) return;
      // Rewriting an unchanged alert would announce it again on unrelated renders.
      const message = signOutOffered && state.bootstrapSignOutError || "";
      signOutError.hidden = !message;
      if (signOutError.textContent !== message) signOutError.textContent = message;
    }

    renderBootstrapConfirmation(view) {
      const { state, elements, use, syncCore } = this;
      if (!view.confirming) return;
      const confirmation = syncCore.confirmationFor(state.bootstrapStrategy, use.tr);
      elements.bootstrapConfirmationTitle.textContent = confirmation.title;
      elements.bootstrapConfirmationMessage.textContent = confirmation.message;
      elements.bootstrapConfirm.textContent = state.bootstrapSubmitting
        ? use.tr("bootstrap.applyingChoice", {}, "Applying choice") : confirmation.confirmLabel;
    }

    focusBootstrapDialog() {
      const { state, elements, host } = this;
      elements.bootstrapDialog.setAttribute?.("aria-modal", "true");
      if (!elements.bootstrapDialog.open) elements.bootstrapDialog.showModal();
      if (!state.bootstrapFocusTarget) return;
      const target = state.bootstrapFocusTarget;
      state.bootstrapFocusTarget = null;
      host.setTimeout(() => {
        if (elements.bootstrapDialog.open && !target.hidden) target.focus();
      }, timingMs("focusDefer", 0));
    }

    renderBootstrapDialog() {
      const { state, elements, syncCore } = this;
      if (elements.logoutRecovery) elements.logoutRecovery.hidden = !state.logoutRecoveryRequired;
      if (state.logoutRecoveryRequired) {
        this.renderLogoutRecovery();
        return;
      }
      const limitRecovery = Boolean(state.bootstrapLimitError);
      const view = syncCore.bootstrapDialogView({
        planMode: limitRecovery || state.bootstrapOwnershipConfirmation ? "choose" : state.bootstrapPlan?.mode,
        strategy: state.bootstrapStrategy, pending: state.bootstrapPending,
        error: state.bootstrapError, submitting: state.bootstrapSubmitting,
        blocked: state.bootstrapBlocked, authenticated: state.authenticated
      });
      if (!view.open) {
        if (elements.bootstrapDialog.open) elements.bootstrapDialog.close();
        return;
      }
      this.renderBootstrapSummary(view, limitRecovery);
      this.renderBootstrapActions(view, limitRecovery);
      this.renderBootstrapConfirmation(view);
      this.focusBootstrapDialog();
    }

    renderLogoutRecovery() {
      const { state, elements, use, host } = this;
      elements.bootstrapTitle.textContent = use.tr(
        "account.logout.recoveryTitle", {}, "Finish pending sign-out"
      );
      elements.bootstrapSummary.textContent = use.tr(
        "account.logout.recoverySummary", {},
        "Finish sign-out before using local data. Connect and sign in to the account that owns the pending data, then retry. A different account cannot clear it."
      );
      for (const name of ["bootstrapChoices", "bootstrapConfirmation", "bootstrapError",
        "bootstrapRetry", "bootstrapSignOut"]) elements[name].hidden = true;
      // Retry runs logout() again after a volatile cleanup failure.
      this.renderBootstrapSignOutError(true);
      this.renderLogoutRecoveryStatus();
      elements.bootstrapDialog.setAttribute("aria-busy", String(state.logoutRecoveryBusy));
      elements.logoutRecoveryRetry.disabled = state.logoutRecoveryBusy;
      elements.logoutRecoverySignIn.disabled = state.logoutRecoveryBusy || !host.navigator.onLine;
      this.focusBootstrapDialog();
    }

    // Busy progress, or why the last retry left recovery unfinished. Rewriting
    // unchanged text would announce it again on unrelated renders.
    renderLogoutRecoveryStatus() {
      const { state, elements, use } = this;
      const status = elements.logoutRecoveryStatus;
      if (!status) return;
      const message = state.logoutRecoveryBusy
        ? use.tr("account.logout.recoveryBusy", {}, "Retrying sign-out cleanup…")
        : state.logoutRecoveryFailure || "";
      status.hidden = !message;
      if (status.dataset) status.dataset.state = state.logoutRecoveryBusy ? "busy" : "failed";
      if (status.textContent !== message) status.textContent = message;
    }

    resetBootstrapChoice(clearError = false) {
      const { state, elements } = this;
      const strategy = state.bootstrapStrategy;
      state.bootstrapStrategy = null;
      if (clearError) state.bootstrapError = null;
      state.bootstrapFocusTarget = elements.bootstrapChoiceButtons.find(
        (button) => button.dataset.bootstrapStrategy === strategy
      ) || elements.bootstrapChoiceButtons[0];
      this.renderBootstrapDialog();
    }

    refocusBootstrapAfterCancel() {
      const { state, elements, document } = this;
      if (document.activeElement?.blur) document.activeElement.blur();
      if (state.logoutRecoveryRequired) {
        state.bootstrapFocusTarget = elements.logoutRecoveryRetry;
      } else {
        state.bootstrapFocusTarget = elements.bootstrapChoiceButtons.find(
          (button) => !button.hidden && !button.disabled
        ) || ((!elements.bootstrapRetry.hidden && !elements.bootstrapRetry.disabled)
          ? elements.bootstrapRetry : elements.bootstrapChoiceButtons[0]);
      }
      this.focusBootstrapDialog();
    }
  }

  // A failure notice of a task change names the task and the intent that
  // failed on it (`subject`, from app-actions.js); a notice about no stored
  // task has none. A clear answers a notice only for the same subject.
  function sameNoticeSubject(shown, cleared) {
    if (!shown || !cleared) return !shown && !cleared;
    return shown.intent === cleared.intent && shown.taskId === cleared.taskId;
  }

  // Notice precedence: which notice wins when a new one arrives while another
  // is shown. A "standing" notice names a condition the person must act on
  // (saved data that needs recovery, a sign-out whose cleanup failed). A
  // "refusal" reports a change the workspace would not take, and the standing
  // notice already names why, so a refusal never replaces it. Every other
  // notice replaces the one shown, so a newer failure is never hidden. A
  // shown notice whose `staleWhen` holds no longer names a condition, so it
  // holds no rank.
  const NOTICE_PRECEDENCE = Object.freeze({ standing: "standing", refusal: "refusal" });

  function noticeYields(incoming, shown) {
    return incoming === NOTICE_PRECEDENCE.refusal && shown === NOTICE_PRECEDENCE.standing;
  }

  class NoticePresenter extends ViewPart {
    constructor(state, external, use) {
      super(state, external, use);
      this.shown = null;
    }

    actions() {
      return super.actions(["showNotice", "dismissNotice", "clearNotice", "retryNotice", "renderNotice"]);
    }

    // `message` is one localized sentence; raw error text never reaches here
    // from the failure paths that classify. Options: `kind` names the failure
    // so `clearNotice` can answer it, `subject` names the task change it is
    // about (sameNoticeSubject), `retry` puts an action behind Try again,
    // `staleWhen` reports that the failure no longer holds, and `precedence`
    // ranks the notice (see noticeYields).
    showNotice(message, { kind = null, subject = null, retry = null, staleWhen = null, precedence = null } = {}) {
      const { elements } = this;
      const text = elements.noticeText || elements.notice;
      if (!elements.notice || !text) return;
      const shown = this.shown?.staleWhen?.() ? null : this.shown;
      if (noticeYields(precedence, shown?.precedence)) return;
      this.shown = { kind, subject, retry, staleWhen, precedence };
      // Distinct failures can have the same text. Announce each occurrence.
      text.textContent = message;
      if (!elements.notice.hidden) animateUpdate(text);
      if (elements.noticeRetry) elements.noticeRetry.hidden = typeof retry !== "function";
      elements.notice.hidden = false;
      elements.notice.setAttribute?.("role", "alert");
      elements.notice.setAttribute?.("aria-live", "assertive");
      reserveScrollEdge(this.document, "scrollPaddingTop", elements.noticeStack);
    }

    dismissNotice() {
      const { elements } = this;
      this.shown = null;
      if (!elements.notice) return;
      this.handBackNoticeFocus();
      elements.notice.hidden = true;
      reserveScrollEdge(this.document, "scrollPaddingTop", elements.noticeStack);
    }

    // Hiding the notice that holds the focus would drop it on the page body,
    // as Try again and Dismiss do. The selected screen tab comes just before
    // the notice in keyboard order, so the focus goes there.
    handBackNoticeFocus() {
      if (!this.elements.notice.contains?.(this.document.activeElement)) return;
      const screen = todayView.normalizeScreen(this.state.activeScreen);
      const fallback = screen === "today" ? this.elements.settingsButton
        : screen === "mountains" ? (this.elements.mountainsTab || this.elements.backToToday)
          : this.elements.backToToday;
      fallback?.focus?.();
    }

    // Answers the shown notice of `kind` about `subject` (none by default),
    // so a saved change of one task leaves another task's failure on screen.
    // Dismissing hides the alert region and announces nothing.
    clearNotice(kind, { subject = null } = {}) {
      if (!kind || this.shown?.kind !== kind) return;
      if (sameNoticeSubject(this.shown.subject, subject)) this.dismissNotice();
    }

    // Try again replaces the notice with the attempt; a repeated failure
    // shows its own notice again.
    retryNotice() {
      const retry = this.shown?.retry;
      this.dismissNotice();
      return typeof retry === "function" ? retry() : undefined;
    }

    renderNotice() {
      if (this.shown?.staleWhen?.()) this.dismissNotice();
    }
  }

  class ViewRenderer {
    constructor(view) {
      this.view = view;
      this.render = this.render.bind(this);
    }

    render() {
      const { view } = this;
      view.renderScreens();
      view.renderDurations();
      view.renderTaskSelector();
      view.renderTimer();
      view.renderHistory();
      view.renderTasks();
      view.renderProfile();
      view.renderSyncStatus();
      view.renderConflict();
      view.renderBootstrapDialog();
      view.renderNotice();
    }
  }

  class ViewEventInstaller extends ViewPart {
    constructor(state, external, use, view) {
      super(state, external, use);
      this.view = view;
      this.installPrompt = null;
    }

    actions() {
      return super.actions([
        "setupScreenNavigation", "setupPreferenceEvents", "setupTaskEvents", "setupTimerEvents",
        "setupAccountEvents", "setupBootstrapEvents", "setupConnectivityEvents",
        "setupInstallEvents", "setupSettingsEvents", "setupEvents"
      ]);
    }

    setupScreenNavigation() {
      const { elements, view, document, host } = this;
      for (const button of elements.screenButtons || []) {
        button.addEventListener("click", () => view.activateScreen(button, true));
        button.addEventListener("keydown", view.handleScreenKeydown);
      }
      elements.backToToday?.addEventListener("click", () => view.activateScreen("today", true));
      document.querySelector?.("#skipTimerLink")?.addEventListener("click", () => {
        view.activateScreen("today");
        document.getElementById("timer-workbench")?.focus();
      });
      if (typeof host.addEventListener === "function") {
        host.addEventListener("hashchange", () => view.applyInitialRoute());
      }
      view.applyInitialRoute();
    }

    setupPreferenceEvents() {
      const { state, use, elements, document, view, host } = this;
      elements.durationForm.addEventListener("submit", (event) => event.preventDefault());
      for (const button of elements.phaseButtons) {
        button.addEventListener("click", () => {
          use.issuePhaseSelection(button.dataset.phase);
        });
      }
      for (const input of elements.durationInputs) {
        input.addEventListener("change", () => view.commitDurationInput(input));
        input.addEventListener("blur", () => view.commitDurationInput(input));
      }
      for (const button of elements.stepButtons) {
        button.addEventListener("click", () => view.stepDuration(button));
      }
      elements.autoStartBreaks.addEventListener("change", () => {
        use.issueAutoStartOperation(elements.autoStartBreaks.checked);
      });
      this.setupScreenNavigation();
      elements.taskSelector.addEventListener("change", () => {
        if (elements.taskSelector.value === "create-task") {
          elements.taskSelector.value = state.selectedTaskId || "";
          if (!use.controlsBlocked()) this.openTimerTaskDialog();
          return;
        }
        const selected = elements.taskSelector.value || null;
        if (activeFocus(state.timer)) elements.taskSelector.value = state.selectedTaskId || "";
        selectTask(this, selected);
      });
    }

    openTimerTaskDialog() {
      const { use, view, elements } = this;
      const dialog = this.document.getElementById("timerTaskDialog");
      const form = dialog.querySelector("form");
      const input = form.querySelector("input");
      const cancel = form.querySelector('[type="button"]');
      const create = form.querySelector('[type="submit"]');
      const message = form.querySelector('[role="alert"]');
      const account = use.captureAccountContext();
      const owner = use.workspaceOwnerId();
      const current = () => owner === use.workspaceOwnerId() && accountOperation.isCurrent(account);
      form.reset();
      input.oninput = () => {
        create.disabled = !input.value.trim();
        message.hidden = true;
      };
      input.oninput();
      cancel.onclick = () => dialog.close();
      dialog.oncancel = (event) => { if (input.disabled) event.preventDefault(); };
      dialog.onclose = () => { form.reset(); elements.taskSelector.focus(); };
      form.onsubmit = async (event) => {
        event.preventDefault();
        if (input.disabled || !input.value.trim()) return;
        if (!current()) return dialog.close();
        input.disabled = create.disabled = cancel.disabled = true;
        try {
          await view.flushTaskDeletion();
          if (!current()) return dialog.close();
          const saved = await addSelectedTask(this, input.value);
          if (saved || !current()) return dialog.close();
          if (saved === null) return;
          message.textContent = use.tr("notice.taskSaveFailed", {}, "Task change could not be saved.");
        } catch (error) {
          message.textContent = this.taskAddFailureNotice(error);
        } finally {
          input.disabled = create.disabled = cancel.disabled = false;
        }
        message.hidden = false;
        input.focus();
      };
      dialog.showModal();
    }

    setupTaskEvents() {
      const { elements, view } = this;
      elements.undoToastUndo?.addEventListener("click", () => view.undoTaskDeletion());
      elements.undoToastDismiss?.addEventListener("click", () => view.dismissTaskDeletion());
      const wireZone = (zone, onDrop) => {
        if (!zone) return;
        zone.addEventListener("dragover", (event) => event.preventDefault());
        zone.addEventListener("drop", (event) => {
          if (event.defaultPrevented) return;
          event.preventDefault();
          const source = event.dataTransfer?.getData("application/x-pomodorough-task");
          if (source) onDrop(source);
        });
      };
      wireZone(elements.todayPlanSection, (source) => view.planDroppedToToday?.(source));
      wireZone(elements.laterPlanSection, (source) => view.unplanDroppedToLater?.(source));
    }

    setupTimerEvents() {
      this.document?.addEventListener?.("keydown", (event) => {
        if (event.defaultPrevented || event.repeat || event.isComposing || event.altKey || event.ctrlKey
          || event.metaKey || event.shiftKey || this.elements.todayScreen?.hidden
          || event.target.closest?.("button, input, textarea, select, summary, a, dialog, [contenteditable]")) return;
        if (event.code !== "Space" || this.document.querySelector("dialog[open]")) return;
        event.preventDefault();
        this.elements.timerToggle.click();
      });
      const { state, use, elements, view } = this;
      const issuePrimaryCommand = (event) => {
        const kind = use.getWorkspaceReadModel().availableIntents.find((intent) =>
          ["start", "pause", "resume"].includes(intent));
        const fromDock = todayView.normalizeScreen(state.activeScreen) !== "today"
          && event.currentTarget === elements.timerDockToggle;
        if (!kind || (kind === "start" && fromDock)) return;
        use.primeCompletionAlerts({ requestPermission: false });
        use.issueCommand(kind);
      };
      this.document?.getElementById?.("enableAlerts")?.addEventListener("click", async () => {
        await use.primeCompletionAlerts();
        view.renderTimer();
        if (this.host.Notification?.permission === "denied") {
          view.showNotice(use.tr("timer.denied", {}, "Allow notifications in your browser settings to enable alerts."));
        }
        if (await use.enableBrowserPush()) view.renderTimer();
      });
      elements.timerToggle.addEventListener("click", issuePrimaryCommand);
      elements.timerDockToggle?.addEventListener("click", issuePrimaryCommand);
      elements.timerDockReturn?.addEventListener("click", () => {
        view.activateScreen("today");
        elements.timerToggle.focus();
      });
      view.watchTimerDock();
      elements.skipButton.addEventListener("click", () => use.issueSkip());
      elements.finishButton.addEventListener("click", () => use.finishTimer(false));
      elements.cancelButton.addEventListener("click", use.cancelAndClearTimer);
      elements.clearButton.addEventListener("click", () => {
        // Stop-sound only: terminal timers are never dismissed here. The
        // next Start replaces the finished timer.
        use.stopCompletionAlert();
        view.renderTimer();
      });
      this.host.navigator?.serviceWorker?.addEventListener?.("message", ({ data }) => {
        use.receivePushMessage(data);
        view.renderTimer();
      });
    }

    setupAccountEvents() {
      const { state, use, elements, host, view } = this;
      this.document?.getElementById?.("enableSync")?.addEventListener("click", use.redirectToLogin);
      elements.logoutButton.addEventListener("click", () => view.afterTaskDeletion(use.logout));
      elements.profileAvatar.addEventListener("error", view.hideUnreachableAvatar);
      elements.deleteAccountButton.addEventListener("click", () => view.afterTaskDeletion(use.deleteAccount));
      elements.logoutRecoveryRetry?.addEventListener("click", use.retryPendingLogout);
      elements.logoutRecoverySignIn?.addEventListener("click", use.redirectToLogin);
      host.addEventListener("storage", (event) => {
        if (event.key !== PENDING_LOGOUT_KEY || event.newValue !== "1") return;
        const context = use.captureDatabaseContext();
        use.closeRevisionStreamForIdentityChange();
        use.clearLocalData(undefined, context)
          .then((completed) => {
            if (accountOperation.isCurrent(completed)) use.redirectToLogin();
          }, (error) => {
            if (!accountOperation.isCurrent(context)) return;
            host.console.warn("Cross-tab sign-out cleanup was incomplete:", error);
            reportFrontendError(error, "view.cross-tab-logout.cleanup-incomplete");
            use.redirectToLogin();
          });
      });
      elements.conflictDismiss.addEventListener("click", () => {
        state.conflict = null;
        view.renderConflict();
        view.renderSyncStatus();
      });
      elements.savedClaimDiscard?.addEventListener("click", () => {
        if (state.savedClaimRecovery?.armed === true) {
          use.discardSavedClaimRecovery(use.captureAccountContext()).catch((error) => {
            host.console.warn("Saved sync request was not discarded:", error);
            view.showNotice(use.tr("notice.savedClaimDiscardFailed", {},
              "The saved sync request could not be discarded. Try again."));
          });
        } else {
          use.armSavedClaimRecovery();
        }
      });
      elements.savedClaimCancel?.addEventListener("click", () => {
        use.cancelSavedClaimRecovery();
      });
      elements.noticeDismiss?.addEventListener("click", () => view.dismissNotice());
      elements.noticeRetry?.addEventListener("click", () => view.retryNotice());
    }

    setupBootstrapEvents() {
      const { state, use, elements, view } = this;
      for (const button of elements.bootstrapChoiceButtons) {
        button.addEventListener("click", () => use.chooseBootstrapStrategy(button.dataset.bootstrapStrategy));
      }
      elements.bootstrapConfirm.addEventListener("click", () => {
        use.chooseBootstrapStrategy(state.bootstrapStrategy, true);
      });
      elements.bootstrapCancel.addEventListener("click", () => view.resetBootstrapChoice(true));
      elements.bootstrapRetry.addEventListener("click", () => use.retryBootstrapResolution(use.captureAccountContext()));
      elements.bootstrapSignOut.addEventListener("click", () => view.afterTaskDeletion(use.logout));
      elements.bootstrapDialog.addEventListener("cancel", (event) => {
        event.preventDefault();
        if (state.bootstrapStrategy && !state.bootstrapPending) view.resetBootstrapChoice();
        else view.refocusBootstrapAfterCancel();
      });
    }

    setupConnectivityEvents() {
      const { state, use, host, syncStorage, document, view } = this;
      host.addEventListener("online", use.handleOnline);
      host.addEventListener("offline", use.handleOffline);
      host.addEventListener("pagehide", () => {
        view.flushTaskDeletion();
        if (!use.database() || !state.deviceId) return;
        const context = use.captureDatabaseContext();
        accountOperation.requireBound(context);
        syncStorage.releaseTimerOwnership(context.database, {
          ...context, expectedUserId: context.ownerId,
          deviceId: state.deviceId, tabId: use.tabId(), nowMs: Date.now()
        }).catch((error) => {
          if (!accountOperation.isCurrent(context)) return;
          if (error.name === "AccountOwnershipError") use.quarantineAccountMismatch();
          else {
            host.console.warn("Timer ownership release failed:", error);
            if (!accountOperation.isCurrent(context)) return;
            reportFrontendError(error, "view.timer-ownership.release-failed");
          }
        });
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "visible") {
          view.flushTaskDeletion();
          return;
        }
        view.resumeWakeLock();
        view.renderTimer();
        // A task delete whose page died inside its undo window left a marker;
        // that is the only way a marker outlives its page. It completes now.
        if (state.ready) use.replayPendingTaskDeletions();
        if (host.navigator.onLine) {
          if (state.authenticated && state.csrfToken && !use.needsBootstrapResolution()) {
            use.scheduleSync(0, true);
          } else use.handleOnline();
        }
      });
    }

    setupInstallEvents() {
      const { elements, host } = this;
      host.addEventListener("beforeinstallprompt", (event) => {
        event.preventDefault();
        this.installPrompt = event;
        elements.installButton.hidden = false;
      });
      elements.installButton.addEventListener("click", async () => {
        if (!this.installPrompt) return;
        this.installPrompt.prompt();
        await this.installPrompt.userChoice;
        this.installPrompt = null;
        elements.installButton.hidden = true;
      });
      host.addEventListener("appinstalled", () => {
        this.installPrompt = null;
        elements.installButton.hidden = true;
      });
    }

    setupEvents() {
      this.setupPreferenceEvents();
      this.setupTaskEvents();
      this.setupTimerEvents();
      this.setupAccountEvents();
      this.setupBootstrapEvents();
      this.setupConnectivityEvents();
      this.setupInstallEvents();
      this.setupSettingsEvents();
    }

    setupSettingsEvents() {
      const { elements, view } = this;
      elements.syncAttentionAction?.addEventListener("click", view.runSyncAttention);
      elements.settingsButton?.addEventListener("click", view.openSettings);
    }
  }

  function create({ state, external, use }) {
    const notice = new NoticePresenter(state, external, use);
    const timer = new TimerView(state, external, use);
    timer.breaks = new BreakView(state, external, use);
    const mergeQuestion = new TaskMergeQuestion(state, external, use);
    const activity = new ActivityView(state, external, use, { notice, mergeQuestion });
    activity.mountains = mountainsView?.install({
      document: activity.document,
      elements: activity.elements,
      state,
      syncStorage: external.syncStorage,
      tr: (key, vars, fallback) => (typeof use.tr === "function" ? use.tr(key, vars, fallback) : fallback),
      formatTaskDuration: (ms) => activity.formatTaskDuration(ms),
      historyTaskContext: (row, titles) => activity.historyTaskContext(row, titles)
    });
    timer.formatDuration = activity.formatTaskDuration.bind(activity);
    timer.personalization = timerPreferences?.install(timer);
    // Leaving the Today screen ends the undo window; returning needs fresh dock geometry.
    const screenObservers = [
      (screen) => { if (screen !== "today") activity.flushTaskDeletion(); },
      (screen) => { if (screen === "mountains") activity.mountains?.render(); },
      () => timer.watchTimerDock()
    ];
    const preferences = new PreferenceView(state, external, use, { notice, screenObservers });
    preferences.personalization = timer.personalization;
    const account = new AccountView(state, external, use);
    account.activateScreen = preferences.activateScreen.bind(preferences);
    const view = {
      ...preferences.actions(),
      ...timer.actions(),
      ...activity.actions(),
      ...account.actions(),
      ...notice.actions()
    };
    timer.roles = new DeviceRoleView(state, external, use, view, timer.breaks);
    timer.typedStart = typedStart?.install({
      ...timer,
      render: () => view.renderTasks(),
      flushTaskDeletion: () => activity.flushTaskDeletion(),
      taskTitleAttempt: () => activity.taskTitleAttempt(),
      clearBlankTaskTitle: (attempt) => activity.answerBlankTaskTitle(attempt, true),
      clearTaskNotice: () => notice.clearNotice(TASK_NOTICE),
      mutateDayPlan: (action) => activity.mutateDayPlan(action)
    });
    const installer = new ViewEventInstaller(state, external, use, view);
    return { render: new ViewRenderer(view).render, ...view, ...installer.actions() };
  }

  return Object.freeze({ manifest, create });
});
