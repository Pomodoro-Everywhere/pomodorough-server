(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughAppSession = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const accountOperation = typeof module === "object" && module.exports
    ? require("./account-operation.js") : globalThis.PomodoroughAccountOperation;
  const { BrowserPush } = typeof module === "object" && module.exports
    ? require("./browser-push.js") : globalThis.PomodoroughBrowserPush;

  const PENDING_LOGOUT_KEY = "pomodoroughPendingLogout";
  const PENDING_LOGOUT_OWNER_KEY = "pomodoroughPendingLogoutOwner";
  const PENDING_DELETION_KEY = "pomodoroughPendingDeletion";
  const PENDING_LOGOUT_SIGN_IN_KEY = "pomodoroughPendingLogoutSignIn";
  const ACCOUNT_DELETION_REFUSED = "account-deletion-refused";
  const SIGN_IN_LANDING_FIELD = "signin=";
  // The server answers a signed-out request for the app root with its
  // signed-out page, so a completed sign-out reloads that address.
  const SIGNED_OUT_PATH = "/app";

  function timingMs(name, fallback) {
    try {
      const runtime = typeof globalThis !== "undefined" ? globalThis.PomodoroughAppRuntime : null;
      const value = runtime?.TIMING_MS?.[name] ?? runtime?.timingMs?.(name, fallback);
      if (Number.isFinite(value)) return value;
    } catch { /* timing config never blocks session */ }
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

  function safeLoginReturnPath(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 1024) return "/app";
    if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/app";
    return value;
  }

  function currentLoginReturnPath(location) {
    try {
      if (!location) return "/app";
      if (typeof location.pathname === "string" && location.pathname) {
        const search = typeof location.search === "string" ? location.search : "";
        const query = search === "" || search.startsWith("?") ? search : "";
        return safeLoginReturnPath(`${location.pathname}${query}`.split("#")[0] || "/app");
      }
      if (typeof location.href === "string" && location.href.startsWith("/")) {
        return safeLoginReturnPath(location.href.split("#")[0] || "/app");
      }
      if (typeof location.href === "string" && location.href) {
        const parsed = new URL(location.href, "http://localhost");
        return safeLoginReturnPath(`${parsed.pathname}${parsed.search}` || "/app");
      }
    } catch { /* malformed location falls back below */ }
    return "/app";
  }

  // Splits a return path into its path, the query fields that are not a
  // sign-in landing token, and that token. Other fields stay byte-exact.
  function splitLandingToken(returnPath) {
    const queryStart = returnPath.indexOf("?");
    if (queryStart < 0) return { pathname: returnPath, fields: [], token: null };
    const fields = [];
    let token = null;
    for (const field of returnPath.slice(queryStart + 1).split("&")) {
      if (field.startsWith(SIGN_IN_LANDING_FIELD)) token = field.slice(SIGN_IN_LANDING_FIELD.length);
      else fields.push(field);
    }
    return { pathname: returnPath.slice(0, queryStart), fields, token };
  }

  function joinReturnPath(pathname, fields) {
    return fields.length > 0 ? `${pathname}?${fields.join("&")}` : pathname;
  }

  // 128 bits from the platform CSPRNG, hex encoded so the token needs no
  // escaping in the return path.
  function newLandingToken(crypto) {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // A pending sign-out sends its landing token through OAuth in the return
  // path. The callback redirects there only after it has revoked the session
  // behind the cookie it replaces, so the landing proves that revocation ran.
  function loginStartUrl(location, landingToken = null) {
    const { pathname, fields } = splitLandingToken(currentLoginReturnPath(location));
    const landing = landingToken ? [`${SIGN_IN_LANDING_FIELD}${landingToken}`] : [];
    const joined = joinReturnPath(pathname, [...fields, ...landing]);
    // A path too long to carry the token returns to the app root with it. The
    // fallback is validated too, so the return path stays same-origin.
    const returnPath = safeLoginReturnPath(joined) === joined ? joined
      : safeLoginReturnPath(joinReturnPath("/app", landing));
    return `/auth/google/start?return=${encodeURIComponent(returnPath)}`;
  }

  function createElementWithClass(document, tag, className) {
    const element = document.createElement(tag);
    if (element && className) element.className = className;
    return element;
  }

  // The typed-word field of a confirmation: a visible label, the input, and
  // an error line the dialog fills when the word is wrong.
  function createConfirmationField(document, id) {
    const label = createElementWithClass(document, "label", "confirmation-field");
    const fieldLabel = createElementWithClass(document, "span", "confirmation-field-label");
    const input = createElementWithClass(document, "input", "bootstrap-dialog-input");
    input.id = `${id}Field`;
    input.type = "text";
    input.autocomplete = "off";
    input.setAttribute?.("aria-describedby", `${id}Message ${id}Error`);
    label.append?.(fieldLabel, input);
    const error = createElementWithClass(document, "p", "confirmation-error");
    error.id = `${id}Error`;
    error.setAttribute?.("role", "alert");
    error.hidden = true;
    return { label, fieldLabel, input, error };
  }

  // An in-page confirmation for a destructive account action. The form lets
  // Enter submit, and the confirm button carries the danger style. Returns
  // null where the document cannot build a dialog.
  function createConfirmationDialog(document, id, { field = false } = {}) {
    if (!document?.createElement || !document?.body?.append) return null;
    const dialog = createElementWithClass(document, "dialog", "bootstrap-dialog confirmation-dialog");
    if (!dialog) return null;
    dialog.id = id;
    dialog.setAttribute?.("aria-labelledby", `${id}Title`);
    dialog.setAttribute?.("aria-describedby", `${id}Message`);
    dialog.setAttribute?.("aria-modal", "true");
    const form = createElementWithClass(document, "form", "bootstrap-ticket confirmation-form");
    const title = createElementWithClass(document, "h2", "bootstrap-dialog-title");
    title.id = `${id}Title`;
    const message = createElementWithClass(document, "p", "bootstrap-dialog-message");
    message.id = `${id}Message`;
    const typed = field ? createConfirmationField(document, id) : null;
    const actions = createElementWithClass(document, "div", "bootstrap-dialog-actions bootstrap-actions");
    const confirm = createElementWithClass(document, "button", "bootstrap-dialog-button confirmation-danger");
    confirm.type = "submit";
    const cancel = createElementWithClass(document, "button", "bootstrap-dialog-button confirmation-cancel");
    cancel.type = "button";
    actions.append?.(confirm, cancel);
    form.append?.(title, message, ...(typed ? [typed.label, typed.error] : []), actions);
    dialog.append?.(form);
    document.body.append(dialog);
    return { dialog, form, title, message, confirm, cancel,
      fieldLabel: typed?.fieldLabel || null, input: typed?.input || null, error: typed?.error || null };
  }

  function bindActions(owner, names) {
    return Object.fromEntries(names.map((name) => {
      owner[name] = owner[name].bind(owner);
      return [name, owner[name]];
    }));
  }

  const manifest = Object.freeze({
    name: "session",
    externals: ["host", "syncCore", "syncStorage", "elements"],
    requires: [
      "captureAccountContext", "captureDatabaseContext",
      "database", "clearLocalData", "tr", "render", "renderProfile", "renderSyncStatus",
      "showNotice", "quarantineOwnerState", "restoreOwnerState", "restartBootstrapForCurrentAccount",
      "needsBootstrapResolution", "prepareBootstrap", "syncNow", "scheduleSync", "scheduleRetry",
      "resetSyncRetry", "refreshAllPendingOperations", "tabId", "cleanupIdentity",
      "assertCleanupIdentity", "resumeStartup"
    ],
    provides: [
      "activateCachedOwnerOffline", "fetchSessionPayload", "applySessionPayload", "loadSession",
      "refreshMutationCsrf", "postMutation", "fetchHistorySegment", "redirectToLogin", "openRevisionStream",
      "closeRevisionStreamForIdentityChange", "closeRevisionStream", "pollRemoteState",
      "queueSessionRevalidation", "restoreSessionAndSync", "settleDeferredSession", "handleOnline", "handleOffline",
      "accountDeletionConfirmationIsValid", "pendingLocalLogout", "markPendingLogout",
      "clearPendingLogout", "clearPendingLogoutData", "initializeSession",
      "requestSessionRevocation", "deleteAccount", "confirmDeleteAccount",
      "cancelDeleteAccount", "logout", "retryPendingLogout", "enableBrowserPush",
      "setFetchForTest", "setStorageMethodForTest", "setRevisionStreamForTest",
      "hasRevisionStreamForTest"
    ],
    emits: ["revision-hint"],
    listens: []
  });

  class RevisionStream {
    constructor(state, { host, syncCore }, use, emit, push) {
      Object.assign(this, { state, host, syncCore, use, emit, push });
      this.eventSource = null;
      this.streamContext = null;
      this.receiveRevision = this.receiveRevision.bind(this);
      this.receiveEventLogHead = this.receiveEventLogHead.bind(this);
    }

    actions() {
      return bindActions(this, [
        "openRevisionStream", "closeRevisionStreamForIdentityChange", "closeRevisionStream",
        "pollRemoteState", "setRevisionStreamForTest", "hasRevisionStreamForTest"
      ]);
    }

    receiveRevision(event) {
      let revision = Number(event.data);
      try {
        const payload = JSON.parse(event.data);
        revision = Number(payload.revision ?? payload);
      } catch {
        // Plain revision strings are valid event payloads.
      }
      this.emit("revision-hint", { revision: Number.isFinite(revision) ? revision : null });
    }

    receiveEventLogHead(event) {
      try {
        const payload = JSON.parse(event.data);
        const logEpoch = Number(payload.logEpoch);
        const headSeq = Number(payload.headSeq);
        if (Number.isFinite(logEpoch) && Number.isFinite(headSeq)) {
          this.emit("revision-hint", { revision: null, logEpoch, headSeq });
          return;
        }
      } catch { /* fall back to forced pull */ }
      this.emit("revision-hint", { revision: null });
    }

    openRevisionStream(context = this.use.captureAccountContext()) {
      if (!accountOperation.isCurrent(context)) return;
      if (this.eventSource && !accountOperation.isCurrent(this.streamContext)) this.closeRevisionStream();
      if (!this.state.sessionIdentityValidated || !this.state.authenticated
        || this.use.needsBootstrapResolution() || !this.host.navigator.onLine || this.eventSource) return;
      const useEventLog = Boolean(this.state.eventLogCutover?.active);
      this.eventSource = useEventLog
        ? new this.host.EventSource("/api/v2/stream")
        : new this.host.EventSource("/api/v1/stream");
      const stream = this.eventSource;
      this.streamContext = context;
      const handler = useEventLog ? this.receiveEventLogHead : this.receiveRevision;
      const receive = (event) => {
        if (stream === this.eventSource && accountOperation.isCurrent(context)) handler(event);
      };
      // The browser reopens a dropped stream by itself, so a push registration
      // that failed while offline is tried again on every connection.
      this.eventSource.addEventListener("open", () => {
        if (stream === this.eventSource) this.push.enable(context);
      });
      this.eventSource.onmessage = receive;
      this.eventSource.addEventListener(useEventLog ? "head" : "revision", receive);
      this.eventSource.onerror = (event) => {
        if (stream !== this.eventSource || !accountOperation.isCurrent(context)) return;
        const failure = event instanceof Error ? event : new Error("revision stream error");
        reportFrontendError(failure, "session.stream.error");
        if (!this.host.navigator.onLine) this.closeRevisionStream();
      };
    }

    closeRevisionStreamForIdentityChange(nextUserId) {
      if (!nextUserId || (this.syncCore.accountOwnerId(this.state.user) && this.syncCore.accountOwnerId(this.state.user) !== nextUserId)) this.closeRevisionStream();
    }

    closeRevisionStream() {
      this.eventSource?.close();
      this.eventSource = null;
      this.streamContext = null;
    }

    pollRemoteState(runSync = this.use.syncNow) {
      if (!this.state.ready || !this.state.sessionIdentityValidated || !this.state.authenticated
        || !this.state.csrfToken || this.use.needsBootstrapResolution() || !this.host.navigator.onLine) return false;
      runSync(true);
      return true;
    }

    setRevisionStreamForTest(value) {
      this.eventSource = value;
      this.streamContext = value ? this.use.captureAccountContext() : null;
    }

    hasRevisionStreamForTest() {
      return Boolean(this.eventSource);
    }
  }

  class SessionLifecycle {
    constructor(state, external, use, stream, push) {
      Object.assign(this, { state, use, stream, push }, external);
      this.redirecting = false;
      this.sessionRequestSequence = 0;
      this.logoutFailureContexts = new WeakMap();
      this.authenticatedContexts = new WeakMap();
      this.sessionCompletionContexts = new WeakMap();
      this.deletionMarkerFailureNames = new Set();
      this.logoutMarkerFailureNames = new Set();
      this.logoutCleanupRetryRequired = false;
      this.deletionAttemptRecords = new WeakMap();
      this.sessionDeferred = false;
    }

    actions() {
      return bindActions(this, [
        "activateCachedOwnerOffline", "fetchSessionPayload", "applySessionPayload", "loadSession",
        "refreshMutationCsrf", "postMutation", "fetchHistorySegment", "redirectToLogin", "queueSessionRevalidation",
        "restoreSessionAndSync", "settleDeferredSession", "handleOnline", "handleOffline", "accountDeletionConfirmationIsValid",
        "pendingLocalLogout", "markPendingLogout", "clearPendingLogout", "clearPendingLogoutData",
        "initializeSession", "requestSessionRevocation", "deleteAccount", "confirmDeleteAccount",
        "cancelDeleteAccount", "logout", "retryPendingLogout", "enableBrowserPush",
        "setFetchForTest", "setStorageMethodForTest"
      ]);
    }

    async activateCachedOwnerOffline(context = this.use.captureAccountContext()) {
      if (!accountOperation.isCurrent(context)) return false;
      if (this.state.localOnly || this.pendingLocalLogout()) return false;
      const local = this.state.quarantinedLocal;
      if (!this.syncCore.validAccountIncarnation(local?.user?.accountIncarnation)) return false;
      if (!this.syncCore.canUseCachedOwnerOffline({
        sessionValidated: this.state.sessionIdentityValidated, cachedUserId: this.syncCore.accountOwnerId(local?.user),
        localOwnerId: this.state.localOwnerId, gateOwned: this.state.bootstrapGateOwned,
        pending: this.state.bootstrapPending
      })) return false;
      try {
        await this.syncStorage.clearBootstrapGate(this.use.database(), this.use.tabId(), context);
        context.assertCurrent();
      } catch {
        return false;
      }
      context.publishIdentity(() => this.use.restoreOwnerState(local));
      Object.assign(this.state, {
        quarantinedLocal: null, authenticated: false, csrfToken: null, offlineOwnerMode: true,
        bootstrapBlocked: false, bootstrapGatePersisted: false, bootstrapGateOwned: false
      });
      return true;
    }

    async fetchSessionPayload(context, signal) {
      accountOperation.requireBound(context);
      const sequence = ++this.sessionRequestSequence;
      const identity = this.pendingLocalLogout() ? this.use.cleanupIdentity() : null;
      const binding = await this.readSessionBinding(context);
      context.assertCurrent();
      const response = await this.host.fetch("/api/v1/me", {
        ...(signal && { signal }),
        credentials: "same-origin", cache: "no-store"
      });
      context.assertCurrent();
      await this.validateSessionBinding(binding, context, sequence);
      context.assertCurrent();
      if (response.status === 401) {
        let completed = context;
        if (identity) {
          completed = await this.settlePendingLogoutLocally(identity, context);
          if (!completed) return null;
        }
        accountOperation.requireBound(completed);
        this.redirectToLogin();
        return null;
      }
      if (!response.ok) throw new Error(this.use.tr(
        "session.checkFailed", { status: response.status }, `Session check failed (${response.status}).`
      ));
      const payload = await response.json();
      context.assertCurrent();
      await this.validateSessionBinding(binding, context, sequence);
      context.assertCurrent();
      Object.defineProperty(payload, "accountBinding", { value: {
        ...binding, ownerId: this.syncCore.authenticatedOwnerId(payload.user)
      } });
      return payload;
    }

    async validateSessionBinding(binding, context, sequence) {
      accountOperation.requireBound(context);
      const current = await this.readSessionBinding(context);
      context.assertCurrent();
      if (sequence !== this.sessionRequestSequence || JSON.stringify(current) !== JSON.stringify(binding)) {
        throw new this.syncStorage.AccountOwnershipError();
      }
    }

    readSessionBinding(context) {
      accountOperation.requireBound(context);
      // Pending sign-out recovery can authenticate before storage opens.
      return context.database ? this.syncStorage.readAccountBinding(context.database)
        : Promise.resolve({ sourceOwnerId: null, gateOwnerId: null });
    }

    applySessionPayload(payload, context) {
      accountOperation.requireBound(context);
      const authenticatedContext = context.publishIdentity(() => {
        this.stream.closeRevisionStreamForIdentityChange(this.syncCore.authenticatedOwnerId(payload.user));
        this.state.authenticatedAccountBinding = payload.accountBinding || null;
        this.state.user = payload.user || null;
        this.state.csrfToken = payload.csrfToken || null;
        this.state.authenticated = true;
        this.state.sessionIdentityValidated = true;
        this.state.offlineOwnerMode = false;
      });
      authenticatedContext.assertCurrent();
      this.use.renderProfile();
      return authenticatedContext;
    }

    setAsidePreviousOwner(sourceOwnerId, payload, context) {
      // The first account's session can end without a sign-out. Its phase ends
      // must stop now, not after the person has answered the ownership dialog.
      this.push.release();
      this.stream.closeRevisionStreamForIdentityChange(this.syncCore.accountOwnerId(payload.user));
      context.publishIdentity(() => {
        this.use.quarantineOwnerState();
        this.state.localOwnerId = sourceOwnerId;
      });
    }

    async loadSession(context = this.use.captureAccountContext()) {
      accountOperation.requireBound(context);
      if (this.pendingDeletionAttempt() && await this.recoverPendingDeletion(context)) return false;
      const identity = this.pendingLocalLogout() ? this.use.cleanupIdentity() : null;
      const payload = await this.fetchSessionPayload(context);
      const completed = this.sessionCompletionContexts.get(context) || context;
      completed.assertCurrent();
      if (!payload) return false;
      if (identity && this.completedSignInLanding()) return this.finishSignInLanding(identity, context);
      if (identity || this.pendingLocalLogout()) return this.finishPendingLogout(payload, identity, context);
      const previousOwnerId = this.syncCore.accountOwnerId(this.state.user) || this.state.localOwnerId;
      if (previousOwnerId && this.syncCore.accountOwnerId(payload.user) !== previousOwnerId) {
        const sourceOwnerId = this.state.localOwnerId || previousOwnerId;
        this.setAsidePreviousOwner(sourceOwnerId, payload, context);
        this.state.bootstrapBlocked = true;
        const authenticatedContext = this.applySessionPayload(payload, context);
        this.authenticatedContexts.set(context, authenticatedContext);
        await this.use.restartBootstrapForCurrentAccount(authenticatedContext);
        authenticatedContext.assertCurrent();
        this.use.render();
        return true;
      }
      const authenticatedContext = this.applySessionPayload(payload, context);
      this.authenticatedContexts.set(context, authenticatedContext);
      return true;
    }

    async finishPendingLogout(payload, identity, issuer) {
      const userId = this.syncCore.accountOwnerId(payload.user);
      if (!identity || typeof userId !== "string" || !userId
        || identity.expectedUserId && identity.expectedUserId !== userId) {
        throw new this.syncStorage.AccountOwnershipError();
      }
      const authorized = { ...identity, expectedUserId: userId, authenticatedUserId: userId };
      this.use.assertCleanupIdentity(authorized);
      this.stream.closeRevisionStream();
      const context = await this.use.clearLocalData(authorized, issuer);
      accountOperation.requireBound(context);
      this.use.assertCleanupIdentity(authorized);
      if (this.use.database() !== null) throw new this.syncStorage.AccountOwnershipError();
      try {
        if (!await this.requestSessionRevocation(payload.csrfToken || null, userId, context)) throw new Error(this.use.tr(
          "account.logout.revocationPending", {}, "Pending sign-out could not be revoked yet."
        ));
      } catch (error) {
        if (accountOperation.isCurrent(context)) {
          this.use.assertCleanupIdentity(authorized);
          this.state.logoutRecoveryRequired = true;
          this.logoutFailureContexts.set(error, context);
        }
        throw error;
      }
      this.use.assertCleanupIdentity(authorized);
      context.publishIdentity(() => {
        this.state.logoutRecoveryRequired = false;
        this.clearPendingLogout();
      });
      this.sessionCompletionContexts.set(issuer, context);
      this.redirectToLogin();
      return false;
    }

    async refreshMutationCsrf(expectedUserId, context, signal) {
      accountOperation.requireBound(context);
      if (context.ownerId !== expectedUserId) throw new this.syncStorage.AccountOwnershipError();
      const payload = await this.fetchSessionPayload(context, signal);
      context.assertCurrent();
      if (!payload) throw new Error(this.use.tr(
        "session.refreshRequiresSignIn", {}, "Session refresh requires sign-in."
      ));
      if (!this.syncCore.accountOwnerId(payload.user) || this.syncCore.accountOwnerId(payload.user) !== expectedUserId) {
        const sourceOwnerId = this.state.localOwnerId || expectedUserId;
        this.setAsidePreviousOwner(sourceOwnerId, payload, context);
        this.state.bootstrapBlocked = true;
        const authenticatedContext = this.applySessionPayload(payload, context);
        await this.use.restartBootstrapForCurrentAccount(authenticatedContext);
        authenticatedContext.assertCurrent();
        this.use.render();
        throw new Error(this.use.tr(
          "session.accountChanged", {}, "Signed-in account changed during mutation retry."
        ));
      }
      this.applySessionPayload(payload, context);
      context.assertCurrent();
      return this.state.csrfToken;
    }

    async postMutation(url, body, expectedUserId, context) {
      accountOperation.requireBound(context);
      if (context.ownerId !== expectedUserId) throw new this.syncStorage.AccountOwnershipError();
      const headers = this.syncCore.accountHeaders(expectedUserId);
      const signal = url === "/api/v2/sync" ? AbortSignal.timeout(30_000) : undefined;
      let timing = null;
      const response = await this.syncCore.postJSONWithCsrfRetry({
        fetcher: async (...args) => {
          context.assertCurrent();
          await this.syncStorage.guardedMutation(this.use.database(), [], () => {}, {
            ...context, allowBootstrap: url === "/api/v1/bootstrap/resolve",
            eventLogExchange: url === "/api/v2/sync" || url === "/api/v2/sync/divergence"
          });
          context.assertCurrent();
          if (signal) args[1].signal = signal;
          return this.host.fetch(...args);
        }, url, body, headers, csrfToken: this.state.csrfToken,
        assertCurrent: context.assertCurrent,
        refreshCsrf: () => this.refreshMutationCsrf(expectedUserId, context, signal),
        nextRequestSequence: () => {
          context.assertCurrent();
          return this.syncStorage.allocateClockRequestSequence(this.use.database(), context);
        },
        onTiming: (value) => { timing = value; }
      });
      context.assertCurrent();
      return { response, timing };
    }

    async fetchHistorySegment(segmentId, context) {
      accountOperation.requireBound(context);
      context.assertCurrent();
      const response = await this.host.fetch(`/api/v2/sync/segments/${encodeURIComponent(segmentId)}`, {
        signal: AbortSignal.timeout(30_000), credentials: "same-origin", cache: "no-store"
      });
      if (!response.ok) throw new Error(`History segment request failed (${response.status}).`);
      const body = await response.text();
      context.assertCurrent();
      return body;
    }

    redirectToLogin() {
      if (this.redirecting) return;
      if (this.state.logoutRecoveryRequired
        && (this.state.logoutRecoveryBusy || !this.host.navigator.onLine)) {
        this.use.render();
        return;
      }
      this.redirecting = true;
      const location = this.host.location?.search === "?local=1" ? { pathname: "/app" } : this.host.location;
      this.host.location.assign(loginStartUrl(location, this.pendingSignInToken()));
    }

    // Only for a sign-out the server confirmed: nothing is left to recover, so
    // the user sees the server's signed-out page rather than the Google account
    // chooser. While the marker still stands, the sign-in redirect stays: its
    // landing token proves that the revocation ran.
    leaveAfterSignOut() {
      if (this.pendingLocalLogout()) {
        this.redirectToLogin();
        return;
      }
      if (this.redirecting) return;
      this.redirecting = true;
      this.host.location.assign(SIGNED_OUT_PATH);
    }

    // One token serves the marker until a landing consumes it, so every tab
    // that signs in to recover lands with a token the shared marker accepts.
    pendingSignInToken() {
      if (!this.pendingLocalLogout() || typeof this.host.crypto?.getRandomValues !== "function") return null;
      try {
        const stored = this.host.localStorage.getItem(PENDING_LOGOUT_SIGN_IN_KEY);
        if (stored) return stored;
        const token = newLandingToken(this.host.crypto);
        this.host.localStorage.setItem(PENDING_LOGOUT_SIGN_IN_KEY, token);
        return token;
      } catch (error) {
        // Without a stored token the landing falls back to revoking the new session.
        this.reportLogoutMarkerFailure(error);
        return null;
      }
    }

    // The token is single use. A matching landing consumes it before cleanup,
    // so a retried or replayed landing revokes the new session as before. A
    // mismatch leaves it, so a crafted landing URL cannot spend it.
    completedSignInLanding() {
      const { token } = splitLandingToken(currentLoginReturnPath(this.host.location));
      if (!token) return false;
      try {
        if (this.host.localStorage.getItem(PENDING_LOGOUT_SIGN_IN_KEY) !== token) return false;
        this.host.localStorage.removeItem(PENDING_LOGOUT_SIGN_IN_KEY);
        return true;
      } catch (error) {
        // Unusable storage fails closed: the landing revokes the new session as before.
        this.reportLogoutMarkerFailure(error);
        return false;
      }
    }

    // The server no longer accepts the signed-out session, so only local
    // cleanup remains. A failed cleanup keeps the marker for the next retry.
    async settlePendingLogoutLocally(identity, context) {
      const cleanup = await this.clearPendingLogoutData(identity, context);
      if (!cleanup.cleared) return null;
      accountOperation.requireBound(cleanup.context);
      this.use.assertCleanupIdentity(identity);
      cleanup.context.publishIdentity(() => this.clearPendingLogout());
      this.sessionCompletionContexts.set(context, cleanup.context);
      return cleanup.context;
    }

    // The callback already revoked the signed-out session before it sent the
    // browser to this landing. Local data clears before the marker, and the
    // URL changes only after both, so a failed cleanup keeps the marker.
    async finishSignInLanding(identity, issuer) {
      this.stream.closeRevisionStream();
      if (!await this.settlePendingLogoutLocally(identity, issuer)) return false;
      const { pathname, fields } = splitLandingToken(currentLoginReturnPath(this.host.location));
      this.redirecting = true;
      this.host.location.replace(joinReturnPath(pathname, fields));
      return false;
    }

    queueSessionRevalidation(context = this.use.captureAccountContext()) {
      if (!accountOperation.isCurrent(context)) return;
      Object.assign(this.state, {
        bootstrapSubmitting: false, bootstrapPending: null, bootstrapStrategy: null,
        bootstrapConflict: false, bootstrapError: null, bootstrapLimitError: null,
        bootstrapBlocked: true, bootstrapGateOwned: false, sessionIdentityValidated: false
      });
      this.stream.closeRevisionStream();
      this.use.render();
      if (this.pendingLocalLogout()) return;
      this.host.setTimeout(() => {
        if (accountOperation.isCurrent(context)) return this.restoreSessionAndSync(context);
      }, timingMs("defer", 0));
    }

    async restoreSessionAndSync(context) {
      if (this.state.localOnly) return;
      if (!accountOperation.isCurrent(context)) return;
      if (this.state.ready === false || this.state.logoutRecoveryRequired) return this.resumePendingStartup(context);
      try {
        if (!this.state.sessionIdentityValidated || !this.state.authenticated || !this.state.csrfToken) {
          await this.loadSession(context);
          context.assertCurrent();
        }
        if (this.state.authenticated) {
          if (this.use.needsBootstrapResolution()) await this.use.prepareBootstrap(context);
          else {
            this.stream.openRevisionStream(context);
            await this.use.syncNow(true, context);
          }
          context.assertCurrent();
        }
        this.settleDeferredSession();
      } catch (error) {
        if (!accountOperation.isCurrent(context)) return;
        await this.activateCachedOwnerOffline(context);
        if (!accountOperation.isCurrent(context)) return;
        this.state.retrying = true;
        this.use.scheduleRetry(context);
        this.host.console.warn("Pomodorough remains offline:", error);
        reportFrontendError(error, "session.restore.offline");
        this.renderReported("session.restore.offline");
      }
    }

    // A catch path renders last, after its retry is scheduled and its error is
    // reported. A render that throws there is reported under the same operation
    // and does not escape, so the scheduled retry can still recover the page.
    // Settling a deferred session renders the same way, because it runs inside
    // those paths and in the retry timer before the next synchronization.
    renderReported(operation) {
      try {
        this.use.render();
      } catch (error) {
        this.host.console.warn("Pomodorough could not render:", error);
        reportFrontendError(error, operation);
      }
    }

    handleOnline() {
      this.state.retrying = false;
      this.use.resetSyncRetry();
      this.use.render();
      const context = this.state.ready === false || this.state.logoutRecoveryRequired
        ? this.use.captureDatabaseContext() : this.use.captureAccountContext();
      return this.restoreSessionAndSync(context);
    }

    handleOffline() {
      this.state.syncing = false;
      this.state.retrying = false;
      this.stream.closeRevisionStream();
      this.use.render();
    }

    accountDeletionConfirmationIsValid(value) {
      return value === "DELETE";
    }

    pendingLocalLogout() {
      try { return this.host.localStorage.getItem(PENDING_LOGOUT_KEY) !== null; } catch { return false; }
    }

    enableBrowserPush() {
      return this.push.enable(this.use.captureAccountContext());
    }

    markPendingLogout() {
      this.push.release();
      try {
        this.host.localStorage.removeItem(PENDING_LOGOUT_SIGN_IN_KEY);
        this.host.localStorage.setItem(PENDING_LOGOUT_OWNER_KEY, JSON.stringify({
          userId: this.syncCore.accountOwnerId(this.state.user) || this.state.localOwnerId || null
        }));
        this.host.localStorage.setItem(PENDING_LOGOUT_KEY, "1");
        this.logoutMarkerFailureNames.clear();
        return true;
      } catch (error) {
        // IndexedDB is still cleared below when durable marker storage is unavailable.
        this.reportLogoutMarkerFailure(error);
        return false;
      }
    }

    reportLogoutMarkerFailure(error) {
      const name = ["QuotaExceededError", "SecurityError"].includes(error?.name) ? error.name : "StorageError";
      if (this.logoutMarkerFailureNames.has(name)) return;
      this.logoutMarkerFailureNames.add(name);
      // Storage exceptions can contain account credentials or marker contents.
      const failure = new Error("Sign-out recovery marker storage failed.");
      failure.name = name;
      this.host.console.warn("Pomodorough sign-out recovery marker storage failed:", failure);
      reportFrontendError(failure, "session.logout.marker-write-failed");
    }

    clearPendingLogout() {
      try {
        this.host.localStorage.removeItem(PENDING_LOGOUT_KEY);
        this.host.localStorage.removeItem(PENDING_LOGOUT_OWNER_KEY);
        this.host.localStorage.removeItem(PENDING_LOGOUT_SIGN_IN_KEY);
      } catch {
        // A successful server revocation makes a stale inaccessible marker harmless.
      }
    }

    pendingDeletionAttempt() {
      try {
        const record = this.host.localStorage.getItem(PENDING_DELETION_KEY);
        const attempt = JSON.parse(record || "null");
        if (!attempt || (attempt.stage !== "issued" && attempt.stage !== undefined)) return null;
        this.syncCore.accountHeaders(attempt.userId);
        if (typeof attempt.csrfToken !== "string" || !attempt.csrfToken) return null;
        this.deletionAttemptRecords.set(attempt, record);
        return attempt;
      } catch { return null; }
    }
    writePendingDeletionAttempt(attempt) {
      try {
        if (!attempt) {
          this.host.localStorage.removeItem(PENDING_DELETION_KEY);
          return true;
        }
        this.syncCore.accountHeaders(attempt.userId);
        const identified = { ...attempt, attemptId: this.host.crypto.randomUUID() };
        const serialized = JSON.stringify({ ...identified, stage: "candidate" });
        const storage = this.host.localStorage;
        storage.setItem(PENDING_DELETION_KEY, serialized);
        if (storage.getItem(PENDING_DELETION_KEY) !== serialized) {
          throw new Error("Account deletion recovery marker readback failed.");
        }
        // Only a verified candidate can become recovery-eligible. setItem is atomic:
        // a failed promotion leaves the candidate inert, including after a crash.
        storage.setItem(PENDING_DELETION_KEY, JSON.stringify({ ...identified, stage: "issued" }));
        this.deletionMarkerFailureNames.clear();
        return true;
      } catch (error) {
        if (attempt) this.reportDeletionMarkerFailure(error);
        return false;
      }
    }

    reportDeletionMarkerFailure(error) {
      const name = ["QuotaExceededError", "SecurityError"].includes(error?.name) ? error.name : "StorageError";
      if (this.deletionMarkerFailureNames.has(name)) return;
      this.deletionMarkerFailureNames.add(name);
      // Storage exceptions can contain account credentials or marker contents.
      const failure = new Error("Account deletion recovery marker storage failed.");
      failure.name = name;
      this.host.console.warn("Pomodorough account deletion recovery marker storage failed:", failure);
      reportFrontendError(failure, "session.delete-account.marker-write-failed");
    }

    assertPendingDeletionAttempt(attempt) {
      let record;
      try { record = this.host.localStorage.getItem(PENDING_DELETION_KEY); }
      catch { throw new this.syncStorage.AccountOwnershipError(); }
      if (record !== this.deletionAttemptRecords.get(attempt)) throw new this.syncStorage.AccountOwnershipError();
    }

    deletionRecoveryContext(attempt, issuer) {
      accountOperation.requireBound(issuer);
      const captureIdentity = () => ({ ...issuer, assertCurrent: () => {
        issuer.assertCurrent();
        this.assertPendingDeletionAttempt(attempt);
      } });
      // Retain the issuing connection and account guard inside cleanup's transaction.
      return accountOperation.bind(captureIdentity(), this.use.database,
        this.syncStorage.AccountOwnershipError, captureIdentity);
    }

    requestDeletionRecovery(attempt, context) {
      accountOperation.requireBound(context);
      // Legacy markers cannot prove whether readback passed. Only consult an
      // existing server receipt for them; never authorize a new deletion.
      const issued = attempt.stage === "issued";
      return this.host.fetch(issued ? "/api/v1/account" : "/api/v1/account/deletion-receipt", {
        method: issued ? "DELETE" : "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": attempt.csrfToken,
          ...this.syncCore.accountHeaders(attempt.userId) },
        ...(issued ? { body: JSON.stringify({ confirmation: "DELETE" }) } : {})
      });
    }
    async recoverPendingDeletion(context) {
      accountOperation.requireBound(context);
      const attempt = this.pendingDeletionAttempt(); if (!attempt) return false;
      if (context.ownerId && context.ownerId !== attempt.userId) return false;
      const recovery = this.deletionRecoveryContext(attempt, context);
      let response;
      try {
        response = await this.requestDeletionRecovery(attempt, recovery);
        recovery.assertCurrent();
      } catch { return !accountOperation.isCurrent(recovery); }
      if (response?.status !== 204) {
        if (response?.status === 401 || response?.status === 400 || response?.status === 403) this.writePendingDeletionAttempt(null);
        return false;
      }
      if (context.ownerId !== attempt.userId) return false;
      return this.completeDeletionRecovery(attempt, context, recovery);
    }

    async completeDeletionRecovery(attempt, issuer, recovery) {
      let completed = recovery;
      try {
        recovery.assertCurrent();
        recovery.publishIdentity(() => issuer.publishIdentity(() => this.markPendingLogout()));
        const identity = this.use.cleanupIdentity();
        recovery.assertCurrent();
        completed = await this.use.clearLocalData(identity, recovery);
        accountOperation.requireBound(completed);
        this.assertPendingDeletionAttempt(attempt);
        this.use.assertCleanupIdentity(identity);
        // Only cleanup's own close authorizes this completion context. Never
        // capture the active connection to authorize an old response.
        completed.publishIdentity(() => {
          this.assertPendingDeletionAttempt(attempt);
          this.clearPendingLogout();
          if (!this.pendingLocalLogout()) this.writePendingDeletionAttempt(null);
        });
      } catch (error) {
        if (error.name === "AccountOwnershipError" || !accountOperation.isCurrent(completed)) return true;
        try { this.assertPendingDeletionAttempt(attempt); }
        catch { return true; }
        this.host.console.warn("Deleted account local-data cleanup will retry on next launch:", error);
        reportFrontendError(error, "session.delete-account.cleanup-retry");
      }
      if (!accountOperation.isCurrent(completed)) return true;
      this.redirectToLogin();
      return true;
    }
    // The cleanup error's own text goes to the console and error reporting.
    // The notice is shown as standing: a change refused while sign-out
    // recovery blocks the controls leaves it in place.
    logoutCleanupFailedNotice() {
      return this.use.tr("notice.logoutCleanupFailed", {},
        "Signed-out data on this device could not be cleared. Try again.");
    }

    // Once a later cleanup succeeds the failure no longer holds: the notice is
    // dismissed on the next render and no longer outranks a refusal.
    logoutCleanupFailedOptions() {
      return { precedence: "standing", staleWhen: () => !this.state.logoutRecoveryRequired };
    }

    async clearPendingLogoutData(identity, issuer) {
      accountOperation.requireBound(issuer);
      this.push.finishRelease();
      if (!this.pendingLocalLogout()) return { cleared: true, context: issuer };
      try {
        const completed = await this.use.clearLocalData(identity, issuer);
        accountOperation.requireBound(completed);
        this.state.logoutRecoveryRequired = false;
        this.state.logoutRecoveryFailure = null;
        return { cleared: true, context: completed };
      } catch (error) {
        const context = error.cleanupContext || issuer;
        if (!accountOperation.isCurrent(context)) return { cleared: false, context };
        this.state.logoutRecoveryRequired = true;
        this.state.logoutRecoveryFailure = this.logoutCleanupFailedNotice();
        this.use.showNotice(this.logoutCleanupFailedNotice(), this.logoutCleanupFailedOptions());
        this.host.console.warn("Pomodorough pending logout cleanup failed:", error);
        reportFrontendError(error, "session.logout-recovery.cleanup-failed");
        this.use.render();
        return { cleared: false, context };
      }
    }

    // The pending sign-out dialog covers the page notice, so a retry that
    // leaves recovery unfinished says why inside the dialog.
    async retryPendingLogout() {
      if (this.state.logoutRecoveryBusy) return false;
      this.state.logoutRecoveryFailure = null;
      try {
        return await this.runPendingLogoutRetry();
      } finally {
        this.explainUnfinishedLogoutRecovery();
      }
    }

    explainUnfinishedLogoutRecovery() {
      const { state } = this;
      if (!state.logoutRecoveryRequired || this.redirecting) return;
      if (state.bootstrapSignOutError || state.logoutRecoveryFailure) return;
      state.logoutRecoveryFailure = this.host.navigator?.onLine === false
        ? this.use.tr("account.logout.recoveryOffline", {},
          "Sign-out cleanup needs a connection. Connect, then try again.")
        : this.use.tr("account.logout.recoveryFailed", {},
          "Sign-out cleanup did not finish. Check the connection, or sign in to recover, then try again.");
      this.use.render();
    }

    async runPendingLogoutRetry() {
      if (this.logoutCleanupRetryRequired) {
        this.state.logoutRecoveryBusy = true;
        this.use.render();
        let cleaned = false;
        try { cleaned = await this.logout(); }
        finally { this.state.logoutRecoveryBusy = false; this.use.render(); }
        if (cleaned) this.redirectToLogin();
        return cleaned;
      }
      return this.resumePendingStartup(this.use.captureDatabaseContext());
    }

    async resumePendingStartup(context) {
      if (!accountOperation.isCurrent(context)) return false;
      if (this.state.logoutRecoveryBusy) return false;
      this.state.logoutRecoveryBusy = true;
      this.use.render();
      let completed = context;
      try {
        if (this.logoutCleanupRetryRequired) return false;
        const outcome = await this.use.resumeStartup(context);
        completed = outcome?.context || context;
        return outcome?.result ?? outcome;
      } finally {
        this.state.logoutRecoveryBusy = false;
        if (accountOperation.isCurrent(completed)) this.use.render();
      }
    }

    async startLocalWorkspace(context) {
      const { state, use } = this;
      const local = state.quarantinedLocal;
      // A guest must never fall through to offline restoration of a cached account.
      state.localOnly = true;
      if (!local || this.pendingLocalLogout() || local.user || state.localOwnerId
        || !state.bootstrapGateOwned || state.bootstrapPending) {
        await this.releaseRecoveryGate(context);
        context.assertCurrent();
        state.bootstrapBlocked = true;
        state.conflict = use.tr("sync.occupied", {},
          "This browser already has a workspace. Sign in to sync it or use a separate browser profile for local work.");
        use.render();
        return true;
      }
      const initialLocalSnapshot = {
        revision: local.revision, canonicalTimer: null, history: local.baseHistory, tasks: local.baseTasks,
        durationsMs: local.baseDurationsMs, autoStartBreaks: local.baseAutoStartBreaks,
        selectedTaskId: local.baseSelectedTaskId, user: null
      };
      await this.syncStorage.clearBootstrapGate(use.database(), use.tabId(), { ...context, initialLocalSnapshot });
      context.assertCurrent();
      context.publishIdentity(() => use.restoreOwnerState(local));
      Object.assign(state, {
        localOnly: true, quarantinedLocal: null, authenticated: false, csrfToken: null,
        bootstrapBlocked: false, bootstrapGatePersisted: false, bootstrapGateOwned: false
      });
      use.render();
      return true;
    }

    async initializeSession(issuer = this.use.captureAccountContext()) {
      let context = issuer;
      accountOperation.requireBound(context);
      try {
        if (this.host.location?.search === "?local=1" && await this.startLocalWorkspace(context)) return context;
        const loaded = await this.loadSession(context);
        context = this.authenticatedContexts.get(context) || this.sessionCompletionContexts.get(context) || context;
        if (loaded) {
          context.assertCurrent();
          await this.use.prepareBootstrap(context);
        }
        accountOperation.requireBound(context);
        this.settleDeferredSession();
        return context;
      } catch (error) {
        context = this.logoutFailureContexts.get(error) || context;
        if (!accountOperation.isCurrent(context)) return null;
        if (this.pendingLocalLogout()) {
          this.state.logoutRecoveryRequired = true;
          await this.releaseRecoveryGate(context);
          if (!accountOperation.isCurrent(context)) return null;
        }
        if (!this.state.sessionIdentityValidated) {
          this.state.authenticated = false;
          this.state.csrfToken = null;
          await this.activateCachedOwnerOffline(context);
          if (!accountOperation.isCurrent(context)) return null;
        }
        if (this.host.navigator.onLine) this.state.retrying = true;
        this.use.scheduleRetry(context);
        this.announceDeferredSession();
        this.host.console.warn("Pomodorough session deferred:", error);
        reportFrontendError(error, "session.initialize.deferred");
        this.renderReported("session.initialize.deferred");
        return context;
      }
    }

    // A deferred session check leaves the app working on local data. The
    // offline status and the logout recovery dialog explain their own cases,
    // so only a failure while online gets a notice. The error's own text goes
    // to the console and error reporting, never to the page.
    announceDeferredSession() {
      this.sessionDeferred = true;
      if (this.state.logoutRecoveryRequired || !this.host.navigator.onLine) return;
      this.use.showNotice(this.use.tr(
        "notice.sessionDeferred", {},
        "Your account could not be reached; try again in a moment."
      ), {
        kind: "session.initialize.deferred",
        retry: () => this.retryDeferredSession(),
        staleWhen: () => !this.sessionDeferred || !this.host.navigator.onLine
      });
    }

    async retryDeferredSession() {
      await this.handleOnline();
      if (this.sessionDeferred) this.announceDeferredSession();
    }

    // The session answered: the next render drops a notice that said it did not.
    settleDeferredSession() {
      if (!this.sessionDeferred) return;
      this.sessionDeferred = false;
      this.renderReported("session.initialize.deferred");
    }

    // A tab in logout recovery never resolves history, and its next attempt
    // acquires the gate again. pagehide does not release the gate, so holding
    // it through the retry wait blocks every other tab for the whole lease
    // when this tab closes.
    async releaseRecoveryGate(context) {
      if (!this.state.bootstrapGateOwned || !this.use.database()) return;
      try {
        await this.syncStorage.clearBootstrapGate(this.use.database(), this.use.tabId(), context);
        context.assertCurrent();
        this.state.bootstrapGateOwned = false;
      } catch (error) {
        if (!accountOperation.isCurrent(context)) return;
        // The gate then waits for its lease, as it did before this release.
        // The release is part of the deferred session start, so it reports
        // under that operation instead of adding a new one to the allowlist.
        this.host.console.warn("Pomodorough recovery gate release failed:", error);
        reportFrontendError(error, "session.initialize.deferred");
      }
    }

    async requestSessionRevocation(csrfToken, ownerId, context) {
      accountOperation.requireBound(context);
      if (!csrfToken) return false;
      const response = await this.host.fetch("/api/v1/auth/logout", {
        method: "POST", credentials: "same-origin",
        headers: { "X-CSRF-Token": csrfToken, ...this.syncCore.accountHeaders(ownerId) }
      });
      context.assertCurrent();
      if (!response.ok && response.status !== 401) throw new Error(this.use.tr(
        "account.logout.failed", { status: response.status }, `Sign out failed (${response.status}).`
      ));
      return true;
    }

    deleteAccountDialog() {
      if (this.deleteAccountDialogRefs) return this.deleteAccountDialogRefs;
      const refs = createConfirmationDialog(this.host.document, "deleteAccount", { field: true });
      if (!refs) return null;
      refs.form.addEventListener?.("submit", (event) => {
        event?.preventDefault?.();
        this.confirmDeleteAccount();
      });
      refs.cancel.addEventListener?.("click", () => this.cancelDeleteAccount());
      refs.dialog.addEventListener?.("cancel", () => this.cancelDeleteAccount());
      this.deleteAccountDialogRefs = refs;
      return refs;
    }

    openDeleteAccountDialog() {
      const refs = this.deleteAccountDialog();
      const prompt = this.use.tr(
        "account.delete.prompt", {},
        "Delete your Pomodorough account, timer history, tasks, settings, sessions, and server device records permanently? Type DELETE to confirm."
      );
      if (!refs) {
        this.use.showNotice(prompt);
        return false;
      }
      refs.title.textContent = this.use.tr("account.delete", {}, "Delete account");
      refs.message.textContent = prompt;
      refs.fieldLabel.textContent = this.use.tr("account.delete.field", {}, "Type DELETE");
      refs.confirm.textContent = this.use.tr("account.delete", {}, "Delete account");
      refs.cancel.textContent = this.use.tr("bootstrap.cancel", {}, "Cancel");
      refs.input.value = "";
      this.showDeleteAccountFieldError(null);
      if (!refs.dialog.open) refs.dialog.showModal?.();
      this.host.setTimeout?.(() => refs.input.focus?.(), timingMs("focusDefer", 0));
      return true;
    }

    // A wrong word keeps the dialog open and says so beside the field, where
    // the person is looking; null clears the error.
    showDeleteAccountFieldError(message) {
      const refs = this.deleteAccountDialogRefs;
      if (!refs) return;
      refs.error.hidden = !message;
      refs.error.textContent = message || "";
      if (message) refs.input.setAttribute?.("aria-invalid", "true");
      else refs.input.removeAttribute?.("aria-invalid");
      if (message) refs.input.focus?.();
    }

    closeDeleteAccountDialog() {
      try { this.deleteAccountDialogRefs?.dialog.close?.(); } catch { /* close never blocks deletion */ }
    }

    cancelDeleteAccount() {
      this.closeDeleteAccountDialog();
    }

    async deleteAccount(confirmation) {
      if (typeof confirmation === "string") return this.confirmDeleteAccount(confirmation);
      this.openDeleteAccountDialog();
    }

    async confirmDeleteAccount(confirmation) {
      const fromDialog = typeof confirmation !== "string";
      const value = fromDialog ? this.deleteAccountDialogRefs?.input?.value : confirmation;
      if (!this.accountDeletionConfirmationIsValid(value)) {
        const message = this.use.tr(
          "account.delete.invalid", {}, "Account was not deleted. Type DELETE exactly to confirm."
        );
        if (fromDialog && this.deleteAccountDialogRefs?.dialog.open) this.showDeleteAccountFieldError(message);
        else this.use.showNotice(message);
        return false;
      }
      this.closeDeleteAccountDialog();
      if (!this.state.csrfToken) {
        this.use.showNotice(this.use.tr(
          "account.delete.offline", {}, "Connect to the account server before deleting your account."
        ));
        return false;
      }
      this.elements.deleteAccountButton.disabled = true;
      const context = this.use.captureAccountContext();
      if (!await this.requestAccountDeletion(value, context)) return false;
      context.assertCurrent();
      this.markPendingLogout();
      const cleanupContext = this.use.captureAccountContext();
      const identity = this.use.cleanupIdentity();
      this.stream.closeRevisionStreamForIdentityChange();
      const cleaned = await this.completeAccountCleanup(identity, cleanupContext, {
        clearMarker: true, reportFailure: (error) => {
          this.host.console.warn("Deleted account local-data cleanup will retry on next launch:", error);
          reportFrontendError(error, "session.delete-account.cleanup-retry");
        }
      });
      if (!this.pendingLocalLogout()) this.writePendingDeletionAttempt(null);
      return cleaned;
    }

    async completeAccountCleanup(identity, context, completion) {
      if (!accountOperation.isCurrent(context)) return false;
      let effectsContext = context;
      try {
        const completed = await this.use.clearLocalData(identity, context);
        if (!accountOperation.isCurrent(completed)) return false;
        effectsContext = completed;
        this.use.assertCleanupIdentity(identity);
        if (completion.clearMarker) completed.publishIdentity(() => {
          this.state.logoutRecoveryRequired = false;
          this.clearPendingLogout();
        });
      } catch (error) {
        if (!accountOperation.isCurrent(context)) return false;
        completion.reportFailure(error);
        if (completion.durableRecovery === false) {
          this.logoutCleanupRetryRequired = true;
          this.state.logoutRecoveryRequired = true;
          // Retry in this dialog runs logout() again and shows its own refusal.
          // A refusal left by an overlapping click must not open with the dialog.
          this.state.bootstrapSignOutError = null;
          this.state.logoutRecoveryFailure = this.logoutCleanupFailedNotice();
          this.use.showNotice(this.logoutCleanupFailedNotice(), this.logoutCleanupFailedOptions());
          this.use.render();
          return false;
        }
      }
      if (!accountOperation.isCurrent(effectsContext)) return false;
      this.logoutCleanupRetryRequired = false;
      if (completion.showSignedOutPage) this.leaveAfterSignOut();
      else this.redirectToLogin();
      return true;
    }

    async requestAccountDeletion(confirmation, context) {
      accountOperation.requireBound(context);
      try { this.syncCore.accountHeaders(context.ownerId); }
      catch (error) {
        this.reportDeletionMarkerFailure(error);
        return this.deletionMarkerUnavailable();
      }
      try {
        await this.syncStorage.guardedMutation(this.use.database(), [], () => {}, { ...context, allowBootstrap: true });
        context.assertCurrent();
        if (!this.writePendingDeletionAttempt({ userId: context.ownerId, csrfToken: this.state.csrfToken })) {
          return this.deletionMarkerUnavailable();
        }
        const response = await this.host.fetch("/api/v1/account", {
          method: "DELETE", credentials: "same-origin",
          headers: { "Content-Type": "application/json", "X-CSRF-Token": this.state.csrfToken,
            ...this.syncCore.accountHeaders(context.ownerId) },
          body: JSON.stringify({ confirmation })
        });
        context.assertCurrent();
        if (!response.ok) {
          if (response.status === 401 || response.status === 400 || response.status === 403) this.writePendingDeletionAttempt(null);
          throw Object.assign(new Error(this.use.tr(
            "account.delete.httpFailed", { status: response.status },
            `Account deletion failed (${response.status}).`
          )), { code: ACCOUNT_DELETION_REFUSED });
        }
        return true;
      } catch (error) {
        if (!accountOperation.isCurrent(context)) return false;
        this.elements.deleteAccountButton.disabled = false;
        // Only the server's refusal carries a localized sentence of its own.
        this.use.showNotice(error.code === ACCOUNT_DELETION_REFUSED ? error.message : this.use.tr(
          "account.delete.failed", {}, "Account deletion failed. Your local data was kept."
        ));
        this.host.console.warn("Pomodorough account deletion request failed:", error);
        reportFrontendError(error, "session.delete-account.request-failed");
        return false;
      }
    }

    deletionMarkerUnavailable() {
      this.elements.deleteAccountButton.disabled = false;
      this.use.showNotice(this.use.tr("account.delete.recoveryUnavailable", {},
        "Account was not deleted because recovery information could not be saved. Your local data was kept. Check browser storage and retry."));
      return false;
    }

    observeDetachedRevocation(request, context) {
      const settlement = { settled: false, revoked: false, timedOut: false };
      request.then((revoked) => {
        settlement.settled = true;
        settlement.revoked = revoked === true;
        // A fulfilled false means no CSRF token was available, so no revoke
        // request was sent and the server session may still be valid.
        if (!settlement.revoked) this.reportDeferredRevocation(new Error("missing_csrf"), settlement, context);
      }, (error) => {
        settlement.settled = true;
        if (error?.name !== "AccountOwnershipError") this.reportDeferredRevocation(error, settlement, context);
      });
      return settlement;
    }

    reportDeferredRevocation(error, settlement, context) {
      if (settlement.timedOut || !accountOperation.isCurrent(context)) return;
      this.host.console.warn("Pomodorough server revocation deferred until reconnect:", error);
      reportFrontendError(error, "session.logout.revocation-deferred");
    }

    async settleDetachedRevocation(request, settlement, context) {
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = this.host.setTimeout(() => resolve(false), timingMs("logoutRevocation", 10_000));
      });
      const revoked = await Promise.race([request.then((revoked) => revoked === true, () => false), timeout]);
      if (timer !== null) this.host.clearTimeout?.(timer);
      if (!revoked && !settlement.settled) {
        // Bounded wait elapsed with revocation still pending: keep durable
        // recovery and report once. A late failure stays silent below.
        settlement.timedOut = true;
        if (accountOperation.isCurrent(context)) {
          const pending = new Error(this.use.tr("account.logout.revocationPending", {},
            "Pending sign-out could not be revoked yet."));
          this.host.console.warn("Pomodorough server revocation deferred until reconnect:", pending);
          reportFrontendError(pending, "session.logout.revocation-deferred");
        }
      }
      return revoked;
    }

    pendingOperationCount() {
      return this.state.pending.length + this.state.pendingTaskOperations.length
        + this.state.pendingDurationOperations.length + this.state.pendingAutoStartOperations.length
        + this.state.pendingSelectedTaskOperations.length
        + Object.keys(this.state.taskPlanning?.pending || {}).length
        + Object.keys(this.state.taskPlanning?.pendingPlans || {}).length;
    }

    async readPendingQueuesBeforeLogout(context) {
      try {
        await this.use.refreshAllPendingOperations(context);
        context.assertCurrent();
        await this.syncStorage.guardedMutation(this.use.database(), [], () => {}, { ...context, allowBootstrap: true });
      } catch (error) {
        if (!accountOperation.isCurrent(context)) return false;
        this.host.console.warn("Pomodorough pending queues unavailable before logout:", error);
        reportFrontendError(error, "session.logout.pending-queues");
        // Unread queues could hide changes the pending-count prompt must
        // offer, so sign-out stays refused. The notice makes the refusal
        // visible; the control that started it stays enabled for retry.
        // The modal recovery dialog covers the notice, so the dialog
        // repeats the message beside its own Sign out control.
        const message = this.use.tr("account.logout.pendingUnavailable", {},
          "Sign out did not finish because pending changes could not be read. Your local data was kept. Check browser storage and retry.");
        this.use.showNotice(message);
        this.state.bootstrapSignOutError = message;
        this.use.render();
        return false;
      }
      if (this.state.bootstrapSignOutError) {
        this.state.bootstrapSignOutError = null;
        this.use.render();
      }
      return true;
    }

    logoutConfirmationDialog() {
      if (this.logoutConfirmationRefs) return this.logoutConfirmationRefs;
      const refs = createConfirmationDialog(this.host.document, "logoutConfirmation");
      if (!refs) return null;
      refs.form.addEventListener?.("submit", (event) => {
        event?.preventDefault?.();
        this.settleLogoutConfirmation(true);
      });
      refs.cancel.addEventListener?.("click", () => this.settleLogoutConfirmation(false));
      refs.dialog.addEventListener?.("cancel", () => this.settleLogoutConfirmation(false));
      refs.dialog.addEventListener?.("close", () => this.settleLogoutConfirmation(false));
      this.logoutConfirmationRefs = refs;
      return refs;
    }

    // Asks before a sign-out discards queued changes. Cancel is the focused
    // default. A host that cannot show an in-page dialog uses its native one.
    confirmDiscardingPending(pendingCount) {
      const message = this.use.tr(
        "account.logout.pending", { count: pendingCount },
        `${pendingCount} change${pendingCount === 1 ? " is" : "s are"} waiting to sync. Signing out will discard ${pendingCount === 1 ? "it" : "them"}. Continue?`
      );
      const refs = this.logoutConfirmationDialog();
      if (typeof refs?.dialog.showModal !== "function") return Promise.resolve(Boolean(this.host.confirm?.(message)));
      this.settleLogoutConfirmation(false);
      refs.title.textContent = this.use.tr("account.logout.pendingTitle", {}, "Discard unsynced changes?");
      refs.message.textContent = message;
      refs.confirm.textContent = this.use.tr("account.logout.discard", {}, "Sign out and discard");
      refs.cancel.textContent = this.use.tr("bootstrap.cancel", {}, "Cancel");
      return new Promise((resolve) => {
        this.logoutConfirmationResolve = resolve;
        if (!refs.dialog.open) refs.dialog.showModal();
        this.host.setTimeout?.(() => refs.cancel.focus?.(), timingMs("focusDefer", 0));
      });
    }

    settleLogoutConfirmation(confirmed) {
      const resolve = this.logoutConfirmationResolve;
      if (!resolve) return;
      this.logoutConfirmationResolve = null;
      try { if (this.logoutConfirmationRefs.dialog.open) this.logoutConfirmationRefs.dialog.close(); }
      catch (error) { this.host.console.warn("Pomodorough sign-out confirmation did not close:", error); }
      resolve(confirmed);
    }

    async logout() {
      const context = this.use.captureAccountContext();
      if (!await this.readPendingQueuesBeforeLogout(context)) return;
      context.assertCurrent();
      const pendingCount = this.pendingOperationCount();
      if (pendingCount > 0 && !await this.confirmDiscardingPending(pendingCount)) return;
      context.assertCurrent();
      this.elements.logoutButton.disabled = true;
      const durableRecovery = this.markPendingLogout();
      const cleanupContext = this.use.captureAccountContext();
      const identity = this.use.cleanupIdentity();
      this.stream.closeRevisionStream();
      // Fence mutations before any network wait: the durable marker is set,
      // the profile hides, and every mutation entry point fails closed while
      // local cleanup runs independently of remote revocation.
      if (accountOperation.isCurrent(cleanupContext)) {
        this.state.logoutRecoveryRequired = true;
        this.use.renderProfile();
        this.use.renderSyncStatus();
      }
      const revocationRequest = this.requestSessionRevocation(this.state.csrfToken, context.ownerId, cleanupContext);
      const revocation = this.observeDetachedRevocation(revocationRequest, cleanupContext);
      if (!accountOperation.isCurrent(cleanupContext)) return;
      this.use.assertCleanupIdentity(identity);
      const serverRevoked = await this.settleDetachedRevocation(revocationRequest, revocation, cleanupContext);
      if (!accountOperation.isCurrent(cleanupContext)) return;
      this.use.assertCleanupIdentity(identity);
      return this.completeAccountCleanup(identity, cleanupContext, {
        clearMarker: serverRevoked, durableRecovery, showSignedOutPage: serverRevoked, reportFailure: (error) => {
          this.host.console.warn("Pomodorough local sign-out cleanup was incomplete:", error);
          reportFrontendError(error, "session.logout.cleanup-incomplete");
        }
      });
    }

    setFetchForTest(value) {
      this.host.fetch = value;
    }

    setStorageMethodForTest(name, value) {
      this.syncStorage[name] = value;
    }
  }

  function create({ state, external, use, emit }) {
    const push = new BrowserPush({ state, ...external });
    const stream = new RevisionStream(state, external, use, emit, push);
    const lifecycle = new SessionLifecycle(state, external, use, stream, push);
    return { ...stream.actions(), ...lifecycle.actions() };
  }

  return Object.freeze({ manifest, create, createConfirmationDialog });
});
