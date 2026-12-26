(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughDeviceRole = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // DESIGN 6: "This device is" belongs to this browser alone. It lives in
  // local storage and never reaches the workspace, so changing it cannot
  // create a timer command or reach another device.
  const ROLES = Object.freeze(["full", "dial", "remote"]);
  const DEFAULT_ROLE = "full";
  const STORAGE_KEY = "pomodorough.deviceRole.v1";
  // A tap on the clock shows its controls for this long.
  const CLOCK_CONTROLS_MS = 5000;

  function isRole(value) {
    return ROLES.includes(value);
  }

  // A browser that refuses storage reads keeps the whole app; the refusal is
  // reported, and an unknown stored value is ignored.
  function readRole(host) {
    try {
      const stored = host.localStorage?.getItem(STORAGE_KEY) ?? null;
      return isRole(stored) ? stored : DEFAULT_ROLE;
    } catch (error) {
      host.console?.warn?.("Device role unavailable", error?.name);
      return DEFAULT_ROLE;
    }
  }

  // Returns false when storage refuses the write; the caller keeps the role
  // for this page and says it was not saved.
  function writeRole(host, role) {
    if (!isRole(role)) throw new TypeError(`Unknown device role: ${role}`);
    try {
      host.localStorage.setItem(STORAGE_KEY, role);
      return true;
    } catch (error) {
      host.console?.warn?.("Could not save device role", error?.name);
      return false;
    }
  }

  // "Show as clock" is offered while the whole app shows a running or paused
  // timer that another device started.
  function offersClock({ role, timer, deviceId }) {
    if (role !== "full" || !timer || !deviceId) return false;
    if (timer.status !== "running" && timer.status !== "paused") return false;
    return Boolean(timer.startedByDeviceId) && timer.startedByDeviceId !== deviceId;
  }

  return Object.freeze({ ROLES, DEFAULT_ROLE, STORAGE_KEY, CLOCK_CONTROLS_MS, isRole, readRole, writeRole, offersClock });
});
