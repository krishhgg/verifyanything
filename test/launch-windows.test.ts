// Windows starts only .exe and .com files by name. npm installs CLIs such as claude, codex, and npm
// itself as .cmd scripts, which only cmd.exe can run, so execFileSync("claude", ...) fails there with
// ENOENT. These tests run on Linux, so they pretend to be Windows: process.platform says win32, and a
// stand-in `where` answers the way Windows does, listing the extensionless shell script npm writes next
// to the .cmd file first.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { launch, which } from "../src/core/exec.js";
import { applyActions, planSetup, planUninstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});
const spawned = vi.mocked(execFileSync);
const realExecFileSync = (await vi.importActual<typeof import("node:child_process")>("node:child_process")).execFileSync;

afterAll(cleanupTemp);

const NPM_DIR = "C:\\Users\\Ada Lovelace\\AppData\\Roaming\\npm";
/** What `where` prints for each name, as on a Windows machine with Node and an npm-installed Claude Code. */
let onPath: Record<string, string[]> = {};
/** Calls to anything but `where`, which the stand-in answers itself. */
let started: { file: string; args: string[]; verbatim: boolean }[] = [];
/** Runs for a started command other than `where`. */
let onStart: (file: string, args: string[]) => void = () => {};

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  vi.stubEnv("ComSpec", "C:\\Windows\\system32\\cmd.exe");
  vi.stubEnv("PATHEXT", ".COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC");
  onPath = {
    claude: [`${NPM_DIR}\\claude`, `${NPM_DIR}\\claude.cmd`, `${NPM_DIR}\\claude.ps1`],
    npm: ["C:\\Program Files\\nodejs\\npm", "C:\\Program Files\\nodejs\\npm.cmd"],
    git: ["C:\\Program Files\\Git\\cmd\\git.exe"],
  };
  started = [];
  onStart = () => {};
  spawned.mockImplementation(((file: string, args: readonly string[] = [], opts?: { windowsVerbatimArguments?: boolean }) => {
    if (process.platform !== "win32") return realExecFileSync(file, args, opts as never);
    if (file === "where") {
      const found = onPath[args[0]!];
      if (!found) throw Object.assign(new Error("INFO: Could not find files for the given pattern(s)."), { status: 1 });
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
});

/** cmd.exe runs this line: the outer quotes go, `^x` becomes `x`, and `^^` becomes `^`. */
const cmdLine = (args: string[]): string => {
  expect(args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
  expect(args).toHaveLength(4);
  expect(args[3]!.startsWith('"') && args[3]!.endsWith('"')).toBe(true);
  return args[3]!.slice(1, -1);
};

describe("launch on Windows", () => {
  it("runs a .cmd script through cmd.exe, with each argument quoted and escaped for the script's own cmd.exe pass", () => {
    const l = launch("claude", ["mcp", "add", "--scope", "user", "verifyanything", "--", "C:\\Program Files\\nodejs\\node.exe", "C:\\va\\dist\\cli.js", "mcp"]);
    expect(l.file).toBe("C:\\Windows\\system32\\cmd.exe");
    expect(l.windowsVerbatimArguments).toBe(true);
    // The extensionless `claude` that where lists first is a shell script Windows cannot start.
    expect(cmdLine(l.args)).toBe(
      [
        "C:\\Users\\Ada^ Lovelace\\AppData\\Roaming\\npm\\claude.cmd",
        '^^^"mcp^^^"',
        '^^^"add^^^"',
        '^^^"--scope^^^"',
        '^^^"user^^^"',
        '^^^"verifyanything^^^"',
        '^^^"--^^^"',
        '^^^"C:\\Program^^^ Files\\nodejs\\node.exe^^^"',
        '^^^"C:\\va\\dist\\cli.js^^^"',
        '^^^"mcp^^^"',
      ].join(" "),
    );
  });

  it("escapes quotes, trailing backslashes, and cmd.exe's special characters so they reach the program unchanged", () => {
    const line = cmdLine(launch("npm", ['say "hi"', "C:\\dir\\", "a\\\\\"b", "end\\\\", "a\\b", "a&b|c", "100%", "x^y"]).args);
    expect(line).toBe(
      [
        "C:\\Program^ Files\\nodejs\\npm.cmd",
        // say \"hi\" in quotes, for the C runtime's parser.
        '^^^"say^^^ \\^^^"hi\\^^^"^^^"',
        // A trailing backslash doubles, so it does not escape the closing quote.
        '^^^"C:\\dir\\\\^^^"',
        // Two backslashes and a quote: five backslashes, then the quote.
        '^^^"a\\\\\\\\\\^^^"b^^^"',
        // Two trailing backslashes become four.
        '^^^"end\\\\\\\\^^^"',
        // A backslash before anything else stays as it is.
        '^^^"a\\b^^^"',
        '^^^"a^^^&b^^^|c^^^"',
        '^^^"100^^^%^^^"',
        '^^^"x^^^^y^^^"',
      ].join(" "),
    );
  });

  it("gives back every argument unchanged after cmd.exe's two passes and the C runtime's parser", () => {
    // Every special character in the line is escaped, so no quote toggles cmd.exe's quote mode and each
    // pass just turns ^x into x: once for the cmd.exe that starts npm.cmd, once for npm.cmd's own %* line.
    const caretPass = (s: string): string => s.replace(/\^(.)/gs, "$1");
    // The C runtime's rules: 2n backslashes and a quote give n backslashes and toggle quoting; 2n + 1
    // backslashes and a quote give n backslashes and a literal quote; other backslashes stay as they are.
    const crtParse = (line: string): string[] => {
      const out: string[] = [];
      let cur: string | undefined;
      let quoted = false;
      for (let i = 0; i < line.length; ) {
        const c = line[i]!;
        if (c === "\\") {
          let n = 0;
          while (line[i] === "\\") (n += 1), (i += 1);
          if (line[i] === '"') {
            cur = (cur ?? "") + "\\".repeat(Math.floor(n / 2));
            if (n % 2) (cur += '"'), (i += 1);
          } else cur = (cur ?? "") + "\\".repeat(n);
        } else if (c === '"') {
          cur ??= "";
          quoted = !quoted;
          i += 1;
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
    };
    const arg = fc.string({ unit: fc.constantFrom("a", " ", "\\", '"', "&", "|", "%", "^", "!", "(", ")", "<", ">", ";", ",", "*", "?", "`", "\t") });
    fc.assert(
      fc.property(fc.array(arg, { minLength: 1, maxLength: 4 }), (args) => {
        const line = cmdLine(launch("npm", args).args);
        const [, command, rest] = /^((?:\^.|[^ ])*) (.*)$/s.exec(line)!;
        expect(caretPass(command!)).toBe("C:\\Program Files\\nodejs\\npm.cmd");
        expect(crtParse(caretPass(caretPass(rest!)))).toEqual(args);
      }),
      { numRuns: 2000 },
    );
  });

  it("starts an .exe directly by its full path", () => {
    expect(launch("git", ["status"])).toEqual({ file: "C:\\Program Files\\Git\\cmd\\git.exe", args: ["status"] });
    expect(started).toEqual([]);
  });

  it("leaves a name it cannot find as it is, so the error names it", () => {
    expect(launch("codex", ["exec"])).toEqual({ file: "codex", args: ["exec"] });
  });

  it("which skips files Windows cannot start by name", () => {
    expect(which("claude")).toBe(`${NPM_DIR}\\claude.cmd`);
    onPath.tool = [`${NPM_DIR}\\tool`, `${NPM_DIR}\\tool.ps1`];
    expect(which("tool")).toBeUndefined();
  });
});

describe("launch elsewhere", () => {
  it("passes the name and arguments through and never runs where", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(launch("claude", ["mcp", "list"])).toEqual({ file: "claude", args: ["mcp", "list"] });
    Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
    expect(launch("npm", ["run", "build"])).toEqual({ file: "npm", args: ["run", "build"] });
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
      if (cmdLine(args).includes('^^^"add^^^"')) cfg.mcpServers.verifyanything = { type: "stdio", command: launcher.command, args: launcher.args, env: {} };
      else delete cfg.mcpServers.verifyanything;
      writeFileSync(config, JSON.stringify(cfg, null, 2));
    };

    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false });
    expect(plan[0]).toMatchObject({ method: "client-cli" });
    // What setup shows the person stays the plain command.
    expect(plan[0]!.commands).toEqual([["claude", "mcp", "add", "--scope", "user", "verifyanything", "--", launcher.command, ...launcher.args]]);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ file: "C:\\Windows\\system32\\cmd.exe", verbatim: true });
    expect(cmdLine(started[0]!.args)).toMatch(/^C:\\Users\\Ada\^ Lovelace\\AppData\\Roaming\\npm\\claude\.cmd \^\^\^"mcp\^\^\^" \^\^\^"add\^\^\^"/);

    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(started).toHaveLength(2);
    expect(cmdLine(started[1]!.args)).toMatch(/claude\.cmd \^\^\^"mcp\^\^\^" \^\^\^"remove\^\^\^"/);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers).toEqual({});
  });
});
