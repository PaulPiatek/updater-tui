# updater-tui

An interactive **full-screen terminal updater**. It upgrades **globally installed
npm packages**, **Windows Package Manager (winget)** packages, **Microsoft Store
apps**, **Windows Update** software updates, and runs your own **custom update
scripts** — all from one pane-based UI, built with
[OpenTUI](https://opentui.com) (the library `opencode` uses).

## The UI

```
╭─ Sources ─────────────╮ ╭─ Output ─────────────────────────────────╮
│› [x] Global npm packages│ │· Select sources, then Enter to scan.     │
│  [x] winget            │ │· Checking Global npm packages…           │
│  [x] Store apps        │ │✔ winget: 3 update(s)                     │
│  [x] Windows Update    │ │✔ store: 1 update(s)                      │
│  [x] Custom scripts    │ │· Choose packages, then Enter to upgrade. │
╰────────────────────────╯ ╰──────────────────────────────────────────╯
╭──────────────────────────────────────────────────────────────────────╮
│ Done: 5 upgraded, 0 failed.             ↑/↓ move · space toggle …    │
╰──────────────────────────────────────────────────────────────────────╯
```

- **Left pane** — two stages: pick **sources**, then pick **packages**
  (grouped by source, each row showing `current → latest`).
- **Right pane** — live output: scan progress, per-item results, script framing.
- **Bottom** — summary and key hints.

The two panes split the window evenly. They're sized with `flexGrow` weights
rather than a `%` width — a percentage on a nested box resolved against the wrong
basis and left the pane a fixed size while the terminal grew. See `AGENTS.md`.

| Key       | Action                                   |
| --------- | ---------------------------------------- |
| `↑` / `↓` | move (`k` / `j` also work)               |
| `space`   | toggle the highlighted row               |
| `a`       | select all / none                        |
| `enter`   | scan (stage 1) / upgrade (stage 2)       |
| `esc`     | back to sources / quit                   |
| `q`       | quit                                     |

Pinned and unavailable items are shown **locked** (greyed, `[-]`) and can't be
selected. Ignored items never appear.

**Selecting text with the mouse copies it.** Drag across text in either pane and
it is copied via OSC 52 — no child process or host clipboard, and it works over
SSH (Windows Terminal has honoured OSC 52 since v1.2). A small `✔ Copied` badge
flashes in the top-right corner; if the terminal refuses the sequence it shows
`⚠ Copy failed` instead. A plain click copies nothing. Selection colours come
from the terminal palette.

## Requirements

- [Bun](https://bun.sh) 1.5+ to run from source.
- The tools for whichever sources you use: `npm`, `winget`, PowerShell, and
  the Windows 11 Store CLI (`store`, shipped with the Microsoft Store app).
- The standalone `.exe` needs none of these to *run* — only the tools used by the
  sources themselves.

## Usage

```sh
bun run start                 # the TUI
bun run start --dry-run       # walk the flow, change nothing
bun run start --source npm    # restrict to one source (repeatable)
```

Non-interactive flags (no TTY, or when you ask for them) skip the TUI:

```sh
bun run start --json          # machine-readable list, no TUI
bun run start --yes           # upgrade everything without picking
bun run start --dry-run --yes # show the commands, run none
bun run start --help
```

`--json` and `--yes` never open the TUI, so they are safe to script. With no TTY
and neither flag, the app prints a clear message and exits `2` instead of hanging.

### Flags

| Flag            | Alias | Meaning                                                |
| --------------- | ----- | ------------------------------------------------------ |
| `--dry-run`     | `-n`  | List and select as usual, but print commands, run none |
| `--yes`         | `-y`  | Skip the pickers and upgrade everything                |
| `--json`        |       | Print the upgradable items as JSON and exit (no TUI)   |
| `--source <id>` |       | Only use this source (repeatable)                      |
| `--log <path>`  |       | Write the diagnostic log here                          |
| `--log-level`   |       | `off`, `debug`, `info` (default), `warn`, `error`      |
| `--no-log`      |       | Do not write a log                                     |
| `--help`        | `-h`  | Show help                                              |
| `--version`     | `-v`  | Show the version                                       |

### Diagnostics

Every run writes a JSONL log to `%TEMP%\updater-tui\updater-<stamp>-<pid>.log`
(the newest 10 files are kept). It records every child process with heartbeats
and an output tail, the decision each source reached, and whether the result
reached the UI — which is what makes "the Store update never came back"
answerable instead of a guess. It is on by default; `--no-log` turns it off and
`--log-level debug` adds console-mode and keystroke-count detail. A failed TUI
run prints the path in the output pane; a failed `--json`/`--yes` run prints it
to stderr.

```sh
# the last run's child processes, in order
jq -c 'select(.event|startswith("proc."))' "$TEMP"/updater-tui/"$(ls -t "$TEMP/updater-tui" | head -1)"
```

```powershell
Get-Content (Get-ChildItem $env:TEMP\updater-tui\*.log | Sort-Object LastWriteTime -Descending)[0] |
  ConvertFrom-Json | Where-Object event -like 'proc.*' | Format-Table mono,event,style,code,elapsedMs
```

### Exit codes

| Code | Meaning                                      |
| ---- | -------------------------------------------- |
| `0`  | success (or nothing to do / nothing picked)  |
| `1`  | one or more upgrades failed, or a scan error |
| `2`  | invalid usage, or no TTY without `--yes`     |
| `130`| cancelled by the user                        |

## Configuration

The config is auto-created on first run — nothing to set up:

| Path                                        | Scope                            |
| ------------------------------------------- | -------------------------------- |
| `%USERPROFILE%\.config\updater\config.json` | user-wide default (auto-created) |
| `./updater.config.json`                     | project folder, overrides user   |

The project file overrides the user file **per key** (`ignore`, `pin`, `scripts`
are replaced wholesale, not merged). Rules are `source:pattern` or bare
`pattern`, case-insensitive, matched against name, full id, and source id.

```json
{
  "ignore": ["npm:@types/*", "winget:Ubisoft.Connect"],
  "pin": ["npm:npm-check-updates", "windows-update:*"]
}
```

- **ignore** — the item disappears entirely.
- **pin** — shown but locked, never selected or upgraded.

### Custom scripts

Add executables to the `scripts` array; each becomes a `Custom scripts` row:

```json
{
  "scripts": [
    { "name": "update-all", "path": "C:\\Users\\me\\scripts\\update-all.cmd" },
    {
      "name": "drivers",
      "path": "C:\\Users\\me\\tools\\drivers\\update.ps1",
      "args": ["-Silent"],
      "cwd": "C:\\Users\\me\\tools\\drivers"
    }
  ]
}
```

| Field         | Required | Meaning                                                          |
| ------------- | -------- | ---------------------------------------------------------------- |
| `path`        | yes      | The executable (absolute, or relative to the config file).       |
| `name`        | no       | Label in the picker. Defaults to the file name.                  |
| `interpreter` | no       | Run `path` with this program, e.g. a real `python.exe` for `.py`. |
| `args`        | no       | Arguments passed verbatim (no shell).                            |
| `cwd`         | no       | Working directory. Defaults to the executable's folder.          |

**Scripts run in an embedded terminal overlay.** When a script runs, the app
opens an overlay and hosts the script on a pty, rendering its output live
inside the app. Your keystrokes go to the script, so prompts work; `Ctrl+Q` or
`Esc` closes the overlay (and stops the script). Because the terminal stays open
for the whole run, a script does **not** need a `pause` at the end — but one is
fine if you want to read the output. If you add one, guard it so a piped or
scripted run cannot block:

```powershell
if ($Host.UI.RawUI -and -not [Console]::IsInputRedirected) {
  Write-Host "Press any key to continue..."
  $null = $Host.UI.RawUI.ReadKey('NoEcho,IncludeKeyDown')
}
```

### Reporting a script's result

A script can optionally report what it did by printing one `[updater]` line on
stdout — no config change and no extra invocation:

```
[updater] updated                     # updated, versions unknown
[updater] updated 1.25.0              # updated to this version
[updater] updated 1.24.0 -> 1.25.0    # from → to (a Unicode arrow → also works)
[updater] current                     # nothing to do, versions unknown
[updater] current 1.25.0              # already at this version
[updater] error download failed (404) # failure with a message
```

- Every form starts with a keyword (`updated`, `current` or `error`).
- Versions are optional, so a script that can't read them can still say
  `updated` / `current`.
- The **last** marker in the output wins; print it at the end. ANSI escape
  sequences and wrapped lines are tolerated. An `error` message takes the rest
  of the output (whitespace collapsed, capped at 300 chars).
- Verdicts: a non-zero exit is always a failure, and a final `error` marker also
  fails on exit `0`; a success marker never rescues a non-zero exit. With no
  marker (or an invalid one) the exit code decides, as before.
- The result line shows what the marker reported (`from → to`, `version`, or the
  labels `updated` / `up to date`) and failures show the marker's message
  instead of `exit code N`. The picker row is unchanged.
- It works in the overlay (a bounded tee of the pty output is parsed) and in
  captured headless runs (piped `--yes`, `--dry-run`). An inherited console run
  has no captured stdout, so it reports by exit code only. The diagnostic log
  records `custom.result`.

Use `interpreter` for types Windows can't execute directly (e.g. `.py` with no
file association). A missing executable is shown locked (`· not found`).

See [`examples/`](examples/) for ready-made scripts and how to wire them up:

- [`msys-update.ps1`](examples/msys-update.ps1) — updates an MSYS2 install
  (`pacman -Syu`, looping until done).
- [`pi-extensions-update.ps1`](examples/pi-extensions-update.ps1) — refreshes the
  extensions installed into the `pi` coding agent (`pi update --extensions`).

### Rule syntax

- `npm:@types/*` — every scoped `@types` package
- `winget:Ubisoft.Connect` — one winget package by id
- `npm` / `npm:*` — everything from npm
- `@opencode/cli` — bare pattern, matches on any source

`*` matches any characters (including `/`), `?` matches one character.

## Development

```sh
bun install
bun run start
bun test
bun run typecheck
```

| Target        | Command                        | Purpose                                                       |
| ------------- | ------------------------------ | ------------------------------------------------------------- |
| `start`       | `bun run src/index.ts`         | Run the TUI from source.                                      |
| `test`        | `bun test`                     | Unit + frame tests.                                           |
| `typecheck`   | `bun check --no-script`        | Strict type check.                                            |
| `lint`        | `bun lint --no-script`         | Lint.                                                         |
| `icon`        | `bun run scripts/make-icon.ts` | Regenerate `assets/icon.ico` (drawn in code).                 |
| `build:exe`   | `bun run scripts/build-exe.ts` | Build `dist/updater-tui.exe` (version from package.json).     |
| `install:exe` | `bun run scripts/install.ts`   | Copy the exe to `~/.local/bin` (asks; `--yes` skips).         |

Interactive checks that need a real terminal (not part of `bun test`):

```sh
bun run scripts/pty-check.ts       # drives the app over a PTY
bun run scripts/pty-exe-check.ts   # drives the built exe over a PTY
bun run scripts/overlay-check.ts   # drives the embedded terminal overlay
bun run scripts/overlay-exe-check.ts  # drives the overlay in the exe
```

**Always run `bun test`, `bun run typecheck` and `bun run lint` before
committing.**

### Standalone executable

```sh
bun run build:exe    # -> dist/updater-tui.exe (~104 MiB)
bun run install:exe  # -> %USERPROFILE%\.local\bin\updater-tui.exe (asks; --yes skips)
```

The exe is fully featured: all sources, the TUI, and the elevated Windows Update
batch work exactly as under `bun run start`. It is built with Bun 1.5's AOT
`bun compile --trim` (about 104 MiB instead of ~171 MiB for the older
`bun build --compile`). It is unsigned, so SmartScreen may warn on first run
("More info → Run anyway").

> The UI uses OpenTUI's **imperative core API** on purpose. The Solid/React
> bindings work from source but **do not** in a compiled exe (reactivity never
> runs). See `AGENTS.md`.

## Architecture

```
src/
  index.ts          CLI entry: flags, TTY detection, TUI vs headless
  engine.ts         UI-agnostic engine: discover → scan → apply
  headless.ts       --json / --yes / --dry-run (never loads the TUI)
  state.ts          two-stage selection state (pure, unit-tested)
  proc.ts           Bun.spawn helper (console-less captured children)
  console-mode.ts   snapshot/restore of the console input + output modes
  log.ts            diagnostic JSONL log (heartbeats, verdicts, tails)
  config.ts         ignore/pin/scripts from user + project config
  types.ts          UpgradeItem / Source / UpgradeResult
  ui/
    app.ts          the TUI: layout, flow, keyboard
    checklist.ts    scrollable multi-select (OpenTUI primitives)
    output.ts       append-only status log pane
    overlay-terminal.ts  embedded terminal overlay for hosted scripts
    toast.ts        copy-on-select badge (OSC 52)
    theme.ts        colours and text helpers
  sources/
    index.ts        registry (built-ins + config-driven custom)
    npm.ts          global npm packages
    winget.ts       Windows Package Manager packages
    store.ts        Microsoft Store apps (via the StoreCLI)
    windows-update.ts  Windows Update (one elevated batch)
    custom.ts       user-defined executables
scripts/
  make-icon.ts      generates assets/icon.ico
  install.ts        installs the built exe into ~/.local/bin
  pty-check.ts      drives the app over a PTY (manual)
  pty-exe-check.ts  drives the built exe over a PTY (manual)
  overlay-check.ts  drives the embedded terminal overlay (manual)
  overlay-exe-check.ts  drives the embedded terminal overlay in the exe (manual)
assets/
  icon.ico          app icon (generated)
tests/              bun:test unit + frame tests
```

Adding a source: implement `Source` in `src/sources/` and register it in
`src/sources/index.ts`. The engine, TUI, `--json`, `--dry-run` and `--yes` all
pick it up automatically. Sources stay self-contained adapters — the app knows
nothing tool-specific.

### Windows Update uses the WUA COM API

`src/sources/windows-update.ts` uses `Microsoft.Update.Session` through
PowerShell, not `UsoClient.exe` or `wuauclt`. Both of those are unsupported:
`UsoClient` is an undocumented internal tool for the Update Orchestrator service
— it prints nothing (so it cannot list updates) and its install verbs return
`87`/`ERROR_INVALID_PARAMETER`. The COM API is the only one that gives what the
picker needs: a list with titles/KBs/sizes, per-update results, and one elevated
batch (one UAC prompt). See `AGENTS.md` for the measurements.

### Microsoft Store uses the StoreCLI (`store.exe`)

Windows 11 ships a supported `store` command inside the Microsoft Store app (an
app-execution alias pointing at `store.exe`). `src/sources/store.ts` uses it
directly: `store updates` lists pending apps, `store update <app> --apply`
installs one. This replaces the old fire-and-forget `rundll32`/scheduled-task
trigger and gives the picker real entries with `current → latest`.

Do not confuse it with
[`microsoft/msstore-cli`](https://github.com/microsoft/msstore-cli)
(`msstore.exe`) — that is the Partner Center **publishing** CLI, a different tool
with no ability to list or update the apps installed on a machine.

The StoreCLI is marked **Preview**, prints an ANSI table on stdout with no
`--json`, and exits `0` even for an unknown parameter — so the source parses the
output rather than trusting the exit code. Its table is Name / Publisher /
Version / Date with **no target-version column**, so rows read
`1.24.11321.0 → update`. `store updates` also prompts to install; under the
captured (no-stdin) run it installs nothing, and the source never passes
`--apply` while listing.

Once an upgrade succeeds, the source runs `store installed --filter "<name>"`
and fills the **target** version on the result's copy, so the output pane and
headless line show `1.24.11321.0 → 1.25.2733.0`. It never guesses: a failed
spawn, no or ambiguous match, or an unchanged version leave `→ update`.

Updating the **Store itself** is the one case where the output cannot be
trusted either: `store.exe` lives inside the package the update replaces, so
the run stops at `Installing: 95%` and exits `1` with no success or error line.
The update still applies (verified: `22608.1401.7.0` → `22609.1401.5.0`), so a
non-zero run with no marker is confirmed with a check-only
`store update <id>` — `already up to date` means it landed. The same probe also
runs **while** an update is in flight (first at 60 s, then every 45 s): a
hand-off deployment can be registered while the CLI sits at `Starting: 0%` and
never exits, so the probe ends it and reports success. A probe that cannot
spawn is retried briefly (the alias is unavailable while the Store is being
replaced).

Some items — notably Store-managed components such as **Store Experience
Host** — are not catalogue products and cannot be updated per app. When
`store update <key> --apply`'s update check fails (for any reason, not just a
404), the source falls back to `store updates --filter "<name>" --apply` and
polls the filtered list until the item disappears (up to 3 min). See `AGENTS.md`
for the measurements and the exact verdict rules.
