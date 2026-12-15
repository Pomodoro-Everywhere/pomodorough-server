(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughHistoryView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function dayKey(date = new Date()) {
    const pad = (part) => String(part).padStart(2, "0");
    return [date.getFullYear(), pad(date.getMonth() + 1), pad(date.getDate())].join("-");
  }

  function dayRange(day, days = 1) {
    const [year, month, date] = day.split("-").map(Number);
    // Construct both midnights locally. A day can have 23 or 25 hours.
    return { start: +new Date(year, month - 1, date + 1 - days), end: +new Date(year, month - 1, date + 1) };
  }

  function endTime(row) {
    return Date.parse(row.completedAt || row.endedAt || row.occurredAt || row.createdAt);
  }

  function elapsed(row) {
    if (Number.isFinite(row.elapsedMs)) return Math.max(0, row.elapsedMs);
    if (row.status && row.status !== "completed") return 0;
    return Math.max(0, row.plannedDurationMs ?? row.durationMs ?? row.timer?.plannedDurationMs ?? 0);
  }

  function focusSummary(rows, range) {
    const summary = { count: 0, durationMs: 0, tasks: new Map() };
    for (const row of rows) {
      if (row.phase !== "focus" || row.status && row.status !== "completed") continue;
      const end = endTime(row);
      if (range && !(end >= range.start && end < range.end)) continue;
      const durationMs = elapsed(row);
      summary.count++;
      summary.durationMs += durationMs;
      if (!row.taskId) continue;
      const total = summary.tasks.get(row.taskId) || { count: 0, durationMs: 0 };
      total.count++;
      total.durationMs += durationMs;
      summary.tasks.set(row.taskId, total);
    }
    return summary;
  }

  function intervals(rows, day) {
    const range = dayRange(day);
    const blocks = [];
    for (const row of rows) {
      const end = endTime(row);
      const started = Date.parse(row.startedAt || row.timer?.startedAt);
      const approximate = !Number.isFinite(started) || started > end;
      const start = approximate ? end - elapsed(row) : started;
      if (!Number.isFinite(end) || start >= range.end || end < range.start
        || (end === range.start && start < end)) continue;
      const left = (Math.max(start, range.start) - range.start) / (range.end - range.start);
      const right = (Math.min(end, range.end) - range.start) / (range.end - range.start);
      blocks.push({ row, start, end, left, right, approximate });
    }
    return blocks.sort((a, b) => a.start - b.start);
  }

  function renderSummary(view, rows, titles) {
    const { document, use } = view;
    const summary = focusSummary(rows, dayRange(dayKey(), 7));
    const hours = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 }).format(summary.durationMs / 3_600_000);
    document.getElementById("weekSummary").textContent = use.tr("history.week",
      { hours, count: summary.count }, `Last 7 days · ${hours} h focused · ${summary.count} completed sessions`);
    const top = Array.from(summary.tasks).filter(([id]) => titles.has(id))
      .sort((a, b) => b[1].durationMs - a[1].durationMs).slice(0, 3);
    const list = document.getElementById("weekTasks");
    list.hidden = !top.length;
    list.replaceChildren(...top.map(([id, total]) => {
      const item = document.createElement("li");
      item.dir = "auto";
      item.textContent = titles.get(id) + " · " + view.formatTaskDuration(total.durationMs);
      return item;
    }));
  }

  function blockButton(view, titles, block, detail) {
    const { use, document } = view;
    const { row, start, end, left, right } = block;
    const label = [use.phaseLabel(row.phase), view.historyTaskContext(row, titles),
      (block.approximate ? "≈ " : "") + view.formatHistoryDate(new Date(start).toISOString())
        + " – " + view.formatHistoryDate(new Date(end).toISOString()),
      view.historyStatusLabel(row)].join(" · ");
    const button = document.createElement("button");
    button.type = "button";
    button.className = "session-block";
    button.dataset.phase = row.phase;
    button.dataset.outcome = row.status || "completed";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.setAttribute("aria-pressed", "false");
    button.style.insetInlineStart = left * 100 + "%";
    button.style.inlineSize = (right - left) * 100 + "%";
    button.addEventListener("click", () => {
      const selected = document.querySelector('.session-block[aria-pressed="true"]');
      selected?.setAttribute("aria-pressed", "false");
      button.setAttribute("aria-pressed", "true");
      detail.textContent = label;
    });
    return button;
  }

  function renderDay(view, rows, titles, day) {
    const { use, document } = view;
    const chart = document.getElementById("dayChart");
    const detail = document.getElementById("sessionDetail");
    const lanes = [];
    const blocks = intervals(rows, day);
    for (const block of blocks) {
      let lane = lanes.find((item) => item.end <= block.left);
      if (!lane) {
        lane = { node: document.createElement("div") };
        lane.node.className = "session-lane";
        lanes.push(lane);
      }
      lane.end = block.right;
      lane.node.append(blockButton(view, titles, block, detail));
    }
    const message = blocks.length ? use.tr("history.inspect", {}, "Choose a session for details. Stripes mark interruptions.")
      : use.tr("history.noDay", {}, "No sessions this day.");
    if (detail.textContent !== message) detail.textContent = message;
    chart.replaceChildren(...lanes.map(({ node }) => node));
  }

  function render(view, rows, titles) {
    const input = view.document?.getElementById?.("historyDay");
    if (!input) return;
    const today = dayKey();
    if (!input.value || input.value === view.lastToday) input.value = today;
    view.lastToday = today;
    input.onchange = () => render(view, rows, titles);
    renderSummary(view, rows, titles);
    const signature = JSON.stringify([input.value, Array.from(titles), rows]);
    if (view.chartSignature === signature) return;
    view.chartSignature = signature;
    renderDay(view, rows, titles, input.value);
  }

  return Object.freeze({ dayKey, dayRange, focusSummary, intervals, render });
});
