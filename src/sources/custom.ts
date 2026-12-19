import type {
  Source,
  UpgradeItem,
  UpgradeOptions,
  UpgradeResult,
} from "../types";
import type { ResolvedScript } from "../config";
import { run } from "../proc";
import { log } from "../log";

/** Items produced by this source carry their script in `meta.script`. */
interface ScriptMeta {
  script?: ResolvedScript;
}

const errorMessage = (err: unknown): string =>
  err instanceof Error ? err.message : String(err);

const quote = (value: string): string => (/\s/.test(value) ? `"${value}"` : value);

/**
 * What a script's optional stdout marker reports. Interactive scripts print
 * one `[updater]` line — versions are optional, so a script that knows nothing
 * about versions can still say it updated (or was already current):
 *
 *   [updater] updated
 *   [updater] updated 1.25.0
 *   [updater] updated 1.24.0 -> 1.25.0  (also `→`)
 *   [updater] current
 *   [updater] current 1.25.0
 *   [updater] error download failed
 *
 * Every form starts with a keyword (`updated` / `current` / `error`). The
 * marker is read from the overlay's pty tee (or captured stdout headless).
 */
export type ScriptReport =
  | { kind: "updated"; from?: string; to?: string }
  | { kind: "current"; version?: string }
  | { kind: "error"; message?: string };

export interface MarkerParse {
  /** Whether the `[updater]` prefix appeared at all. */
  sawMarker: boolean;
  /** The parsed report, when the last marker was valid. */
  report?: ScriptReport;
  /** Why the marker was present but unreadable. */
  error?: string;
}

const MARKER_PREFIX = "[updater]";
/** Matches the prefix anywhere; the *last* one in the output wins. */
const MARKER_RE = /\[updater\]/gi;
/**
 * CSI, OSC and two-byte ESC sequences — pty output is full of them. Built from
 * a string so the escape control characters don't trip no-control-regex.
 */
const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const ANSI_RE = new RegExp(
  `${ESC}(?:\\[[0-?]*[ -/]*[@-~]|\\][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)|[@-_])`,
  "g",
);
const KEYWORD_RE = /^(updated|current|error)(?=\s|$)/i;
const ARROW_RE = /^(\S+)\s*(?:->|→)\s*(\S+)/;
const TOKEN_RE = /^(\S+)/;
/** Longest error message kept from a marker (the result line is single-line). */
const MAX_ERROR_CHARS = 300;

/**
 * Parses the last `[updater]` marker from a script's (possibly ANSI-dirty, pty
 * wrapped) output. Tolerant of escape sequences and whitespace/newlines between
 * tokens; anything after the error keyword becomes the message, whitespace
 * collapsed. Exported for unit testing.
 */
export function parseUpdaterMarker(output: string): MarkerParse {
  const stripped = output.replace(ANSI_RE, "");
  let last = -1;
  for (const match of stripped.matchAll(MARKER_RE)) {
    last = match.index ?? -1;
  }
  if (last === -1) return { sawMarker: false };

  // `text` may run on into whatever the script prints after the marker; the
  // parser only consumes what the marker form itself needs.
  const text = stripped.slice(last + MARKER_PREFIX.length).trimStart();
  if (!text) return { sawMarker: true, error: "empty marker" };

  const keyword = KEYWORD_RE.exec(text);
  if (keyword) {
    const word = keyword[1]!.toLowerCase();
    const rest = text.slice(keyword[0].length).trim();

    if (word === "error") {
      const message = rest.replace(/\s+/g, " ").trim().slice(0, MAX_ERROR_CHARS).trim();
      return {
        sawMarker: true,
        report: message ? { kind: "error", message } : { kind: "error" },
      };
    }

    if (word === "current") {
      const version = TOKEN_RE.exec(rest)?.[1];
      return {
        sawMarker: true,
        report: version ? { kind: "current", version } : { kind: "current" },
      };
    }

    // `updated`
    if (!rest) return { sawMarker: true, report: { kind: "updated" } };
    const arrow = ARROW_RE.exec(rest);
    if (arrow) {
      return {
        sawMarker: true,
        report: { kind: "updated", from: arrow[1], to: arrow[2] },
      };
    }
    const token = TOKEN_RE.exec(rest)?.[1];
    return {
      sawMarker: true,
      report: token ? { kind: "updated", to: token } : { kind: "updated" },
    };
  }

  // No leading keyword: not a valid marker (all forms start with one).
  return { sawMarker: true, error: "expected updated/current/error keyword" };
}

/**
 * Builds the result's item copy so the result line shows what the marker said.
 * The scanned item (and the picker) keep the path hint untouched; the result
 * copy drops it so `versionLabel()` renders `from → to` / `version` / labels.
 */
function withReport(item: UpgradeItem, report: ScriptReport): UpgradeItem {
  if (report.kind === "error") return item;
  const base: UpgradeItem = { ...item };
  delete base.hint;

  if (report.kind === "updated") {
    if (!report.to) return { ...base, hint: "updated" };
    return {
      ...base,
      current: report.from ?? item.current,
      latest: report.to,
    };
  }

  // `current`: equal versions render as just the version (no arrow).
  if (report.version) {
    return { ...base, current: report.version, latest: report.version };
  }
  return { ...base, hint: "up to date" };
}

/** Builds the argument vector for a script, honouring an interpreter. */
function argvFor(script: ResolvedScript): string[] {
  return script.interpreter
    ? [script.target, script.path, ...script.args]
    : [script.target, ...script.args];
}

/**
 * A source backed by user-defined executables from the config (`scripts`).
 *
 * Each script is a single "run me" entry: unlike npm/winget there is no version
 * to compare, so every configured script is listed. Scripts whose executable is
 * missing are shown greyed out (via `disabled`) so typos are obvious instead of
 * failing at run time.
 */
export function createCustomSource(scripts: ResolvedScript[]): Source {
  // Two scripts can share a display name (the same file name in different
  // directories); disambiguate only those, so the common `custom:<name>` id is
  // left unchanged.
  const nameCounts = new Map<string, number>();
  for (const script of scripts) {
    nameCounts.set(script.name, (nameCounts.get(script.name) ?? 0) + 1);
  }

  return {
    id: "custom",
    title: "Custom scripts",
    runMode: "stream",

    async isAvailable(): Promise<boolean> {
      return scripts.length > 0;
    },

    async list(): Promise<UpgradeItem[]> {
      const items: UpgradeItem[] = [];
      const seen = new Map<string, number>();
      for (const script of scripts) {
        // Both the script and, if configured, its interpreter must exist.
        const exists =
          (await Bun.file(script.path).exists()) &&
          (script.interpreter === undefined ||
            (await Bun.file(script.interpreter).exists()));

        let id = `custom:${script.name}`;
        if ((nameCounts.get(script.name) ?? 1) > 1) {
          const ordinal = (seen.get(script.name) ?? 0) + 1;
          seen.set(script.name, ordinal);
          id = `custom:${script.name}#${ordinal}`;
        }

        items.push({
          id,
          source: "custom",
          name: script.name,
          current: "script",
          latest: "run",
          hint: script.path,
          disabled: !exists,
          meta: { script },
        });
      }
      return items;
    },

    async upgrade(item, runOpts: UpgradeOptions): Promise<UpgradeResult> {
      const script = (item.meta as ScriptMeta | undefined)?.script;
      if (!script) {
        return { item, ok: false, command: item.name, error: "script definition missing" };
      }

      const argv = argvFor(script);
      const command = argv.map(quote).join(" ");

      if (runOpts.dryRun) {
        return { item, ok: true, command: `(in ${script.cwd}) ${command}` };
      }

      // Which of the three ways this script ran (overlay pty, inherited console,
      // captured) decides whether its output can even be seen — and argv is
      // logged verbatim, which is the only record of what a script was given.
      const host = runOpts.hostProcess
        ? "overlay"
        : process.stdin.isTTY === true
          ? "inherit"
          : "capture";
      log("custom.run", {
        src: "custom",
        item: item.id,
        host,
        cwd: script.cwd,
        argv,
        command,
      });

      try {
        // In the TUI the app hosts the process in an overlay and owns the pty;
        // elsewhere (headless, tests) we run it ourselves with the real terminal.
        let code: number;
        let output: string | undefined;
        if (runOpts.hostProcess) {
          const hosted = await runOpts.hostProcess(argv, {
            cwd: script.cwd,
            title: script.name,
          });
          code = hosted.code;
          output = hosted.output;
        } else {
          const res = await run(argv, {
            cwd: script.cwd,
            // Give the script the real terminal so it can print live and
            // prompt — but only when there is one. Under a pipe (a `--yes`
            // run in CI) capture instead, so a prompt can't block the run.
            inherit: process.stdin.isTTY === true,
          });
          code = res.code;
          // An inherited run writes to the console and returns no stdout;
          // a captured run (headless/CI) does, so it can carry the marker too.
          output = res.stdout || undefined;
        }

        const parsed = parseUpdaterMarker(output ?? "");
        const fail = (): UpgradeResult => ({
          item,
          ok: false,
          command,
          error: `exit code ${code}`,
        });

        if (!parsed.sawMarker) {
          log(
            "custom.result",
            {
              src: "custom",
              item: item.id,
              marker: false,
              captured: output !== undefined,
              exitCode: code,
            },
            code === 0 ? "info" : "debug",
          );
          return {
            item,
            ok: code === 0,
            command,
            error: code === 0 ? undefined : `exit code ${code}`,
          };
        }

        if (!parsed.report) {
          log(
            "custom.result",
            {
              src: "custom",
              item: item.id,
              marker: "invalid",
              reason: parsed.error,
              exitCode: code,
            },
            "warn",
          );
          return {
            item,
            ok: code === 0,
            command,
            error: code === 0 ? undefined : `exit code ${code}`,
          };
        }

        const report = parsed.report;
        if (report.kind === "error") {
          // An explicit failure report wins over exit 0 (wrappers often lose
          // the exit code); a non-zero exit fails either way.
          log(
            "custom.result",
            {
              src: "custom",
              item: item.id,
              status: "error",
              message: report.message ?? null,
              exitCode: code,
            },
            "warn",
          );
          return { item, ok: false, command, error: report.message ?? "failed" };
        }

        if (code !== 0) {
          // A success report never rescues a non-zero exit.
          log(
            "custom.result",
            {
              src: "custom",
              item: item.id,
              status: report.kind,
              exitCode: code,
              ignored: "non-zero exit",
            },
            "warn",
          );
          return fail();
        }

        log("custom.result", {
          src: "custom",
          item: item.id,
          status: report.kind,
          from: report.kind === "updated" ? (report.from ?? null) : null,
          to: report.kind === "updated" ? (report.to ?? null) : null,
          version: report.kind === "current" ? (report.version ?? null) : null,
          exitCode: code,
        });
        return { item: withReport(item, report), ok: true, command };
      } catch (err) {
        log("custom.error", { src: "custom", item: item.id, error: err }, "error");
        return { item, ok: false, command, error: errorMessage(err) };
      }
    },
  };
}
