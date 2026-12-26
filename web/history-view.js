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
      const estimated = row.startEstimated === true || !(row.startedAt || row.timer?.startedAt);
      const started = estimated ? Number.NaN : Date.parse(row.startedAt || row.timer?.startedAt);
      const approximate = estimated || !Number.isFinite(started) || started > end;
      const start = approximate ? end - elapsed(row) : started;
      if (!Number.isFinite(end) || start >= range.end || end < range.start
        || (end === range.start && start < end)) continue;
      const left = (Math.max(start, range.start) - range.start) / (range.end - range.start);
      const right = (Math.min(end, range.end) - range.start) / (range.end - range.start);
      blocks.push({ row, start, end, left, right, approximate });
    }
    return blocks.sort((a, b) => a.start - b.start);
  }

  function dailyText(view, rows, day) {
    const { count, durationMs } = focusSummary(rows, dayRange(day));
    const time = view.formatTaskDuration(durationMs);
    return view.use.tr("history.daily", { time, count }, `${time} focused · Sessions completed: ${count}`);
  }

  function weekTotals(rows, day) {
    const totals = new Map();
    for (let days = 7; days > 0; days--) {
      const start = new Date(dayRange(day, days).start);
      totals.set(dayKey(start), { date: start, durationMs: 0 });
    }
    for (const row of rows) {
      if (row.phase !== "focus" || (row.status && row.status !== "completed")) continue;
      const total = totals.get(dayKey(new Date(endTime(row))));
      if (total) total.durationMs += elapsed(row);
    }
    return Array.from(totals.values());
  }

  function renderWeek(view, rows, day) {
    const trend = view.document.getElementById("weekTrend");
    if (!trend) return;
    const days = weekTotals(rows, day);
    const peak = Math.max(1, ...days.map((item) => item.durationMs));
    const weekday = new Intl.DateTimeFormat(undefined, { weekday: "short" });
    const calendar = new Intl.DateTimeFormat(undefined, { dateStyle: "full" });
    trend.replaceChildren(...days.map(({ date, durationMs }) => {
      const button = view.document.createElement("button");
      const meter = view.document.createElement("meter");
      meter.setAttribute("aria-hidden", "true");
      meter.max = peak;
      meter.value = durationMs;
      const duration = view.formatTaskDuration(durationMs);
      button.type = "button";
      button.dataset.day = dayKey(date);
      button.setAttribute("aria-label", calendar.format(date) + " · " + duration);
      button.append(weekday.format(date), meter, duration);
      button.onclick = () => {
        view.document.getElementById("historyDay").value = dayKey(date);
        view.document.getElementById("allSessions").checked = false;
        view.renderHistory();
      };
      return button;
    }));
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
    const when = block.approximate
      ? view.formatHistoryDate(new Date(end).toISOString())
      : view.formatHistoryDate(new Date(start).toISOString()) + " – " + view.formatHistoryDate(new Date(end).toISOString());
    const label = [use.phaseLabel(row.phase), view.historyTaskContext(row, titles), when,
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

  // Fit the visible span in elapsed time. Local days can cross a clock change.
  function fitDay(blocks, range, fullDay) {
    const duration = range.end - range.start;
    const left = fullDay ? 0 : blocks.reduce((min, block) => Math.min(min, block.left), 1);
    const right = fullDay ? 1 : blocks.reduce((max, block) => Math.max(max, block.right), 0);
    if (right <= left) return { ...range, blocks };
    const scale = (x) => (x - left) / (right - left);
    return {
      start: range.start + Math.round(duration * left),
      end: range.start + Math.round(duration * right),
      blocks: blocks.map((block) => ({ ...block, left: scale(block.left), right: scale(block.right) }))
    };
  }

  function timeAxis(document, span, range) {
    const axis = document.getElementById("dayAxis");
    if (!axis) return;
    const short = span.end - span.start < 120_000;
    const clock = new Intl.DateTimeFormat(undefined, {
      hour: "2-digit", minute: "2-digit", second: short ? "2-digit" : undefined, hourCycle: "h23"
    });
    const times = short ? [span.start, span.end] : [span.start, (span.start + span.end) / 2, span.end];
    axis.hidden = !span.blocks.length;
    axis.replaceChildren(...times.map((time) => {
      const label = document.createElement("span");
      label.textContent = time === range.end ? "24:00" : clock.format(time);
      return label;
    }));
  }

  function renderDay(view, rows, titles, day) {
    const { use, document } = view;
    const chart = document.getElementById("dayChart");
    const detail = document.getElementById("sessionDetail");
    const lanes = [];
    const range = dayRange(day);
    const full = document.getElementById("fullDay");
    const span = fitDay(intervals(rows, day), range, full?.checked);
    const blocks = span.blocks;
    timeAxis(document, span, range);
    if (full) full.disabled = !blocks.length;
    const summary = document.getElementById("dailySummary");
    if (summary) summary.textContent = dailyText(view, rows, day);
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
    const message = blocks.length ? use.tr("history.inspect", {}, "Stripes mark interruptions.")
      : use.tr("history.noDay", {}, "No sessions on this day");
    if (detail.textContent !== message) detail.textContent = message;
    chart.replaceChildren(...lanes.map(({ node }) => node));
  }

  function refreshCharts(view, rows, titles, today, day, fullDay) {
    const signature = JSON.stringify([today, Array.from(titles), rows]);
    if (view.weekSignature !== signature) {
      view.weekSignature = signature;
      renderSummary(view, rows, titles);
      renderWeek(view, rows, today);
      const tasksToday = view.document.getElementById("tasksToday");
      if (tasksToday) tasksToday.textContent = dailyText(view, rows, today);
      view.chartSignature = null;
    }
    const chart = day + ":" + fullDay;
    if (view.chartSignature !== chart) {
      view.chartSignature = chart;
      renderDay(view, rows, titles, day);
      for (const button of view.document.querySelectorAll("#weekTrend button")) {
        button.setAttribute("aria-pressed", String(button.dataset.day === day));
      }
    }
  }

  function render(view, rows, titles) {
    const input = view.document?.getElementById?.("historyDay");
    if (!input) return rows;
    const today = dayKey();
    const full = view.document.getElementById("fullDay");
    const all = view.document.getElementById("allSessions");
    if (!input.value || input.value === view.lastToday) input.value = today;
    view.lastToday = today;
    input.onchange = () => {
      if (all) all.checked = false;
      view.renderHistory();
    };
    if (full) full.onchange = () => view.renderHistory();
    if (all) all.onchange = () => view.renderHistory();
    refreshCharts(view, rows, titles, today, input.value, full?.checked);
    if (!all || all.checked) return rows;
    const range = dayRange(input.value);
    return rows.filter((row) => endTime(row) >= range.start && endTime(row) < range.end);
  }

  return Object.freeze({ dayKey, dayRange, focusSummary, intervals, render, weekTotals, fitDay, elapsed });
});
