import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, SERVER_NAME, type SetupContext } from "../src/setup/clients.js";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup must change the files the agents read, and only those.

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ENV = ["HOME", "PATH", "VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ["VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const servers = (path: string) => (JSON.parse(readFileSync(path, "utf8")) as { mcpServers?: Record<string, unknown> }).mcpServers ?? {};

// Claude Code 2.x reads and writes user MCP servers in <config dir>/.config.json when that file exists,
// even when ~/.claude.json exists too. Checked against claude 2.1.332 with a temp HOME.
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
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false });
    expect(plan[0]!.path).toBe(legacy);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    expect(servers(legacy)).toHaveProperty(SERVER_NAME);
    expect(readFileSync(main, "utf8")).toBe('{\n  "theme": "dark"\n}\n');
    expect(clientStatus(ctx).find((s) => s.id === "claude-code")).toMatchObject({ configPath: legacy, registration: "ours" });

    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(legacy, "utf8")).toBe('{\n  "numStartups": 3\n}\n');
  });

  it("reads back what `claude mcp add` wrote to .config.json on a real home", () => {
    if (process.platform === "win32") return;
    const { h, legacy, main } = legacyHome();
    // A stand-in claude that picks its file the way Claude Code does.
    const bin = join(h, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "claude"),
      `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const dir = process.env.CLAUDE_CONFIG_DIR || path.join(process.env.HOME, ".claude");
const legacy = path.join(dir, ".config.json");
const file = fs.existsSync(legacy) && fs.statSync(legacy).isFile() ? legacy : path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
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
    const ctx: SetupContext = { home: h, realHome: true, launcher: { kind: "local", command: "/usr/bin/node", args: ["/opt/verifyanything/dist/cli.js", "mcp"] } };
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: false });
    expect(plan[0]).toMatchObject({ method: "client-cli", path: legacy });
    expect(applyActions(ctx, plan).map((r) => [r.ok, r.message])).toEqual([[true, expect.stringMatching(/^done/)]]);
    expect(existsSync(main)).toBe(false);
    expect(planSetup(ctx, { clients: ["claude-code"], skill: false })[0]!.upToDate).toBe(true);
    expect(applyActions(ctx, planUninstall(ctx, ["claude-code"])).map((r) => r.ok)).toEqual([true]);
    expect(servers(legacy)).not.toHaveProperty(SERVER_NAME);
  });

  it("ignores a folder named .config.json, as Claude Code does", () => {
    const h = tempDir("va-legacy-dir-");
    mkdirSync(join(h, ".claude", ".config.json"), { recursive: true });
    const ctx = makeContext({ home: h, launcher: "local" });
    expect(planSetup(ctx, { clients: ["claude-code"], skill: false })[0]!.path).toBe(join(h, ".claude.json"));
  });
});

describe("the home setup acts on", () => {
  const run = (cwd: string, args: string[], env: NodeJS.ProcessEnv = {}) => {
    const all: NodeJS.ProcessEnv = { ...process.env };
    for (const k of ["VA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR"]) delete all[k];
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
    process.env.CODEX_HOME = join(fake, "codex-elsewhere");
    for (const spelled of [fake, `${fake}/`, join(fake, ".", "x", "..")]) {
      const ctx = makeContext({ home: spelled, launcher: "local" });
      expect(ctx.realHome).toBe(true);
      expect(planSetup(ctx, { clients: ["codex"], skill: false })[0]!.path).toBe(join(fake, "codex-elsewhere", "config.toml"));
    }
  });
});
