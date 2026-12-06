"use strict";

// Source fixtures for the browser-leg guard in browser-launch-guard.js
// (R55-S06 L3 and LD). They live here, outside the scanned web/*.test.js files, so
// the guard's own fixtures are not mistaken for a browser launch.

// Each source starts a real browser, directly or through a child process.
const LAUNCHERS = Object.freeze({
  "Playwright chromium.launch": `const { chromium } = require("playwright");
const browser = await chromium.launch({ headless: true });`,
  "Playwright launchPersistentContext": `const { chromium } = require("playwright");
const context = await chromium.launchPersistentContext("/tmp/profile");`,
  "Playwright launchServer": `const server = await chromium.launchServer();`,
  "Playwright firefox": `const { firefox } = require("playwright");
const browser = await firefox.launch();`,
  "Playwright webkit": `const { webkit } = require("playwright");
const browser = await webkit.launch();`,
  "Go leg, -run and ^TestBrowser as two arguments": `execFile("go", ["test", "./internal/server", "-run", "^TestBrowserR54S02UnreadablePendingQueues$", "-timeout=200s"], done);`,
  "Go leg, -run=^TestBrowser as one argument": `execFile("go", ["test", "./internal/server", "-run=^TestBrowserR54S02UnreadablePendingQueues$", "-timeout=200s"], done);`,
  "Go leg, -run TestBrowser without the caret": `execFile("go", ["test", "./internal/server", "-run", "TestBrowserR54S02UnreadablePendingQueues", "-timeout=200s"], done);`,
  "Go leg, -run=TestBrowser without the caret": `spawn('go', ['test', './internal/server', '-run=TestBrowserR54S01MissingCSRF']);`,
  "Go leg as one shell command": `execSync("go test ./internal/server -count=1 -run TestBrowserR54S03ReSignIn");`,
  "script under scripts/ run through node": `execFile(process.execPath, ["scripts/csp-browser.test.cjs"], done);`,
  "script under scripts/ named by a path variable": `const script = path.join(__dirname, "../scripts/ux-round2-browser.test.cjs");
spawnSync(process.execPath, [script], { stdio: "inherit" });`,
  "script under scripts/ forked": `fork(path.join(__dirname, "../scripts/safe-area-browser.test.cjs"));`,
  "Playwright launch through a computed member": `const { chromium } = require("playwright");
const browser = await chromium["launch"]();`,
  "Playwright launch destructured from the browser type": `const { chromium } = require("playwright");
const { launch } = chromium;
const browser = await launch.call(chromium);`,
  "Playwright launch destructured from require": `const { launchPersistentContext } = require("playwright").webkit;`,
  "Go leg with its arguments in a variable": `const args = ["test", "./internal/server", "-run", "^TestBrowserR54S02UnreadablePendingQueues$"];
execFile("go", args, done);`,
  "Go leg with -run=TestBrowser in a variable": `const flags = ["-count=1", "-run=TestBrowserR54S03ReSignIn"];
spawn("go", ["test", "./internal/server", ...flags]);`,
  "npx playwright test as an argument list": `execFileSync("npx", ["playwright", "test"], { stdio: "inherit" });`,
  "npx playwright test as one shell command": `execSync("npx playwright test --project=chromium");`,
  "launch between two divisions": `const half = total / 2; const browser = await chromium.launch(); const rest = total / 4;`
});

// Each source names a launch form without starting a browser.
const LOOKALIKES = Object.freeze({
  "launch call in a line comment": `// Debug by hand with chromium.launch({ headless: false }).
test("x", () => {});`,
  "launch call in a trailing comment": `const options = { headless: true }; // passed to chromium.launch(options) by the runner`,
  "launch call in a block comment": `/*
 * The runner calls webkit.launch() and firefox.launch() itself.
 */
test("x", () => {});`,
  "launch call in a string": `assert.equal(describeLaunch(), "chromium.launch(");
assert.match(log, /firefox\\.launch\\(/);`,
  "Playwright stub without a launch": `const context = { chromium: {}, firefox: {} };
const executable = chromium.executablePath();`,
  "app launch wording": `test("storage first launch persists identity", () => {});
assert.deepEqual(kinds, ["launchSync", "cancelAlarm"]);`,
  "TestBrowser named in a comment of a file that runs Go": `// Run go test ./internal/server -run TestBrowserR54S02 by hand to debug.
execFile("go", ["test", "./internal/server", "-run", "^TestCorePWA044HTTPFixture$"], done);`,
  "TestBrowser named in strings of an unrelated test": `assert.match(output, /--- PASS: TestBrowserR54S01MissingCSRF/);
assert.equal(hint, "rerun with -run TestBrowserR54S01MissingCSRF");`,
  "Go test that is not a browser leg": `execFile("go", ["test", "./internal/server", "-run", "^TestS6Readiness$"], done);`,
  "browser script loaded into a vm, not run": `const runner = path.join(__dirname, "../scripts/footer-contrast-browser.test.cjs");
vm.runInContext(fs.readFileSync(runner, "utf8"), context);`,
  "browser script named in a comment of a file that runs node": `// The browser half lives in scripts/ux-round2-browser.test.cjs.
execFile(process.execPath, ["scripts/run-web-tests.cjs"], done);`,
  "non-browser script run through node": `spawnSync(process.execPath, ["scripts/run-web-tests.cjs", "--test-name-pattern=x"]);`,
  "computed launch member in a comment": `// Playwright also accepts chromium["launch"]() here.
test("x", () => {});`,
  "computed launch member in a string": `assert.equal(source, 'await chromium["launch"]()');`,
  "destructured launch in a comment": `/* const { launch } = chromium; */
const { launchSync } = alarms;`,
  "destructured launch in a template string": "assert.match(text, `const { launch } = chromium;`);",
  "Go browser arguments in a comment of a file that runs Go": `// const args = ["-run", "^TestBrowserR54S02UnreadablePendingQueues$"];
execFile("go", ["test", "./internal/server", "-run", "^TestS6Readiness$"], done);`,
  "Go browser arguments inside one string of a file that runs Go": `const hint = 'retry with ["-run", "^TestBrowserR54S02UnreadablePendingQueues$"]';
execFile("go", ["test", "./internal/server", "-run", "^TestS6Readiness$"], done);`,
  "Go browser arguments in a file that runs no Go": `assert.deepEqual(parseFlags(line), ["-run", "^TestBrowserR54S02UnreadablePendingQueues$"]);`,
  "npx playwright test in a comment": `// Debug with npx playwright test --headed.
execFileSync("npx", ["eslint", "web"]);`,
  "npx playwright test in a string": `assert.equal(hint, "npx playwright test");
const argv = ["playwright", "test"];`,
  "one-string go test of a non-browser test": `execSync("go test ./internal/server -run ^TestS6Readiness$");`,
  "Go run pattern in a variable, a browser test name in a later string": `execFile("go", ["test", "./internal/server", "-run", runPattern], done);
assert.equal(name, "^TestBrowserR54S02UnreadablePendingQueues$");`,
  "regex literal with a quote and a launch call": `assert.match(output, /it's chromium.launch\(/);
assert.match(output, /"webkit\.launch"/);`
});

module.exports = { LAUNCHERS, LOOKALIKES };
