"use strict";

// End-to-end tests of scripts/run-web-tests.cjs as `npm run test:web` runs
// it: the real runner in a throw-away suite root whose test files are small
// stubs, so no Chromium or Go is needed (R55-S06 L1, L2, LA, LB and LC).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { BROWSER_LEGS, webTestFiles } = require("../scripts/run-web-tests.cjs");

const RUNNER = path.join(__dirname, "../scripts/run-web-tests.cjs");
const PARALLEL_FILE = "web/parallel.test.js";
const STARTED = "R55-S06 stub started";
const STUB_PIDS = "stub-pids.json";
const CHILD_SIGTERM = "child-got-sigterm";
// Every stub process ends by itself after this long, so a red run whose
// cleanup failed still leaves nothing behind for longer (R55-S06 LB).
const STUB_LIFETIME_MS = 60000;
const RUN_OPTIONS = { timeout: 60000 };

const passing = (name) => `require("node:test")(${JSON.stringify(name)}, () => {});\n`;
const failing = (name) => `require("node:test")(${JSON.stringify(name)}, () => { throw new Error("planted failure"); });\n`;

// Starts three children, then writes the pids of its `node --test` phase,
// itself and the children to stub-pids.json and stderr, and waits to be
// stopped. `child` stays in the phase's process group like `go test` and
// server.test, and marks a SIGTERM with a file before it exits. `linger`
// stays in the group too but ignores SIGTERM, like a browser script whose
// Playwright handler only closes the browser. Both report "ready" once their
// SIGTERM handler is in place. `browser` leads its own group like
// Playwright's Chromium, and only the stub's SIGTERM handler ends it, as
// Playwright closes Chromium on SIGTERM. node:test's timeout would only fail
// the test, so a timer ends the stub after `lifetime`.
const waitingStub = (lifetime) => `const { spawn } = require("node:child_process");
require("node:test")("waits for a stop signal", async () => {
  const start = (detached, code = "") => spawn(process.execPath, ["-e", code + "setTimeout(() => {}, ${lifetime})"], { stdio: ["ignore", "pipe", "ignore"], detached });
  const child = start(false, "process.on('SIGTERM', () => { require('node:fs').writeFileSync('${CHILD_SIGTERM}', ''); process.exit(143); }); process.stdout.write('ready');");
  const browser = start(true);
  const linger = start(false, "process.on('SIGTERM', () => {}); process.stdout.write('ready');");
  await Promise.all([child, linger].map((ready) => new Promise((resolve) => ready.stdout.once("data", resolve))));
  process.once("SIGTERM", () => {
    browser.kill("SIGKILL");
    process.exit(143);
  });
  const pids = JSON.stringify({ phase: process.ppid, file: process.pid, child: child.pid, linger: linger.pid, browser: browser.pid });
  require("node:fs").writeFileSync(${JSON.stringify(STUB_PIDS)}, pids);
  process.stderr.write(${JSON.stringify(STARTED)} + " " + pids + "\\n");
  setTimeout(() => process.exit(1), ${lifetime});
  return new Promise(() => {});
});\n`;
const waitsForSignal = waitingStub(STUB_LIFETIME_MS);

const isRunning = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
};

// ESRCH: the process or group has ended. macOS answers a group signal with
// EPERM once the group holds only exited processes that nobody has reaped yet,
// so that answer also means the group has ended.
const killIfRunning = (target) => {
  try {
    process.kill(target, "SIGKILL");
  } catch (error) {
    if (error.code === "ESRCH") return;
    if (error.code === "EPERM" && target < 0 && process.platform === "darwin") return;
    throw error;
  }
};

// Processes started per suite root, for the cleanup below.
const startedByRoot = new Map();

// Kills whatever a test left in its suite root: each started process's group,
// the waiting stub's phase and browser groups and the stub's own pids. The stub pids come
// from stub-pids.json, so they are known even when the runner hid the output.
function killSuiteProcesses(root) {
  const pidFile = path.join(root, STUB_PIDS);
  const stub = fs.existsSync(pidFile) ? JSON.parse(fs.readFileSync(pidFile, "utf8")) : {};
  for (const child of startedByRoot.get(root) ?? []) killIfRunning(-child.pid);
  for (const group of [stub.phase, stub.browser]) if (group) killIfRunning(-group);
  for (const pid of [stub.phase, stub.file, stub.child, stub.linger, stub.browser]) if (pid) killIfRunning(pid);
  startedByRoot.delete(root);
}

// Builds a suite root with the real runner, one parallel test file and one
// stub per browser leg. Each stub test is named after its file, so the output
// shows which files ran. `files` replaces stubs or adds files. Everything the
// test started in the root is killed on pass, failure and timeout.
function suiteRoot(t, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "r55-s06-runner-"));
  t.after(() => {
    try {
      killSuiteProcesses(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  fs.mkdirSync(path.join(root, "scripts"));
  fs.mkdirSync(path.join(root, "web"));
  fs.copyFileSync(RUNNER, path.join(root, "scripts/run-web-tests.cjs"));
  const stubs = Object.fromEntries([PARALLEL_FILE, ...BROWSER_LEGS].map((file) => [file, passing(`ran ${file}`)]));
  for (const [file, text] of Object.entries({ ...stubs, ...files })) fs.writeFileSync(path.join(root, file), text);
  return root;
}

// The outer `node --test` marks its files with NODE_TEST_CONTEXT. A nested
// `node --test` that inherits it reports to its parent instead of printing.
function runnerEnvironment() {
  const environment = { ...process.env };
  delete environment.NODE_TEST_CONTEXT;
  return environment;
}

// Starts node in `root` in its own process group, with its output piped.
// `exited` resolves with the exit, `closed` once the output has ended, and
// `started` with the pids the waiting stub reports.
function startNode(root, args) {
  const child = spawn(process.execPath, args, { cwd: root, env: runnerEnvironment(), detached: true, stdio: ["ignore", "pipe", "pipe"] });
  startedByRoot.set(root, [...(startedByRoot.get(root) ?? []), child]);
  const run = { child, stdout: "", stderr: "", output: "", stub: null };
  run.exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
  run.closed = new Promise((resolve) => child.once("close", resolve));
  run.started = new Promise((resolve, reject) => {
    const collect = (stream) => (chunk) => {
      run[stream] += chunk;
      run.output += chunk;
      const reported = new RegExp(`${STARTED} (\\{[^\\n]*\\})`).exec(run.output);
      if (reported && run.stub === null) resolve(run.stub = JSON.parse(reported[1]));
    };
    child.stdout.on("data", collect("stdout"));
    child.stderr.on("data", collect("stderr"));
    run.closed.then(() => reject(new Error(`the process ended before the stub started:\n${run.output}`)));
  });
  // Tests that never wait for a stub must not see an unhandled rejection.
  run.started.catch(() => {});
  return run;
}

const startRunner = (root, args = []) => startNode(root, ["scripts/run-web-tests.cjs", ...args]);

async function runSuite(root, args = []) {
  const run = startRunner(root, args);
  const [{ code, signal }] = await Promise.all([run.exited, run.closed]);
  return { status: code, signal, stdout: run.stdout, stderr: run.stderr };
}

test("R55-S06 a passing suite exits 0, runs both phases and shows every file's output", RUN_OPTIONS, async (t) => {
  const result = await runSuite(suiteRoot(t));
  assert.equal(result.status, 0, result.stdout + result.stderr);
  for (const file of [PARALLEL_FILE, ...BROWSER_LEGS]) assert.match(result.stdout, new RegExp(`ran ${file}`));
  assert.match(result.stderr, /test:web phase: parallel\n[\s\S]*test:web phase: browser legs, one at a time\n/);
});

test("R55-S06 a failing parallel file fails the run and the browser legs still run", RUN_OPTIONS, async (t) => {
  const result = await runSuite(suiteRoot(t, { [PARALLEL_FILE]: failing("planted parallel failure") }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /planted parallel failure/);
  for (const leg of BROWSER_LEGS) assert.match(result.stdout, new RegExp(`ran ${leg}`));
});

test("R55-S06 a failing browser leg after a passing parallel phase fails the run", RUN_OPTIONS, async (t) => {
  const leg = "web/r54-s02-real-server-signout.test.js";
  const result = await runSuite(suiteRoot(t, { [leg]: failing("planted leg failure") }));
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`ran ${PARALLEL_FILE}`));
  assert.match(result.stdout, /planted leg failure/);
});

test("R55-S06 runner arguments reach the parallel phase and the browser legs", RUN_OPTIONS, async (t) => {
  const filtered = `const test = require("node:test");
test("chosen test", () => {});
test("other test", () => { throw new Error("the name filter did not apply"); });\n`;
  const root = suiteRoot(t, { [PARALLEL_FILE]: filtered, "web/sentry-sdk-transport.test.js": filtered });
  const result = await runSuite(root, ["--test-name-pattern=chosen"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.stdout.match(/chosen test/g)?.length, 2, result.stdout);
  assert.doesNotMatch(result.stdout, /the name filter did not apply/);
});

test("R55-S06 only web/*.test.js files run; helpers and other files stay out", RUN_OPTIONS, async (t) => {
  const root = suiteRoot(t, {
    "web/test-helper.js": 'throw new Error("a helper ran as a test file");\n',
    "web/module.test.mjs": 'throw new Error("an ES module ran as a test file");\n',
    "web/parallel.test.js.orig": 'throw new Error("a backup ran as a test file");\n'
  });
  fs.mkdirSync(path.join(root, "web/test"));
  fs.writeFileSync(path.join(root, "web/test/nested.test.js"), 'throw new Error("a nested file ran as a test file");\n');
  assert.deepEqual(webTestFiles(root), [PARALLEL_FILE, ...BROWSER_LEGS].sort());
  const result = await runSuite(root);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout + result.stderr, /ran as a test file/);
});

// The runner's failure handler is the only path for an error before any phase
// starts; it must fail the run and say why (R55-S06 LC, O6).
test("R55-S06 a runner failure exits 1 with its reason and starts no phase", RUN_OPTIONS, async (t) => {
  const root = suiteRoot(t);
  fs.rmSync(path.join(root, "web/sentry-sdk-transport.test.js"));
  const result = await runSuite(root);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stderr, /test:web runner failed: Error: browser legs not found: web\/sentry-sdk-transport\.test\.js/);
  assert.doesNotMatch(result.stderr, /test:web phase:/);
});

// The stub's own timer is what bounds a leaked stub (R55-S06 LB).
test("R55-S06 a waiting stub and its child end by themselves when nobody stops them", { timeout: 20000 }, async (t) => {
  const root = suiteRoot(t, { "web/waits.test.js": waitingStub(1000) });
  const run = startNode(root, ["--test", "web/waits.test.js"]);
  const stub = await run.started;
  const exit = await run.exited;
  assert.notDeepEqual(exit, { code: 0, signal: null }, run.output);
  for (const pid of [stub.file, stub.child, stub.linger, stub.browser]) assert.equal(await stoppedWithin(pid, 5000), true, `${pid} outlived its lifetime`);
});

// node --test may exit a moment before the test file it stopped; give that
// file and its child a bounded time to go.
async function stoppedWithin(pid, milliseconds) {
  const deadline = Date.now() + milliseconds;
  while (isRunning(pid) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
  return !isRunning(pid);
}

const LATER_LEG = "web/r54-s01-real-server-signout.test.js";
// The waiting stub and its children run for STUB_LIFETIME_MS unless the
// runner stops them. The budgets leave room for a loaded host; the real-tree
// probes in the fix report measure the actual stop time.
const STOP_BUDGET_MS = 15000;
const CHILD_BUDGET_MS = 10000;
const signalCases = [
  { signal: "SIGTERM", waitingFile: BROWSER_LEGS[0], status: 143 },
  { signal: "SIGINT", waitingFile: PARALLEL_FILE, status: 130 },
  { signal: "SIGHUP", waitingFile: BROWSER_LEGS[0], status: 129 }
];

// A stop sent only to the runner must reach the stub's children too: `child`
// only through the phase group, `linger` only through the SIGKILL that follows
// the phase leader's exit, `browser` only through the stub's own SIGTERM
// handler (R55-S06 LA). `child` must get SIGTERM first, not only that SIGKILL,
// so `go test` and Playwright can close their servers and browsers.
async function assertStubStopped(stub, root) {
  assert.equal(await stoppedWithin(stub.phase, CHILD_BUDGET_MS), true, "the phase outlived the runner");
  assert.equal(await stoppedWithin(stub.file, CHILD_BUDGET_MS), true, "the waiting test file outlived the runner");
  assert.equal(await stoppedWithin(stub.child, CHILD_BUDGET_MS), true, "the test file's child outlived the runner");
  assert.equal(fs.existsSync(path.join(root, CHILD_SIGTERM)), true, "the phase group did not get SIGTERM before SIGKILL");
  assert.equal(await stoppedWithin(stub.linger, CHILD_BUDGET_MS), true, "the child that ignores SIGTERM outlived the runner");
  assert.equal(await stoppedWithin(stub.browser, CHILD_BUDGET_MS), true, "the test file did not get SIGTERM to close its browser");
}

for (const { signal, waitingFile, status } of signalCases) {
  test(`R55-S06 ${signal} sent only to the runner stops the ${waitingFile} phase with its children and starts nothing later`, { timeout: 45000 }, async (t) => {
    const root = suiteRoot(t, { [waitingFile]: waitsForSignal });
    const run = startRunner(root);
    const stub = await run.started;
    const sentAt = Date.now();
    run.child.kill(signal);
    const exit = await run.exited;
    assert.deepEqual(exit, { code: status, signal: null }, run.output);
    assert.ok(Date.now() - sentAt < STOP_BUDGET_MS, "the runner waited for the phase to end by itself");
    assert.equal(isRunning(stub.phase), false, "the runner exited before its phase");
    await assertStubStopped(stub, root);
    await run.closed;
    assert.match(run.output, new RegExp(`test:web stopped by ${signal}; no later phase started`));
    assert.doesNotMatch(run.output, new RegExp(`ran ${LATER_LEG}`));
    if (waitingFile === PARALLEL_FILE) assert.doesNotMatch(run.output, /test:web phase: browser legs/);
  });
}

test("R55-S06 SIGTERM to the runner's whole process group leaves nothing running", { timeout: 45000 }, async (t) => {
  const root = suiteRoot(t, { [BROWSER_LEGS[0]]: waitsForSignal });
  const run = startRunner(root);
  const stub = await run.started;
  process.kill(-run.child.pid, "SIGTERM");
  const exit = await run.exited;
  assert.notDeepEqual(exit, { code: 0, signal: null }, run.output);
  await assertStubStopped(stub, root);
  await run.closed;
  assert.doesNotMatch(run.output, new RegExp(`ran ${LATER_LEG}`));
});
