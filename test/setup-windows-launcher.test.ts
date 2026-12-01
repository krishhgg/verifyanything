import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, planSetup, planUninstall, resolveLauncher, SERVER_NAME, type NodeInstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// On Windows, npx is npx.cmd, a script only cmd.exe runs. An MCP client starts its command as a
// program, so a bare "npx" fails there, and Claude Code's docs register stdio servers as `cmd /c npx`.
// Windows also looks a bare name up in the folder the agent starts in before PATH, so a repo could ship
// its own cmd.exe or npx.cmd. Setup writes full paths for both.
// These tests run anywhere: process.platform says win32, as in test/launch-windows.test.ts, and a
// stand-in file system answers for Windows paths such as C:\Program Files\nodejs\npx.cmd.

vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    existsSync: vi.fn(real.existsSync),
    statSync: vi.fn(real.statSync),
    realpathSync: Object.assign(vi.fn(real.realpathSync), { native: real.realpathSync.native }),
  };
});
const real = await vi.importActual<typeof import("node:fs")>("node:fs");

afterAll(cleanupTemp);

const NODE_DIR = "C:\\Program Files\\nodejs";
const COMSPEC = "C:\\Windows\\system32\\cmd.exe";
/** Files on the pretend Windows machine, by lower-case path, since NTFS ignores case. */
let files = new Set<string>();
/** Folder links on the pretend machine, such as the one fnm puts on PATH for each shell. */
let links = new Map<string, string>();
const windowsPath = (p: unknown): p is string => typeof p === "string" && /^[A-Za-z]:\\/.test(p);
const enoent = (p: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
const resolveLinks = (p: string): string => {
  for (const [link, target] of links) if (p.toLowerCase().startsWith(`${link.toLowerCase()}\\`)) return target + p.slice(link.length);
  return p;
};

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  files = new Set([`${NODE_DIR}\\node.exe`, `${NODE_DIR}\\npx.cmd`, COMSPEC].map((f) => f.toLowerCase()));
  links = new Map();
  vi.mocked(existsSync).mockImplementation((p) => (windowsPath(p) ? files.has(resolveLinks(p).toLowerCase()) : real.existsSync(p)));
  vi.mocked(statSync).mockImplementation(((p: string, opts?: { throwIfNoEntry?: boolean }) => {
    if (!windowsPath(p)) return real.statSync(p, opts);
    if (files.has(resolveLinks(p).toLowerCase())) return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
    if (opts?.throwIfNoEntry === false) return undefined;
    throw enoent(p);
  }) as typeof statSync);
  vi.mocked(realpathSync).mockImplementation(((p: string, opts?: unknown) => {
    if (!windowsPath(p)) return real.realpathSync(p, opts as never);
    const target = resolveLinks(p);
    if (!files.has(target.toLowerCase())) throw enoent(p);
    return target;
  }) as typeof realpathSync);
});
afterEach(() => Object.defineProperty(process, "platform", platform));

/** Node as the Windows installer puts it, with npx.cmd next to it and that folder on PATH. */
const win = (execPath: string, env: NodeJS.ProcessEnv = {}, cwd = "C:\\Users\\Ada"): NodeInstall => ({
  execPath,
  env: { ComSpec: COMSPEC, PATH: `C:\\Windows\\system32;${NODE_DIR}`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ...env },
  home: "C:\\Users\\Ada",
  platform: "win32",
  cwd,
});

const NPX_ARGS = ["-y", "verifyanything@latest", "mcp"];

describe("the launcher setup writes on Windows", () => {
  it("runs npx.cmd through cmd.exe /c, both by full path", () => {
    expect(resolveLauncher("npx", win(`${NODE_DIR}\\node.exe`))).toEqual({ kind: "npx", command: COMSPEC, args: ["/c", `${NODE_DIR}\\npx.cmd`, ...NPX_ARGS] });
  });

  it("never takes npx from the folder setup runs in or from a relative PATH entry, where a repo could put its own", () => {
    const repo = "C:\\Users\\Ada\\code\\untrusted";
    for (const f of [`${repo}\\npx.cmd`, `${repo}\\cmd.exe`, `${repo}\\bin\\npx.cmd`, `${repo}\\node_modules\\.bin\\npx.cmd`]) files.add(f.toLowerCase());
    const env = { PATH: `.;bin;node_modules\\.bin;${repo};${repo}\\;C:\\Windows\\system32;${NODE_DIR}` };
    expect(resolveLauncher("npx", win(`${NODE_DIR}\\node.exe`, env, repo))).toEqual({ kind: "npx", command: COMSPEC, args: ["/c", `${NODE_DIR}\\npx.cmd`, ...NPX_ARGS] });
    // The PATH variable is named Path on Windows, and a copy of process.env keeps that name.
    const { PATH: _, ...rest } = win(`${NODE_DIR}\\node.exe`).env;
    expect(resolveLauncher("npx", { ...win(`${NODE_DIR}\\node.exe`, {}, repo), env: { ...rest, Path: env.PATH } }).args[1]).toBe(`${NODE_DIR}\\npx.cmd`);
  });

  it("takes cmd.exe from SystemRoot when ComSpec is missing or not a full path", () => {
    const node = `${NODE_DIR}\\node.exe`;
    expect(resolveLauncher("npx", win(node, { ComSpec: "cmd.exe", SystemRoot: "D:\\Windows" })).command).toBe("D:\\Windows\\System32\\cmd.exe");
    expect(resolveLauncher("npx", win(node, { ComSpec: undefined, SystemRoot: undefined })).command).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("starts an npx.exe, as Volta installs it, directly by its full path", () => {
    const volta = "C:\\Users\\Ada\\AppData\\Local\\Volta\\bin";
    files.add(`${volta}\\npx.exe`.toLowerCase());
    expect(resolveLauncher("npx", win(`${volta}\\node.exe`, { PATH: `${volta};${NODE_DIR}` }))).toEqual({ kind: "npx", command: `${volta}\\npx.exe`, args: NPX_ARGS });
  });

  it("follows the folder fnm puts on PATH for one shell to the Node install it links to", () => {
    const shell = "C:\\Users\\Ada\\AppData\\Local\\fnm_multishells\\1234_1700000000000";
    const install = "C:\\Users\\Ada\\AppData\\Roaming\\fnm\\node-versions\\v24.1.0\\installation";
    links.set(shell, install);
    files.add(`${install}\\npx.cmd`.toLowerCase());
    expect(resolveLauncher("npx", win(`${shell}\\node.exe`, { PATH: shell })).args[1]).toBe(`${install}\\npx.cmd`);
  });

  it("runs any other .cmd or .bat launcher through cmd.exe /c, and an .exe directly", () => {
    const cmd = resolveLauncher("local", win("C:\\Users\\Ada\\scoop\\shims\\node.cmd"));
    expect(cmd.command).toBe(COMSPEC);
    expect(cmd.args.slice(0, 2)).toEqual(["/c", "C:\\Users\\Ada\\scoop\\shims\\node.cmd"]);
    expect(cmd.args.at(-1)).toBe("mcp");
    expect(resolveLauncher("local", win("C:\\tools\\node.BAT")).args.slice(0, 2)).toEqual(["/c", "C:\\tools\\node.BAT"]);
    expect(resolveLauncher("local", win(`${NODE_DIR}\\node.exe`)).command).toBe(`${NODE_DIR}\\node.exe`);
  });

  it("stays plain npx elsewhere", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(resolveLauncher("npx", { execPath: "/usr/bin/node", env: {}, home: "/home/ada", platform: "linux" })).toEqual({ kind: "npx", command: "npx", args: NPX_ARGS });
  });
});

describe("setup and uninstall with the cmd.exe /c form on Windows", () => {
  const FULL = { command: COMSPEC, args: ["/c", `${NODE_DIR}\\npx.cmd`, ...NPX_ARGS] };
  const npx = (env?: NodeJS.ProcessEnv): SetupContext["launcher"] => resolveLauncher("npx", win(`${NODE_DIR}\\node.exe`, env));
  function home(entry?: unknown): { h: string; path: string; ctx: SetupContext } {
    const h = tempDir("va-win-launch-");
    mkdirSync(join(h, ".cursor"), { recursive: true });
    const path = join(h, ".cursor", "mcp.json");
    if (entry) writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2));
    return { h, path, ctx: { home: h, realHome: false, launcher: npx() } };
  }
  const entryOf = (path: string): unknown => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers[SERVER_NAME];

  it("writes full paths to cmd.exe and npx.cmd, knows the entry as its own on the next run, and uninstall removes it", () => {
    const { path, ctx } = home();
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false })).map((r) => r.ok)).toEqual([true]);
    expect(entryOf(path)).toEqual(FULL);
    expect(planSetup(ctx, { clients: ["cursor"], skill: false })[0]!.upToDate).toBe(true);
    expect(clientStatus(ctx).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandMissing: undefined });
    // Doctor reads the path inside cmd.exe /c, and says when Node's folder is gone.
    files.delete(`${NODE_DIR}\\npx.cmd`.toLowerCase());
    expect(clientStatus(ctx).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandMissing: `${NODE_DIR}\\npx.cmd` });
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).map((r) => r.ok)).toEqual([true]);
  });

  it("updates a bare npx entry from an older setup to full paths, keeping the person's settings", () => {
    const { path, ctx } = home({ command: "npx", args: NPX_ARGS, env: { TOKEN: "t" } });
    const [plan] = planSetup(ctx, { clients: ["cursor"], skill: false });
    expect(plan!.blocked).toBeUndefined();
    expect(plan!.summary).toContain(`Update the "${SERVER_NAME}" MCP server for Cursor: ${COMSPEC} /c ${NODE_DIR}\\npx.cmd -y verifyanything@latest mcp`);
    applyActions(ctx, [plan!]);
    expect(entryOf(path)).toEqual({ ...FULL, env: { TOKEN: "t" } });
  });

  it("updates the bare cmd /c npx entry an earlier setup wrote to full paths", () => {
    const { path, ctx } = home({ command: "cmd", args: ["/c", "npx", ...NPX_ARGS] });
    expect(clientStatus(ctx).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours" });
    const [plan] = planSetup(ctx, { clients: ["cursor"], skill: false });
    expect([plan!.blocked, plan!.upToDate]).toEqual([undefined, undefined]);
    applyActions(ctx, [plan!]);
    expect(entryOf(path)).toEqual(FULL);
  });

  it("refuses to register a bare npx when it cannot find npx on PATH, and says what to do", () => {
    const { path, ctx } = home();
    const blind: SetupContext = { ...ctx, launcher: npx({ PATH: "C:\\Windows\\system32" }) };
    const [plan] = planSetup(blind, { clients: ["cursor"], skill: false });
    expect(plan!.blocked).toMatch(/could not find npx in a folder on your PATH.*Install Node\.js/s);
    expect(applyActions(blind, [plan!]).map((r) => r.ok)).toEqual([false]);
    expect(real.existsSync(path)).toBe(false);
  });

  it("counts a cmd /c entry that starts this package through a .cmd Node as its own, and finds a missing one", () => {
    const script = join(tempDir("va-win-pkg-"), "dist", "cli.js");
    mkdirSync(join(script, ".."), { recursive: true });
    writeFileSync(script, "");
    const gone = "C:\\Users\\Ada\\old-node\\node.cmd";
    const { ctx } = home({ command: "cmd", args: ["/c", gone, script, "mcp"] });
    const local: SetupContext = { ...ctx, launcher: { kind: "local", command: COMSPEC, args: ["/c", "C:\\Users\\Ada\\scoop\\shims\\node.cmd", script, "mcp"] } };
    expect(clientStatus(local).find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandMissing: gone });
  });

  it("leaves a cmd /c entry the person wrote for another server alone", () => {
    const { ctx } = home({ command: "cmd", args: ["/c", "my-server.cmd", "--stdio"] });
    expect(planSetup(ctx, { clients: ["cursor"], skill: false })[0]!.blocked).toMatch(/did not create/);
    expect(planUninstall(ctx, ["cursor"])).toEqual([]);
  });
});
