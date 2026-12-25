"use strict";

// The bundled Core must give the answers that Core pins for every client in
// fixtures/today-v1.json (copied byte for byte to web/test/today-v1.json).
// Each case runs through the same SharedCore bridge the app uses.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { SharedCore } = require("./shared-core.js");

const FIXTURE = path.join(__dirname, "test/today-v1.json");
const FIXTURE_SHA256 = "d15f9f2093171125f3f11e85b272a2e94e4eb899fdb8a0b6b995728f40b0fe47";
const OPERATIONS = [
  "timer.reduce.v1", "timer.breakLength.v1", "start.parse.v1",
  "task.plans.v1", "task.planDay.v1", "history.landscape.v1"
];

const bytes = fs.readFileSync(FIXTURE);
const fixture = JSON.parse(bytes.toString("utf8"));
let core;

test.before(async () => {
  core = await SharedCore.fromBytes(fs.readFileSync(path.join(__dirname, "pomodorough_core.wasm")));
});

test("the Today fixture is the copy Core pins", () => {
  assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"), FIXTURE_SHA256);
  assert.equal(fixture.schemaVersion, 1);
  assert.equal(fixture.cases.length, 30);
  assert.deepEqual([...new Set(fixture.cases.map((item) => item.operation))].sort(), [...OPERATIONS].sort());
});

for (const item of fixture.cases) {
  test(`${item.operation}: ${item.name}`, () => {
    if ("error" in item) {
      assert.throws(() => core.call(item.operation, item.input), { message: item.error });
      return;
    }
    assert.deepEqual(core.call(item.operation, item.input), item.output);
  });
}

test("open-ended focus is written only as true on a focus start", () => {
  const cases = fixture.cases.filter((item) => item.operation === "timer.reduce.v1" && !("error" in item));
  assert.ok(cases.length >= 2);
  for (const item of cases) {
    const start = item.input.commands.find((command) => command.type === "start");
    assert.equal(start.openEnded, true);
    assert.equal(start.phase, "focus");
    for (const command of item.input.commands.filter((entry) => entry.type !== "start")) {
      assert.equal("openEnded" in command, false);
    }
  }
});

test("an open-ended focus past its plan stays running with elapsed above the plan", () => {
  const item = fixture.cases.find((entry) => entry.name === "open focus counts past its plan");
  const output = core.call(item.operation, item.input);
  assert.equal(output.canonicalTimer.status, "running");
  assert.equal(output.canonicalTimer.openEnded, true);
  const finished = fixture.cases.find((entry) => entry.name === "open focus ends when the user finishes it");
  const history = core.call(finished.operation, finished.input).history;
  assert.ok(history.some((row) => row.openEnded === true && row.elapsedMs > row.plannedDurationMs));
});
