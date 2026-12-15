import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, SERVER_NAME, stableNodePath } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

function fakeHome(): string {
  const home = tempDir("va-home-");
  mkdirSync(join(home, ".claude"), { recursive: true });
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(join(home, ".cursor"), { recursive: true });
  writeFileSync(join(home, ".claude.json"), JSON.stringify({ numStartups: 4, mcpServers: { other: { command: "other" } } }, null, 2));
  writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5"\n\n[mcp_servers.aws]\ncommand = "aws-mcp"\nargs = []\n');
  return home;
}

describe("setup", () => {
  it("detects agents in a stand-in home without probing the real machine", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "local" });
    expect(ctx.realHome).toBe(false);
    const status = clientStatus(ctx);
    expect(status.map((s) => [s.id, s.detected, s.registration])).toEqual([
      ["claude-code", true, "none"],
      ["codex", true, "none"],
      ["cursor", true, "none"],
      ["gemini-cli", false, "none"],
    ]);
  });

  it("registers the MCP server and installs the skill for each client, keeping other config", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "local" });
    const actions = planSetup(ctx, { clients: ["claude-code", "codex", "cursor"], skill: true, mcp: true });
    expect(actions.map((a) => [a.client, a.kind, a.method])).toEqual([
      ["server", "install-launcher", "write-file"],
      ["claude-code", "register-mcp", "edit-json"],
      ["codex", "register-mcp", "edit-toml"],
      ["cursor", "register-mcp", "edit-json"],
      ["claude-code", "install-skill", "copy-dir"],
      ["codex", "install-skill", "copy-dir"],
      ["cursor", "install-skill", "copy-dir"],
    ]);
    const results = applyActions(ctx, actions);
    expect(results.every((r) => r.ok)).toBe(true);

    const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claude.numStartups).toBe(4);
    expect(claude.mcpServers.other).toEqual({ command: "other" });
    expect(claude.mcpServers[SERVER_NAME].command).toBe(stableNodePath());
    expect(claude.mcpServers[SERVER_NAME].args.at(-1)).toBe("mcp");
    expect(existsSync(join(home, ".claude.json.va.backup"))).toBe(true);

    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).toContain('model = "gpt-5"');
    expect(toml).toContain("[mcp_servers.aws]");
    expect(toml).toContain(`[mcp_servers.${SERVER_NAME}]`);
    expect(toml).toContain("tool_timeout_sec = 1800");

    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers[SERVER_NAME].args.at(-1)).toBe("mcp");

    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) {
      expect(existsSync(join(home, dir, "verify-anything", "SKILL.md"))).toBe(true);
      expect(existsSync(join(home, dir, "verify-anything", ".verifyanything.json"))).toBe(true);
    }

    // A second run changes nothing.
    const again = planSetup(ctx, { clients: ["claude-code", "codex", "cursor"], skill: true, mcp: true });
    expect(again.every((a) => a.upToDate)).toBe(true);
    applyActions(ctx, again);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(toml);
  });

  it("blocks on a server it did not create, and on malformed config", () => {
    const home = fakeHome();
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "someone-else" } } }));
    writeFileSync(join(home, ".claude.json"), "{ not json");
    const ctx = makeContext({ home, launcher: "local" });
    const actions = planSetup(ctx, { clients: ["claude-code", "cursor"], skill: false, mcp: true });
    expect(actions[0]!.blocked).toMatch(/could not be read/);
    expect(actions[1]!.blocked).toMatch(/did not create/);
    const results = applyActions(ctx, actions);
    expect(results.every((r) => !r.ok)).toBe(true);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe("{ not json");
    expect(planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true, force: true })[0]!.blocked).toBeUndefined();
  });

  it("installs the skill, copy, and CLI launcher to ~/.agents/skills when no agent is chosen", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "copy" });
    const actions = planSetup(ctx, { clients: [], skill: true });
    expect(actions.map((a) => a.kind)).toEqual(["install-copy", "install-launcher", "install-skill"]);
    expect(actions[2]!.path).toBe(join(home, ".agents", "skills", "verify-anything"));
    expect(applyActions(ctx, actions).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(home, ".agents", "skills", "verify-anything", "references"))).toBe(true);
  });

  it("uninstalls only what it added", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "local" });
    applyActions(ctx, planSetup(ctx, { clients: ["claude-code", "codex", "cursor"], skill: true, mcp: true }));
    mkdirSync(join(home, ".agents", "skills", "verify-anything"), { recursive: true });
    const actions = planUninstall(ctx, ["claude-code", "codex", "cursor"]);
    expect(actions.filter((a) => a.kind === "remove-skill")).toHaveLength(3);
    const results = applyActions(ctx, actions);
    expect(results.every((r) => r.ok)).toBe(true);
    const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claude.mcpServers[SERVER_NAME]).toBeUndefined();
    expect(claude.mcpServers.other).toBeDefined();
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml).not.toContain(SERVER_NAME);
    expect(toml).toContain("[mcp_servers.aws]");
    // A skill directory setup did not create stays.
    expect(existsSync(join(home, ".agents", "skills", "verify-anything"))).toBe(true);
  });
});
