import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDoctor } from "../src/core/doctor.js";
import { applyActions, clientStatus, ignoredAgentVariables, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Codex keeps its files in $CODEX_HOME and Claude Code in $CLAUDE_CONFIG_DIR when those are set.
// On the real home, setup and doctor must use the same folders the agents read. HOME is a temp
// folder here, so setup takes its real-home path; PATH has no agent CLIs, so setup edits files itself.

afterAll(cleanupTemp);

const ENV = ["HOME", "PATH", "VA_HOME", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
let home = "";
let codexDir = "";
let claudeDir = "";
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  home = tempDir("va-agent-dirs-");
  codexDir = join(home, "codex-home");
  claudeDir = join(home, "claude-config");
  mkdirSync(codexDir);
  mkdirSync(claudeDir);
  mkdirSync(join(home, "bin"));
  process.env.HOME = home;
  process.env.PATH = [join(home, "bin"), "/usr/bin", "/bin"].join(":");
  process.env.CODEX_HOME = codexDir;
  process.env.CLAUDE_CONFIG_DIR = claudeDir;
  delete process.env.GEMINI_CLI_HOME;
  delete process.env.VA_HOME;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

describe.skipIf(process.platform === "win32")("setup on the real home with CODEX_HOME and CLAUDE_CONFIG_DIR set", () => {
  it("writes Codex's server entry and skill into $CODEX_HOME, where Codex reads them, and doctor checks there", () => {
    const ctx = makeContext({ launcher: "local" });
    expect(ctx.realHome).toBe(true);
    const results = applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: true, mcp: true }));
    expect(results.every((r) => r.ok)).toBe(true);
    expect(readFileSync(join(codexDir, "config.toml"), "utf8")).toContain(`[mcp_servers.${SERVER_NAME}]`);
    expect(existsSync(join(codexDir, "skills", "verify-anything", "SKILL.md"))).toBe(true);
    expect(existsSync(join(home, ".codex"))).toBe(false);

    const codex = clientStatus(ctx).find((s) => s.id === "codex")!;
    expect(codex).toMatchObject({ detected: true, detectedBy: codexDir, configPath: join(codexDir, "config.toml"), registration: "ours", skill: "ours", skillCurrent: true });

    expect(applyActions(ctx, planUninstall(ctx, ["codex"])).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(codexDir, "config.toml"))).toBe(false);
    expect(existsSync(join(codexDir, "skills", "verify-anything"))).toBe(false);
    expect(ignoredAgentVariables(ctx)).toEqual([]);
  });

  it("installs the Claude Code skill into $CLAUDE_CONFIG_DIR/skills, next to the .claude.json setup edits", () => {
    const ctx = makeContext({ launcher: "local" });
    const plan = planSetup(ctx, { clients: ["claude-code"], skill: true, mcp: true });
    expect(plan.filter((a) => a.client === "claude-code").map((a) => a.path)).toEqual([join(claudeDir, ".claude.json"), join(claudeDir, "skills", "verify-anything")]);
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(home, ".claude"))).toBe(false);
    const claude = clientStatus(ctx).find((s) => s.id === "claude-code")!;
    expect(claude).toMatchObject({ detected: true, registration: "ours", skill: "ours", skillPath: join(claudeDir, "skills", "verify-anything") });
  });

  it("finds other skills in those folders too", () => {
    for (const dir of [join(codexDir, "skills", "statechart"), join(claudeDir, "skills", "create-verification-skill")]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "SKILL.md"), "x");
    }
    const probes = runDoctor(undefined).probes;
    expect(probes.find((p) => p.id === "skill-statechart")).toMatchObject({ ok: true, detail: join(codexDir, "skills", "statechart") });
    expect(probes.find((p) => p.id === "skill-create-verification-skill")).toMatchObject({ ok: true, detail: join(claudeDir, "skills", "create-verification-skill") });
  });

  it("ignores both variables for a stand-in home, so a test with --home never reaches the person's own agent config", () => {
    const stand = tempDir("va-stand-in-");
    const ctx = makeContext({ home: stand, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["codex", "claude-code"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(stand, ".codex", "config.toml"))).toBe(true);
    expect(existsSync(join(stand, ".codex", "skills", "verify-anything"))).toBe(true);
    expect(existsSync(join(stand, ".claude", "skills", "verify-anything"))).toBe(true);
    expect(existsSync(join(codexDir, "config.toml"))).toBe(false);
    expect(existsSync(join(claudeDir, "skills"))).toBe(false);
    // Setup says so before the plan.
    expect(ignoredAgentVariables(ctx)).toEqual(["CLAUDE_CONFIG_DIR", "CODEX_HOME"]);
  });
});
