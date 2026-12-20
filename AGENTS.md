# AGENTS.md

Instructions for anyone (human or AI agent) working on **updater-tui**.

It provides one interactive flow that upgrades npm globals, winget packages,
Windows Update, Microsoft Store apps, and custom scripts, with the terminal UI
built on **OpenTUI**.

---

## The goal

An **OpenTUI** app (the library `opencode` uses): a full-screen, pane-based
terminal UI.

- **Left pane:** selections — two stages:
  1. pick sources
  2. pick packages
- **Right pane:** live output / status (scan progress, per-item results, custom
  script output).
- **Bottom:** summary and an exit prompt.

OpenTUI was chosen **deliberately**, for panes, focus, scrolling and custom keys.
Do not "simplify" it back to prompts — the richer UI is the point.

---

## The reliable core (keep it working)

These are **UI-agnostic** adapters that the app is built on. Treat them as the
reliable core; the bug fixes in them were hard-won.

| File | Purpose |
| --- | --- |
| `src/types.ts` | `Source`, `UpgradeItem`, `UpgradeOptions`, `UpgradeResult`, `RunMode` |
| `src/sources/npm.ts` | global npm packages (`npm outdated -g --json`) |
| `src/sources/winget.ts` | Windows Package Manager (parses the fixed-width table) |
| `src/sources/windows-update.ts` | Windows Update Agent COM API, one elevated batch |
| `src/sources/store.ts` | Microsoft Store apps (via the StoreCLI) |
| `src/sources/custom.ts` | user-defined executables from config |
| `src/sources/index.ts` | registry (`createSources(config)`) |
| `src/config.ts` | `ignore` / `pin` / `scripts`, user + project files |
| `src/proc.ts` | `Bun.spawn` helper (`run`, `which`) |
| `src/console-mode.ts` | **critical Windows fix** — see below |

The `Source` interface is the contract: the UI must consume `UpgradeItem[]` and
call `source.list()` / `upgrade()` / `upgradeBatch()`. **Do not put UI code in
the sources.**

---

## The rules that still apply

### 1. Stop and ask first

If a request needs significant custom work — hand-rolled rendering, fighting the
library's design, vendored internals — **do not start building it. Stop and ask
the user first**, explain the effort/fragility trade-off, and offer a simpler
option or "skip it".

The user's consistent preference: **keep it simple and idiomatic; accept a small
functional loss over a large pile of custom code.**

A hard-won example: an in-picker "press `p` to pin" feature needed a fully custom
render and was removed. OpenTUI gives us panes and custom keys *natively* — so
use its APIs, don't reimplement them.

### 2. Windows console input mode is shared and fragile  ← **do not lose this**

`src/console-mode.ts` exists because an interactive child (and any prompt UI) can
leave the Windows console in the wrong input mode, after which later prompts — and
custom scripts' own `pause`/`input()` — can't read keys.

- It happens after **elevated (UAC)** children especially, e.g. the Windows
  Update batch.
- Bun's `process.stdin.setRawMode(false)` does **not** restore the real mode
  (it lands on `0x7`, losing flags).
- `console-mode.ts` snapshots the real `GetConsoleMode` values via `bun:ffi`
  (input **and** output) and restores them **exactly** with `SetConsoleMode`.
- `proc.run()` wraps **every** spawn in `withConsoleModeRestored` — captured ones
  too, not just `inherit: true`. A captured package manager can still hand our
  console to an installer.
- Captured children are spawned through **`node:child_process` with
  `windowsHide`**, which gives them their own *invisible* console
  (`CREATE_NO_WINDOW`) — so an installer's progress can't be drawn over the TUI.
  Both alternatives were measured and are wrong: `Bun.spawn`'s `windowsHide` only
  hides a window (the child still shares our console, which is how
  `Starting Stub installer....` ended up scribbling across the status bar — the
  spinner's 80 ms repaint ate the `S`), and `detached` gives the child a
  **visible** console window. `node:child_process` can't spawn `.cmd`/`.bat`
  shims (EINVAL), so those still go through `Bun.spawn` — see `src/proc.ts`.
- An installer that still grabs the console can leave the input mode broken, so
  the app looks frozen after a UAC prompt; the mode restore is what saves it.
  `tests/proc.test.ts` runs a grandchild's `> CON` write on a ConPTY and fails if
  the marker leaks.

**Keep this.** Whatever UI you build, route children through `proc.run()` so the
console is restored and captured children can't write to it. Verified: `0x1f7` →
`0x1f7` even when a child leaves it at raw `0x208`.

### 3. Custom scripts run in an embedded terminal overlay

The `custom` source declares `runMode: "stream"`. `App.runUpgrade` hosts each
script in `src/ui/overlay-terminal.ts`: the app raises a bordered overlay, runs
the child on a `Bun.Terminal` (ConPTY), and wires the two directions —

```
child stdout (pty data) → EmbeddedTerminalRenderable.write()
your keys (panel onData) → pty.write()
```

so output streams inside the app and the child's prompts work, without giving up
the whole screen.

- **All keys go to the child**, so interactive scripts (pacman's `[Y/n]`) work.
- **Reserved keys:** `Ctrl+Q` / `Esc` kill the child (while it is running) and
  close the overlay. `Ctrl+C` is *not* reserved — it is forwarded so the script
  receives the interrupt it expects.
- The overlay **auto-closes** when the child exits (after a brief `exited N`).
- **Elevated children cannot be captured or pty-hosted.** `Start-Process -Verb
  RunAs` opens its own console, so Windows Update runs its elevated batch through
  a captured `proc.run` (not the pty) and cannot stream. The app therefore has
  **two** presentation modes; that is expected.

The app stays tool-agnostic: it exposes a `hostProcess` capability on
`UpgradeOptions`, and the source calls it with its own argv. When `hostProcess`
is absent (headless, `--dry-run`, tests) the source runs the process itself via
`proc.run`, inheriting the terminal only when stdin is a TTY — see rule 2 for why
that matters.

### Optional stdout report: `[updater]` marker

A custom script can report what it did by printing one line (no config change,
no extra invocation). The overlay tees a bounded UTF-8 tail of the pty stream
(`TerminalOverlay.output`), `hostProcess` returns `{ code, output }`, and
`custom.ts` parses the **last** `[updater]` marker with ANSI sequences stripped
and whitespace/wrap tolerant. Captured headless runs parse `stdout` the same
way; an inherited console run has no captured stdout and reports no version.

```
[updater] updated                     # updated, versions unknown
[updater] updated 1.25.0              # updated to a version
[updater] updated 1.24.0 -> 1.25.0    # both versions (`→` works too)
[updater] current                     # nothing to do, versions unknown
[updater] current 1.25.0              # already at this version
[updater] error download failed (404) # failure with a message
```

- **Every form starts with a keyword** (`updated` / `current` / `error`); a
  bare `[updater] 1.24.0 -> 1.25.0` is not a marker.
- **Versions are optional** — a script that can't read versions can just print
  `updated` / `current`.
- **No JSON** for this marker: simple print statements are the point. (JSON is
  reserved for the separate noninteractive `checkArgs`/`updateArgs` idea,
  should it be built.)
- **Verdicts:** exit ≠ 0 is always failure; a final `error` marker also fails on
  exit 0; a success marker never rescues a non-zero exit; a missing/invalid
  marker leaves today's behavior (exit code only). A marker is only honoured if
  printed last-ish (the error message takes the rest of the stream, collapsed,
  capped at 300 chars), so print it at the end.
- **Display:** the result copy drops the path hint and shows `from → to` /
  `to` / version label (`script → to` when `from` is unknown), or the labels
  `updated` / `up to date` for versionless reports. The picker item is
  untouched. Failures show the marker message instead of `exit code N`.
- Logged as `custom.result` (`marker:false` / `status` / `from` / `to` /
  `version` / `message`) for "why didn't my version show?".

A script does **not** need a trailing `pause` — but it may keep one to let the
user read the output. Any such pause must be guarded so a piped or scripted run
can't block (the same rule as `scripts/install.ts`):

```powershell
if ($Host.UI.RawUI -and -not [Console]::IsInputRedirected) {
  Write-Host "Press any key to continue..."
  $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
}
```

`examples/msys-update.ps1` ends this way.

### 4. Windows gotchas

- **`.py` has no file association** → `CustomScript.interpreter` exists for this.
  The PATH `python.exe` is the Microsoft Store stub; real Python is uv-managed.
- **`.cmd` shims** → resolve executables with `Bun.which()` (see `proc.ts`).
- **Elevation** → write a `.ps1` to temp, `Start-Process -Verb RunAs -Wait`, read
  results from a temp JSON file. One process = one UAC prompt (`upgradeBatch`).

### 5. Parsing tool output (already implemented — don't "fix" it)

- **winget has no JSON**; its fixed-width table is sliced at header offsets. A
  narrow console can truncate an `Id` with `…` — that row fails with winget's
  own error.
- **npm exits `1` when outdated packages exist** — that's success, not failure.
- **Windows Update** JSON via PowerShell: `ConvertTo-Json` returns an object for
  one item, an array for many — handle both. UTF-8 output + strip BOM.

#### Why Windows Update uses the WUA COM API, not `UsoClient.exe`

`UsoClient.exe` is **not a supported interface** and cannot replace the WUA
scripts. Verified on current Windows 11 Pro versions: it emits **no output at
all**, so it cannot list pending updates, and the install verbs are rejected —
`StartScan` returns `0` (while doing nothing observable) but `StartDownload`,
`StartInstall`, `RefreshSettings` and `ResumeUpdate` all return **87**
(`ERROR_INVALID_PARAMETER`). `0`-on-failure is the same "reports success
regardless" trap this project has already been bitten by.

It is an undocumented internal tool for the Update Orchestrator service
(`UsoSvc`); `wuauclt` is documented by Microsoft as deprecated, and on current
Windows 11 Pro versions `/DetectNow` also just exits `0` without output. **Don't
re-investigate either** — `Microsoft.Update.Session` (the WUA COM API) is the API
to use, and it is what `src/sources/windows-update.ts` already does. It also
gives what `UsoClient` cannot: a list with titles/KBs/sizes, per-update results,
and one elevated batch (one UAC prompt).

Its list script also prints a `{"__list":"windows-update","count":N}` summary
line after the update records. Without it, "the search ran and found nothing"
and "the search printed nothing at all" are both zero bytes and an empty list;
`wu.list` records `count` (from the search) beside `parsed` (from our parse), and
warns when they disagree. `parseListMarker` reads it, `parseWindowsUpdates`
ignores it (the line has no `UpdateID`).

#### Microsoft Store uses the StoreCLI (`store.exe`), not a script

Windows 11 ships a supported `store` command inside the Microsoft Store app (an
app-execution alias to `store.exe`). `src/sources/store.ts` uses it directly:
`store updates` lists pending apps, `store update <app> --apply` installs one.
This replaced the old `rundll32 AppxDeploymentClient.dll,ScheduleAppInstallerBackgroundUpdate`
+ `ScanForUpdatesAsUser` scheduled-task trigger and its `store-update.ps1`
example — do not bring those back.

**Do not confuse it with `microsoft/msstore-cli` (`msstore.exe`)** — that repo is
the Partner Center *publishing* CLI (`apps list`, `submission`, `publish`,
requires Azure AD credentials). It cannot list or update the apps installed on a
machine. Different tool, different job.

Two behaviours to remember (both handled in `src/sources/store.ts`):

- Output is a **coloured box table on stdout** (CRLF), with **no `--json`**.
- The **exit code is untrustworthy**: an unknown parameter prints
  `Unknown parameter(s): …` and still exits `0`. Parse the output; don't trust
  `$?`.

A third one follows from updating the **Store itself** — the once-in-a-while
case, verified on 2026-10-20:

- `store.exe` lives inside the package the update replaces, so
  `store update "Microsoft Store" --apply` downloads and installs, then stops
  at `Installing: 95%` for ~30 s and **exits `1` with no success or error
  marker**. The update *did* apply (`22608.1401.7.0` → `22609.1401.5.0`, and
  `store updates` then says `No updates found.`), so the old code reported a
  false failure with `Installing: 95%` as the error text.
- The source therefore confirms an **ambiguous** non-zero run (no `✅`/`❌`, no
  `error`/`failed` word) with a check-only `store update <id>` (no `--apply`;
  with no stdin it only prints `Failed to read input in non-interactive mode.`)
  and treats `already up to date` as success. Any other answer, including an
  unreadable one, keeps the failure. `tests/store-upgrade.test.ts` pins this.

A fourth one is the **hand-off deployment**, verified on 2026-10-27 with the
XBOX app — and it is the reason the check is not only a post-mortem:

- `store update XBOX --apply` printed `Starting: 0%` and then nothing else,
  re-printing that line every ~30 s. The AppXDeployment event log showed the
  package was **staged at +12 s and registered at +26 s** (`Microsoft.GamingApp`
  `2610.1001.20.0` → `2611.1001.8.0`); the CLI was still showing 0 % **6 minutes
  later** and would never have exited. It fetches through the Windows Update
  pipeline (`x-windowsupdate://…`), whose progress never reaches its output.
- So `applyWithChecks()` runs the same check-only probe **while the install is
  running** (first at 60 s, then every 45 s) and treats `no updates found` /
  `already up to date` as "it landed": the zombie CLI is aborted and the item is
  reported as upgraded, with `store.verdict {reason:"watch"}` in the log. The
  probe itself is killed after 60 s so a check can never become the new hang.
- `UPDATER_STORE_TIMEOUT_MS` (default 10 min) is only a **backstop** for a check
  that keeps saying "pending"; even then it probes once more before reporting a
  failure, so a deployment that landed just before the deadline still passes.

**Do not "fix" this by waiting longer or by trusting the CLI's progress.** The
CLI's output and exit code are both unreliable for these updates; the check is
the only oracle. `tests/store-upgrade.test.ts` pins the never-exiting case, the
timeout, the timeout-but-applied rescue, and that a fast exit never probes.

A fifth one, verified on 2026-10-27: **the self-update breaks the check itself.**

- `store update "Microsoft Store" --apply` exited **58** at `Downloading: 94%`
  (same shape as the documented exit-1 case, no success or error marker), and
  the item was still pending before that run.
- The check-only probe then could not **spawn**: `EUNKNOWN: unknown error,
  uv_spawn` 7 ms after the child exited, because `store.exe` is an alias inside
  the package being installed. The alias works again a few seconds later, so the
  ambiguous verdict became `pending: null` (an unreadable answer) → a **false
  failure**, with
  `Downloading: 5% Downloading: 94%` shown as its error text. Proof it had
  landed: the next run listed no Microsoft Store update, and
  `Get-AppxPackage` reported `22609.1401.7.0`.
- So `runProbe()` retries a **spawn failure** only (`isSpawnFailure`:
  `uv_spawn`/`EUNKNOWN`/`ENOENT`/`EACCES`/`EBUSY`), 4 attempts 2 s apart
  (`UPDATER_STORE_PROBE_RETRY_MS`) inside the 60 s probe timeout, logging
  `store.probe.retry`. A check that *runs* and answers nothing readable is still
  an answer — it is not retried, and the tri-state `pending` stays
  `true`/`false`/`null`.

A sixth one, verified on 2026-10-28: **a store-managed component is not an app
and cannot be updated per-app at all.** `Store Experience Host`
(`Microsoft.StorePurchaseApp`) is a component of the Store bundle, not a
catalogue product — absent from `store search` / `store show`, not an `addons`
item — so every form of `store update <key> --apply` fails:
`"Store Experience Host"` and the PFN both **resolve the product and then fail
the update check** (`net_http_message_not_success_statuscode_reason, 404, Not
Found`, exit **0**), the package name gives `No product found`, and the Store's
own valid product id gives `Could not find installed product metadata`. "Use the
real name/id" is a dead end by construction: the tables expose no id column at
all (Name/Publisher/Version/Date, no `--json`).

`NOT_A_PRODUCT` therefore matches **the check failing**, not one error text, and
the reason it fails is not always the same: 404 for the components above, or an
unrelated error for an ordinary installed app — `The parameter is incorrect.
(0x80070057)` was observed (2026-11-06) on a normal catalogue app, where the
fallback found the item already gone and its version had advanced. So this is
not a store-managed-component detector — **any** app whose update check fails
lands here. That is safe because the fallback trusts no error text: it re-lists
and reports what the list says, which is also why a broken check on a normal app
turns into a real success instead of a false failure. Keep the user-facing
wording generic ("its update check fails"); hard-coding 404 made a true success
look like a diagnostics mismatch.

So `NOT_A_PRODUCT` output switches to the only path that serves these items:
`store updates --filter "<name>" --apply`. Its verdict is a **re-listing**
(`store updates --filter`, parsed with the real table parser so a wrapped name
still counts) showing the item gone — polled every 10 s for up to 3 min
(`UPDATER_STORE_MANAGED_POLL_MS` / `UPDATER_STORE_MANAGED_TIMEOUT_MS`) — because
that path is fire-and-forget too: `🔄 Started installation of N Store
update(s)…`, exit 0 in ~5 s, package registered ~30 s later, no marker ever.
The log records `store.managed.start` → `store.verdict {reason:"store-managed"}`;
`tests/store-upgrade.test.ts` pins the fallback, the poll, the bounded failure,
and that an unrelated `❌ Error` does not trigger it.

The `updates` table columns are **Name / Publisher / Version / Date** (verified
against a real pending update) — the same renderer as `installed`, and with **no
target-version column**, so `latest` is `"update"` and the picker shows
`1.24.11321.0 → update`. The parser is header-driven (like the winget table
parser) and is exercised against **real captured output** in
`tests/store.test.ts` (both `updates` and `installed`, the latter for wrapped
cells).

The target version does exist **after** the fact, which is why the result is
refined: once an upgrade has succeeded, the source runs `store installed
--filter "<name>"` (the same renderer, version column present) and fills
`latest` on the **result's** item — a copy, so the scanned item and the picker
are untouched — and the right-hand pane and the headless `✔` line then read
`1.24.11321.0 → 1.25.2733.0`. It never guesses: a failed spawn, no matching row,
an **ambiguous** match (several apps and none with the exact name — `--filter`
matches the publisher too) or a version still equal to `current` (registration
can lag the verdict) all leave `→ update`. It runs only on success, costs one
spawn (~1.3 s) per upgraded store app, and logs `store.installed` /
`store.version`.

`store updates` is **interactive**: even without `--apply` it asks "Would you
like to install the N Store update(s) now? [y/n]". With no stdin it prints
`Failed to read input in non-interactive mode.` and installs nothing, so listing
through `proc.run` is safe. **Never list with `--apply`** — that is the install.
Results are read from the output (`✅ Installed` / `❌ Cancelled` / `❌ Error`),
not from the exit code.

**Accepted gap — exit 0 with no marker is not re-checked.** `ambiguous` needs
`code !== 0`, so a per-app run that exits 0 having printed neither `✅` nor
`❌` is reported as a success on the exit code alone. That is deliberate:

- Output with no marker is the normal shape for an actual install (the Xbox
  hand-off prints only progress); a no-op prints `already up to date`, which
  `looksSucceeded` counts. A run that exits before the first in-flight check
  (60 s default, `UPDATER_STORE_PROBE_MS`) always arrives here.
- The only observed case went the right way: `store update "HashPhotos
  Transfer" --apply` exited 0 with no marker after 19.4 s and the app was
  installed (`store updates` → `No updates found.`). That is the sample which
  actually reached this branch; the Xbox item never does, because the in-flight
  check ends it (`reason:"watch"`) before it exits.
- A probe that answers "still pending" would have to override `code === 0`,
  turning a real success into a failure — the exact false-failure class the
  rest of this section exists to prevent.

So a silent non-install behind exit 0 is *tolerated*: it self-reports on the
next run by reappearing in `store updates`. Do not "fix" it by probing after
every exit-0 run — that is why `store.verdict` logs `pending` **absent** here
(no probe ran), while `null` means probed-but-unreadable and `false` means
done. If it is ever observed, prove it first — `store.verdict` logs a `tail`
only for a failed *exit* verdict (the store-managed branch logs `tail` always,
`timeout`/`watch` none), so add one (or check `store updates` afterwards)
before changing the verdict logic.

### 6. Never let a non-interactive path hang

Any prompt or wait must check `process.stdin.isTTY` / `process.stdout.isTTY`
first and no-op when there is no terminal (so `--json`-style and piped use can't
block). The old `scripts/install.ts` hung once by prompting on a dead stdin.

---

## The diagnostic log (keep it, and keep it cheap)

`src/log.ts` writes one **JSONL file per run** to `%TEMP%\updater-tui\`
(`updater-<yyyyMMdd-HHmmss>-<pid>.log`), keeping the newest 10 files / 2 MB.
It is **on by default** at `info`. This exists because of a real report: "a Store
update did not come back to the app" — and nothing on screen or in the file said
whether the child hung, the source never decided, or the UI dropped the result.

**Design rule: every awaitable gap gets an entry/exit pair**, so each hypothesis
is falsifiable from the file alone.

| Lines | Answers |
| --- | --- |
| `proc.spawn` → `proc.heartbeat…` → `proc.exit` | did the child come back, and how long into what output did it stop? |
| `proc.exit` → `store.verdict` / `wu.list {count,parsed}` / `wu.results` / `scan.done` | did the source reach a decision? |
| `store.verdict` → `engine.result` → `ui.result` | did the result reach the pane? (`ui.result.skipped` = the tree was gone) |
| `store.installed` → `store.version` | did the post-upgrade version lookup read anything, and did it reach the result? |
| `store.probe` (`watch`) → `store.verdict {reason:"watch"}` | did the in-flight check end a CLI that never exits? |
| `engine.group` → `engine.group.end` | `returned` vs `emitted` — a result produced but never surfaced |
| `overlay.open` → `proc.spawn(pty)` → `overlay.close` → `ui.hostProcess.resolve` | did the overlay promise settle? |
| `console.mode {before, disturbed, restored}` | did a child break the console? (rule 2) |
| `discover.source`, `config.load`, `store.list` (with parser stats), `winget.list` | why wasn't X offered/hidden? "no table" vs "table, 0 rows" |

The parts that actually earned their place:

- **Heartbeats** (5 s, `info`) record `elapsedMs`, `bytesOut`/`bytesErr` and a
  160-char `tail` while a child is alive — so a hang reads as "stuck at
  `Installing: 95%`", not "frozen".
- **`proc.tail`** keeps 400 chars on success and 4 KB on failure — this is what
turned "exited 1 with no marker" into a diagnosable Store self-update.
- **`proc.stall`** (180 s, `warn`) repeats and **never kills the child**: a Store
  self-update sits at 95 % for ~30 s and Windows Update runs for minutes, so an
  auto-kill would be a new bug.

Rules for using it:

- **Never throw, never write to stdout/stderr** — the TUI owns the screen and
  `--json` must stay parseable. Callers print `logPath()` themselves (the output
  pane on a failed summary; stderr for failed headless runs).
- **One line per event.** JSON escapes `\r`/`\n`, so CRLF progress output can't
  split an entry; `appendFileSync` means a frozen process still leaves its tail.
- **Bounded**: fields clip at 8 KB (keep tails, not heads), lines cap at 32 KB,
  arrays cap at 20. Never dump a whole `npm outdated` payload.
- **Sources only call `log()` / use `beginProcLog`.** No source grows its own
  logging, and any new spawn path must still go through `proc.run` (or
  `beginProcLog` for the pty overlay) so it is covered.
- Default level for `bun test` is `off` (`NODE_ENV=test`), so tests can neither
  write to nor prune real logs. Tests opt in with `UPDATER_LOG_DIR` +
  `setLogLevel(...)`.

Flags/env: `--log <path>`, `--log-level off|debug|info|warn|error`, `--no-log`;
`UPDATER_LOG_DIR`, `UPDATER_LOG_LEVEL`, `UPDATER_LOG_HEARTBEAT_MS`,
`UPDATER_LOG_STALL_MS`.

> **Never `rmSync` a path a test did not create.** `rmSync("")` resolves to the
> current working directory and deletes it recursively — a cleanup helper that
> took a not-yet-assigned temp path wiped this whole repository once (recovered
> from the GitHub remote). Cleanup must check `dirname(path) === tmpdir()` and a
> known basename prefix first, as `cleanup()` in `tests/log.test.ts` does.

---

## Config

- User: `%USERPROFILE%\.config\updater\config.json` (auto-created; `~/.config` elsewhere).
- Project override: `./updater.config.json`, **per key** (not deep-merged).
- Keys: `ignore`, `pin`, `scripts`. Rules are `source:pattern` or bare
  `pattern`, case-insensitive, matched against the display name, the id both
  with and without its `source:` prefix, and the source id. The unprefixed id
  matters because it is not always the display name — winget's `Name` column
  (`ManiaPlanet`) differs from its `Id` (`Nadeo.ManiaPlanet`), and the rule uses
  the id (`winget:Nadeo.ManiaPlanet`).

---

## Developing

```sh
bun install
bun run start
bun test
bun run typecheck
```

Keep these standards:

- **Strict TS** (`noUncheckedIndexedAccess` on), explicit types at boundaries.
- **Sources stay self-contained adapters**; the app knows nothing tool-specific.
- **Tests mock `src/proc.ts`** — never hit the network or real package managers
  (except custom-source tests, which use local temp `.cmd` files).
- **Keep `README.md` in sync with user-visible changes** — new flags, keys,
  config fields, script conventions, source behaviour, tooling/requirements and
  build details belong in the README in the same commit as the change. AGENTS.md
  holds implementation details and measurements; the README is what users read,
  so don't leave a change documented only here.
- Run `bun test`, `bun run typecheck` and `bun run lint` before committing.

### Building and installing

To ship a fresh binary:

```sh
bun run build:exe && bun run install:exe
```

`build:exe` uses `bun compile --trim` (Bun 1.5's ahead-of-time compiler plus API
trimming), not plain `bun build --compile`: on this repo that is ~104 MiB
instead of ~171 MiB and `--version` starts in ~14 ms instead of ~40 ms. `bun
compile` is experimental and emits warnings for `@opentui/core`'s dynamic
requires/eval, but both exe harnesses pass; re-run them after any Bun/OpenTUI
bump.

`install:exe` copies `dist/updater-tui.exe` (~104 MiB) to
`%USERPROFILE%\.local\bin\updater-tui.exe` (already on PATH), asking for
confirmation; `--yes` skips the prompt. It stages to a `.new` file and renames,
so re-installing over a running `updater-tui.exe` is safe.

### Versioning

The updater's version lives in **one** place: `package.json` `version`. It is the
`--version` output *and* the exe's Windows file version — `scripts/build-exe.ts`
reads it into `--windows-version`, so the two can't drift. Bump it before
shipping. `install:exe` reads the embedded `FileVersion` from both the staged and
installed exe; if they match, it prints a `⚠ Version unchanged` warning and the
confirmation prompt defaults to **no**, so the mistake is hard to make silently.

**One commit per change: the fix and the version bump together.** Do not split a
change into a `fix:`/`feat:` commit plus a separate `chore(release)` commit — the
bump belongs in the same commit as the work it ships. A docs-only change needs no
bump.

Two gotchas learned the hard way:

- **If the copy is interrupted** (e.g. an agent harness kills the process
  mid-copy), a stale `updater-tui.exe` is left in place and the install reports
  nothing. Verify by timestamp/size against the fresh `dist/updater-tui.exe`. A
  direct `Copy-Item` to a `.new` file followed by `Move-Item` is the equivalent
  recovery.
- **Always rebuild before installing** to test a fix — the installed exe is a
  snapshot, not a link to the source. `bun run start` reads the source directly,
  so it picks up changes without a rebuild.

This repo's exe is larger (OpenTUI) and, like the old one, **unsigned** —
SmartScreen may warn on first run.

> Both apps live in `~/.local/bin` and **share one config**
> (`~/.config/updater/config.json`), so a `scripts` entry added for one appears
> in the other with no code changes.

---

## Testing interactive UI

You cannot drive a TUI by piping stdin — it needs a real terminal. Two layers:

- **Unit / frame tests:** `@opentui/core/testing` gives an in-memory renderer
  (`createTestRenderer`, `captureCharFrame`, `mockInput`, `waitForFrame`). This
  is deterministic and is what `tests/checklist.test.ts` and `tests/app.test.ts`
  use. Prefer this — no PTY, no diffing, no flake.
- **End-to-end:** `scripts/pty-check.ts` spawns the real app on **Bun's built-in
  PTY** (`Bun.spawn(cmd, { terminal: { … } })`, ConPTY on Windows) and watches
  the raw stream for markers. `scripts/pty-exe-check.ts` does the same for the
  built `dist/updater-tui.exe`, and `scripts/overlay-exe-check.ts` drives the
  embedded-terminal overlay **in the exe** — the one feature that mixes a custom
  renderable with the native renderer, so it is the first thing to break on an
  OpenTUI upgrade. These are manual harnesses (tens of seconds), not part of
  `bun test`.

**Wait for app frames in real time, not with `waitForFrame`.** Since OpenTUI 0.8
the test renderer stops pumping as soon as its scheduler is idle
(`!isRunning && !isRendering && !hasScheduledRender`), which for a test renderer
is *always*: `waitForFrame` bails after a few milliseconds. The app's progress
comes from async children (a spawned package manager) and from the renderer's
animation clock, so a frame-wait cannot see it. `tests/helpers.ts` exports
`frameText(setup, predicate)`, which renders, looks, sleeps and repeats until a
deadline — use it for anything that touches `App`. Tests of a single component
(`checklist`, `theme`, `output`) still work with `waitForFrame`, because the
first frame already shows the state.

A PTY's output is **diffed** — a static screen emits almost nothing, so don't
assert on "the screen contains X" there; assert on a marker that implies a
*change* (a scan line, a result). For frame assertions use the test renderer.

`@xterm/headless` is not needed (and must not be added to app deps).

---

## Animate on the renderer's clock, not a timer

`renderer.onAnimationTick(fps, cb)` (OpenTUI 0.8) is what the status bar and the
scan spinner use; it returns an unsubscribe function. A `setInterval` of our own
would draw its own frame, so two spinners animated two frames per tick, and a
renderer-owned timer keeps the loop live while something is animating and idle
when nothing is. `ACTIVITY_MS` / `SPINNER_INTERVAL_MS` are converted with
`1000 / ms` (80 ms → 12.5 fps).

Do not replace these with `renderer.requestLive()`: that runs the loop at
`targetFps` whenever it is set, which is the opposite of what 0.8's partial
repaint is for.

---

## Why the UI is imperative (no Solid/React)

OpenTUI has `@opentui/solid` and `@opentui/react` bindings, and they work from
source — **but not in `bun build --compile` executables.** Verified with minimal
probes: a compiled Solid app mounts once and then never re-renders. A timer
driven `createSignal` never updates, `useKeyboard` never fires, and
`renderer.destroy()` never resolves. The equivalent **core** app compiles and
works fine.

Since a standalone `.exe` is a requirement, the UI uses **`@opentui/core`'s
imperative API** (`BoxRenderable`, `TextRenderable`, `ScrollBoxRenderable`, and
`renderer.keyInput`). Do not reintroduce a reactive binding without first
re-verifying it survives `bun run build:exe` — see `scripts/pty-exe-check.ts`.

Two more consequences of the exe:

- **No `bunfig.toml`.** A compiled exe re-reads `bunfig.toml` from the current
  directory and fails with `preload not found "…"` when run elsewhere. There is
  no `bunfig.toml` in this repo for that reason. The preload/transform is not
  needed because the UI has no JSX.
- **Test the exe from another directory** (`scripts/pty-exe-check.ts` runs with
  `cwd` set to a temp dir) — that is the case that catches the above.

---

## Layout: size panes with flex weights, not `%`

The two panes in `src/ui/app.ts` use `flexGrow: 1` + `flexBasis: 0`, **not**
`width: "50%"`. A percentage on a pane nested inside the app's root box resolved
against the wrong basis: the pane stayed a fixed width while the terminal grew,
so changing `45%` → `50%` → `60%` looked identical on screen. Measured with the
real `App` tree at a 180-column terminal, `width: "50%"` produced a 60-column
pane; flex weights produce 90.

`tests/app.test.ts` has a regression test that asserts the panes fill the
terminal and each stays near half at 120/180/200 columns. When a pane looks the
wrong size, **measure the real tree** (`setup.renderer.root.getChildren()…`) —
eyeballing a screenshot of a nested flex layout is how this was mis-diagnosed
twice.

---

## Colours come from the terminal palette, not from us

`src/ui/theme.ts` maps every semantic colour onto an **ANSI palette slot**
(`RGBA.fromIndex(0..15)`), so the terminal resolves it against the user's scheme
and re-theming the terminal recolours the app live. Do not put hex back.

- **Slots 16–255 are not theme colours** — they are the fixed xterm RGB cube and
  greys.
- **`RGBA.defaultForeground()` does not work here.** The docs say it emits
  `SGR 39`; measured against `renderer.currentRenderBuffer` it resolves to the
  native's built-in white snapshot (`ESC[38;2;255;255;255m`), which would be
  invisible on a light scheme. Body text is slot 7 instead.
  `RGBA.defaultBackground()` *is* fine on a background channel (it emits
  `SGR 49`) and is used for the scroll track.
- **`createTextAttributes({ reverse: true })` is a trap.** With no background
  set, OpenTUI packs *both* fg and bg as the text's own colour (measured:
  `fg=indexed/12 bg=indexed/12 attrs=0x20`), so a "reverse video" highlight
  renders as solid accent with invisible text. The active row uses an explicit
  box `backgroundColor` instead.

The caveat of slots 0–15: a scheme defines "white" (7/15) as near-white, so on a
*light* terminal scheme body text can wash out. That is a limitation of the
16-colour palette, not a bug — the fix would be `renderer.themeMode` or
`getPalette()`, both of which are deliberately not used.

`tests/theme.test.ts` guards all of this: it renders the real `Checklist` in the
in-memory renderer and asserts every non-blank glyph carries a palette intent.

---

## Copy on select uses OSC 52

Selecting text with the mouse copies it, and `src/ui/toast.ts` raises a small
badge in the top-right corner for a second (`TOAST_MS`). Nothing else is
involved: OpenTUI's `selection` event gives the text (`Selection.getSelectedText()`)
and `renderer.copyToClipboardOSC52()` writes it.

- **OSC 52, not the native host clipboard.** It needs no child process and no
  window, works over SSH, and Windows Terminal has honoured it by default since
  v1.2. The write is fired off with no acknowledgement (some terminals refuse it
  silently), which is why the badge reports what the call returned rather than
  claiming success: `✔ Copied` when the sequence was queued, `⚠ Copy failed`
  when the terminal said it cannot.
- **The badge is absolute, not flex** (`position: "absolute"`, `top`/`right`), so
  showing it cannot resize a pane. It is the app root's last child so it paints
  over the panes; `tests/copy-selection.test.ts` asserts both.
- **The selection's colours are the theme's, set once on the renderer.**
  `App` calls `renderer.setSelectionColors(colors.selectionBg, colors.selectionFg)`
  (OpenTUI 0.9.8's renderer-level default) instead of setting `selectionBg`/
  `selectionFg` on every text renderable. Unset, a selection inverts the cells,
  so its result belongs to the terminal's scheme rather than to us. The test reads
  the painted cells and asserts slots 12 (bar) and 15 (text).
- `onSelection` skips a zero-width selection, so a plain click copies nothing.
- The badge's hide timer is cleared in `Toast.dispose()` from `quit`/`destroy`;
  a timer firing after `renderer.destroy()` would write to a dead tree.
- `ui.clipboard { chars, copied }` goes in the diagnostic log, so "it said
  Copied but nothing arrived" is at least attributable to the terminal.

---

## Accepted: embedded terminal overlay for custom scripts

Custom scripts are hosted in an overlay on a pty and rendered live via OpenTUI's
`EmbeddedTerminalRenderable`, instead of suspend/resume taking over the whole
terminal. See rule 3 for how it works.

It was **built once before and reverted**, and the note that used to live here is
worth keeping because the cause is now understood:

- `EmbeddedTerminalRenderable` works on Windows x64 — **including inside a
  compiled exe** — fed by `Bun.spawn(..., { terminal })` / a `Bun.Terminal`.
  Output renders, typed keys reach the child, prompts work.
- **Elevated commands cannot be captured.** `Start-Process -Verb RunAs` opens its
  own console, so a pty sees nothing. Windows Update runs its batch captured (no
  pty) instead.

**Why it failed the first time — and the fix.** The streamed child exited
immediately instead of waiting at its prompt. Cause: when a single keypress both
*starts* an embedded terminal and *focuses* it, the renderer delivers that same
key to the just-created renderable — so the upgrade `Enter` leaked into the child
as `\r` and answered its first prompt. The fix is to create **and** focus the
panel on the **next tick**, after the triggering key has been dispatched.
`tests/enter-race.test.ts` locks both halves down: it asserts a synchronous
create+focus *does* leak (so the mechanism can't silently change) and that the
deferred pattern does not.

When debugging this class of problem, build the in-process harness first (live
test renderer + panel + simulated key, iterated with `bun test`); PTY runs are
~30 s each and were the main time sink. `scripts/tui-terminal-prototype.ts` and
`scripts/embedded-terminal-probe.ts` are the standalone probes;
`scripts/overlay-check.ts` drives the real app under a PTY.

---

## Environment

- Windows 11 Pro (current versions), Windows Terminal (PowerShell 7).
- Bun 1.5.0, Node 24.x. (Bun moves fast; check `bun --version` against
  `winget upgrade --id Oven-sh.Bun` — the winget manifest lags a new release by
  a day or two, so don't force it with `bun upgrade`, which desyncs the winget
  record.)
- `@opentui/core` 0.9.19, pinned exactly. Moving it is its own change, not a
  drive-by: 0.8 rewrote `ScrollBox` as native state (its `content`/`viewport` are
  facades, not renderables), changed hit testing, and made partial repaints the
  point; 0.9 removed the declarative vnode layer (`h()`, `vstyles`, the `Box()`/
  `Text()` factories — we never used it), always uses the native stdin parser,
  rewrote Markdown on a native engine (also unused), and changed equal-`zIndex`
  siblings to paint in child order instead of insertion order. Re-verify with
  `bun test`, `scripts/pty-check.ts`, `scripts/overlay-check.ts`, then
  `bun run build:exe` + `scripts/pty-exe-check.ts` +
  `scripts/overlay-exe-check.ts`.

  Not every move is a 0.8-scale event, though — read the release notes before
  budgeting for one. 0.9.10 → 0.9.17 (six releases) touched nothing we use:
  the SSH server (unused), Sixel/Kitty image drawing (unused), Wayland
  clipboard writes (unused — we copy via OSC 52), zlib 1.4 inside the
  statically-linked FFmpeg (no video/audio here), and a new slot-tree API
  (additive). The rest was C-ABI internal reworks. `bun test` and `typecheck`
  were clean untouched, and all five harnesses passed, with no source change.

  0.9.17 → 0.9.19 (two releases) also needed no source change, with the same
  verification. Worth knowing: inside a `ScrollBox`, `height: "100%"` now
  resolves against the content, not the viewport (0.9.18) — we have no
  percent heights inside one. Focus reports are always enabled (0.9.18);
  `EmbeddedTerminalRenderable.setDefaultColors()` and per-side border
  style/color are additive (0.9.19); OSC 52 clipboard writes now end with BEL
  (0.9.19).
- Package managers present: `npm`, `winget`, `bun`, `uv`. **No** scoop/choco/
  pipx/cargo/go/gem.
- `~/.local/bin` is on PATH (uv Python shims, the old `updater.exe`, and now
  `updater-tui.exe`).

---

## Status

Done:

- [x] Researched OpenTUI, verified it renders on current Windows 11 Pro versions.
- [x] Layout: left = two-stage selection, right = output, bottom = summary/hints.
- [x] Ported the flow; `Source`/config/`console-mode.ts` wired in.
- [x] Script output inside the full-screen app — **embedded terminal overlay**,
  see rule 3 and the "Accepted" note below.
- [x] Config in `%USERPROFILE%\.config\updater\config.json` (shared by every
  updater install on the machine, so it is configured once).
- [x] `build:exe` + `install:exe` revived (see the imperative-UI note above).
- [x] Microsoft Store apps as a first-class source via the StoreCLI (`store.exe`)
  — see rule 5. Parses the real Name/Publisher/Version/Date table; the one gap is
  that the CLI exposes no target version, so items read `current → update`.
- [x] A diagnostic JSONL log in the temp folder, on by default — see "The
  diagnostic log". Written because a Store update once "did not come back" and
  the app could not say why, or where.
- [x] A store result reports the version actually installed (`store installed
  --filter` after the fact), so the pane shows `1.24.11321.0 → 1.25.2733.0`
  instead of `→ update`.
- [x] Selecting text with the mouse copies it (OSC 52) and flashes a `Copied`
  badge in the top-right corner — see "Copy on select uses OSC 52".

Not done / deliberately:

- No `--source` in the TUI's own UI (it is a CLI filter only). The picker is the
  way to choose sources interactively.
- No in-GUI pin/ignore toggle (config-only).
- No `@xterm/headless`: the test renderer covers frame assertions.

