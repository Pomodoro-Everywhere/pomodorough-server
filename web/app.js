(() => {
  "use strict";

  const accountOperation = globalThis.PomodoroughAccountOperation;

  function reportFrontendError(error, operation) {
    try {
      const reporter = typeof globalThis !== "undefined"
        ? globalThis.PomodoroughSentryClient?.reportFrontendError
        : null;
      if (typeof reporter === "function") reporter(error, operation);
    } catch { /* error monitoring must never break the app */ }
  }

  const SINGLE_ELEMENT_IDS = Object.freeze([
    "todayBar", "todayTitle", "todayDate", "todayTab", "mountainsTab", "subScreenBar", "backToToday", "subScreenTitle",
    "todayScreen", "mountainsScreen", "settingsScreen",
    "typedStartToggle", "typedStartForm", "typedStartInput", "typedStartClose",
    "finishedSection", "showEarlierSessions", "finishedList", "nowLine", "todayTasks",
    "todayPlanSection", "laterPlanSection", "laterTaskList", "donePlanSection", "doneTaskList",
    "mountainsSubtitle", "mountainsPrev", "mountainsNext", "mountainsRange", "mountainsRidge",
    "mountainsPeakCard", "mountainsList", "timerTaskPickerRow",
    "installButton", "syncStatus", "syncStatusText", "syncLastSync", "syncQueue", "syncSettings",
    "syncAttention", "syncAttentionText", "syncAttentionAction", "settingsButton", "settingsDot",
    "breakSuggestion", "backToIt", "backToItContinue", "backToItSwitch", "backToItStop",
    "showAsClock", "roleExit", "deviceRoleStatus",
    "profile", "profileAvatar",
    "logoutButton", "deleteAccountButton", "accountSection", "conflictPanel", "conflictReason",
    "conflictDismiss", "savedClaimRecovery", "savedClaimRecoveryText", "savedClaimDiscard",
    "savedClaimCancel", "noticeStack", "notice", "noticeText", "noticeRetry", "noticeDismiss",
    "undoToast", "undoToastText", "undoToastHint", "undoToastUndo", "undoToastDismiss",
    "timerDock", "timerDockDisplay", "timerDockToggle", "timerDockReturn", "timerDockClock", "timerDockTask",
    "bootstrapDialog", "bootstrapTitle", "bootstrapSummary",
    "bootstrapChoices", "bootstrapConfirmation", "bootstrapConfirmationTitle",
    "bootstrapConfirmationMessage", "bootstrapConfirm", "bootstrapCancel", "bootstrapError",
    "bootstrapSignOutError", "bootstrapRetry", "bootstrapSignOut", "durationForm",
    "autoStartBreaks", "appVersion", "taskSelector", "dial", "dialTicks", "dialProgress", "phaseLabel",
    "timerDisplay", "timerDetail", "longBreakProgress", "timerInstruction", "completionLimit", "timerToggle",
    "skipButton", "finishButton", "cancelButton", "clearButton", "taskList", "deviceMark", "logoutRecovery",
    "logoutRecoveryRetry", "logoutRecoverySignIn", "logoutRecoveryStatus"
  ]);
  const MODULE_GLOBALS = Object.freeze([
    "PomodoroughAppState", "PomodoroughAppStorage", "PomodoroughAppActions",
    "PomodoroughAppSync", "PomodoroughAppBootstrap", "PomodoroughAppSession",
    "PomodoroughAppView"
  ]);
  const COMPATIBILITY_ACTIONS = Object.freeze([
    "phaseLabel", "timerStatusLabel", "formatTaskDuration", "formatHistoryDate", "setI18nForTest",
    "emptyTimer", "displayTimer", "elapsedFor", "trustedNow", "responseClockOffset",
    "rebuildOptimisticState", "selectedTaskIdForNextFocus",
    "persistRetargetOperation", "refreshAllPendingOperations",
    "renderTaskSelector", "issueSelectedTaskOperation", "ownerStateValue", "resetOwnerState",
    "restoreOwnerState", "activateCachedOwnerOffline", "requestResult", "transactionDone",
    "openDatabase", "readLocalRecords", "restoreLocalRecords", "persistNewLocalIdentity",
    "migrateDurationQueueFromSettings", "bootstrapLegacyDurations", "settingsValue", "snapshotValue",
    "setDatabaseForTest", "completionRetryDelay", "completedFocusCountForDay", "longBreakProgress",
    "nextBreakPhase", "nextPhaseAfterCompletion", "selectedPhaseAfterRejectedFinish",
    "selectedPhaseAfterCommandAcknowledgements", "rejectedSyncAcknowledgements", "arrivalHistoryItems",
    "historyTaskContext", "historyStatusLabel", "renderScreens", "activateScreen", "setupScreenNavigation",
    "releaseCompletionRetry", "scheduleCompletionRetry", "setCompletionQueuedForTest",
    "completionQueuedForTest", "closeRevisionStreamForIdentityChange", "openRevisionStream",
    "closeRevisionStream", "pollRemoteState", "remoteSyncIntervalMs", "completionAlertTitle",
    "primeCompletionAlerts", "startCompletionAlert", "stopCompletionAlert", "completionSoundIntervalMs",
    "completionAlertTimerIDTest", "completionAlertDismissedTimerIDTest",
    "accountDeletionConfirmationIsValid", "pendingLocalLogout", "markPendingLogout",
    "clearPendingLogout", "requestSessionRevocation", "deleteAccount", "logout", "clearLocalData",
    "captureAccountContext", "getWorkspaceReadModel", "fetchSessionPayload", "loadSession", "applySessionPayload", "refreshMutationCsrf", "syncPreflight",
    "scheduleRetry", "retryDelayMsForTest", "persistBootstrapResolution",
    "restartBootstrapForCurrentAccount", "loadBootstrapPreview", "validateBootstrapSubmission",
    "buildBootstrapPlan", "setFetchForTest", "setStorageMethodForTest",
    "setRevisionStreamForTest", "hasRevisionStreamForTest", "render", "renderTimer", "syncNow",
    "showNotice", "loadLocalState", "loadSharedCore", "setupEvents", "createDialTicks", "dialTickCountFor", "renderDialTicks",
    "renderSyncStatus", "heartbeatTimerOwnership", "timerOwnerHeartbeatMs", "dismissNotice"
  ]);

  function createBrowserHost(root) {
    const page = root.window || root;
    return {
      document: root.document, navigator: root.navigator, indexedDB: root.indexedDB,
      crypto: root.crypto, sessionStorage: root.sessionStorage, localStorage: root.localStorage,
      performance: root.performance, console: root.console, location: page.location,
      Notification: root.Notification, EventSource: root.EventSource,
      documentPictureInPicture: page.documentPictureInPicture, matchMedia: (query) => page.matchMedia?.(query),
      IntersectionObserver: root.IntersectionObserver, ResizeObserver: root.ResizeObserver,
      getComputedStyle: (element) => page.getComputedStyle?.(element),
      scrollTo: (options) => page.scrollTo?.(options),
      AudioContext: root.AudioContext || root.webkitAudioContext,
      fetch: (...args) => root.fetch(...args),
      setTimeout: (...args) => page.setTimeout(...args), clearTimeout: (...args) => page.clearTimeout(...args),
      setInterval: (...args) => page.setInterval(...args), clearInterval: (...args) => page.clearInterval(...args),
      addEventListener: (...args) => page.addEventListener?.(...args),
      replaceUrl: (url) => page.history?.replaceState?.(null, "", url)
    };
  }

  function collectElements(document) {
    const elements = Object.fromEntries(SINGLE_ELEMENT_IDS.map(
      (id) => [id, document.querySelector(`#${id}`)]
    ));
    elements.bootstrapChoiceButtons = [...document.querySelectorAll("[data-bootstrap-strategy]")];
    elements.screenButtons = [...document.querySelectorAll("[data-screen-button]")];
    elements.phaseButtons = [...document.querySelectorAll(".phase-button")];
    elements.durationInputs = [...document.querySelectorAll(".stepper input")];
    elements.stepButtons = [...document.querySelectorAll("[data-step]")];
    return Object.freeze(elements);
  }

  function browserModules(root) {
    return MODULE_GLOBALS.map((name) => {
      const browserModule = root[name];
      if (!browserModule) throw new Error(`Browser module is unavailable: ${name}`);
      return browserModule;
    });
  }

  function createApplication(root) {
    if (!root.PomodoroughAppRuntime) throw new Error("Browser module runtime is unavailable.");
    const host = createBrowserHost(root);
    const state = root.PomodoroughAppState.createState(host);
    const externals = {
      host, elements: collectElements(host.document), syncCore: root.PomodoroughSync,
      syncStorage: root.PomodoroughStorage, sharedCoreHost: root.PomodoroughSharedCore,
      translations: root.PomodoroughI18n
    };
    const builder = root.PomodoroughAppRuntime.createRuntime({ state, externals });
    const application = { root, host, state, externals };
    builder.install({
      manifest: { name: "startup", provides: ["resumeStartup"] },
      create: () => ({ resumeStartup: (context) => resumeStartup(application, context) })
    });
    for (const browserModule of browserModules(root)) builder.install(browserModule);
    return Object.assign(application, { runtime: builder.finalize() });
  }

  function call(application, name, ...args) {
    return application.runtime.call(name, ...args);
  }

  async function initializeLocalization(application) {
    const { host, externals } = application;
    if (!externals.translations?.loadBrowserI18n) return;
    try {
      call(application, "setI18nForTest", await externals.translations.loadBrowserI18n());
    } catch (error) {
      host.console.warn("Pomodorough localization unavailable; using embedded English:", error);
      reportFrontendError(error, "startup.localization.unavailable");
    }
  }

  function reportStorageUnavailable(application, error) {
    application.host.console.warn("Pomodorough durable storage unavailable:", error);
    reportFrontendError(error, "startup.storage.unavailable");
    application.state.storageFailure = call(application, "tr", "notice.storageUnavailable", {},
      "Storage on this device is unavailable, so changes cannot be saved. Check browser storage, then reload the page.");
    call(application, "renderSyncStatus");
    return false;
  }

  async function initializeSharedCore(application, context) {
    try {
      const core = await call(application, "loadSharedCore");
      context.assertCurrent();
      application.externals.syncStorage.setSharedCore(core);
      return true;
    } catch (error) {
      if (!accountOperation.isCurrent(context)) return false;
      return reportStorageUnavailable(application, error);
    }
  }

  async function initializeStorage(application, context) {
    const { state } = application;
    try {
      const completed = await call(application, "loadLocalState", context);
      accountOperation.requireBound(completed);
      state.ready = true;
      call(application, "renderDeviceMark");
      call(application, "render");
      return { ready: true, context: completed };
    } catch (error) {
      const completed = error.startupContext || context;
      if (accountOperation.isCurrent(completed)) reportStorageUnavailable(application, error);
      return { ready: false, context: completed };
    }
  }

  async function registerServiceWorker(application) {
    const { host } = application;
    if (!("serviceWorker" in host.navigator)) return;
    try {
      await host.navigator.serviceWorker.register("/sw.js", { scope: "/app" });
    } catch (error) {
      host.console.warn("Pomodorough offline shell unavailable:", error);
      reportFrontendError(error, "startup.offline-shell.unavailable");
    }
  }

  async function initializeApplication(application) {
    await initializeLocalization(application);
    // Size the first dial paint from the displayed timer so startup never
    // flashes the 60-tick default before the first render overwrites it.
    const initialDialTimer = call(application, "displayTimer");
    call(application, "createDialTicks", call(application, "dialTickCountFor", initialDialTimer));
    call(application, "setupEvents");
    call(application, "render");
    registerServiceWorker(application);
    await resumeStartup(application);
  }

  async function resumeStartup(application, context = call(application, "captureDatabaseContext")) {
    if (!accountOperation.isCurrent(context)) return { result: false, context };
    if (application.startup) return application.startup;
    application.startup = Promise.resolve().then(() => resumeStorageAndSession(application, context));
    try {
      return await application.startup;
    } finally {
      application.startup = null;
    }
  }

  // The landing page hands its running focus to the app as /app?local=1#keep=focus.
  // Core cannot back-date a start, so the app starts a fresh focus through the
  // same Start intent the button sends, and only when nothing runs yet. The
  // hash is cleared first, so a reload never starts a second focus.
  const KEEP_LANDING_TIMER = "#keep=focus";
  async function keepLandingTimer(application) {
    const { host, state } = application;
    if (host.location?.hash !== KEEP_LANDING_TIMER) return false;
    host.replaceUrl?.(host.location.pathname + host.location.search);
    if (!state.localOnly) return false;
    if (!call(application, "getWorkspaceReadModel").availableIntents.includes("start")) return false;
    // A phase selection that changes nothing resolves false, so read the phase back.
    if (state.selectedPhase !== "focus") await call(application, "issuePhaseSelection", "focus");
    if (state.selectedPhase !== "focus") return false;
    call(application, "primeCompletionAlerts", { requestPermission: false });
    return call(application, "issueCommand", "start");
  }

  function startKeptLandingTimer(application) {
    keepLandingTimer(application).catch((error) => {
      application.host.console.warn("Pomodorough could not keep the landing timer:", error);
      reportFrontendError(error, "actions.timer.save-failed");
    });
  }

  async function resumeStorageAndSession(application, context) {
    if (!accountOperation.isCurrent(context)) return { result: false, context };
    if (call(application, "pendingLocalLogout")) {
      application.state.logoutRecoveryRequired = true;
      call(application, "render");
    }
    if (!await initializeSharedCore(application, context) || !accountOperation.isCurrent(context)) return { result: false, context };
    const identity = call(application, "cleanupIdentity");
    const cleanup = await call(application, "clearPendingLogoutData", identity, context);
    context = cleanup.context;
    if (!accountOperation.isCurrent(context)) return { result: false, context };
    if (!cleanup.cleared) {
      context = await call(application, "initializeSession", context) || context;
      if (application.state.logoutRecoveryRequired || !accountOperation.isCurrent(context)) return { result: false, context };
    }
    const stored = await initializeStorage(application, context);
    context = stored.context;
    if (!stored.ready) return { result: false, context };
    context = await call(application, "initializeSession", context) || context;
    const result = accountOperation.isCurrent(context);
    // A task delete whose undo window ended with the page is issued now that
    // the workspace and its owner are loaded. Startup does not wait for it.
    if (result) call(application, "replayPendingTaskDeletions");
    if (result) startKeptLandingTimer(application);
    return { result, context };
  }

  function applicationOrchestration(application) {
    return Object.freeze({
      initialize: () => initializeApplication(application),
      registerServiceWorker: () => registerServiceWorker(application)
    });
  }

  function exposeFacades(application, orchestration, actions) {
    const { root, state } = application;
    const testConfiguration = root.PomodoroughAppTest;
    root.PomodoroughApp = Object.freeze({
      initialize: orchestration.initialize, render: actions.render, syncNow: actions.syncNow
    });
    if (testConfiguration) {
      root.PomodoroughAppTest = {
        ...actions, state,
        remoteSyncIntervalMs: actions.remoteSyncIntervalMs(),
        completionSoundIntervalMs: actions.completionSoundIntervalMs()
      };
    }
    return testConfiguration?.disableAutoStart === true;
  }

  function startSchedulers(application, actions) {
    const { host, state } = application;
    host.setInterval(() => {
      if (state.ready) actions.renderTimer();
    }, 250);
    host.setInterval(actions.heartbeatTimerOwnership, actions.timerOwnerHeartbeatMs());
    host.setInterval(actions.pollRemoteState, actions.remoteSyncIntervalMs());
  }

  const application = createApplication(globalThis);
  const orchestration = applicationOrchestration(application);
  const actions = application.runtime.facade(COMPATIBILITY_ACTIONS.concat(["tr", "prepareBootstrap"]));
  startSchedulers(application, actions);
  const autoStartDisabled = exposeFacades(application, orchestration, actions);
  if (!autoStartDisabled) orchestration.initialize();
})();
