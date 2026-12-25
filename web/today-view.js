(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughTodayView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const historyView = typeof module === "object" && module.exports
    ? require("./history-view.js") : globalThis.PomodoroughHistoryView;

  function normalizeScreen(screen) {
    if (screen === "mountains" || screen === "history") return "mountains";
    if (screen === "settings") return "settings";
    return "today";
  }

  // Old links and saved routes to Timer, Tasks and History open the matching
  // place on Today or Mountains (DESIGN 10).
  function resolveRoute(location) {
    const hash = String(location?.hash || "").replace(/^#/, "").toLowerCase();
    const path = String(location?.pathname || "").toLowerCase();
    const segment = hash || (path.startsWith("/app/") ? path.slice(5).split("/")[0] : "");
    if (segment === "history" || segment === "mountains") return { screen: "mountains", focus: "mountains" };
    if (segment === "settings") return { screen: "settings", focus: "settings" };
    if (segment === "tasks") return { screen: "today", focus: "tasks" };
    if (segment === "timer") return { screen: "today", focus: "timer" };
    return { screen: "today", focus: null };
  }

  function formatTodayDate(date = new Date()) {
    return new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric" }).format(date);
  }

  function formatClockTime(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (!Number.isFinite(date.getTime())) return "";
    return new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(date);
  }

  function formatFutureDay(day) {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return "";
    const [year, month, date] = day.split("-").map(Number);
    return new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" })
      .format(new Date(year, month - 1, date));
  }

  function endMs(row) {
    return Date.parse(row.completedAt || row.endedAt || row.occurredAt || row.createdAt);
  }

  // DESIGN 10: finished sessions for today, oldest first.
  function finishedSessionsToday(history, today = historyView.dayKey()) {
    const range = historyView.dayRange(today);
    const items = [];
    for (const row of history || []) {
      if (row.phase !== "focus" || (row.status && row.status !== "completed")) continue;
      const end = endMs(row);
      if (Number.isFinite(end) && end >= range.start && end < range.end) {
        items.push({ row, end });
      }
    }
    return items.sort((a, b) => a.end - b.end).map((item) => item.row);
  }

  // Respect startEstimated and missing startedAt: show only the end time when
  // the real start time is unknown.
  function sessionTimeText(row) {
    if (row.startedAt && row.startEstimated !== true && Number.isFinite(Date.parse(row.startedAt))) {
      return formatClockTime(row.startedAt);
    }
    return formatClockTime(row.completedAt || row.endedAt || row.occurredAt || row.createdAt);
  }

  function sessionMinutes(row) {
    const ms = historyView.elapsed(row);
    return Math.max(1, Math.round(ms / 60_000));
  }

  function buildFinishedRow(document, view, row, titles) {
    const li = document.createElement("li");
    li.className = "finished-row";
    const when = document.createElement("span");
    when.className = "when";
    when.textContent = sessionTimeText(row);
    const what = document.createElement("span");
    what.className = "what";
    what.dir = "auto";
    what.textContent = view.historyTaskContext(row, titles);
    const length = document.createElement("span");
    length.className = "long";
    length.textContent = view.use.tr("history.minutes", { count: sessionMinutes(row) }, `${sessionMinutes(row)} min`);
    li.append(when, what, length);
    return li;
  }

  function renderFinished(view, rows, expanded, onToggle) {
    const { document, use, state } = view;
    const section = document?.getElementById?.("finishedSection");
    const list = document?.getElementById?.("finishedList");
    const toggle = document?.getElementById?.("showEarlierSessions");
    if (!section || !list) return;
    section.hidden = rows.length === 0;
    if (rows.length === 0) {
      list.replaceChildren();
      if (toggle) toggle.hidden = true;
      return;
    }
    const earlier = Math.max(0, rows.length - 2);
    if (toggle) {
      toggle.hidden = earlier === 0;
      toggle.setAttribute("aria-expanded", String(Boolean(expanded)));
      toggle.textContent = expanded
        ? use.tr("today.hideEarlier", {}, "Hide earlier")
        : use.tr("today.showEarlier", { count: earlier }, `Show ${earlier} earlier`);
      toggle.onclick = onToggle;
    }
    const shown = expanded ? rows : rows.slice(-2);
    const titles = new Map((state.tasks || []).map((task) => [task.id, task.title]));
    list.replaceChildren(...shown.map((row) => buildFinishedRow(document, view, row, titles)));
  }

  function renderNowLine(document, date = new Date()) {
    const line = document?.getElementById?.("nowLine");
    if (!line) return;
    const text = formatClockTime(date);
    if (line.textContent !== text) line.textContent = text;
  }

  function createSessionMarks(document, tr, count, estimate) {
    const wrap = document.createElement("span");
    wrap.className = "marks";
    if (!estimate && !count) return wrap;
    wrap.setAttribute("role", "img");
    if (estimate) {
      wrap.setAttribute("aria-label", tr("tasks.sessionsOf", { count, total: estimate },
        `${count} of ${estimate} sessions`));
      for (let i = 0; i < estimate; i++) {
        const dot = document.createElement("i");
        if (i < count) dot.className = "done";
        wrap.append(dot);
      }
      return wrap;
    }
    const label = count === 1
      ? tr("tasks.sessionDoneOne", {}, "1 session")
      : tr("tasks.sessionsDone", { count }, `${count} sessions`);
    wrap.setAttribute("aria-label", label);
    const dots = Math.min(count, 12);
    for (let i = 0; i < dots; i++) {
      const dot = document.createElement("i");
      dot.className = "done";
      wrap.append(dot);
    }
    return wrap;
  }

  return Object.freeze({
    normalizeScreen, resolveRoute, formatTodayDate, formatClockTime, formatFutureDay,
    finishedSessionsToday, sessionTimeText, renderFinished, renderNowLine, createSessionMarks
  });
});
