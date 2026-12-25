# Cross-client experience contract

Status: release contract for Pomodorough clients

This document defines product semantics shared by Apple, Android, Desktop, and Web. Native controls and platform conventions may differ, but route names, state meaning, destructive actions, and accessibility labels must remain equivalent.

## Navigation

### Mobile

The primary routes are **Timer**, **Tasks**, **Pattern**, and **Arrivals**. **Account** is available from the app bar on every primary route. **Network** is a clearly labelled route inside Account, with cloud-sync status and Iroh status summarized on the Account entry control.

An implementation may use a sheet, pushed route, or Material destination according to platform convention. Network must not be a fifth primary destination on only one mobile platform.

### Desktop

The primary destinations are **Timer**, **Tasks**, **Arrivals**, and **Network**. **Account** and **Settings** are persistent app-bar/menu actions. **Pattern** is a named section of Settings and is linked from Timer; it is not presented as an unrelated timer control cluster.

Window chrome and inspector/sidebar presentation remain native to macOS, Windows, and Linux. Route names and hierarchy do not change between the Apple macOS and Qt clients.

## Timer state and controls

| Source state | Primary control | Secondary control | Presentation |
| --- | --- | --- | --- |
| Idle | Start | — | Selected phase at full configured duration |
| Running | Pause | Finish | Canonical phase and elapsed time |
| Paused | Resume | Finish | Canonical phase and elapsed time |
| Completed, alert active | Start next | Stop sound | Selected next phase at full duration; completion remains canonical |
| Completed, no alert | Start next | Dismiss | Selected next phase at full duration; completion remains canonical |
| Cancelled or superseded | Start | Dismiss | Selected phase at full duration; retained history remains canonical |
| Overdue observer projection | — | — | Expired presentation without an observer-generated Finish command |

**Clear** means removing a terminal timer from the timer surface. **Dismiss** means acknowledging a terminal state. **Stop sound** is shown only while an alert is actually sounding.

The canonical/source timer is synchronization and history truth. A full-duration next phase shown after completion is presentation state and never changes the completed timer identity or status.

## The dial and the brand

Every client draws the timer dial from one source: `dial/dial-v1.json` in pomodorough-core. The Core generator turns it into each client's dial and brand constants (for the Web, `web/dial-spec.js` and `web/dial-spec.css`); clients never edit those files and never restate a dial colour, size, tick rule, sun or moon path, or motion timing by hand. A change to the dial is a change to the spec, regenerated for every client in the same release.

The brand colours (platform, signal, ticket, mint, sky, porcelain, track, steel, muted, danger) come from the same spec. The public pages use the app's sky, dial and type, so the landing page and the app read as one product.

### Landing timer

The Web landing page runs one real 25-minute focus on the shared dial, with no account and no stored record. **Keep this timer** opens the app in local mode (`/app?local=1#keep=focus`); the app clears the handoff from the address, selects Focus if needed, and starts the timer through the same Start intent as its own button, so Core decides. The kept focus starts at the app's full Focus duration: Core does not back-date a start, so time already spent on the landing is not carried over. A signed-in app ignores the handoff.

## Quiet sync

A healthy app says nothing about sync: no badge, banner or status line on the Timer, Tasks, Pattern or Arrivals screens. Sync details live in **Settings → Sync**: the current state, the last successful sync time, and the number of changes waiting.

Only these cases reach the page, highest first, and only one shows at a time:

1. **Sign-in expired** — "Your sign-in expired. Sign in to keep syncing." Action: **Sign in**.
2. **First-sync choice** — "Choose which data to keep before this device syncs." Action: **Choose** (opens the existing choice).
3. **Change refused** — "A change was refused and will not sync." Action: **Review** (goes to the refused change).
4. **Storage failed** — the localized storage sentence. Action: **Reload**.
5. **Changes waiting** — a queued change is more than 24 hours old (strictly; exactly 24 hours stays quiet): "Some changes have waited more than a day to sync." Action: **Sync now**. Being offline alone never shows a message.

The message sits in the page flow above the screen, never floating over the dial, and has exactly one action. While a message shows, the Settings button carries a dot, and Settings opens on its Sync section. A case clears itself when its cause is gone; there is no dismiss. On the Web, an expired session redirects to sign-in at once, so case 1 does not arise there.

## Real breaks

- While a short or long break runs or is paused, the page goes to night: the
  root carries `data-dial-theme` with the break's dial theme, and the page,
  bars and cards take the dial spec's page, surface and text colours. Focus,
  an idle timer and a completed timer stay in day. Colours change over the
  dial's own transition time; reduced motion changes them at once. Forced
  colours and high contrast keep their own colours.
- During a break one suggestion shows under the dial, large:
  `break.suggestion.stand` "Stand up. Stretch.", `break.suggestion.drink`
  "Drink some water.", `break.suggestion.lookFar` "Look at something far
  away.". The pick is the sum of the timer ID's UTF-8 bytes modulo 3, in that
  order, so every device shows the same one. Lists stay reachable at secondary
  emphasis with text contrast of at least 4.5:1.
- When the canonical timer is a completed break, the timer asks
  `break.backToIt` "Back to it?" in place of the start button. The answers, in
  order: `break.continueTask` "Continue {task}" (or `break.continue`
  "Continue" without a selected task) starts focus; `break.switchTask` "Switch
  task" opens the task choice and starts focus only once another task is
  selected, so a dismissed choice starts nothing; `break.stop` "Stop for now"
  clears the timer, with no warning text.
- The question never starts anything by itself and blocks nothing else. After
  a focus, the completed state and automatic breaks are unchanged.

## Device roles

Each device chooses what it is: "This device is" Everything (`full`, the
default), A clock (`dial`) or A remote (`remote`).

- The role is stored on the device only. The web keeps it in localStorage
  under `pomodorough.deviceRole.v1`. It is never synced and never part of a
  workspace, a command or a wire payload.
- Choosing a role never creates a timer command. Alarms, sounds and
  notifications do not change with the role.
- A clock shows the full-screen dial and the task name, nothing else. A tap
  or a key shows the controls and the way back for 5 seconds. The screen
  stays awake while a timer runs.
- A remote shows large controls and the task picker without the dial.
- A clock and a remote always have a one-tap way back to Everything. On
  Desktop and web, Escape also leaves the clock.
- When a timer started by another device runs, a device showing Everything
  offers "Show as clock" as a button in the top bar, never as a dialog.
- An unknown or unreadable stored role counts as Everything. A role that
  cannot be saved still applies until reload, and the device says so.

## Pattern edits during an active timer

Duration, automatic-break, and selected-phase edits remain available and are labelled **Applies to next timer** while a timer is running or paused. They never change the active timer's phase, planned duration, elapsed value, task, or completion deadline.

If a client cannot communicate that distinction accessibly, it may freeze the controls during the active timer instead. It must not silently apply an edit to the current timer.

## Paused timer and task selection

Task selection while a focus timer is running or paused edits the **Next focus task** only. It never reassigns the active timer or its eventual history item. The active assignment remains visible and announced separately.

## Arrivals

Arrivals includes retained completed, cancelled, and superseded history. Filters must name the included states. Totals always describe the filtered collection, not only currently rendered rows.

Each row resolves task context as:

1. retained task title;
2. **Deleted task** when a historical task reference no longer resolves;
3. **Unassigned** when no task was assigned.

Pagination or truncation must be labelled honestly. A visual list of eight rows must not announce itself as the complete total.

## Account safety and deletion

Sign-out is local-first. After confirmation, the local session, account-bound database state, synchronization ownership, and queued dispatch are invalidated without requiring a network response. Server revocation is best-effort and durably retried.

When unsynchronized work exists, confirmation states the exact aggregate count and makes Cancel the safe default.

A different authenticated account never overwrites a previous local workspace before an explicit **Switch and remove local data** confirmation. Cancelling preserves the previous workspace.

Permanent deletion requires typing `DELETE`, calls `DELETE /api/v1/account`, and clears local account data only after the server confirms deletion. Every Account surface links to the stable privacy policy at <https://pomodorough.egigoka.me/privacy>. The web app links to `/privacy` on the origin that serves it, which is that address on the production server, so a self-hosted server shows its own copy.

## Completion guarantees

| Platform | Closed-process guarantee |
| --- | --- |
| iOS and macOS | OS notification request, subject to user authorization and operating-system delivery policy |
| Android | Exact alarm when permitted; otherwise an explicitly disclosed inexact fallback |
| Desktop Qt/CLI/TUI | No closed-process guarantee unless a separately installed OS scheduler/helper is active; overdue timers reconcile deterministically on launch |
| Web/PWA | No browser-terminated guarantee; notifications and repeating sound require an active PWA/browser context; overdue timers reconcile on launch |

Clients must present these limits before requesting notification or alarm permission and must not imply a guarantee the platform cannot provide.

## Iroh activation and leaving

When no room exists, the Network route presents **Create room** and **Join room**. Selecting Iroh launches that chooser directly or leaves the Iroh control disabled with an accessible explanation; it must not persist Iroh mode until room creation or join succeeds. Cancelling the chooser preserves the previous replication mode and workspace.

First-room setup is available while signed out because Iroh room authentication is independent of a centralized Pomodorough account. Create and Join remain usable, and cloud sign-in is not presented as a prerequisite. Clients test this signed-out path as well as failed and cancelled room setup.

The current Web/PWA is centralized/offline only and does not expose an Iroh route. It must not imply that the account server relays peer traffic; if a future Web transport adds Iroh, it follows the same chooser and activation rules.

Leaving a room is destructive, restores the previous workspace, retains the room log according to local retention rules, and requires confirmation. Duplicate leave submission is blocked.

## Wire compatibility

Shared operation, response, explicit selected-task-null, and DST fixtures are
versioned as [`protocol-fixtures-v1.json`](protocol-fixtures-v1.json). Every
repository pins SHA-256
`544fa8a8f33361e80421e1f8395223c6a1e1ff243f9583b6baee6d2a1f1112d0` in CI,
so the copies must remain byte-identical. OpenAPI and shipping decoders reject
missing required fields, invalid enum values, malformed nullable selections,
and invalid acknowledgement sets. Server timestamps are absolute RFC 3339
instants; clients do not derive elapsed time from local timezone transitions.

## Accessibility and localization gates

Release checks cover keyboard/focus order, screen-reader names and values, reduced motion, contrast, RTL mirroring, and large text at the platform's supported scales. Interactive targets are at least 44×44 pt on Apple platforms and 48×48 dp on Android.

User-facing text belongs in platform localization resources. The initial locales are English and pseudolocalized RTL. Canonical English terminology is:

- Focus
- Short break
- Long break
- Timer
- Tasks
- Pattern
- Arrivals
- Network
- Account
- Settings
- Start, Pause, Resume, Finish, Dismiss, Stop sound
- Unassigned, Deleted task, Applies to next timer

Pluralized queue warnings use platform plural rules rather than string concatenation.

## Phase B: Today, Flow mode, Typed start, Day plan, and Mountains

- **Today screen and navigation**: One primary screen (`Today`) divides the day around the clock: finished sessions above (oldest first, last two shown with a "Show earlier" toggle), the dial and controls plus typed-start field in the center, and Today / Later / collapsible `N done` lists below. On a 390×844 phone viewport at default text size, both the dial and the first planned task appear above the fold without scrolling. Wide viewports (60 rem+) place the dial and typed-start field on the left, the day on the right with a current-time line, and the mountains strip across the top. The legacy 3-tab bar is removed; old Timer, Tasks, and History URLs/hashes route to Today or Mountains. Settings holds durations, presets, auto-start, flow mode, device role, sounds, notifications, Sync, and Account.
- **Row actions**: Task rows show title and session marks at rest; hover, keyboard focus, or tap selection reveals Start, Do today/Later, Done, and an overflow menu for Rename, Estimate, Move up/down, and Delete. Every drag action has keyboard and button/menu equivalents.
- **Flow mode and break length**: "Keep counting after zero" is a per-device local setting (off by default, never synced). Only focus `start` commands send `openEnded: true` (never `false`/`null` or breaks). Open-ended focus never auto-finishes at zero and auto-finishes only at the 4-hour ceiling (`14,400,000 ms`). Past zero, the dial shifts to the `dusk` theme, draws a second-lap ticket ring, displays `+MM:SS` with a "Flow" label, plays one soft alert ("Planned time reached. Still counting."), and promotes Finish to the primary button. Client-built break starts query `timer.breakLength.v1`; history rows respect `startedAt` and `startEstimated`.
- **Typed start**: One field backed strictly by Core `start.parse.v1` (no client grammar, no guessing while Core loads) previews the parsed action live before Enter, reopens a done matched task before starting, uses Core's cleaned title, and queues a new focus as `plan` at `first` when a timer is already running.
- **Day plan storage and sync**: Plans are stored in IndexedDB alongside a pending queue, mutated through `task.planDay.v1`, merged through `task.plans.v1`, and synchronized via `POST /api/v1/task-plans` only when the server advertises `X-Pomodorough-Task-Plans: 1` (bounded to ≤256 edits for server-known tasks, carrying `X-Pomodorough-Account-Incarnation`, retaining cleared `day: null` records, handling rename as two edits, and adopting legacy local pins/order/estimates once).
- **Mountains**: `history.landscape.v1` renders local-calendar DST-safe spans (`day`, `week` 7d, `month`, `quarter` 13w, `year` 12m) as straight-line SVG polygons scaled directly from Core's `0..10,000` integer coordinates (`far` first in `--dial-peaks`, then `near` in `--dial-valley`, no smoothing, nothing added). Peaks are selectable by tap and Left/Right arrow keys, span peaks drill down, an accessible plain list below repeats the same facts, Today renders the same day landscape in a thin strip, and no streaks, goals, empty-day marks, or red alerts appear.
