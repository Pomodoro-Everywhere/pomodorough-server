"use strict";

// Runs `npm run test:web` in two phases. The parallel phase runs every
// web/*.test.js file except the browser legs with node's default file
// concurrency. The browser phase then runs the browser legs one at a time.
// A browser leg launches real Chromium, directly or through a gated Go
// real-server test. Under the parallel pool the R54-S02 leg (14 Chromium
// launches) needed up to 182 s and was killed at its 200 s Go budget, while
// alone it takes 45 to 60 s (R55-S06). Running the legs alone keeps each
// leg's own budget meaningful instead of raising it for the whole suite.
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const BROWSER_LEGS = Object.freeze([
  "web/r53-s01-browser-storage.test.js",
  "web/r54-s01-real-server-signout.test.js",
  "web/r54-s02-real-server-signout.test.js",
  "web/r54-s03-real-server-resignin.test.js",
  "web/sentry-sdk-transport.test.js",
  "web/today-screen.test.js"
]);

// Stop signals the runner relays to the running phase. Without the relay a
// signal sent only to the runner (or to npm) killed the runner and left the
// phase, and every later browser leg, running without a parent (R55-S06 L1).
const STOP_SIGNALS = Object.freeze(["SIGINT", "SIGTERM", "SIGHUP"]);

function webTestFiles(root) {
  return fs.readdirSync(path.join(root, "web"))
    .filter((name) => name.endsWith(".test.js"))
    .sort()
    .map((name) => `web/${name}`);
}

// Extra arguments (for example --test-name-pattern) apply to both phases.
function planPhases(files, extraArgs = []) {
  const missing = BROWSER_LEGS.filter((leg) => !files.includes(leg));
  if (missing.length > 0) throw new Error(`browser legs not found: ${missing.join(", ")}`);
  const parallel = files.filter((file) => !BROWSER_LEGS.includes(file));
  return [
    { name: "parallel", args: ["--test", ...extraArgs, ...parallel] },
    { name: "browser legs, one at a time", args: ["--test", "--test-concurrency=1", ...extraArgs, ...BROWSER_LEGS] }
  ];
}

// Every phase runs even after a failure, so one run reports all failures.
// The first failing phase's status is the run's status. Once a stop signal
// has arrived, no later phase starts.
async function runPhases(phases, runNode, stopSignal = () => null) {
  let status = 0;
  for (const phase of phases) {
    if (stopSignal() !== null) break;
    process.stderr.write(`test:web phase: ${phase.name}\n`);
    const phaseStatus = await runNode(phase.args);
    if (status === 0 && phaseStatus !== 0) status = phaseStatus;
  }
  return status;
}

// Resolves with the phase's exit status. `onSpawn` receives the child so a
// stop signal can reach it. Each phase leads its own process group (POSIX
// only), so a stop reaches the phase's test files and everything they started:
// `go test`, `server.test` and the browser scripts (R55-S06 LA).
function runNode(root, args, onSpawn = () => {}) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.POMODOROUGH_WEB_TEST_PHASE;
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: "inherit", detached: true });
    onSpawn(child);
    child.once("error", reject);
    // A phase killed by a signal has no exit status; it still fails the run.
    child.once("exit", (code) => resolve(code ?? 1));
  });
}

// Whether a failed group signal means that every process in the group has
// ended. ESRCH says so everywhere. macOS answers EPERM instead while the
// group still holds exited processes that nobody has reaped yet.
function phaseGroupEnded(error) {
  if (error.code === "ESRCH") return true;
  return error.code === "EPERM" && process.platform === "darwin";
}

// Sends `signal` to every process in the phase's group. A group whose leader
// has exited still holds any test file or child that outlived it, so the
// signal goes out even then.
function signalPhaseGroup(child, signal) {
  if (child.pid === undefined) return;
  try {
    process.kill(-child.pid, signal);
  } catch (error) {
    if (phaseGroupEnded(error)) return;
    process.stderr.write(`test:web could not signal phase group ${child.pid}: ${error.message}\n`);
  }
}

// Records the first stop signal and asks the running phase to stop. The
// phase group always gets SIGTERM, one signal whose default action ends
// node, `go test` and its test binary; `node --test` dies on SIGHUP without
// stopping its running test file.
// Every signal is handled, not only the first, so a second Ctrl-C cannot kill
// the runner before the phase has ended.
// A browser script survives SIGTERM: Playwright's handler only closes the
// browser and the script keeps waiting on its dead server. So once a stopped
// phase's leader has exited, whatever is left in its group gets SIGKILL.
function relayStopSignals(target = process, signalPhase = signalPhaseGroup) {
  let running = null;
  let received = null;
  const relay = (signal) => {
    received ??= signal;
    if (running !== null) signalPhase(running, "SIGTERM");
  };
  const track = (child) => {
    running = child;
    child.once("exit", () => {
      if (received !== null) signalPhase(child, "SIGKILL");
    });
  };
  for (const signal of STOP_SIGNALS) target.on(signal, relay);
  return { received: () => received, track };
}

function selectPhases(phases, phaseFilter = process.env.POMODOROUGH_WEB_TEST_PHASE || "") {
  if (!phaseFilter) return phases;
  if (phaseFilter === "parallel") return [phases[0]];
  if (phaseFilter === "browser") return [phases[1]];
  throw new Error(`unknown POMODOROUGH_WEB_TEST_PHASE: ${phaseFilter}`);
}

// After a stop signal the run exits with the shell's status for that signal
// (130 for SIGINT, 143 for SIGTERM, 129 for SIGHUP), even if the phase passed.
async function runSuite(root, extraArgs) {
  const stop = relayStopSignals();
  const phases = selectPhases(planPhases(webTestFiles(root), extraArgs));
  const status = await runPhases(phases, (args) => runNode(root, args, stop.track), stop.received);
  const signal = stop.received();
  if (signal === null) return status;
  process.stderr.write(`test:web stopped by ${signal}; no later phase started\n`);
  return 128 + os.constants.signals[signal];
}

if (require.main === module) {
  runSuite(path.join(__dirname, ".."), process.argv.slice(2)).then(
    (status) => { process.exitCode = status; },
    (error) => {
      process.stderr.write(`test:web runner failed: ${error.stack}\n`);
      process.exitCode = 1;
    }
  );
}

module.exports = { BROWSER_LEGS, STOP_SIGNALS, webTestFiles, planPhases, selectPhases, runPhases, runNode, relayStopSignals, signalPhaseGroup };
