/**
 * The terminal overlay: runs an interactive child on a ConPTY and renders it
 * live over the app, instead of `renderer.suspend()` handing over the whole
 * terminal.
 *
 * The app owns the overlay and the pty; the caller only supplies the argv and a
 * title. Two-way wiring:
 *
 *   child stdout (pty data)  →  panel.write()
 *   your keys (panel onData) →  pty.write()
 *
 * Keys go to the child, with one exception: `Ctrl+Q` / `Esc` are reserved for
 * the app — they kill the child (while it is still running) and close the
 * overlay. `Ctrl+C` is deliberately *not* reserved; it is forwarded so a script
 * receives the interrupt it expects.
 *
 * The triggering keypress (the Enter that starts an upgrade) is not delivered
 * into the panel: the panel is created and focused on the next tick, after the
 * trigger has been dispatched. See `tests/enter-race.test.ts`.
 */
import {
  BoxRenderable,
  CliRenderEvents,
  EmbeddedTerminalRenderable,
  TextRenderable,
  type CliRenderer,
  type KeyEvent,
} from "@opentui/core";
import { colors, truncate } from "./theme";
import { beginProcLog, log } from "../log";

/** Why the overlay went away — recorded so a stuck promise is diagnosable. */
export type OverlayCloseReason =
  | "exited"
  | "esc"
  | "ctrl+q"
  | "spawn-failed"
  | "app-quit"
  | "app-destroy"
  | "explicit";

/** How long the exit status stays on screen before the overlay closes. */
const CLOSE_DELAY_MS = 700;

/**
 * How much of the pty stream is kept for marker parsing (see custom.ts).
 * Bounded so a chatty script can't grow memory; a marker is printed near the
 * end, so keeping the tail is enough.
 */
const MAX_TEE_CHARS = 64 * 1024;

export interface HostProcessOptions {
  cwd?: string;
  title?: string;
}

export class TerminalOverlay {
  private readonly backdrop: BoxRenderable;
  private readonly frame: BoxRenderable;
  private readonly body: BoxRenderable;
  private readonly header: TextRenderable;
  private readonly footer: TextRenderable;
  private panel: EmbeddedTerminalRenderable | null = null;
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private closed = false;
  /** The child's exit code once it has finished (0 until then). */
  exitCode = 0;
  /**
   * Bounded tail of everything the pty emitted (ANSI and all), kept so the
   * source can parse an optional `[updater]` report line after exit. This is a
   * tee: the panel still receives every byte unchanged.
   */
  output = "";
  private decoder: TextDecoder | null = null;
  private startedAt = 0;

  constructor(
    private readonly renderer: CliRenderer,
    private readonly onClose: () => void,
  ) {
    // A full-screen backdrop so the app behind doesn't bleed through. No inset:
    // the frame should use every available row and column (the pty is sized to
    // the panel, so padding here directly shrinks the child terminal).
    this.backdrop = new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      height: "100%",
    });

    this.frame = new BoxRenderable(renderer, {
      flexDirection: "column",
      width: "100%",
      height: "100%",
      borderStyle: "rounded",
      borderColor: colors.accent,
    });

    // Header, then the close hint (directly under the title, as before), then a
    // body that holds the terminal (added in `run`). The body flexes to fill
    // whatever height is left.
    this.body = new BoxRenderable(renderer, {
      flexDirection: "column",
      flexGrow: 1,
      flexBasis: 0,
      width: "100%",
    });

    this.header = new TextRenderable(renderer, {
      content: "",
      fg: colors.accent,
      wrapMode: "none",
    });
    this.footer = new TextRenderable(renderer, {
      content: "Ctrl+Q / Esc to close",
      fg: colors.dim,
      wrapMode: "none",
    });

    const headerRow = new BoxRenderable(renderer, {
      flexDirection: "row",
      width: "100%",
      height: 1,
      paddingLeft: 1,
      paddingRight: 1,
    });
    headerRow.add(this.header);

    this.frame.add(headerRow);
    this.frame.add(this.footer);
    this.frame.add(this.body);
    this.backdrop.add(this.frame);

    // Keep the child pty at the panel's real size (initial + every resize).
    const sync = (): void => {
      const term = this.proc?.terminal;
      if (this.panel && term && this.panel.width > 0 && this.panel.height > 0) {
        term.resize(this.panel.width, this.panel.height);
      }
    };
    this.frame.on(CliRenderEvents.RESIZE, sync);

    // Reserved keys. Registered on the app's handler (attached before any
    // focused-renderable handler), so preventDefault/stopPropagation prevents
    // the panel from forwarding them to the child.
    renderer.keyInput.on("keypress", this.onKey);
  }

  /** Runs `argv` on a pty, hosted in the overlay. Resolves with the exit code. */
  async run(argv: string[], options: HostProcessOptions = {}): Promise<number> {
    this.startedAt = performance.now();
    this.output = "";
    this.decoder = new TextDecoder();
    log("overlay.open", {
      phase: "overlay",
      argv,
      cwd: options.cwd ?? null,
      title: options.title ?? null,
    });
    this.header.content = truncate(`● ${options.title ?? argv[0] ?? "process"}`, 60);
    this.renderer.root.add(this.backdrop);
    this.renderer.requestRender();

    // Create the panel + focus *after* the triggering key has been dispatched,
    // so the trigger Enter is not delivered into the child. See the class doc.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (this.closed) return -1;

    this.panel = new EmbeddedTerminalRenderable(this.renderer, {
      flexGrow: 1,
      flexBasis: 0,
      width: "100%",
      // Keys (and terminal query responses) the panel emits go to the child.
      onData: (data) => {
        // Counts only — this is the proof that keys reached the child.
        log("overlay.input", { chars: data.length }, "debug");
        this.proc?.terminal?.write(data);
      },
      // The panel resizes with the overlay; keep the child pty the same size.
      onTerminalResize: (cols, rows) => this.proc?.terminal?.resize(cols, rows),
    });
    this.body.add(this.panel);

    let proc: ReturnType<typeof Bun.spawn>;
    // Hosted children get the same spawn/exit/heartbeat/tail treatment as ones
    // that go through `proc.run`, so a script that hangs in the overlay is
    // visible in the log instead of just "nothing happened".
    const procLog = beginProcLog(argv, "pty", { cwd: options.cwd });
    try {
      proc = Bun.spawn(argv, {
        cwd: options.cwd,
        terminal: {
          cols: 80,
          rows: 24,
          data: (_terminal: unknown, bytes?: Uint8Array) => {
            const chunk = bytes ?? (_terminal as Uint8Array);
            procLog.push("out", chunk);
            this.tee(chunk);
            this.panel?.write(chunk);
          },
        },
      });
    } catch (err) {
      procLog.failed(err);
      // A spawn failure must still resolve the caller (via onClose) and be
      // reported as a failure, rather than hanging the app on a promise that
      // never settles.
      this.exitCode = -1;
      try {
        this.footer.content = truncate(
          `failed to start: ${err instanceof Error ? err.message : String(err)}`,
          80,
        );
        this.renderer.requestRender();
      } catch {
        // The renderer may already be gone.
      }
      this.close("spawn-failed");
      return -1;
    }
    this.proc = proc;
    procLog.spawned(proc.pid);

    this.renderer.requestRender();
    setTimeout(() => {
      if (this.closed) return;
      this.panel?.focus();
      const term = this.proc?.terminal;
      if (this.panel && term && this.panel.width > 0) {
        term.resize(this.panel.width, this.panel.height);
      }
    }, 0);

    const code = await proc.exited;
    procLog.exited(code, proc.signalCode ?? null);
    if (this.decoder) {
      this.output = (this.output + this.decoder.decode()).slice(-MAX_TEE_CHARS);
      this.decoder = null;
    }
    this.exitCode = code;
    if (!this.closed) {
      try {
        this.footer.content = `exited ${code} · closing…`;
        this.renderer.requestRender();
        await new Promise<void>((resolve) => setTimeout(resolve, CLOSE_DELAY_MS));
      } catch {
        // The app may have been destroyed while the child was exiting.
      }
    }
    this.close("exited");
    return code;
  }

  /** Appends decoded bytes to the tee, keeping only the newest MAX_TEE_CHARS. */
  private tee(bytes: Uint8Array): void {
    if (!this.decoder) return;
    const text = this.decoder.decode(bytes, { stream: true });
    if (text) this.output = (this.output + text).slice(-MAX_TEE_CHARS);
  }

  /**
   * Reserved keys: kill the child (while it is running) and close. Nothing to
   * kill once it has exited — the overlay auto-closes anyway.
   */
  private onKey = (key: KeyEvent): void => {
    if (this.closed) return;
    const reserved = key.name === "escape" || (key.ctrl && key.name === "q");
    if (!reserved) return;
    key.preventDefault();
    key.stopPropagation();
    log("overlay.key", {
      phase: "overlay",
      name: key.name,
      ctrl: key.ctrl === true,
      action: "kill+close",
    });
    this.kill();
    this.close(key.name === "escape" ? "esc" : "ctrl+q");
  };

  private kill(): void {
    if (this.proc && this.proc.exitCode === null) {
      try {
        this.proc.kill();
      } catch {
        // already gone
      }
      // A killed child never reports a real exit code; make the abort visible
      // so the caller doesn't count an aborted script as a success.
      this.exitCode = -1;
    }
  }

  /** Tears the overlay down. Safe to call more than once. */
  close(reason: OverlayCloseReason = "explicit"): void {
    if (this.closed) return;
    this.closed = true;
    log(
      "overlay.close",
      {
        phase: "overlay",
        reason,
        exitCode: this.exitCode,
        elapsedMs:
          this.startedAt === 0 ? null : Math.round(performance.now() - this.startedAt),
      },
      reason === "exited" ? "info" : "warn",
    );
    this.renderer.keyInput.off("keypress", this.onKey);
    this.kill();
    this.panel?.destroyRecursively();
    this.panel = null;
    this.proc = null;
    this.backdrop.destroyRecursively();
    this.renderer.requestRender();
    this.onClose();
  }
}
