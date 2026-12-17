import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyActions, clientStatus, planSetup, planUninstall, resolveLauncher, SERVER_NAME, type NodeInstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// On Windows, an MCP client starts its command as a program, and Windows looks a bare name up in the
// folder the agent starts in before PATH, so a repo could ship its own cmd.exe or node.cmd. Setup
// writes full paths: Node, and the copy of this package it keeps in %LOCALAPPDATA%. Older versions of
// setup wrote npx; setup still knows those entries as its own and moves them to the copy.
// These tests run anywhere: process.platform says win32, as in test/launch-windows.test.ts, and a
// stand-in file system answers for Windows paths such as C:\Program Files\nodejs\node.exe.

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
/** Where npm keeps npx's script, next to npx.cmd. */
const npxScript = (dir: string): string => `${dir}\\node_modules\\npm\\bin\\npx-cli.js`;
/** A Node install as the Windows installer lays it out: node.exe, npx.cmd, and npm's scripts. */
const nodeInstall = (dir: string): string[] => [`${dir}\\node.exe`, `${dir}\\npx.cmd`, npxScript(dir)];
const addFiles = (...paths: string[]): void => paths.forEach((p) => files.add(p.toLowerCase()));
/** Files on the pretend Windows machine, by lower-case path, since NTFS ignores case. */
let files = new Set<string>();
/** Folder links on the pretend machine, such as the one fnm puts on PATH for each shell. */
let links = new Map<string, string>();
const realTempPrefixes = [...new Set([tmpdir(), real.realpathSync.native(tmpdir())].map((d) => `${d.toLowerCase().replace(/\\+$/, "")}\\`))];
const windowsPath = (p: unknown): p is string =>
  typeof p === "string" && /^[A-Za-z]:\\/.test(p) && !realTempPrefixes.some((prefix) => p.toLowerCase().startsWith(prefix));
const enoent = (p: string): Error => Object.assign(new Error(`ENOENT: no such file or directory, '${p}'`), { code: "ENOENT" });
const resolveLinks = (p: string): string => {
  for (const [link, target] of links) if (p.toLowerCase().startsWith(`${link.toLowerCase()}\\`)) return target + p.slice(link.length);
  return p;
};

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
beforeEach(() => {
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  files = new Set([...nodeInstall(NODE_DIR), COMSPEC].map((f) => f.toLowerCase()));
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

/** Node as the Windows installer puts it, with that folder on PATH. */
const win = (execPath: string, env: NodeJS.ProcessEnv = {}, cwd = "C:\\Users\\Ada"): NodeInstall => ({
  execPath,
  env: { ComSpec: COMSPEC, PATH: `C:\\Windows\\system32;${NODE_DIR}`, PATHEXT: ".COM;.EXE;.BAT;.CMD", ...env },
  home: "C:\\Users\\Ada",
  platform: "win32",
  cwd,
});

const NPX_ARGS = ["-y", "verifyanything@latest", "mcp"];
const VERSION = (JSON.parse(real.readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as { version: string }).version;
/** The script of the copy setup keeps for Ada, in her local app data folder. */
const COPY_SCRIPT = `C:\\Users\\Ada\\AppData\\Local\\verifyanything\\${VERSION}\\dist\\cli.js`;
const ADA = { home: "C:\\Users\\Ada", realHome: true };

describe("the launcher setup writes on Windows", () => {
  it("starts the copy setup keeps with Node, both by full path and with no cmd.exe", () => {
    expect(resolveLauncher("copy", win(`${NODE_DIR}\\node.exe`), ADA)).toMatchObject({ kind: "copy", command: `${NODE_DIR}\\node.exe`, args: [COPY_SCRIPT, "mcp"] });
    expect(resolveLauncher("copy", win(`${NODE_DIR}\\node.exe`, { LOCALAPPDATA: "D:\\Data" }), ADA).args[0]).toBe(`D:\\Data\\verifyanything\\${VERSION}\\dist\\cli.js`);
    // A stand-in home ignores LOCALAPPDATA.
    expect(resolveLauncher("copy", win(`${NODE_DIR}\\node.exe`, { LOCALAPPDATA: "D:\\Data" }), { home: "E:\\stand-in", realHome: false }).args[0]).toBe(`E:\\stand-in\\AppData\\Local\\verifyanything\\${VERSION}\\dist\\cli.js`);
  });

  it("starts Node from a folder whose name cmd.exe would misread, such as Program Files (x86), with no cmd.exe", () => {
    for (const dir of ["C:\\Program Files (x86)\\nodejs", "C:\\Tools\\Node (LTS)", "D:\\R&D\\node"]) {
      addFiles(...nodeInstall(dir));
      expect(resolveLauncher("copy", win(`${dir}\\node.exe`, { PATH: dir }), ADA)).toMatchObject({ command: `${dir}\\node.exe`, args: [COPY_SCRIPT, "mcp"] });
    }
  });

  it("runs a .cmd or .bat Node through cmd.exe /c, and an .exe directly", () => {
    const cmd = resolveLauncher("local", win("C:\\Users\\Ada\\scoop\\shims\\node.cmd"));
    expect(cmd.command).toBe(COMSPEC);
    expect(cmd.args.slice(0, 2)).toEqual(["/c", "C:\\Users\\Ada\\scoop\\shims\\node.cmd"]);
    expect(cmd.args.at(-1)).toBe("mcp");
    expect(resolveLauncher("local", win("C:\\tools\\node.BAT")).args.slice(0, 2)).toEqual(["/c", "C:\\tools\\node.BAT"]);
    expect(resolveLauncher("local", win(`${NODE_DIR}\\node.exe`)).command).toBe(`${NODE_DIR}\\node.exe`);
  });

  it("refuses a .cmd Node that cmd.exe would misread, and says what to do", () => {
    expect(resolveLauncher("copy", win("C:\\Tools\\Node (LTS)\\node.cmd"), ADA).problem).toMatch(/cannot start C:\\Tools\\Node \(LTS\)\\node\.cmd .*cmd\.exe misreads.*rerun setup/s);
  });

  it("takes cmd.exe from SystemRoot when ComSpec is missing or not a full path", () => {
    const node = "C:\\Tools\\node.cmd";
    expect(resolveLauncher("local", win(node, { ComSpec: "cmd.exe", SystemRoot: "D:\\Windows" })).command).toBe("D:\\Windows\\System32\\cmd.exe");
    expect(resolveLauncher("local", win(node, { ComSpec: undefined, SystemRoot: undefined })).command).toBe("C:\\Windows\\System32\\cmd.exe");
  });

  it("starts the copy with Node on Linux and macOS too, never npx", () => {
    Object.defineProperty(process, "platform", { ...platform, value: "linux" });
    expect(resolveLauncher("copy", { execPath: "/usr/bin/node", env: {}, home: "/home/ada", platform: "linux" }, { home: "/home/ada", realHome: true })).toMatchObject({
      kind: "copy",
      command: "/usr/bin/node",
      args: [`/home/ada/.local/share/verifyanything/${VERSION}/dist/cli.js`, "mcp"],
    });
  });
});

describe("setup and uninstall with full paths on Windows", () => {
  const FULL = { command: `${NODE_DIR}\\node.exe`, args: [COPY_SCRIPT, "mcp"] };
  // The copy itself is not made here: these tests are about the entry, on a pretend Windows machine.
  const launcher: SetupContext["launcher"] = { kind: "copy", ...FULL };
  function home(entry?: unknown): { h: string; path: string; ctx: SetupContext } {
    const h = tempDir("va-win-launch-");
    mkdirSync(join(h, ".cursor"), { recursive: true });
    const path = join(h, ".cursor", "mcp.json");
    if (entry) writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2));
    addFiles(COPY_SCRIPT);
    return { h, path, ctx: { home: h, realHome: false, launcher } };
  }
  const entryOf = (path: string): unknown => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, unknown> }).mcpServers[SERVER_NAME];
  const cursor = (ctx: SetupContext) => clientStatus(ctx).find((c) => c.id === "cursor");

  it("writes full paths to Node and the copy, knows the entry as its own on the next run, and uninstall removes it", () => {
    const { path, ctx } = home();
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })).map((r) => r.ok)).toEqual([true]);
    expect(entryOf(path)).toEqual(FULL);
    expect(planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })[0]!.upToDate).toBe(true);
    expect(cursor(ctx)).toMatchObject({ registration: "ours", commandMissing: undefined, throughNpx: undefined });
    // Doctor says when the copy is gone.
    files.delete(COPY_SCRIPT.toLowerCase());
    expect(cursor(ctx)).toMatchObject({ registration: "ours", commandMissing: COPY_SCRIPT });
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).map((r) => r.ok)).toEqual([true]);
  });

  it.each([
    ["a bare npx entry", { command: "npx", args: NPX_ARGS, env: { TOKEN: "t" } }],
    ["the cmd /c npx entry", { command: "cmd", args: ["/c", "npx", ...NPX_ARGS], env: { TOKEN: "t" } }],
    ["the entry that starts npx's own script with Node", { command: `${NODE_DIR}\\node.exe`, args: [npxScript(NODE_DIR), ...NPX_ARGS], env: { TOKEN: "t" } }],
  ])("knows %s an older setup wrote, says it runs npx, and moves it to the copy, keeping the person's settings", (_, old) => {
    const { path, ctx } = home(old);
    expect(cursor(ctx)).toMatchObject({ registration: "ours", throughNpx: true });
    const [plan] = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect([plan!.blocked, plan!.upToDate]).toEqual([undefined, undefined]);
    expect(plan!.summary).toContain(`Update the "${SERVER_NAME}" MCP server for Cursor: ${NODE_DIR}\\node.exe ${COPY_SCRIPT} mcp`);
    applyActions(ctx, [plan!]);
    expect(entryOf(path)).toEqual({ ...FULL, env: { TOKEN: "t" } });
    expect(cursor(ctx)).toMatchObject({ registration: "ours", throughNpx: undefined });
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
    expect(planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })[0]!.blocked).toMatch(/did not create/);
    expect(planUninstall(ctx, ["cursor"])).toEqual([]);
  });
});
