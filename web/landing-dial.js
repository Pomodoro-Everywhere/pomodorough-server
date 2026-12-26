(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughLandingDial = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const dialFace = typeof module === "object" && module.exports
    ? require("./dial-face.js") : globalThis.PomodoroughDialFace;

  // The landing page runs one plain 25-minute focus in the page. It keeps no
  // record and syncs nothing: "Keep this timer" opens the app, where Core
  // starts the focus through the same Start intent as the app's own button.
  const FOCUS_MS = 25 * 60_000;
  const KEEP_TIMER_URL = "/app?local=1#keep=focus";
  const SVG = "http://www.w3.org/2000/svg";

  // Elapsed time of a run that started at startedAt and was paused for
  // pausedMs, never below zero or past the end.
  function elapsedMs(run, now) {
    if (!run.startedAt) return 0;
    const until = run.pausedAt ?? now;
    return Math.min(FOCUS_MS, Math.max(0, until - run.startedAt - run.pausedMs));
  }

  function clockText(remainingMs) {
    const seconds = Math.ceil(remainingMs / 1000);
    const minutes = Math.floor(seconds / 60);
    return `${String(minutes).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
  }

  function statusOf(run, now) {
    if (!run.startedAt) return "idle";
    if (elapsedMs(run, now) >= FOCUS_MS) return "completed";
    return run.pausedAt ? "paused" : "running";
  }

  // Start, pause and resume are the only moves; each returns a new run.
  function toggle(run, now) {
    if (!run.startedAt || statusOf(run, now) === "completed") {
      return { startedAt: now, pausedAt: null, pausedMs: 0 };
    }
    if (run.pausedAt) return { ...run, pausedAt: null, pausedMs: run.pausedMs + now - run.pausedAt };
    return { ...run, pausedAt: now };
  }

  function drawTicks(document, group) {
    if (!group || group.childElementCount) return;
    for (const { major, land, ...ends } of dialFace.tickLines(FOCUS_MS / 60_000)) {
      const line = document.createElementNS(SVG, "line");
      for (const [name, value] of Object.entries(ends)) line.setAttribute(name, String(value));
      if (major) line.classList.add("major");
      if (land) line.classList.add("land");
      group.append(line);
    }
  }

  function findParts(document) {
    const dial = document.querySelector("[data-landing-dial]");
    if (!dial) return null;
    return {
      dial,
      face: dial.querySelector(".dial-face"),
      ticks: dial.querySelector(".dial-ticks"),
      progress: dial.querySelector(".dial-progress"),
      sun: dial.querySelector(".sun"),
      clock: dial.querySelector(".timer-display"),
      toggle: document.querySelector("[data-landing-toggle]"),
      keep: document.querySelector("[data-landing-keep]")
    };
  }

  function buttonLabel(status, labels) {
    if (status === "running") return labels.pause;
    if (status === "paused") return labels.resume;
    return labels.start;
  }

  // The sun crosses the sky as the focus runs; reduced motion holds it at
  // noon, as the app does.
  function render(parts, run, now, options) {
    const status = statusOf(run, now);
    const progress = elapsedMs(run, now) / FOCUS_MS;
    const remaining = FOCUS_MS - elapsedMs(run, now);
    const circumference = dialFace.ringCircumference();
    parts.dial.dataset.status = status;
    parts.clock.textContent = clockText(remaining);
    parts.clock.setAttribute("datetime", `PT${Math.ceil(remaining / 1000)}S`);
    parts.progress.style.strokeDasharray = String(circumference);
    parts.progress.style.strokeDashoffset = String(circumference * (1 - progress));
    const journey = status === "idle" || options.reducedMotion ? 0.5 : progress;
    const { x, y } = dialFace.lightPosition(journey);
    parts.sun?.setAttribute("transform", `translate(${x.toFixed(2)} ${y.toFixed(2)})`);
    parts.sun?.querySelector(".radiance")?.setAttribute("opacity", dialFace.radianceOpacity(true, journey));
    parts.toggle.textContent = buttonLabel(status, options.labels);
    parts.keep.hidden = status === "idle";
    return status;
  }

  function readLabels(toggleButton) {
    return {
      start: toggleButton.dataset.labelStart || toggleButton.textContent,
      pause: toggleButton.dataset.labelPause || "Pause",
      resume: toggleButton.dataset.labelResume || "Resume"
    };
  }

  function mount(host) {
    const parts = findParts(host.document);
    if (!parts?.face || !parts.toggle || !parts.keep) return null;
    dialFace.drawFace(parts.face);
    dialFace.applyMotion(parts.dial);
    // A focus sky is daylight without stars, as in the app.
    parts.face.querySelector(".stars")?.setAttribute("opacity", "0");
    drawTicks(host.document, parts.ticks);
    parts.keep.href = KEEP_TIMER_URL;
    const reduced = host.matchMedia?.("(prefers-reduced-motion: reduce)");
    let run = { startedAt: null, pausedAt: null, pausedMs: 0 };
    let labels = readLabels(parts.toggle);
    const paint = () => render(parts, run, host.now(), { labels, reducedMotion: Boolean(reduced?.matches) });
    parts.toggle.addEventListener("click", () => {
      run = toggle(run, host.now());
      paint();
    });
    host.setInterval(() => { if (run.startedAt) paint(); }, 250);
    paint();
    return Object.freeze({
      relabel(next) { labels = { ...labels, ...next }; paint(); },
      status: () => statusOf(run, host.now())
    });
  }

  return Object.freeze({
    FOCUS_MS, KEEP_TIMER_URL, elapsedMs, clockText, statusOf, toggle, mount
  });
});
