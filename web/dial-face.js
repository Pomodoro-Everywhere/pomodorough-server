(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  root.PomodoroughDialFace = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  // Every number and colour of the dial comes from the shared dial spec
  // (pomodorough-core dial/dial-v1.json, generated into dial-spec.js). This
  // module only turns the spec into SVG attributes and motion values.
  const spec = typeof module === "object" && module.exports
    ? require("./dial-spec.js") : globalThis.PomodoroughDialSpec;

  const SVG = "http://www.w3.org/2000/svg";
  const THEME_KEYS = Object.freeze({
    focus: "focus", short_break: "shortBreak", long_break: "longBreak", dusk: "dusk"
  });
  const SKY_GRADIENTS = Object.freeze({
    skyFocus: () => spec.themes.focus.sky,
    skyShortBreak: () => spec.themes.shortBreak.sky,
    skyLongBreak: () => spec.themes.longBreak.sky,
    skyDusk: () => spec.themes.dusk.sky,
    skyTwilight: () => spec.transition.twilightSky,
    sunlight: () => [[0, spec.light.sunTop], [1, spec.light.sunBottom]]
  });

  // The theme a phase draws with: a data-dial-theme value of dial-spec.css.
  function themeFor(phase, overPlan = false) {
    if (phase === "focus" && overPlan) return "dusk";
    return Object.hasOwn(THEME_KEYS, phase) ? phase : "focus";
  }

  function themeColors(phase, overPlan = false) {
    return spec.themes[THEME_KEYS[themeFor(phase, overPlan)]];
  }

  function discRadius() {
    return spec.orbit.centerX;
  }

  function ringCircumference() {
    return 2 * Math.PI * spec.ring.radius;
  }

  function points(list) {
    return list.map((point) => point.join(",")).join(" ");
  }

  function set(element, attributes) {
    if (!element) return;
    for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  }

  function fillStops(document, gradient, stops) {
    if (!gradient || gradient.childElementCount) return;
    for (const [offset, color] of stops) {
      const stop = document.createElementNS(SVG, "stop");
      set(stop, { offset, "stop-color": color });
      gradient.append(stop);
    }
  }

  function drawSky(document, svg) {
    for (const [id, stops] of Object.entries(SKY_GRADIENTS)) {
      fillStops(document, svg.querySelector(`#${id}`), stops());
    }
    const { centerX, centerY } = spec.orbit;
    const size = 2 * discRadius();
    set(svg.querySelector(".dial-disc"), { cx: centerX, cy: centerY, r: discRadius() });
    for (const layer of svg.querySelectorAll(".dial-sky, .blue-hour")) set(layer, { width: size, height: size });
    set(svg.querySelector(".cloud.west"), { d: spec.clouds.west, opacity: spec.clouds.westOpacity });
    set(svg.querySelector(".cloud.east"), { d: spec.clouds.east, opacity: spec.clouds.eastOpacity });
    const stars = svg.querySelector(".stars");
    if (stars && !stars.childElementCount) {
      for (const [cx, cy, r] of spec.stars) {
        const star = document.createElementNS(SVG, "circle");
        set(star, { cx, cy, r });
        stars.append(star);
      }
    }
  }

  function drawLight(svg) {
    const light = spec.light;
    set(svg.querySelector(".phase-sky"), { transform: `translate(${spec.orbit.centerX} ${spec.orbit.centerY})` });
    for (const radiance of svg.querySelectorAll(".radiance")) set(radiance, { r: light.radianceRadius });
    for (const halo of svg.querySelectorAll(".halo")) set(halo, { r: light.haloRadius });
    set(svg.querySelector(".halo-core"), { "stop-opacity": light.haloOpacity });
    set(svg.querySelector(".sun-disc"), { r: light.sunRadius });
    set(svg.querySelector(".moon-face"), { d: light.moon });
    const resting = lightPosition(0.5);
    for (const body of svg.querySelectorAll(".sun, .moon")) {
      set(body, { transform: `translate(${resting.x} ${resting.y})` });
    }
  }

  function drawLand(svg) {
    const land = spec.land;
    set(svg.querySelector(".peaks"), { points: points(land.peaks) });
    set(svg.querySelector(".snow.ice-field"), { points: points(land.iceField) });
    set(svg.querySelector(".snow.summit"), { points: points(land.summit) });
    set(svg.querySelector(".valley"), { points: points(land.valley) });
    set(svg.querySelector(".foothills"), { points: points(land.foothills) });
  }

  function drawRing(svg) {
    const { centerX, centerY } = spec.orbit;
    const ring = spec.ring;
    set(svg.querySelector(".dial-rim"), {
      cx: centerX, cy: centerY, r: discRadius() - ring.rimWidth / 2, "stroke-width": ring.rimWidth
    });
    for (const circle of svg.querySelectorAll(".dial-track, .dial-progress")) {
      set(circle, { cx: centerX, cy: centerY, r: ring.radius, "stroke-width": ring.width });
    }
    set(svg.querySelector(".dial-progress"), { transform: `rotate(-90 ${centerX} ${centerY})` });
    set(svg.querySelector(".dial-ticks"), { "stroke-width": spec.ticks.width, opacity: spec.ticks.opacity });
  }

  // Fills the dial skeleton of app.html and index.html from the spec. Safe to
  // call more than once: gradients and stars are only created when empty.
  // New nodes come from the SVG's own document so they always attach to it.
  function drawFace(svg) {
    const document = svg?.ownerDocument;
    if (!document || !svg.querySelector) return false;
    drawSky(document, svg);
    drawLight(svg);
    drawLand(svg);
    drawRing(svg);
    return true;
  }

  // One tick for each started minute, starting at the top, clockwise.
  function tickLines(count) {
    const ticks = spec.ticks;
    const { centerX, centerY } = spec.orbit;
    return Array.from({ length: count }, (_, index) => {
      const angle = index * 2 * Math.PI / count - Math.PI / 2;
      const major = index % ticks.majorEvery === 0;
      const inner = ticks.outerRadius - (major ? ticks.majorLength : ticks.minorLength);
      const at = (radius) => [centerX + Math.cos(angle) * radius, centerY + Math.sin(angle) * radius];
      const [middleX, middleY] = at((inner + ticks.outerRadius) / 2);
      const land = middleY >= ticks.landFromY || (middleX > centerX && middleY >= ticks.eastLandFromY);
      const [x1, y1] = at(inner);
      const [x2, y2] = at(ticks.outerRadius);
      return { x1, y1, x2, y2, major, land };
    });
  }

  // The sun or moon on its arc, relative to the dial centre. Progress 0 is
  // the start of the run, 1 its end; 0.5 is the top of the arc.
  function lightPosition(progress) {
    const orbit = spec.orbit;
    const position = 2 * progress - 1;
    return { x: orbit.reachX * position, y: -orbit.topRise + orbit.sideDrop * position * position };
  }

  // How dark a break sky is: full night at the top of the arc, fading
  // towards either side.
  function nightLevel(progress) {
    const position = 2 * progress - 1;
    return 1 - spec.light.nightFade * position * position;
  }

  function radianceOpacity(focus, progress) {
    const light = spec.light;
    return focus ? light.focusGlowStart + light.focusGlowGain * progress
      : light.breakGlowStart + light.breakGlowGain * nightLevel(progress);
  }

  // A star fades out inside the moon's halo, so the moon never sits on one.
  function starOpacity(star, light, night) {
    const { centerX, centerY } = spec.orbit;
    const halo = spec.light.haloRadius / 2;
    const distance = Math.hypot(centerX + light.x - star[0], centerY + light.y - star[1]);
    return Math.min(1, Math.max(0, (distance - halo) / halo)) * night;
  }

  function easing() {
    return `cubic-bezier(${spec.transition.easing.join(", ")})`;
  }

  function skyTransition() {
    return { duration: spec.transition.seconds * 1000, easing: easing() };
  }

  // Keyframes for a light that sets (direction 1) or rises (direction -1)
  // along the orbit while the sky changes.
  function orbitKeyframes(start, direction) {
    const orbit = spec.orbit;
    const radius = Math.hypot(start.x, start.y);
    const at = (angle) => `rotate(${angle}rad) translateY(-${radius}px) rotate(${-angle}rad)`;
    const edge = at(Math.sign(direction) * orbit.setDegrees * Math.PI / 180);
    const keyframes = [
      { offset: 0, transform: at(Math.atan2(start.x, -start.y)), opacity: 1 },
      { offset: orbit.setShare / 2, opacity: 1, easing: easing() },
      { offset: orbit.setShare, transform: edge, opacity: 0 },
      { offset: 1, transform: edge, opacity: 0 }
    ];
    return { keyframes, options: { ...skyTransition(), direction: direction < 0 ? "reverse" : "normal" } };
  }

  // Motion and size values the stylesheet reads. dial-spec.css carries the
  // colours; these carry the rest of the spec that CSS needs.
  function motionProperties() {
    const transition = spec.transition;
    const ring = spec.ring;
    return {
      "--dial-seconds": `${transition.seconds}s`,
      "--dial-easing": easing(),
      "--dial-ink-switch": String(transition.inkSwitch),
      "--dial-shadow-color": transition.shadow,
      "--dial-shadow-opacity": String(transition.shadowOpacity),
      "--dial-shadow-power": String(transition.shadowPower),
      "--dial-shadow-blur": `${transition.shadowBlur}cqi`,
      "--dial-shadow-spread-x": String(transition.shadowSpreadX),
      "--dial-shadow-spread-y": String(transition.shadowSpreadY),
      "--dial-halo-opacity": `${spec.light.haloOpacity * 100}%`,
      "--dial-tip-size": `${2 * ring.tipRadius}cqi`,
      "--dial-tip-offset": `${discRadius() - ring.radius - ring.tipRadius}%`
    };
  }

  function applyMotion(element) {
    if (!element?.style?.setProperty) return;
    for (const [name, value] of Object.entries(motionProperties())) element.style.setProperty(name, value);
  }

  return Object.freeze({
    spec, themeFor, themeColors, ringCircumference, drawFace, tickLines, lightPosition,
    nightLevel, radianceOpacity, starOpacity, skyTransition, orbitKeyframes, motionProperties, applyMotion
  });
});
