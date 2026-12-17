// On Windows a program started by a bare name comes from the working folder before PATH, and Node starts
// a bare cmd.exe as the shell when %ComSpec% is unset. va works in the repo's folder, so a repo could
// ship its own git.exe, taskkill.exe, or cmd.exe there, or in a folder npx or a relative PATH entry puts
// on PATH. These tests run on Linux and pretend to be Windows: process.platform says win32, the working
// folder is the repo, and a stand-in file system answers for Windows paths. Each asserts the file va
// starts is the real one.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, realpathSync, statSync } from "node:fs";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { programFile, runCommand, runProgram } from "../src/core/exec.js";
import { headCommit } from "../src/core/git.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync), spawn: vi.fn(real.spawn) };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    existsSync: vi.fn(real.existsSync),
    statSync: vi.fn(real.statSync),
    realpathSync: Object.assign(vi.fn(real.realpathSync), { native: vi.fn(real.realpathSync.native) }),
  };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

const REPO = "C:\\Users\\Ada\\shop";
const GIT = "C:\\Program Files\\Git\\cmd\\git.exe";
const SYSTEM32 = "C:\\Windows\\System32";
/** Every place a repo can put a program in front of the real one. */
const PATH = [`${REPO}\\node_modules\\.bin`, ".", "tools", `${REPO}\\tools`, REPO, "C:\\Program Files\\Git\\cmd", SYSTEM32].join(";");

let files = new Set<string>();
const folders = new Set([`${REPO}\\.git`.toLowerCase()]);
const windowsPath = (p: unknown): p is string => typeof p === "string" && /^[A-Za-z]:\\/.test(p);
/** Files execFileSync was asked to start. */
let started: string[] = [];

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  vi.spyOn(process, "cwd").mockReturnValue(REPO);
  vi.stubEnv("PATH", PATH);
  vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD");
  // A ComSpec that is not a full path would be looked up in the working folder too.
  vi.stubEnv("ComSpec", "cmd.exe");
  vi.stubEnv("SystemRoot", "C:\\Windows");
  files = new Set(
    [
      GIT,
      `${SYSTEM32}\\taskkill.exe`,
      `${SYSTEM32}\\cmd.exe`,
      ...["git.exe", "taskkill.exe", "cmd.exe"].flatMap((f) => [`${REPO}\\${f}`, `${REPO}\\tools\\${f}`]),
      `${REPO}\\node_modules\\.bin\\git.cmd`,
    ].map((f) => f.toLowerCase()),
  );
  started = [];
  vi.mocked(existsSync).mockImplementation((p) => (windowsPath(p) ? files.has(p.toLowerCase()) || folders.has(p.toLowerCase()) : realFs.existsSync(p)));
  vi.mocked(statSync).mockImplementation(((p: string, opts?: { throwIfNoEntry?: boolean }) => {
    if (!windowsPath(p)) return realFs.statSync(p, opts);
    if (files.has(p.toLowerCase())) return { isFile: () => true, isDirectory: () => false };
    if (folders.has(p.toLowerCase())) return { isFile: () => false, isDirectory: () => true };
    if (opts?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
  }) as typeof statSync);
  vi.mocked(realpathSync).mockImplementation(((p: string) => (windowsPath(p) ? p : realFs.realpathSync(p))) as typeof realpathSync);
  vi.mocked(realpathSync.native).mockImplementation(((p: string) => (windowsPath(p) ? p.replace(/^C:\\Users\\ADA~1(?=\\|$)/i, "C:\\Users\\Ada") : realFs.realpathSync.native(p))) as typeof realpathSync.native);
  vi.mocked(execFileSync).mockImplementation(((file: string) => {
    started.push(file);
    return "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n";
  }) as typeof execFileSync);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.mocked(execFileSync).mockReset();
  vi.mocked(spawn).mockReset();
});

/** A started process that has not exited yet. `exit` ends it. */
function child(): ChildProcess & { exit: () => void } {
  const c = Object.assign(new EventEmitter(), { pid: 4242, stdout: new PassThrough(), stderr: new PassThrough() });
  return Object.assign(c, {
    exit: () => {
      c.stdout.end();
      c.stderr.end();
      c.emit("close", 0, null);
    },
  }) as unknown as ChildProcess & { exit: () => void };
}

describe("on Windows, in a repo that ships its own programs", () => {
  it("git starts from PATH by full path, not from the working folder, a relative entry, node_modules, or a folder inside the repo", () => {
    expect(headCommit(REPO)).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904");
    expect(started).toEqual([GIT]);
  });

  it("git gets a PATH without the repo's folders, so a program it starts by name, such as ssh, is not the repo's", async () => {
    // Windows names it Path, and a copy of process.env keeps that name.
    vi.stubEnv("PATH", undefined);
    vi.stubEnv("Path", PATH);
    const paths: string[] = [];
    vi.mocked(execFileSync).mockImplementation(((file: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      paths.push(Object.entries(opts.env).filter(([k]) => k.toUpperCase() === "PATH").map(([k, v]) => `${k}=${v}`).join(" "));
      return "4b825dc642cb6eb9a060e54bf8d69288fbee4904\n";
    }) as typeof execFileSync);
    vi.mocked(spawn).mockImplementation(((_file: string, _args: string[], opts: { env: NodeJS.ProcessEnv }) => {
      paths.push(Object.entries(opts.env).filter(([k]) => k.toUpperCase() === "PATH").map(([k, v]) => `${k}=${v}`).join(" "));
      const c = child();
      setImmediate(c.exit);
      return c;
    }) as unknown as typeof spawn);
    headCommit(REPO);
    await runProgram("git", ["push"], { cwd: REPO });
    const trusted = `Path=C:\\Program Files\\Git\\cmd;${SYSTEM32}`;
    expect(paths).toEqual([trusted, trusted]);
  });

  it("git push starts by full path", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      const c = child();
      setImmediate(c.exit);
      return c;
    });
    await runProgram("git", ["push"], { cwd: REPO });
    expect(vi.mocked(spawn).mock.calls.map((c) => c[0])).toEqual([GIT]);
  });

  it("a check command runs in cmd.exe by full path", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      const c = child();
      setImmediate(c.exit);
      return c;
    });
    await runCommand("npm test", { cwd: REPO });
    expect(vi.mocked(spawn).mock.calls.map((c) => (c[2] as { shell?: unknown }).shell)).toEqual([`${SYSTEM32}\\cmd.exe`]);
  });

  it("a command that runs out of time is stopped with System32's taskkill", async () => {
    const c = child();
    vi.mocked(spawn).mockImplementation(() => c);
    vi.mocked(execFileSync).mockImplementation(((file: string) => {
      started.push(file);
      setImmediate(c.exit);
      return "";
    }) as typeof execFileSync);
    const r = await runCommand("npm test", { cwd: REPO, timeoutMs: 1 });
    expect(r.timedOut).toBe(true);
    expect(started).toEqual([`${SYSTEM32}\\taskkill.exe`]);
  });

  it("looks a program up once, and again only when the file is gone", () => {
    expect(programFile("git", [REPO])).toBe(GIT);
    vi.mocked(statSync).mockClear();
    expect(programFile("git", [REPO])).toBe(GIT);
    // One look, to see the file is still there.
    expect(vi.mocked(statSync).mock.calls.map((c) => c[0])).toEqual([GIT]);
    files.delete(GIT.toLowerCase());
    expect(programFile("git", [REPO])).toBeUndefined();
    expect(headCommit(REPO)).toBeUndefined();
    expect(started).toEqual([]);
  });

  it("refuses a PATH entry that names a folder inside the repo by its Windows 8.3 short name", () => {
    const shortTools = "C:\\Users\\ADA~1\\shop\\tools";
    files.add(`${shortTools}\\git.exe`.toLowerCase());
    vi.stubEnv("PATH", `${shortTools};${PATH}`);
    expect(programFile("git", [REPO])).toBe(GIT);
  });
});
