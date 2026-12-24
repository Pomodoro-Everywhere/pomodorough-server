# Shared-core server integration

The server runs the same Rust WebAssembly reducer as the clients and browser. Go still owns authentication, request limits, SQLite transactions, revisions, idempotency, bootstrap request hashing, and HTTP responses.

## Authoritative behavior

`internal/store/reduceAccount` calls the shared core for:

- timer reduction;
- task projection;
- duration projection;
- auto-start projection;
- selected-task projection.

`internal/server/parseOperations` calls `task.SharedIdentities` for task title normalization and deterministic task IDs. A request's task identities are dispatched through one isolated module instance, including the 4,096-operation bootstrap boundary.

The existing Go reducers remain test-only compatibility oracles. Production treats Rust output as authoritative and validates its schema, bounds, ordering, and references before persistence. Deliberate SharedCore policy divergence from a legacy Go reducer is accepted; malformed or referentially inconsistent output fails the surrounding transaction closed. The server never falls back to and commits native reducer output.

## Task completion sync

After a successful sync advertises `X-Pomodorough-Task-Completions: 1`, post
to `/api/v1/task-completions` with the same authentication, CSRF protection
for cookies and the returned account incarnation in
`X-Pomodorough-Account-Incarnation`. Older clients can continue using sync
without sending or overwriting completion state. Keep queued edits on devices
connected to older servers.

Send `{"changes":[]}` to read, or include up to 256 distinct active tasks
after their task operations have synced. Each edit carries a UUIDv8 `taskId`,
a boolean `done`, a fresh UUIDv4 `editId` and `updatedAtMs` in Unix milliseconds.
Reuse the exact edit on retry. Reserve timestamp zero for importing a local
completed flag. A new edit may be at most five minutes ahead of server time.

Rust operation `task.completions.v1` returns one winner per edited active task,
ordered by task ID. The latest timestamp wins, with the larger canonical
edit ID breaking ties. Reopens survive as false flags so stale offline edits
cannot undo them. The response contains all winners in `completions`.
A client must preserve any edits made while the request was in flight.
The server commits changed winners and the revision together, then publishes
the revision. Replacing account history clears the previous completion set.

## Day plan sync

The day plan uses the same exchange. After a successful sync advertises
`X-Pomodorough-Task-Plans: 1`, post `{"changes":[…]}` to `/api/v1/task-plans`
with the same authentication and account incarnation. Each edit carries
`taskId`, `day` (a calendar date or null), `rank`, `estimate` (1 to 12 or null),
`editId` and `updatedAtMs`. All six fields are required.

Rust operation `task.plans.v1` returns one winner per edited active task. A
cleared plan stays stored with a null day, so a delayed offline edit cannot
bring it back. Clients build edits with `task.planDay.v1` and never compute
ranks themselves. Core's `DAY_PLAN.md` describes both operations.

Completion flags and plans share `internal/store/task_edits.go`. Deleting a task
or replacing account history removes both.

## Open-ended focus

A focus `start` command may carry `"openEnded": true`. Such a timer passes its
planned duration and completes by itself after four hours. The server stores the
flag with the command and replays it, refuses it on every other command, and
refuses `false` and `null`. Canonical timers and history rows return the flag
and `startedAt`. Core's `OPEN_ENDED_FOCUS.md` describes the rules.

## Runtime boundary

`internal/sharedcore.Core` compiles the embedded module once. Each call or batch creates one module instance and closes it after dispatch. This keeps linear memory separate between requests while avoiding thousands of interpreter instantiations for a maximum-size task bootstrap.

The host enforces these limits:

- 256-byte operation names;
- 16 MiB JSON inputs and outputs;
- 256 MiB linear memory per instance, enforced both by the module's declared maximum and the wazero host;
- four concurrent module instances.

A canceled request stops while it waits for a slot or while WebAssembly runs. The host returns traps and malformed output as Go errors. The store does not fall back to the Go reducer because a fallback could commit different state.

The runtime uses wazero's interpreter backend. In local verification, wazero 1.12.0's amd64 compiler backend changed bytes in timestamp strings returned by the release Rust module. The interpreter returned byte-identical UTF-8 and passed the differential and race tests.

## Artifact provenance

The repository stores the artifact and its provenance in:

```text
internal/sharedcore/pomodorough_core.wasm
internal/sharedcore/CORE_COMMIT
internal/sharedcore/pomodorough_core.wasm.sha256
```

CI checks out the commit from `CORE_COMMIT`, builds the module with the pinned Rust toolchain, and validates the rebuilt module's portable contract: bounded 32-bit memory and the required ABI exports. It separately verifies the committed release artifact's SHA-256 digest and requires the embedded and browser copies to be byte-identical. A rebuild is not compared byte-for-byte across runner operating systems because Rust's host-side compilation can produce different but contract-equivalent `wasm32-unknown-unknown` code ordering. The browser loader and service-worker shell use the committed artifact digest in the URL so ordinary HTTP caches cannot retain an older module.

## Verification

Run the focused gates:

```sh
go test ./internal/sharedcore ./internal/store
go test -race ./internal/sharedcore ./internal/store
```

Run all server and browser checks:

```sh
go test ./...
npm run test:web
npm run check:web
python3 scripts/check_workflow_pins.py
```
