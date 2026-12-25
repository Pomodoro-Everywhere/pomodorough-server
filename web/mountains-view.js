(function (root, factory) {
  const api = factory(
    root.PomodoroughTodayView || (typeof require === "function" ? require("./today-view.js") : null)
  );
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughMountainsView = api;
})(typeof globalThis !== "undefined" ? globalThis : self, (todayView) => {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const RANGES = Object.freeze(["day", "week", "month", "quarter", "year"]);
  const MAX_COORD = 10_000;

  function localMidnight(year, month, day) {
    return new Date(year, month, day, 0, 0, 0, 0);
  }

  function formatDayShort(date) {
    return date.toLocaleDateString(undefined, { month: "short", day: "numeric" });
  }

  function formatDayFull(date) {
    return date.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" });
  }

  function formatMonthShort(date) {
    return date.toLocaleDateString(undefined, { month: "short" });
  }

  function formatMonthLong(date) {
    return date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
  }

  function daySpan(year, month, day, label) {
    const start = localMidnight(year, month, day);
    const end = localMidnight(year, month, day + 1);
    return {
      start: start.toISOString(), end: end.toISOString(),
      label: label || formatDayShort(start),
      drillRange: "day", drillAnchor: start
    };
  }

  function buildMonthSpans(year, month) {
    const count = new Date(year, month + 1, 0).getDate();
    const spans = [];
    for (let day = 1; day <= count; day += 1) {
      spans.push(daySpan(year, month, day, String(day)));
    }
    return { spans, subtitle: formatMonthLong(localMidnight(year, month, 1)) };
  }

  function buildQuarterSpans(anchor) {
    const y = anchor.getFullYear(), m = anchor.getMonth(), d = anchor.getDate();
    const spans = [];
    for (let week = 12; week >= 0; week -= 1) {
      const start = localMidnight(y, m, d - week * 7 - 6);
      const end = localMidnight(y, m, d - week * 7 + 1);
      const lastDay = localMidnight(y, m, d - week * 7);
      spans.push({
        start: start.toISOString(), end: end.toISOString(),
        label: formatDayShort(start),
        drillRange: "week", drillAnchor: lastDay
      });
    }
    const subtitle = `${formatDayShort(localMidnight(y, m, d - 90))} \u2013 ${formatDayShort(anchor)}`;
    return { spans, subtitle };
  }

  function buildYearSpans(year) {
    const spans = [];
    for (let month = 0; month < 12; month += 1) {
      const start = localMidnight(year, month, 1);
      const end = localMidnight(year, month + 1, 1);
      spans.push({
        start: start.toISOString(), end: end.toISOString(),
        label: formatMonthShort(start),
        drillRange: "month", drillAnchor: start
      });
    }
    return { spans, subtitle: String(year) };
  }

  function buildSpans(range, anchorDate = new Date()) {
    const y = anchorDate.getFullYear(), m = anchorDate.getMonth(), d = anchorDate.getDate();
    if (range === "week") {
      const spans = [];
      for (let offset = 6; offset >= 0; offset -= 1) spans.push(daySpan(y, m, d - offset));
      const subtitle = `${formatDayShort(localMidnight(y, m, d - 6))} \u2013 ${formatDayShort(anchorDate)}`;
      return { spans, subtitle };
    }
    if (range === "month") return buildMonthSpans(y, m);
    if (range === "quarter") return buildQuarterSpans(anchorDate);
    if (range === "year") return buildYearSpans(y);
    return { spans: [daySpan(y, m, d, formatDayFull(anchorDate))], subtitle: formatDayFull(anchorDate) };
  }

  function stepAnchor(range, anchor, delta) {
    const y = anchor.getFullYear(), m = anchor.getMonth(), d = anchor.getDate();
    if (range === "week") return localMidnight(y, m, d + delta * 7);
    if (range === "month") return localMidnight(y, m + delta, 1);
    if (range === "quarter") return localMidnight(y, m, d + delta * 91);
    if (range === "year") return localMidnight(y + delta, 0, 1);
    return localMidnight(y, m, d + delta);
  }

  // Scales Core's integer 0..10,000 ridge directly to an SVG polygon in
  // viewBox 0 0 10000 10000 with straight segments only and nothing added.
  function polygonPoints(points) {
    if (!Array.isArray(points) || points.length === 0) return `0,${MAX_COORD} ${MAX_COORD},${MAX_COORD}`;
    const coords = [`0,${MAX_COORD}`];
    for (const pair of points) {
      coords.push(`${pair[0]},${MAX_COORD - pair[1]}`);
    }
    coords.push(`${MAX_COORD},${MAX_COORD}`);
    return coords.join(" ");
  }

  function nowLineX(windowRange, nowMs) {
    if (!windowRange || !Number.isFinite(nowMs)) return null;
    const startMs = Date.parse(windowRange.start);
    const endMs = Date.parse(windowRange.end);
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
    if (nowMs < startMs || nowMs > endMs) return null;
    return Math.round(((nowMs - startMs) / (endMs - startMs)) * MAX_COORD);
  }

  function drawLandscapeSvg(document, svg, landscape, nowMs) {
    if (!svg || !landscape) return;
    const make = (tag, attrs) => {
      const node = document.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
      return node;
    };
    const nodes = [
      make("polygon", { class: "ridge-far", points: polygonPoints(landscape.far) }),
      make("polygon", { class: "ridge-near", points: polygonPoints(landscape.near) })
    ];
    const nowX = nowLineX(landscape.window, nowMs);
    if (nowX !== null) {
      nodes.push(make("line", { class: "ridge-now", x1: nowX, y1: 0, x2: nowX, y2: MAX_COORD }));
    }
    svg.replaceChildren(...nodes);
  }

  function callCoreLandscape(syncStorage, spans, history) {
    if (typeof syncStorage?.landscape !== "function") return null;
    const coreSpans = spans.map(({ start, end }) => ({ start, end }));
    try {
      return syncStorage.landscape({ spans: coreSpans, history: history || [] });
    } catch {
      return null;
    }
  }

  function dayPeakInfo(peak, historyById, titles, view) {
    const row = historyById.get(peak.historyId) || {
      startedAt: peak.startedAt, endedAt: peak.endedAt, completedAt: peak.endedAt, elapsedMs: peak.elapsedMs
    };
    const time = todayView?.sessionTimeText
      ? todayView.sessionTimeText(row)
      : "";
    const title = view.historyTaskContext(row, titles);
    const duration = view.formatTaskDuration(peak.elapsedMs);
    return {
      heading: title,
      detail: time ? `${time} \u00b7 ${duration}` : duration,
      label: `${title}, ${duration}`,
      time,
      duration
    };
  }

  function spanPeakInfo(peak, spans, historyById, titles, view) {
    const span = spans[peak.span];
    const spanLabel = span?.label || "";
    const total = view.formatTaskDuration(peak.elapsedMs);
    const countText = view.tr("mountains.sessionsCount", { count: peak.sessions },
      peak.sessions === 1 ? "1 session" : `${peak.sessions} sessions`);
    const longestRow = historyById.get(peak.longestHistoryId);
    const longestMs = longestRow?.elapsedMs ?? longestRow?.plannedDurationMs ?? null;
    const longestText = longestMs ? view.formatTaskDuration(longestMs) : null;
    const taskName = longestRow?.taskId ? titles.get(longestRow.taskId) : null;
    const summary = view.tr("mountains.summary", { label: spanLabel, time: total }, `${spanLabel}: ${total}`);
    let detail = countText;
    if (longestText && taskName) {
      detail = view.tr("mountains.detail", { sessions: countText, longest: longestText, task: taskName },
        `${countText}, longest ${longestText} on ${taskName}`);
    } else if (longestText) {
      detail = view.tr("mountains.detailNoTask", { sessions: countText, longest: longestText },
        `${countText}, longest ${longestText}`);
    }
    return { heading: summary, detail, label: summary, spanLabel, total, countText, span };
  }

  function describePeak(range, peak, context) {
    return range === "day"
      ? dayPeakInfo(peak, context.historyById, context.titles, context.view)
      : spanPeakInfo(peak, context.spans, context.historyById, context.titles, context.view);
  }

  function renderPeakOverlay(document, container, peaks, state, handlers) {
    if (!container) return;
    const buttons = peaks.map((peak, index) => {
      const info = describePeak(state.range, peak, state.context);
      const button = document.createElement("button");
      button.type = "button";
      button.className = "peak-target";
      button.style.left = `${peak.x / 100}%`;
      button.style.top = `${(MAX_COORD - peak.y) / 100}%`;
      button.setAttribute("aria-label", info.label);
      button.setAttribute("aria-pressed", String(index === state.selectedIndex));
      button.dataset.peakIndex = String(index);
      button.addEventListener("click", () => {
        if (state.range !== "day" && index === state.selectedIndex) handlers.onDrill(peak);
        else handlers.onSelect(index, false);
      });
      button.addEventListener("keydown", (event) => handlers.onKeydown(event, index, peak));
      return button;
    });
    container.replaceChildren(...buttons);
  }

  function replaceChildrenIfChanged(container, children) {
    const current = container.children;
    if (current.length === children.length && children.every((node, i) => node.isEqualNode(current[i]))) return;
    container.replaceChildren(...children);
  }

  function renderPeakCard(document, card, state, onDrill) {
    if (!card) return;
    const { peaks, selectedIndex, range, context } = state;
    if (!peaks.length) {
      const empty = document.createElement("p");
      empty.className = "mountains-empty";
      empty.textContent = context.view.tr("mountains.empty", {}, "No focus sessions in this span.");
      replaceChildrenIfChanged(card, [empty]);
      return;
    }
    const peak = peaks[selectedIndex] || peaks[0];
    const info = describePeak(range, peak, context);
    const title = document.createElement("strong");
    title.textContent = info.heading;
    const detail = document.createElement("p");
    detail.textContent = info.detail;
    const children = [title, detail];
    if (range !== "day" && info.span) {
      const open = document.createElement("button");
      open.type = "button";
      open.className = "text-button mountains-open-span";
      open.textContent = context.view.tr("mountains.openSpan", { label: info.spanLabel }, `Open ${info.spanLabel}`);
      open.addEventListener("click", () => onDrill(peak));
      children.push(open);
    }
    replaceChildrenIfChanged(card, children);
  }

  function renderAccessibleList(document, list, state, handlers) {
    if (!list) return;
    const { peaks, selectedIndex, range, context } = state;
    const items = peaks.map((peak, index) => {
      const info = describePeak(range, peak, context);
      const li = document.createElement("li");
      if (index === selectedIndex) li.classList.add("is-selected");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "mountains-list-row";
      button.setAttribute("aria-pressed", String(index === selectedIndex));
      const primary = document.createElement("span");
      primary.className = "what";
      primary.dir = "auto";
      primary.textContent = range === "day" ? info.heading : info.spanLabel;
      const meta = document.createElement("span");
      meta.className = "when";
      meta.textContent = range === "day" ? info.time : info.countText;
      const dur = document.createElement("span");
      dur.className = "long";
      dur.textContent = range === "day" ? info.duration : info.total;
      button.append(meta, primary, dur);
      button.addEventListener("click", () => {
        if (range !== "day") handlers.onDrill(peak);
        else handlers.onSelect(index, false);
      });
      li.append(button);
      return li;
    });
    list.replaceChildren(...items);
  }

  function wireControls(elements, ui, actions) {
    elements.mountainsPrev?.addEventListener("click", () => {
      ui.anchor = stepAnchor(ui.range, ui.anchor, -1);
      ui.selectedIndex = 0;
      actions.renderScreen();
    });
    elements.mountainsNext?.addEventListener("click", () => {
      ui.anchor = stepAnchor(ui.range, ui.anchor, 1);
      ui.selectedIndex = 0;
      actions.renderScreen();
    });
    for (const btn of elements.mountainsRange?.querySelectorAll?.("[data-range]") || []) {
      btn.addEventListener("click", () => {
        if (!RANGES.includes(btn.dataset.range)) return;
        ui.range = btn.dataset.range;
        ui.selectedIndex = 0;
        actions.renderScreen();
      });
    }
    elements.mountainsRidge?.addEventListener("keydown", (event) => {
      if (!ui.lastPeaks.length) return;
      if (event.key === "ArrowLeft") { event.preventDefault(); actions.selectPeak(ui.selectedIndex - 1, true); }
      else if (event.key === "ArrowRight") { event.preventDefault(); actions.selectPeak(ui.selectedIndex + 1, true); }
      else if (event.key === "Enter" && ui.range !== "day") {
        event.preventDefault();
        actions.drillSpan(ui.lastPeaks[ui.selectedIndex]);
      }
    });
  }

  function renderMountainsView(view, ui, actions) {
    const { document, elements, state, syncStorage } = view;
    const { spans, subtitle } = buildSpans(ui.range, ui.anchor);
    if (elements.mountainsSubtitle) elements.mountainsSubtitle.textContent = subtitle;
    for (const btn of elements.mountainsRange?.querySelectorAll?.("[data-range]") || []) {
      btn.setAttribute("aria-pressed", String(btn.dataset.range === ui.range));
    }
    const result = callCoreLandscape(syncStorage, spans, state.history);
    const peaks = result?.peaks || [];
    ui.lastPeaks = peaks;
    ui.lastSpans = spans;
    if (ui.selectedIndex >= peaks.length) ui.selectedIndex = Math.max(0, peaks.length - 1);
    if (result) drawLandscapeSvg(document, elements.mountainsRidge, result, ui.range === "day" ? Date.now() : null);
    const historyById = new Map((state.history || []).map((row) => [row.id, row]));
    const titles = new Map((state.tasks || []).map((task) => [task.id, task.title]));
    const snap = { range: ui.range, peaks, selectedIndex: ui.selectedIndex, context: { spans, historyById, titles, view } };
    const handlers = { onSelect: actions.selectPeak, onDrill: actions.drillSpan, onKeydown: actions.onKeydown };
    renderPeakOverlay(document, document?.getElementById?.("mountainsPeaks"), peaks, snap, handlers);
    renderPeakCard(document, elements.mountainsPeakCard, snap, actions.drillSpan);
    renderAccessibleList(document, elements.mountainsList, snap, handlers);
  }

  function install(view) {
    const { document, elements, state, syncStorage } = view;
    const ui = { range: "day", anchor: new Date(), selectedIndex: 0, lastPeaks: [], lastSpans: [] };
    const renderStrip = () => {
      const svg = elements.todayMountainsSvg || document?.getElementById?.("todayMountainsSvg");
      if (!svg) return;
      const now = new Date();
      const result = callCoreLandscape(syncStorage, buildSpans("day", now).spans, state.history);
      if (result) drawLandscapeSvg(document, svg, result, now.getTime());
    };
    const actions = {
      renderScreen: () => renderMountainsView(view, ui, actions),
      selectPeak: (index, focusTarget) => {
        if (!ui.lastPeaks.length) return;
        ui.selectedIndex = Math.max(0, Math.min(index, ui.lastPeaks.length - 1));
        actions.renderScreen();
        if (focusTarget) document.querySelector(`#mountainsPeaks [data-peak-index="${ui.selectedIndex}"]`)?.focus();
      },
      drillSpan: (peak) => {
        const span = ui.lastSpans[peak?.span];
        if (!span || ui.range === "day") return;
        ui.range = span.drillRange;
        ui.anchor = span.drillAnchor;
        ui.selectedIndex = 0;
        actions.renderScreen();
      },
      onKeydown: (event, index, peak) => {
        if (event.key === "ArrowLeft") { event.preventDefault(); actions.selectPeak(index - 1, true); }
        else if (event.key === "ArrowRight") { event.preventDefault(); actions.selectPeak(index + 1, true); }
        else if (event.key === "Enter" && ui.range !== "day") { event.preventDefault(); actions.drillSpan(peak); }
      }
    };
    wireControls(elements, ui, actions);
    return Object.freeze({
      render() { renderStrip(); actions.renderScreen(); },
      setRange(range, anchor) {
        if (RANGES.includes(range)) ui.range = range;
        if (anchor instanceof Date) ui.anchor = anchor;
        ui.selectedIndex = 0;
        actions.renderScreen();
      },
      state: ui
    });
  }

  return Object.freeze({
    RANGES, buildSpans, stepAnchor, polygonPoints, nowLineX, drawLandscapeSvg, install
  });
});
