import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createCustomSource,
  parseUpdaterMarker,
} from "../src/sources/custom";
import type { ResolvedScript } from "../src/config";

const created: string[] = [];

/** Builds a ResolvedScript with `target` defaulted like `resolveScript` does. */
function script(
  partial: Omit<ResolvedScript, "target"> & { target?: string },
): ResolvedScript {
  return {
    ...partial,
    target: partial.target ?? partial.interpreter ?? partial.path,
  };
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "updater-custom-"));
  created.push(dir);
  return dir;
}

afterAll(async () => {
  await Promise.all(created.map((dir) => rm(dir, { recursive: true, force: true })));
});

test("isAvailable is false with no scripts and true with scripts", async () => {
  expect(await createCustomSource([]).isAvailable()).toBe(false);
  expect(
    await createCustomSource([
      script({ name: "x", path: "C:\\nope\\x.exe", cwd: "C:\\nope", args: [] }),
    ]).isAvailable(),
  ).toBe(true);
});

test("lists one item per script and marks missing executables disabled", async () => {
  const dir = await tempDir();
  const present = join(dir, "present.cmd");
  await writeFile(present, "@echo off\n");

  const items = await createCustomSource([
    script({ name: "present", path: present, cwd: dir, args: [] }),
    script({ name: "missing", path: join(dir, "missing.cmd"), cwd: dir, args: [] }),
  ]).list();

  expect(items.map((item) => item.id)).toEqual(["custom:present", "custom:missing"]);
  expect(items[0]).toMatchObject({
    source: "custom",
    name: "present",
    current: "script",
    latest: "run",
    hint: present,
  });
  expect(items[0]?.disabled).toBe(false);
  expect(items[1]?.disabled).toBe(true);
});

test("disambiguates ids when two scripts share a display name", async () => {
  const dir = await tempDir();
  await mkdir(join(dir, "a"), { recursive: true });
  await mkdir(join(dir, "b"), { recursive: true });
  const a = join(dir, "a", "update.cmd");
  const b = join(dir, "b", "update.cmd");
  await writeFile(a, "@echo off\n");
  await writeFile(b, "@echo off\n");

  const items = await createCustomSource([
    script({ name: "update", path: a, cwd: dir, args: [] }),
    script({ name: "update", path: b, cwd: dir, args: [] }),
  ]).list();

  expect(items.map((item) => item.id)).toEqual(["custom:update#1", "custom:update#2"]);
});

test("a script is disabled when its interpreter is missing", async () => {
  const dir = await tempDir();
  const present = join(dir, "present.py");
  await writeFile(present, "print('hi')\n");

  const items = await createCustomSource([
    script({
      name: "present",
      path: present,
      cwd: dir,
      args: [],
      interpreter: join(dir, "no-python.exe"),
    }),
  ]).list();

  expect(items[0]?.disabled).toBe(true);
});

test("dry-run reports the command and working directory without running", async () => {
  const dir = await tempDir();
  const present = join(dir, "present.cmd");
  await writeFile(present, "@echo off\n");

  const source = createCustomSource([
    script({ name: "present", path: present, cwd: dir, args: ["--check", "two words"] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, { dryRun: true });
  expect(result.ok).toBe(true);
  expect(result.command).toContain(present);
  expect(result.command).toContain("--check");
  expect(result.command).toContain(`in ${dir}`);
});

test("dry-run shows the interpreter when one is configured", async () => {
  const dir = await tempDir();
  const py = join(dir, "script.py");
  await writeFile(py, "print('hi')\n");

  const source = createCustomSource([
    script({
      name: "py",
      path: py,
      cwd: dir,
      args: ["--fast"],
      interpreter: "python.exe",
    }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, { dryRun: true });
  expect(result.command).toContain("python.exe");
  expect(result.command).toContain(py);
  expect(result.command).toContain("--fast");
});

test("upgrade runs the executable and reports success", async () => {
  const dir = await tempDir();
  const path = join(dir, "run.cmd");
  await writeFile(path, "@echo off\nexit /b 0\n");

  const source = createCustomSource([
    script({ name: "run", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, { dryRun: false });
  expect(result.ok).toBe(true);
  expect(result.command).toContain(path);
});

test("upgrade reports a non-zero exit as a failure", async () => {
  const dir = await tempDir();
  const path = join(dir, "fail.cmd");
  await writeFile(path, "@echo off\nexit /b 3\n");

  const source = createCustomSource([
    script({ name: "fail", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, { dryRun: false });
  expect(result.ok).toBe(false);
  expect(result.error).toContain("exit code 3");
});

test("hostProcess is used instead of spawning directly when supplied", async () => {
  const dir = await tempDir();
  const path = join(dir, "hosted.cmd");
  await writeFile(path, "@echo off\nexit /b 0\n");

  const source = createCustomSource([
    script({ name: "hosted", path, cwd: dir, args: ["--go"] }),
  ]);
  const [item] = await source.list();

  const calls: Array<{ argv: string[]; cwd?: string; title?: string }> = [];
  const result = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async (argv, options) => {
      calls.push({ argv, cwd: options.cwd, title: options.title });
      return { code: 0 };
    },
  });

  // The source still owns the argv; the app only decides how to show it.
  expect(calls).toHaveLength(1);
  expect(calls[0]?.argv).toEqual([path, "--go"]);
  expect(calls[0]?.cwd).toBe(dir);
  expect(calls[0]?.title).toBe("hosted");
  expect(result.ok).toBe(true);
});

test("a non-zero hostProcess exit is reported as a failure", async () => {
  const dir = await tempDir();
  const path = join(dir, "hosted.cmd");
  await writeFile(path, "@echo off\nexit /b 0\n");

  const source = createCustomSource([
    script({ name: "hosted", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({ code: 7 }),
  });

  expect(result.ok).toBe(false);
  expect(result.error).toContain("exit code 7");
});

test("a hosted script's [updater] marker fills the result's versions", async () => {
  const dir = await tempDir();
  const path = join(dir, "hosted.cmd");
  await writeFile(path, "@echo off\n");

  const source = createCustomSource([
    script({ name: "tool", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();
  expect(item?.hint).toBe(path);

  const result = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({
      code: 0,
      output: "Installing...\r\n\x1b[32m[updater] updated 1.24.0 -> 1.25.0\x1b[0m\r\n",
    }),
  });

  expect(result.ok).toBe(true);
  expect(result.item.current).toBe("1.24.0");
  expect(result.item.latest).toBe("1.25.0");
  expect(result.item.hint).toBeUndefined();
  // The scanned item the picker holds is untouched.
  expect(item?.current).toBe("script");
  expect(item?.latest).toBe("run");
  expect(item?.hint).toBe(path);
});

test("a captured script's stdout marker is parsed too", async () => {
  const dir = await tempDir();
  const path = join(dir, "captured.cmd");
  await writeFile(
    path,
    "@echo off\r\necho [updater] updated 2.0.0\r\nexit /b 0\r\n",
  );

  const source = createCustomSource([
    script({ name: "captured", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();
  const result = await source.upgrade(item!, { dryRun: false });

  expect(result.ok).toBe(true);
  expect(result.item.current).toBe("script");
  expect(result.item.latest).toBe("2.0.0");
  expect(result.item.hint).toBeUndefined();
});

test("versionless markers still report updated and current", async () => {
  const dir = await tempDir();
  const path = join(dir, "plain.cmd");
  await writeFile(path, "@echo off\n");

  const source = createCustomSource([
    script({ name: "plain", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const updated = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({ code: 0, output: "[updater] updated\r\n" }),
  });
  expect(updated.ok).toBe(true);
  expect(updated.item.hint).toBe("updated");

  const current = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({ code: 0, output: "[updater] current\r\n" }),
  });
  expect(current.ok).toBe(true);
  expect(current.item.hint).toBe("up to date");

  const currentVersion = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({
      code: 0,
      output: "[updater] current 1.25.0\r\n",
    }),
  });
  expect(currentVersion.ok).toBe(true);
  expect(currentVersion.item.current).toBe("1.25.0");
  expect(currentVersion.item.latest).toBe("1.25.0");
  expect(currentVersion.item.hint).toBeUndefined();
});

test("an error marker fails the item with its message", async () => {
  const dir = await tempDir();
  const path = join(dir, "bad.cmd");
  await writeFile(path, "@echo off\n");

  const source = createCustomSource([
    script({ name: "bad", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  // Explicit error wins over exit 0.
  const zeroExit = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({
      code: 0,
      output: "[updater] error download failed (HTTP 404)\r\n",
    }),
  });
  expect(zeroExit.ok).toBe(false);
  expect(zeroExit.error).toBe("download failed (HTTP 404)");

  // With a non-zero exit the marker still supplies the message (a pty wrap
  // inside the message is collapsed to one space).
  const nonZero = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({
      code: 3,
      output: "[updater] error\r\n  disk\r\nfull\r\n",
    }),
  });
  expect(nonZero.ok).toBe(false);
  expect(nonZero.error).toBe("disk full");

  // Bare error has a fallback message.
  const bare = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({ code: 1, output: "[updater] error\r\n" }),
  });
  expect(bare.ok).toBe(false);
  expect(bare.error).toBe("failed");
});

test("a success marker never rescues a non-zero exit", async () => {
  const dir = await tempDir();
  const path = join(dir, "half.cmd");
  await writeFile(path, "@echo off\n");

  const source = createCustomSource([
    script({ name: "half", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({
      code: 2,
      output: "[updater] updated 1.0 -> 2.0\r\n",
    }),
  });
  expect(result.ok).toBe(false);
  expect(result.error).toBe("exit code 2");
  expect(result.item).toBe(item!);
});

test("an invalid marker falls back to the exit code", async () => {
  const dir = await tempDir();
  const path = join(dir, "junk.cmd");
  await writeFile(path, "@echo off\n");

  const source = createCustomSource([
    script({ name: "junk", path, cwd: dir, args: [] }),
  ]);
  const [item] = await source.list();

  const result = await source.upgrade(item!, {
    dryRun: false,
    hostProcess: async () => ({ code: 0, output: "[updater]\r\n" }),
  });
  expect(result.ok).toBe(true);
  expect(result.item).toBe(item!);
});

test("parseUpdaterMarker handles ANSI, arrows, wraps and last-wins", () => {
  expect(parseUpdaterMarker("no marker here")).toEqual({ sawMarker: false });

  expect(
    parseUpdaterMarker("\x1b[36m[updater]\x1b[0m updated 1.0 → 2.0\r\n"),
  ).toEqual({
    sawMarker: true,
    report: { kind: "updated", from: "1.0", to: "2.0" },
  });

  // Wrapped between tokens, and an earlier attempt is superseded by the last.
  expect(
    parseUpdaterMarker(
      "[updater] error timeout\r\n[updater] updated 1.0\r\n->\r\n2.0\r\n",
    ),
  ).toEqual({
    sawMarker: true,
    report: { kind: "updated", from: "1.0", to: "2.0" },
  });

  // Every form needs a keyword.
  expect(parseUpdaterMarker("[updater] 1.0 -> 2.0")).toEqual({
    sawMarker: true,
    error: "expected updated/current/error keyword",
  });
  expect(parseUpdaterMarker("[updater] 2.0")).toEqual({
    sawMarker: true,
    error: "expected updated/current/error keyword",
  });

  expect(parseUpdaterMarker("[updater] UPDATED 2.0")).toEqual({
    sawMarker: true,
    report: { kind: "updated", to: "2.0" },
  });

  expect(parseUpdaterMarker("[updater] updated")).toEqual({
    sawMarker: true,
    report: { kind: "updated" },
  });

  expect(parseUpdaterMarker("[updater] current")).toEqual({
    sawMarker: true,
    report: { kind: "current" },
  });

  expect(parseUpdaterMarker("[updater]")).toEqual({
    sawMarker: true,
    error: "empty marker",
  });
});
