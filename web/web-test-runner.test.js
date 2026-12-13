"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const runner = require("../scripts/run-web-tests.cjs");
const { LAUNCHERS, LOOKALIKES } = require("./test/browser-launch-forms.js");
const { launchesBrowser, runsGoBrowserTest } = require("./test/browser-launch-guard.js");

const root = path.join(__dirname, "..");
const source = (file) => fs.readFileSync(path.join(root, file), "utf8");

test("R55-S06 npm run test:web uses the two-phase runner", () => {
  const scripts = JSON.parse(source("package.json")).scripts;
  assert.equal(scripts["test:web"], "node scripts/run-web-tests.cjs");
});

test("R55-S06 the browser legs are exactly the test files that launch a browser", () => {
  const launchers = runner.webTestFiles(root).filter((file) => launchesBrowser(source(file)));
  assert.deepEqual(launchers, [...runner.BROWSER_LEGS].sort());
});

test("R55-S06 the guard knows every browser launch form", () => {
  for (const [form, text] of Object.entries(LAUNCHERS)) assert.equal(launchesBrowser(text), true, form);
});

test("R55-S06 the guard ignores launch forms in comments, strings and non-browser children", () => {
  for (const [form, text] of Object.entries(LOOKALIKES)) assert.equal(launchesBrowser(text), false, form);
});

test("R55-S06 every test file runs once, browser legs alone after the parallel phase", () => {
  const files = runner.webTestFiles(root);
  const [parallel, browser] = runner.planPhases(files, ["--test-name-pattern=x"]);
  assert.deepEqual(parallel.args.slice(0, 2), ["--test", "--test-name-pattern=x"]);
  assert.deepEqual(browser.args.slice(0, 3), ["--test", "--test-concurrency=1", "--test-name-pattern=x"]);
  const parallelFiles = parallel.args.slice(2);
  const browserFiles = browser.args.slice(3);
  assert.deepEqual(browserFiles, [...runner.BROWSER_LEGS]);
  assert.equal(parallelFiles.some((file) => runner.BROWSER_LEGS.includes(file)), false);
  assert.deepEqual([...parallelFiles, ...browserFiles].sort(), files);
  assert.ok(files.includes("web/r54-s02-real-server-signout.test.js"));
});

test("R55-S06 a renamed or deleted browser leg stops the run instead of dropping it", () => {
  const files = runner.webTestFiles(root).filter((file) => file !== "web/r54-s02-real-server-signout.test.js");
  assert.throws(() => runner.planPhases(files), /browser legs not found: web\/r54-s02-real-server-signout\.test\.js/);
});

test("R55-S06 phase selection supports parallel, browser, or all phases and rejects unknown values", () => {
  const planned = [{ name: "parallel", args: ["a"] }, { name: "browser", args: ["b"] }];
  assert.deepEqual(runner.selectPhases(planned, ""), planned);
  assert.deepEqual(runner.selectPhases(planned, "parallel"), [planned[0]]);
  assert.deepEqual(runner.selectPhases(planned, "browser"), [planned[1]]);
  assert.throws(() => runner.selectPhases(planned, "invalid"), /unknown POMODOROUGH_WEB_TEST_PHASE: invalid/);
});

const phases = [{ name: "parallel", args: ["a"] }, { name: "browser", args: ["b"] }];

test("R55-S06 a failing phase fails the run and the next phase still runs", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  for (const [statuses, expected] of [[[0, 0], 0], [[1, 0], 1], [[0, 3], 3], [[2, 1], 2]]) {
    const calls = [];
    const status = await runner.runPhases(phases, async (args) => { calls.push(args[0]); return statuses[calls.length - 1]; });
    assert.equal(status, expected, `statuses ${statuses}`);
    assert.deepEqual(calls, ["a", "b"]);
  }
});

test("R55-S06 no phase starts after a stop signal", async (t) => {
  t.mock.method(process.stderr, "write", () => true);
  let signal = null;
  const calls = [];
  const status = await runner.runPhases(phases, async (args) => { calls.push(args[0]); signal = "SIGTERM"; return 0; }, () => signal);
  assert.deepEqual(calls, ["a"]);
  assert.equal(status, 0);
});

test("R55-S06 a phase that exits non-zero or dies from a signal fails the run", async () => {
  assert.equal(await runner.runNode(root, ["-e", "process.exit(4)"]), 4);
  assert.equal(await runner.runNode(root, ["-e", "process.kill(process.pid, 'SIGKILL')"]), 1);
  assert.equal(await runner.runNode(root, ["-e", ""]), 0);
});

// A fake phase leader, shaped like a ChildProcess, that records each signal
// sent to it; `signalFake` stands in for the process-group signal.
function fakePhase(name, signals) {
  const phase = new EventEmitter();
  phase.kill = (signal) => signals.push(`${name} ${signal}`);
  return phase;
}
const signalFake = (phase, signal) => phase.kill(signal);

// Every stop signal reaches the running phase as SIGTERM. The first signal
// names the run's status.
test("R55-S06 every stop signal stops the running phase", () => {
  assert.deepEqual([...runner.STOP_SIGNALS], ["SIGINT", "SIGTERM", "SIGHUP"]);
  const target = new EventEmitter();
  const signals = [];
  const stop = runner.relayStopSignals(target, signalFake);
  target.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(signals, [], "a signal before the first phase has nothing to stop");
  stop.track(fakePhase("parallel", signals));
  target.emit("SIGHUP", "SIGHUP");
  stop.track(fakePhase("browser", signals));
  target.emit("SIGINT", "SIGINT");
  assert.equal(stop.received(), "SIGTERM");
  assert.deepEqual(signals, ["parallel SIGTERM", "browser SIGTERM"]);
});

// A second Ctrl-C while the phase is still stopping must not kill the runner
// by the default action, so the listener stays for every repeat (R55-S06 LC).
test("R55-S06 a repeated stop signal still reaches the phase", () => {
  const target = new EventEmitter();
  const signals = [];
  runner.relayStopSignals(target, signalFake).track(fakePhase("phase", signals));
  for (const signal of ["SIGINT", "SIGINT", "SIGTERM", "SIGTERM", "SIGHUP", "SIGHUP"]) target.emit(signal, signal);
  assert.equal(signals.length, 6);
  for (const signal of runner.STOP_SIGNALS) assert.equal(target.listenerCount(signal), 1, signal);
});

// What a stopped phase leaves behind in its group, such as a browser script
// whose Playwright handler caught SIGTERM, is killed once the leader exits.
// A phase that ends without a stop leaves its group alone.
test("R55-S06 a stopped phase's group gets SIGKILL when its leader exits", () => {
  const target = new EventEmitter();
  const signals = [];
  const stop = runner.relayStopSignals(target, signalFake);
  const finished = fakePhase("finished", signals);
  stop.track(finished);
  finished.emit("exit", 0, null);
  const stopped = fakePhase("stopped", signals);
  stop.track(stopped);
  target.emit("SIGINT", "SIGINT");
  assert.deepEqual(signals, ["stopped SIGTERM"]);
  stopped.emit("exit", null, "SIGTERM");
  assert.deepEqual(signals, ["stopped SIGTERM", "stopped SIGKILL"]);
});

test("R55-S06 signalling a phase group that has ended or never started is quiet", async (t) => {
  const write = t.mock.method(process.stderr, "write", () => true);
  runner.signalPhaseGroup({ pid: undefined }, "SIGTERM");
  let child = null;
  assert.equal(await runner.runNode(root, ["-e", ""], (spawned) => { child = spawned; }), 0);
  runner.signalPhaseGroup(child, "SIGTERM");
  runner.signalPhaseGroup(child, "SIGKILL");
  assert.equal(write.mock.callCount(), 0);
});

// macOS answers a group signal with EPERM once every process left in the group
// has exited but is not reaped yet, which happens when the SIGKILL after a
// stopped phase races the group's last exits. Any other failure is reported.
test("R55-S06 a failed phase group signal is reported unless the group has ended", (t) => {
  const write = t.mock.method(process.stderr, "write", () => true);
  let code = "EPERM";
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error(`kill ${code}`), { code });
  });
  const endedGroupReports = process.platform === "darwin" ? 0 : 1;
  runner.signalPhaseGroup({ pid: 4242 }, "SIGKILL");
  assert.equal(write.mock.callCount(), endedGroupReports);
  code = "EINVAL";
  runner.signalPhaseGroup({ pid: 4242 }, "SIGKILL");
  assert.equal(write.mock.callCount(), endedGroupReports + 1);
  assert.match(String(write.mock.calls.at(-1).arguments[0]), /could not signal phase group 4242: kill EINVAL/);
});

// The Go budget must end before the Node budget, so a hung real-server leg
// fails with Go's own timeout and kills its Chromium child itself.
test("R55-S06 each Go browser leg keeps its own budget inside its Node test timeout", () => {
  const goLegs = runner.BROWSER_LEGS.filter((file) => runsGoBrowserTest(source(file)));
  assert.equal(goLegs.length, 3);
  for (const file of goLegs) {
    const text = source(file);
    const goSeconds = Number(/"-timeout=(\d+)s"/.exec(text)?.[1]);
    const nodeMilliseconds = Number(/\{ timeout: (\d+) \}/.exec(text)?.[1]);
    assert.ok(goSeconds > 0 && nodeMilliseconds > 0, `${file} sets both budgets`);
    assert.ok(goSeconds * 1000 < nodeMilliseconds, `${file} Go budget ${goSeconds}s ends before Node ${nodeMilliseconds}ms`);
  }
});
