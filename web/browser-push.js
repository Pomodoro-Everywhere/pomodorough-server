(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughBrowserPush = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const accountOperation = typeof module === "object" && module.exports
    ? require("./account-operation.js") : globalThis.PomodoroughAccountOperation;

  // Names the account and server key that own this browser's push subscription.
  // The browser keeps one subscription per service worker, so another account
  // must replace it: the first account's server would go on sending to it.
  const SUBSCRIPTION_OWNER_KEY = "pomodoroughPushOwner";
  // Replaces the owner while a signed-out account's subscription may remain.
  const RELEASED = "released";

  class BrowserPush {
    constructor({ state, host, syncCore }) {
      Object.assign(this, { state, host, syncCore });
      this.releases = 0;
      this.registeredOwnerId = null;
      this.registeredEndpoint = null;
      this.attempts = Promise.resolve();
    }

    available() {
      return this.host.Notification?.permission === "granted" && Boolean(this.host.navigator?.serviceWorker?.ready)
        && Boolean(this.state.authenticated && this.state.csrfToken && this.state.deviceId);
    }

    // Asks the server to notify this browser when a focus or break ends. Push is
    // an extra over the in-page alert, so a failure is logged and never raises
    // a notice; the next stream connection tries again. Attempts run one after
    // another because the browser has one subscription for every account.
    enable(context) {
      this.attempts = this.attempts.then(() => this.enableNext(context));
      return this.attempts;
    }

    async enableNext(context) {
      if (!accountOperation.isCurrent(context)) return false;
      if (!this.available()) {
        // The browser drops the subscription when its permission is revoked.
        this.registeredOwnerId = null;
        this.state.browserPushActive = false;
        return false;
      }
      const releases = this.releases;
      const registered = await this.isRegistered(context.ownerId);
      if (releases !== this.releases || !accountOperation.isCurrent(context)) return false;
      this.state.browserPushActive = registered;
      if (registered) return true;
      try {
        return await this.register(context);
      } catch (error) {
        this.host.console.warn("Pomodorough browser push unavailable:", error);
        return false;
      }
    }

    // The browser may drop or replace a subscription while permission stays granted.
    async isRegistered(ownerId) {
      if (this.registeredOwnerId !== ownerId) return false;
      try {
        const { pushManager } = await this.host.navigator.serviceWorker.ready;
        return (await pushManager.getSubscription())?.endpoint === this.registeredEndpoint;
      } catch {
        return false; // The new registration reports what is wrong.
      }
    }

    async register(context) {
      const releases = this.releases;
      const isCurrent = () => releases === this.releases && accountOperation.isCurrent(context);
      const serverKey = await this.serverKey(context.ownerId);
      if (!serverKey || !isCurrent()) return false;
      const { pushManager } = await this.host.navigator.serviceWorker.ready;
      if (!pushManager || !isCurrent()) return false;
      const subscription = await this.subscribe(pushManager, serverKey, context.ownerId);
      if (releases !== this.releases) {
        // Sign-out ran while the browser was subscribing and saw nothing to remove.
        await this.release();
        return false;
      }
      if (!isCurrent()) return false;
      await this.request("/api/v2/push/register", context.ownerId, {
        method: "POST",
        body: JSON.stringify({ deviceId: this.state.deviceId, platform: "webpush", token: JSON.stringify(subscription) })
      });
      if (!isCurrent()) return false;
      this.registeredOwnerId = context.ownerId;
      this.registeredEndpoint = subscription.endpoint;
      this.state.browserPushActive = true;
      return true;
    }

    async serverKey(ownerId) {
      const response = await this.request("/api/v2/push/config", ownerId, {});
      return (await response.json()).webPushPublicKey || null;
    }

    async request(url, ownerId, options) {
      const headers = { "Content-Type": "application/json", "X-CSRF-Token": this.state.csrfToken,
        ...this.syncCore.accountHeaders(ownerId) };
      const response = await this.host.fetch(url, { credentials: "same-origin", headers, ...options });
      if (!response.ok) throw new Error(`Push request failed (${response.status}).`);
      return response;
    }

    async subscribe(pushManager, serverKey, ownerId) {
      const owner = JSON.stringify([ownerId, serverKey]);
      const existing = await pushManager.getSubscription();
      if (existing && this.storedOwner() === owner) return existing;
      await this.unsubscribeAll();
      const subscription = await pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: serverKey });
      this.storeOwner(owner);
      return subscription;
    }

    // Without the marker the next start only replaces the subscription again.
    storeOwner(owner) {
      try { this.host.localStorage.setItem(SUBSCRIPTION_OWNER_KEY, owner); } catch { /* see above */ }
    }

    storedOwner() {
      try { return this.host.localStorage.getItem(SUBSCRIPTION_OWNER_KEY); } catch { return null; }
    }

    // Ends notifications for the account that signs out. Removing the browser's
    // subscription needs neither a session nor a connection, and the push
    // service then answers the server's next send with 410, which deletes the
    // server's registration. The marker outlives a failure or a closed page, so
    // the next start tries again.
    async release() {
      this.releases += 1;
      this.registeredOwnerId = null;
      this.state.browserPushActive = false;
      if (this.storedOwner()) this.storeOwner(RELEASED);
      await this.removeSubscription();
    }

    // Removes what an earlier sign-out left behind. A subscription that an
    // account has taken over since then has that account's marker and stays.
    finishRelease() {
      this.attempts = this.attempts.then(async () => {
        if (this.storedOwner() === RELEASED) await this.removeSubscription();
      });
      return this.attempts;
    }

    // Old versions installed the worker for the whole site. Until the /app worker
    // is there, the page uses the old one, so any worker may hold a subscription.
    // One worker's failure must not leave the others subscribed.
    async unsubscribeAll() {
      const registrations = await this.host.navigator?.serviceWorker?.getRegistrations?.() || [];
      const removals = await Promise.allSettled(registrations.map(async ({ pushManager }) =>
        (await pushManager?.getSubscription())?.unsubscribe()));
      const failure = removals.find(({ status }) => status === "rejected");
      if (failure) throw failure.reason;
    }

    async removeSubscription() {
      try {
        await this.unsubscribeAll();
        if (this.storedOwner() === RELEASED) this.host.localStorage.removeItem(SUBSCRIPTION_OWNER_KEY);
      } catch (error) {
        this.host.console.warn("Pomodorough browser push was not removed:", error);
      }
    }
  }

  return Object.freeze({ BrowserPush });
});
