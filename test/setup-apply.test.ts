import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME, stableNodePath } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// The interactive flow shows the plan and waits for the person to approve it. These tests edit the
// files in that gap, the way a person or another tool can, and check that apply decides again.

function home(): string {
  const h = tempDir("va-home-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  mkdirSync(join(h, ".cursor"), { recursive: true });
  return h;
}

describe("apply rechecks what the plan saw", () => {
  it("does not overwrite a server the person added after the plan", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, JSON.stringify({ mcpServers: {} }));
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toBeUndefined();

    const theirs = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "their-server" } } });
    writeFileSync(path, theirs);
    const [result] = applyActions(ctx, plan);
    expect(result!.ok).toBe(false);
    expect(result!.message).toMatch(/did not create/);
    expect(readFileSync(path, "utf8")).toBe(theirs);
  });

  it("does not remove a server the person put in place of setup's after the plan", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const ctx = makeContext({ home: h, launcher: "local" });
    applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }));
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp"]);

    const theirs = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "their-server" } } });
    writeFileSync(path, theirs);
    applyActions(ctx, plan);
    expect(readFileSync(path, "utf8")).toBe(theirs);
  });

  it("does not replace a skill folder the person created after the plan", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: true }).filter((a) => a.kind === "install-skill");
    expect(plan).toHaveLength(1);

    const dest = plan[0]!.path;
    mkdirSync(dest, { recursive: true });
    writeFileSync(join(dest, "SKILL.md"), "my own skill\n");
    const [result] = applyActions(ctx, plan);
    expect(result!.ok).toBe(false);
    expect(readFileSync(join(dest, "SKILL.md"), "utf8")).toBe("my own skill\n");
  });

  it("still applies the plan when nothing changed, and when --force was given", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "their-server" } } }));
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true, force: true });
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8")).mcpServers[SERVER_NAME].command).toBe(stableNodePath());
  });
});
