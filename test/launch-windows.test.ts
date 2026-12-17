// Windows starts only .exe and .com files by name. npm installs CLIs such as claude, codex, and npm
// itself as .cmd scripts, which only cmd.exe can run, so execFileSync("claude", ...) fails there with
// ENOENT. These tests run on Linux, so they pretend to be Windows: process.platform says win32, a
// stand-in file system answers for Windows paths, and a stand-in `where` answers the way Windows does:
// the current folder first, then each PATH folder, listing the extensionless shell script npm writes
// next to the .cmd file first.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import fc from "fast-check";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launch, which } from "../src/core/exec.js";
import { applyActions, planSetup, planUninstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, existsSync: vi.fn(real.existsSync), statSync: vi.fn(real.statSync) };
});
const spawned = vi.mocked(execFileSync);
const realExecFileSync = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).execFileSync;
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterAll(cleanupTemp);

const NPM_DIR = "C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm";
const PATH = [NPM_DIR, "C:\\Program Files\\nodejs", "C:\\Program Files\\Git\\cmd", "C:\\Windows\\system32"].join(";");
/** Files on the pretend Windows machine, by lower-case path, since NTFS ignores case: Node and an npm-installed Claude Code. */
let files = new Set<string>();
const addFiles = (...paths: string[]): void => paths.forEach((p) => files.add(p.toLowerCase()));
const realTempPrefixes = [...new Set([tmpdir(), realFs.realpathSync.native(tmpdir())].map((d) => `${d.toLowerCase().replace(/\\+$/, "")}\\`))];
const windowsPath = (p: unknown): p is string =>
  typeof p === "string" && /^[A-Za-z]:\\/.test(p) && !realTempPrefixes.some((prefix) => p.toLowerCase().startsWith(prefix));
/** Calls to anything but `where`, which the stand-in answers itself. */
let started: { file: string; args: string[]; verbatim: boolean }[] = [];
/** How many times something ran `where`. */
let whereRuns = 0;
/** Runs for a started command other than `where`. */
let onStart: (file: string, args: string[]) => void = () => {};

/** What `where` prints: each match in the current folder, then in each PATH folder, the name as given and then with each PATHEXT extension. */
function where(name: string): string[] {
  const cwd = process.cwd();
  const dirs = [cwd, ...(process.env.PATH ?? "").split(";").filter(Boolean).map((d) => win32.resolve(cwd, d))];
  const exts = ["", ...(process.env.PATHEXT ?? "").split(";"), ".ps1"];
  return dirs.flatMap((d) => exts.map((e) => win32.join(d, name + e.toLowerCase()))).filter((f) => files.has(f.toLowerCase()));
}

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  vi.stubEnv("ComSpec", "C:\\Windows\\system32\\cmd.exe");
  vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC");
  vi.stubEnv("PATH", PATH);
  files = new Set();
  addFiles(
    ...["claude", "claude.cmd", "claude.ps1"].map((f) => `${NPM_DIR}\\${f}`),
    "C:\\Program Files\\nodejs\\npm",
    "C:\\Program Files\\nodejs\\npm.cmd",
    "C:\\Program Files\\Git\\cmd\\git.exe",
    "C:\\Windows\\system32\\cmd.exe",
    "C:\\Windows\\system32\\where.exe",
  );
  started = [];
  whereRuns = 0;
  onStart = () => {};
  vi.mocked(existsSync).mockImplementation((p) => (windowsPath(p) ? files.has(p.toLowerCase()) : realFs.existsSync(p)));
  vi.mocked(statSync).mockImplementation(((p: string, opts?: { throwIfNoEntry?: boolean }) => {
    if (!windowsPath(p)) return realFs.statSync(p, opts);
    if (files.has(p.toLowerCase())) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    if (opts?.throwIfNoEntry === false) return undefined;
    throw Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
  }) as typeof statSync);
  spawned.mockImplementation(((file: string, args: readonly string[] = [], opts?: { windowsVerbatimArguments?: boolean }) => {
    if (process.platform !== "win32") return realExecFileSync(file, args, opts as never);
    if (/(^|\\)where(\.exe)?$/i.test(file)) {
      whereRuns += 1;
      const found = where(args[0]!);
      if (!found.length) throw Object.assign(new Error("INFO: Could not find files for the given pattern(s)."), { status: 1 });
      return found.map((l) => `${l}\r\n`).join("");
    }
    started.push({ file, args: [...args], verbatim: Boolean(opts?.windowsVerbatimArguments) });
    onStart(file, [...args]);
    return "";
  }) as typeof execFileSync);
});
afterEach(() => {
  Object.defineProperty(process, "platform", platform);
  vi.unstubAllEnvs();
  spawned.mockImplementation(realExecFileSync);
  vi.mocked(existsSync).mockImplementation(realFs.existsSync);
  vi.mocked(statSync).mockImplementation(realFs.statSync);
});

/**
 * The line cmd.exe runs: /s drops the outer quotes and keeps the rest as it is. /d skips AutoRun
 * commands, and /v:off keeps !NAME! literal even where the registry turns delayed expansion on.
 */
const cmdLine = (args: string[]): string => {
  expect(args.slice(0, 4)).toEqual(["/d", "/v:off", "/s", "/c"]);
  expect(args).toHaveLength(5);
  expect(args[4]!.startsWith('"') && args[4]!.endsWith('"')).toBe(true);
  return args[4]!.slice(1, -1);
};

/** A lone % as launch writes it. %cd:~,% is an empty slice of the %cd% variable, so it adds nothing and keeps the % from starting a name. */
const PERCENT = "%%cd:~,%";

/**
 * What cmd.exe does to a line, in both passes: when it starts the .cmd script, and when the script's
 * own line passes %* on. Every `"` toggles cmd.exe's quoting, and outside quotes &, |, <, >, (, ), and ^
 * act. A % outside the form above would start a variable name. The test fails if any of that can happen.
 */
function cmdSafe(line: string): void {
  expect(line).not.toMatch(/[\r\n]/);
  expect(line.split(PERCENT).join(""), "a % that could start a variable").not.toContain("%");
  let quoted = false;
  const outside: string[] = [];
  for (const c of line) {
    if (c === '"') quoted = !quoted;
    else if (!quoted && /[&|<>()^]/.test(c)) outside.push(c);
  }
  expect(quoted, "cmd.exe's quotes are balanced").toBe(false);
  expect(outside, "special characters outside quotes").toEqual([]);
}

/**
 * The Microsoft C runtime's parser, which Node and other programs built with it since 2008 use: 2n
 * backslashes and a quote give n backslashes and a quote mark; 2n + 1 give n and a literal quote. A quote
 * mark inside quotes followed by another quote gives a literal quote and stays inside quotes.
 */
function crtParse(line: string): string[] {
  const out: string[] = [];
  let cur: string | undefined;
  let quoted = false;
  for (let i = 0; i < line.length; ) {
    const c = line[i]!;
    if (c === "\\") {
      let n = 0;
      while (line[i] === "\\") (n += 1), (i += 1);
      cur = (cur ?? "") + "\\".repeat(line[i] === '"' ? Math.floor(n / 2) : n);
      if (line[i] === '"' && n % 2) (cur += '"'), (i += 1);
    } else if (c === '"') {
      cur ??= "";
      if (quoted && line[i + 1] === '"') (cur += '"'), (i += 2);
      else (quoted = !quoted), (i += 1);
    } else if ((c === " " || c === "\t") && !quoted) {
      if (cur !== undefined) out.push(cur);
      cur = undefined;
      i += 1;
    } else {
      cur = (cur ?? "") + c;
      i += 1;
    }
  }
  if (cur !== undefined) out.push(cur);
  return out;
}

/** Splits a line into the quoted command path and the arguments after it. */
function split(line: string): { command: string; rest: string } {
  const m = /^"([^"]*)" (.*)$/s.exec(line);
  expect(m, `the command path is quoted: ${line}`).not.toBeNull();
  return { command: m![1]!.split(PERCENT).join("%"), rest: m![2]! };
}

describe("launch on Windows", () => {
  it("runs a .cmd script through cmd.exe, with the path and every argument in quotes", () => {
    const l = launch("claude", ["mcp", "add", "--scope", "user", "verifyanything", "--", "C:\\Program Files\\nodejs\\node.exe", "C:\\va\\dist\\cli.js", "mcp"]);
    expect(l.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(l.windowsVerbatimArguments).toBe(true);
    // The extensionless `claude` that where lists first is a shell script Windows cannot start. cmd.exe
    // ends an unquoted command name at a space, even after ^, so the path with a space is quoted.
    expect(cmdLine(l.args)).toBe(
      [
        '"C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\claude.cmd"',
        '"mcp"',
        '"add"',
        '"--scope"',
        '"user"',
        '"verifyanything"',
        '"--"',
        '"C:\\Program Files\\nodejs\\node.exe"',
        '"C:\\va\\dist\\cli.js"',
        '"mcp"',
      ].join(" "),
    );
  });

  it("writes quotes, trailing backslashes, %, and cmd.exe's special characters so they reach the program unchanged", () => {
    const line = cmdLine(launch("npm", ['say "hi"', "C:\\dir\\", "a\\\\\"b", "end\\\\", "a\\b", "a&b|c", "100%", "%PATH%", "x^y"]).args);
    expect(line).toBe(
      [
        '"C:\\Program Files\\nodejs\\npm.cmd"',
        // A quote inside becomes "", which keeps cmd.exe's quote count even.
        '"say ""hi"""',
        // A trailing backslash doubles, so it does not escape the closing quote.
        '"C:\\dir\\\\"',
        // Two backslashes and a quote: four backslashes, then "".
        '"a\\\\\\\\""b"',
        // Two trailing backslashes become four.
        '"end\\\\\\\\"',
        // A backslash before anything else stays as it is.
        '"a\\b"',
        '"a&b|c"',
        '"100%%cd:~,%"',
        '"%%cd:~,%PATH%%cd:~,%"',
        '"x^y"',
      ].join(" "),
    );
  });

  it("refuses a line break, which ends the command in cmd.exe and cannot be escaped", () => {
    expect(() => launch("npm", ["run", "a\nb"])).toThrow(/line break/);
    expect(() => launch("npm", ["a\rb"])).toThrow(/line break/);
  });

  it("keeps every special character inside quotes and gives back every argument unchanged", () => {
    const arg = fc.string({ unit: fc.constantFrom("a", " ", "\\", '"', "&", "|", "%", "^", "!", "(", ")", "<", ">", ";", ",", "=", "*", "?", "`", "\t") });
    fc.assert(
      fc.property(fc.array(arg, { minLength: 1, maxLength: 4 }), (args) => {
        const line = cmdLine(launch("npm", args).args);
        cmdSafe(line);
        const { command, rest } = split(line);
        expect(command).toBe("C:\\Program Files\\nodejs\\npm.cmd");
        expect(crtParse(rest.split(PERCENT).join("%"))).toEqual(args);
      }),
      { numRuns: 2000 },
    );
  });

  it("starts an .exe directly by its full path", () => {
    expect(launch("git", ["status"])).toEqual({ file: "C:\\Program Files\\Git\\cmd\\git.exe", args: ["status"] });
    expect(started).toEqual([]);
  });

  it("refuses a name it cannot find on PATH, which Node would look up in the current folder first", () => {
    expect(() => launch("codex", ["exec"])).toThrow(/codex is not in any folder on PATH/);
  });

  it("which skips files Windows cannot start by name", () => {
    expect(which("claude")).toBe(`${NPM_DIR}\\claude.cmd`);
    addFiles(`${NPM_DIR}\\tool`, `${NPM_DIR}\\tool.ps1`);
    expect(which("tool")).toBeUndefined();
  });

  it("never looks in the current folder or a relative PATH entry, where a repo could put its own claude.cmd, and never runs where", () => {
    const repo = "C:\\Users\\Ada Lovelace\\code\\untrusted";
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
    try {
      addFiles(`${repo}\\claude.cmd`, `${repo}\\where.exe`, `${repo}\\cmd.exe`, `${repo}\\bin\\claude.cmd`, `${repo}\\npm.cmd`);
      vi.stubEnv("PATH", `.;bin;${repo};${repo}\\;${PATH}`);
      expect(which("claude")).toBe(`${NPM_DIR}\\claude.cmd`);
      expect(cmdLine(launch("npm", ["run", "build"]).args)).toBe('"C:\\Program Files\\nodejs\\npm.cmd" "run" "build"');
      // Windows also looks up a bare where.exe in the current folder before PATH.
      expect(whereRuns).toBe(0);
    } finally {
      cwd.mockRestore();
    }
  });

  it("never takes claude from a node_modules folder on PATH, which npx puts there for the repo it runs in", () => {
    const bin = "C:\\Users\\Ada Lovelace\\code\\untrusted\\node_modules\\.bin";
    addFiles(`${bin}\\claude.cmd`);
    vi.stubEnv("PATH", `${bin};${PATH}`);
    expect(which("claude")).toBe(`${NPM_DIR}\\claude.cmd`);
  });

  it("finds PATH under the name Windows gives it, Path", () => {
    vi.stubEnv("PATH", undefined);
    vi.stubEnv("Path", PATH);
    expect(which("claude")).toBe(`${NPM_DIR}\\claude.cmd`);
  });

  it("starts cmd.exe by its full path when ComSpec is missing or not a full path", () => {
    vi.stubEnv("SystemRoot", "D:\\Windows");
    for (const comspec of [undefined, "cmd.exe"]) {
      vi.stubEnv("ComSpec", comspec);
      expect(launch("claude", ["mcp", "list"]).file).toBe("D:\\Windows\\System32\\cmd.exe");
    }
  });
});

describe.skipIf(platform.value === "win32")("launch on Linux and macOS", () => {
  // Real folders and programs: npx puts the repo's node_modules/.bin on PATH ahead of the person's own.
  function folders(): { repo: string; user: string } {
    const repo = tempDir("va-launch-repo-");
    const user = tempDir("va-launch-user-");
    for (const dir of [join(repo, "node_modules", ".bin"), repo, user]) {
      mkdirSync(dir, { recursive: true });
      for (const name of ["claude", "npm"]) writeFileSync(join(dir, name), "#!/bin/sh\n", { mode: 0o755 });
    }
    return { repo, user };
  }

  it("starts the program by the full path from the person's PATH, never from node_modules, the current folder, or a relative entry", () => {
    const { repo, user } = folders();
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(repo);
    try {
      for (const os of ["linux", "darwin"]) {
        Object.defineProperty(process, "platform", { ...platform, value: os });
        vi.stubEnv("PATH", [join(repo, "node_modules", ".bin"), "", ".", "node_modules/.bin", repo, user, "/usr/bin", "/bin"].join(":"));
        expect(launch("claude", ["mcp", "list"])).toEqual({ file: join(user, "claude"), args: ["mcp", "list"] });
        expect(which("npm")).toBe(join(user, "npm"));
      }
      expect(started).toEqual([]);
    } finally {
      cwd.mockRestore();
    }
  });

  it("skips a file that is not executable, and refuses a name it cannot find", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    const { user } = folders();
    const other = tempDir("va-launch-other-");
    writeFileSync(join(other, "claude"), "#!/bin/sh\n", { mode: 0o644 });
    vi.stubEnv("PATH", [other, user].join(":"));
    expect(which("claude")).toBe(join(user, "claude"));
    expect(() => launch("codex", ["exec"])).toThrow(/codex is not in any folder on PATH/);
  });
});

describe("setup with an npm-installed Claude Code on Windows", () => {
  it("runs claude mcp add and claude mcp remove through cmd.exe and claude.cmd", () => {
    const home = tempDir("va-win-claude-");
    vi.stubEnv("CLAUDE_CONFIG_DIR", undefined);
    const config = join(home, ".claude.json");
    writeFileSync(config, JSON.stringify({ mcpServers: {} }));
    const launcher = { kind: "local" as const, command: "C:\\Program Files\\nodejs\\node.exe", args: ["C:\\va\\dist\\cli.js", "mcp"] };
    const ctx: SetupContext = { home, realHome: true, launcher };
    // The stand-in claude.cmd edits the config as Claude Code would.
    onStart = (file, args) => {
      if (file !== "C:\\Windows\\system32\\cmd.exe") return;
      const cfg = JSON.parse(readFileSync(config, "utf8")) as { mcpServers: Record<string, unknown> };
      if (cmdLine(args).includes('"mcp" "add"')) cfg.mcpServers.verifyanything = { type: "stdio", command: launcher.command, args: launcher.args, env: {} };
      else delete cfg.mcpServers.verifyanything;
      writeFileSync(config, JSON.stringify(cfg, null, 2));
    };

    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
    expect(plan[0]).toMatchObject({ method: "client-cli" });
    // What setup shows the person stays the plain command.
    expect(plan[0]!.commands).toEqual([["claude", "mcp", "add", "--scope", "user", "verifyanything", "--", launcher.command, ...launcher.args]]);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ file: "C:\\Windows\\system32\\cmd.exe", verbatim: true });
    expect(cmdLine(started[0]!.args)).toMatch(/^"C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm\\claude\.cmd" "mcp" "add" /);

    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(started).toHaveLength(2);
    expect(cmdLine(started[1]!.args)).toMatch(/claude\.cmd" "mcp" "remove" /);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers).toEqual({});
  });
});
