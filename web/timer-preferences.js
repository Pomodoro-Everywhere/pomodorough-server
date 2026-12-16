(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughTimerPreferences = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const phases = ["focus", "short_break", "long_break"];
  const storageKey = "pomodorough.timerPreferences.v1";

  function validPreset(values) {
    return Array.isArray(values) && values.length === phases.length
      && values.every((value) => Number.isInteger(value) && value >= 1 && value <= 180);
  }

  function read(host) {
    try {
      const value = JSON.parse(host.localStorage?.getItem(storageKey) || "{}");
      const presets = Array.isArray(value?.presets) ? value.presets.filter(validPreset) : [];
      return { theme: value?.theme === "dusk" ? "dusk" : "alpine", rain: value?.rain === true, presets };
    } catch (error) {
      host.console.warn("Timer preferences unavailable", error.name);
      return { theme: "alpine", rain: false, presets: [] };
    }
  }

  function rainLoop(context) {
    const source = context.createBufferSource();
    const buffer = context.createBuffer(1, context.sampleRate * 6, context.sampleRate);
    const samples = buffer.getChannelData(0);
    for (let i = 0; i < samples.length; i++) samples[i] = Math.random() * 2 - 1;
    source.buffer = buffer;
    source.loop = true;
    const filter = context.createBiquadFilter();
    filter.type = "lowpass";
    filter.frequency.value = 1150;
    const volume = context.createGain();
    volume.gain.value = 0.065;
    source.connect(filter).connect(volume).connect(context.destination);
    source.start();
    return source;
  }

  // Browsers require a gesture to unlock audio. A timer restored by sync
  // remains silent until the listener next interacts with this tab.
  function ambience({ host, document }, settings, report) {
    let context, loop, focusing = false;
    const stop = () => {
      if (!loop) return;
      loop.stop();
      loop.disconnect();
      loop = null;
    };
    const failed = (error) => {
      stop();
      settings.rain = false;
      document.getElementById("focusRain").checked = false;
      host.console.warn("Focus ambience unavailable", error.name);
      report("personal.audioFailure", "Rain could not play. Check audio permissions.");
    };
    const update = () => {
      if (!focusing || !settings.rain || document.hidden || !context) return stop();
      try { loop ??= rainLoop(context); }
      catch (error) { failed(error); }
    };
    const unlock = () => {
      if (!settings.rain) return;
      try {
        context ??= new host.AudioContext();
        if (context.state === "suspended") context.resume().catch(failed);
        update();
      } catch (error) { failed(error); }
    };
    document.addEventListener("click", unlock);
    document.addEventListener("keydown", unlock);
    document.addEventListener("visibilitychange", update);
    host.addEventListener?.("pagehide", stop);
    return {
      changed() { settings.rain ? unlock() : stop(); },
      playFor(phase, status, remaining) {
        focusing = phase === "focus" && status === "running" && remaining > 0;
        update();
      }
    };
  }

  function locked(view) {
    const { state, use } = view;
    return !state.ready || use.controlsBlocked()
      || ["running", "paused"].includes(use.getWorkspaceReadModel().canonical.status);
  }

  // A preset is a shortcut for the same Core intents as the three fields.
  // Each accepted field is durable, even if a later one is refused.
  async function applyPreset(view, values) {
    const { use, state } = view;
    if (!validPreset(values)) return false;
    const context = use.captureAccountContext();
    for (const [index, phase] of phases.entries()) {
      context.assertCurrent();
      if (locked(view)) return false;
      const duration = values[index] * 60_000;
      if (state.durationsMs[phase] === duration) continue;
      if (!await use.issueDurationOperation(phase, duration)) return false;
    }
    context.assertCurrent();
    return phases.every((phase, i) => state.durationsMs[phase] === values[i] * 60_000);
  }

  function presetPicker(view, settings, save) {
    const { document, use } = view;
    const picker = document.getElementById("savedPresets");
    const add = document.getElementById("savePreset");
    const remove = document.getElementById("removePreset");
    const apply = document.getElementById("applyPreset");
    const status = document.getElementById("presetStatus");
    let applying = false;
    const refresh = (disabled) => {
      add.disabled = applying || disabled;
      picker.disabled = remove.disabled = applying;
      apply.disabled = applying || disabled;
    };
    const populate = () => {
      picker.hidden = remove.hidden = apply.hidden = !settings.presets.length;
      picker.replaceChildren(...settings.presets.map((values) => {
        const option = document.createElement("option");
        option.textContent = values.join(" · ");
        return option;
      }));
      refresh(locked(view));
    };
    populate();
    editPresets({ view, settings, save, add, remove, picker, status, populate });
    apply.onclick = async () => {
      const values = settings.presets[picker.selectedIndex];
      if (applying || locked(view) || !values) return;
      applying = true;
      refresh(true);
      try {
        status.textContent = await applyPreset(view, values)
          ? use.tr("personal.applied", {}, "Preset applied.")
          : use.tr("personal.interrupted", {}, "Could not apply every duration. Check the current values.");
      } catch (error) {
        if (error.name !== "AccountOwnershipError") throw error;
        status.textContent = "";
      } finally {
        applying = false;
        refresh(locked(view));
      }
    };
    return refresh;
  }

  function editPresets({ view, settings, save, add, remove, picker, status, populate }) {
    const { use, state } = view;
    add.onclick = () => {
      if (locked(view) || add.disabled) return;
      const values = phases.map((phase) => state.durationsMs[phase] / 60_000);
      if (!validPreset(values)) return;
      const presets = settings.presets.filter((preset) => String(preset) !== String(values));
      if (!save({ presets: [values, ...presets] }, status)) return;
      populate();
      status.textContent = use.tr("personal.saved", {}, "Preset saved.");
    };
    remove.onclick = () => {
      if (remove.disabled) return;
      const presets = settings.presets.filter((_, i) => i !== picker.selectedIndex);
      if (!save({ presets }, status)) return;
      populate();
      (picker.hidden ? add : picker).focus();
      status.textContent = use.tr("personal.removed", {}, "Preset removed.");
    };
  }

  function install(view) {
    const { document, host, use, elements } = view;
    const theme = document?.getElementById?.("dialTheme");
    if (!theme?.options || !elements.dial) return;
    const rain = document.getElementById("focusRain");
    const status = document.getElementById("personalStatus");
    const settings = read(host);
    const save = (patch, feedback) => {
      try {
        host.localStorage.setItem(storageKey, JSON.stringify({ ...settings, ...patch }));
        Object.assign(settings, patch);
        feedback.textContent = "";
        return true;
      } catch (error) {
        host.console.warn("Could not save timer preferences", error.name);
        feedback.textContent = use.tr("personal.failure", {}, "Could not save. Check browser storage.");
        return false;
      }
    };
    const sound = ambience(view, settings, (key, message) => { status.textContent = use.tr(key, {}, message); });
    elements.dial.dataset.theme = theme.value = settings.theme;
    rain.disabled = !host.AudioContext;
    rain.checked = settings.rain && !rain.disabled;
    if (rain.disabled) settings.rain = false;
    theme.onchange = () => {
      save({ theme: theme.value }, status);
      elements.dial.dataset.theme = theme.value = settings.theme;
    };
    rain.onchange = () => {
      if (!save({ rain: rain.checked }, status) && !rain.checked) settings.rain = false;
      rain.checked = settings.rain;
      sound.changed();
    };
    return { refresh: presetPicker(view, settings, save), playFor: sound.playFor };
  }

  return Object.freeze({ install, read, applyPreset });
});
