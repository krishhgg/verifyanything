import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, SERVER_NAME, type SetupContext } from "../src/setup/clients.js";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup must change the files the agents read, and only those.

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ENV = ["HOME", "USERPROFILE", "PATH", "VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ["VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"] as const) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const servers = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};

// How Claude Code 2.1.332 picks its config file (function sE in its binary), checked with a temp HOME:
// the legacy <config dir>/.config.json when it has content, even if ~/.claude.json exists too. An
// empty legacy file counts only while nothing else is there to read: it loses to an existing
// .claude.json, and a read-only empty one is skipped. A stand-in claude below picks its file this way.
const CLAUDE_PICKS = `function claudeFile(dir, mainDir) {
  const legacy = path.join(dir, ".config.json"), main = path.join(mainDir, ".claude.json");
  let l, m;
  try { l = fs.statSync(legacy); } catch { return main; }
  if (!l.isFile() || (l.size === 0 && (l.mode & 0o222) === 0)) return main;
  try { m = fs.statSync(main); } catch (e) { if (e.code === "ENOENT" || l.size === 0) return legacy; }
  if (l.size === 0) return m.isFile() && m.size === 0 && (m.mode & 0o222) === 0 && m.nlink === 1 ? legacy : main;
  if (m && (!m.isFile() || m.size === 0)) return legacy;
  if (!fs.readdirSync(dir).includes(".config.json")) return main;
  return legacy;
}`;

describe("Claude Code's legacy ~/.claude/.config.json", () => {
  function legacyHome(): { h: string; legacy: string; main: string } {
    const h = tempDir("va-legacy-");
    mkdirSync(join(h, ".claude"), { recursive: true });
    const legacy = join(h, ".claude", ".config.json");
    writeFileSync(legacy, '{\n  "numStartups": 3\n}\n');
    return { h, legacy, main: join(h, ".claude.json") };
  }

  it("setup, doctor, and uninstall use .config.json when it exists", () => {
    const { h, legacy, main } = legacyHome();
    writeFileSync(main, '{\n  "theme": "dark"\n}\n');
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
    expect(plan[0]!.path).toBe(legacy);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    expect(servers(legacy)).toHaveProperty(SERVER_NAME);
    expect(readFileSync(main, "utf8")).toBe('{\n  "theme": "dark"\n}\n');
    expect(clientStatus(ctx).find((s) => s.id === "claude-code")).toMatchObject({ configPath: legacy, registration: "ours" });

    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(legacy, "utf8")).toBe('{\n  "numStartups": 3\n}\n');
  });

  /** Puts a stand-in claude first on PATH, as on a real home with Claude Code installed. */
  function standInClaude(h: string): void {
    const bin = join(h, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "claude"),
      `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
${CLAUDE_PICKS}
const file = claudeFile(process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude"), process.env.CLAUDE_CONFIG_DIR || process.env.HOME);
const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8") || "{}") : {};
const [, , group, verb, , , name, , command, ...args] = process.argv;
cfg.mcpServers ??= {};
if (verb === "add") { if (cfg.mcpServers[name]) process.exit(1); cfg.mcpServers[name] = { type: "stdio", command, args, env: {} }; }
else if (verb === "remove") { if (!cfg.mcpServers[name]) process.exit(1); delete cfg.mcpServers[name]; }
fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
`,
      { mode: 0o755 },
    );
    process.env.HOME = h;
    process.env.PATH = [bin, "/usr/bin", "/bin"].join(":");
  }
  const realHome = (h: string): SetupContext => ({ home: h, realHome: true, launcher: { kind: "local", command: "/usr/bin/node", args: ["/opt/verifyanything/dist/cli.js", "mcp"] } });

  it("reads back what `claude mcp add` wrote to .config.json on a real home", () => {
    if (process.platform === "win32") return;
    const { h, legacy, main } = legacyHome();
    standInClaude(h);
    const ctx = realHome(h);
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
    expect(plan[0]).toMatchObject({ method: "client-cli", path: legacy });
    expect(applyActions(ctx, plan).map((r) => [r.ok, r.message])).toEqual([[true, expect.stringMatching(/^done/)]]);
    expect(existsSync(main)).toBe(false);
    expect(planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true })[0]!.upToDate).toBe(true);
    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(servers(legacy)).not.toHaveProperty(SERVER_NAME);
  });

  // An empty .config.json turns up in practice: Claude Code's sandbox denies writes to it, and its doctor
  // warns about empty read-only files killed sessions leave. Writing setup's entry into one gives it
  // content, so Claude Code moves to it and stops reading the person's .claude.json.
  const MINE = '{\n  "hasCompletedOnboarding": true,\n  "mcpServers": {\n    "mine": { "type": "stdio", "command": "/bin/true", "args": [], "env": {} }\n  }\n}\n';

  it("edits .claude.json, not an empty .config.json beside it, so Claude Code keeps reading .claude.json", () => {
    for (const mode of [0o644, 0o444]) {
      const h = tempDir("va-legacy-empty-");
      mkdirSync(join(h, ".claude"));
      const legacy = join(h, ".claude", ".config.json");
      const main = join(h, ".claude.json");
      writeFileSync(legacy, "", { mode });
      writeFileSync(main, MINE);
      const ctx = makeContext({ home: h, launcher: "local" });
      const plan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
      expect(plan[0]!.path).toBe(main);
      expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
      expect(statSync(legacy).size).toBe(0);
      expect(Object.keys(servers(main))).toEqual(["mine", SERVER_NAME]);
      expect(clientStatus(ctx).find((s) => s.id === "claude-code")).toMatchObject({ configPath: main, registration: "ours" });
      expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
      expect(readFileSync(main, "utf8")).toBe(MINE);
      expect(statSync(legacy).size).toBe(0);
    }
  });

  it("picks the file Claude Code reads for each kind of empty or read-only file", () => {
    const cases: { name: string; legacy?: [string, number]; main?: [string, number]; picks: "legacy" | "main" }[] = [
      { name: "an empty read-only .config.json, no .claude.json", legacy: ["", 0o444], picks: "main" },
      { name: "an empty .config.json, no .claude.json", legacy: ["", 0o644], picks: "legacy" },
      { name: "an empty .config.json beside an empty read-only .claude.json", legacy: ["", 0o644], main: ["", 0o444], picks: "legacy" },
      { name: "a .config.json with content beside an empty .claude.json", legacy: ["{}\n", 0o644], main: ["", 0o644], picks: "legacy" },
      { name: "a .config.json with content but no servers, beside .claude.json", legacy: ["{}\n", 0o644], main: [MINE, 0o644], picks: "legacy" },
    ];
    for (const c of cases) {
      const h = tempDir("va-legacy-pick-");
      mkdirSync(join(h, ".claude"));
      const legacy = join(h, ".claude", ".config.json");
      const main = join(h, ".claude.json");
      if (c.legacy) writeFileSync(legacy, c.legacy[0], { mode: c.legacy[1] });
      if (c.main) writeFileSync(main, c.main[0], { mode: c.main[1] });
      const ctx = makeContext({ home: h, launcher: "local" });
      expect([c.name, planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true })[0]!.path]).toEqual([c.name, c.picks === "legacy" ? legacy : main]);
    }
  });

  it("through `claude mcp add`, reports the entry in .claude.json and uninstall removes it, with an empty .config.json beside it", () => {
    if (process.platform === "win32") return;
    const h = tempDir("va-legacy-cli-");
    mkdirSync(join(h, ".claude"));
    const legacy = join(h, ".claude", ".config.json");
    const main = join(h, ".claude.json");
    writeFileSync(legacy, "");
    writeFileSync(main, MINE);
    standInClaude(h);
    const ctx = realHome(h);
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
    expect(plan[0]).toMatchObject({ method: "client-cli", path: main });
    expect(applyActions(ctx, plan).map((r) => [r.ok, r.message])).toEqual([[true, expect.stringMatching(/^done/)]]);
    expect(statSync(legacy).size).toBe(0);
    expect(servers(main)).toHaveProperty(SERVER_NAME);
    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => [r.ok, r.message])).toEqual([[true, expect.stringMatching(/^removed/)]]);
    expect(Object.keys(servers(main))).toEqual(["mine"]);
  });

  it("ignores a folder named .config.json, as Claude Code does", () => {
    const h = tempDir("va-legacy-dir-");
    mkdirSync(join(h, ".claude", ".config.json"), { recursive: true });
    const ctx = makeContext({ home: h, launcher: "local" });
    expect(planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true })[0]!.path).toBe(join(h, ".claude.json"));
  });
});

describe("the home setup acts on", () => {
  const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
    const all: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["VA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME"]) delete all[k];
    return spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...all, ...env } });
  };

  it("refuses an empty --home and writes nothing in the current folder", () => {
    const cwd = tempDir("va-cwd-");
    const r = run(cwd, ["setup", "--home", "", "--client", "cursor", "--yes"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/--home needs a folder/);
    expect(readdirSync(cwd)).toEqual([]);
  });

  it("treats an empty VA_HOME as unset", () => {
    const fake = tempDir("va-realhome-");
    process.env.HOME = fake;
    process.env.USERPROFILE = fake;
    process.env.VA_HOME = "";
    const ctx = makeContext({ launcher: "local" });
    expect(ctx).toMatchObject({ home: fake, realHome: true });
    expect(runDoctor(undefined).clients[0]!.configPath.startsWith(fake)).toBe(true);
  });

  it("refuses a --home or VA_HOME folder that does not exist, and creates nothing", () => {
    const cwd = tempDir("va-cwd-");
    const missing = join(cwd, "hoem");
    for (const [args, env] of [
      [["setup", "--home", missing, "--client", "codex", "--yes"], {}],
      [["uninstall", "--yes"], { VA_HOME: missing }],
      [["doctor", "--home", missing], {}],
    ] as const) {
      const r = run(cwd, [...args], env);
      expect(r.status).toBe(2);
      expect(r.stderr).toContain(`No folder at ${missing}`);
    }
    expect(existsSync(missing)).toBe(false);
  });

  it("knows the real home however its path is spelled", () => {
    const fake = tempDir("va-realhome-");
    process.env.HOME = fake;
    process.env.USERPROFILE = fake;
    process.env.CODEX_HOME = join(fake, "codex-elsewhere");
    for (const spelled of [fake, `${fake}/`, join(fake, ".", "x", "..")]) {
      const ctx = makeContext({ home: spelled, launcher: "local" });
      expect(ctx.realHome).toBe(true);
      expect(planSetup(ctx, { clients: ["codex"], skill: false, mcp: true })[0]!.path).toBe(join(fake, "codex-elsewhere", "config.toml"));
    }
  });
});
