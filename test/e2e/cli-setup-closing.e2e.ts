import { afterAll, describe, expect, it } from "vitest";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, tempDir } from "../helpers.js";
import { standInHome, va } from "./support.js";

afterAll(cleanupTemp);

const RESTART = "Restart your agents so they load the change.";

describe("the last line of setup and uninstall says what happened", () => {
  it("asks for a restart after a change", () => {
    const home = standInHome();
    const r = va(["setup", "--home", home, "--client", "cursor", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe(RESTART);
  });

  it("says everything is set up when a second run changes nothing", () => {
    const home = standInHome();
    va(["setup", "--home", home, "--client", "cursor", "--yes"]);
    const r = va(["setup", "--home", home, "--client", "cursor", "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("already up to date");
    expect(r.out).not.toContain(RESTART);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("Everything is already set up.");
  });

  it("says a change failed, and asks for no restart, when setup is blocked", () => {
    const home = standInHome();
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { verifyanything: { command: "someone-else" } } }));
    const r = va(["setup", "--home", home, "--client", "cursor", "--mcp", "--no-skill", "--yes"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain('already has an MCP server named "verifyanything" that setup did not create');
    expect(r.out).not.toContain(RESTART);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("1 change failed. Fix what the fail line says, then rerun.");
  });

  it("says there is nothing to remove when uninstall finds nothing, with no blank lines first", () => {
    const r = va(["uninstall", "--home", tempDir("va-e2e-empty-home-"), "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toBe("Nothing to remove.\n");
  });

  it("says the skill went only to ~/.agents/skills when no agent is named, and how to set up the agents it found", () => {
    const home = standInHome();
    const plan = va(["setup", "--home", home]);
    expect(plan.code).toBe(1);
    expect(plan.out).toContain("No agent selected, so setup will install the skill only to ~/.agents/skills. To set up Claude Code, Codex, Cursor, rerun with --all-detected, or pick one with --client <id>.");

    const r = va(["setup", "--home", home, "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain(RESTART);
    expect(r.out.trimEnd().split("\n").slice(-2)).toEqual([
      "The skill is in ~/.agents/skills, for agents that read skills from there.",
      "No agent selected, so the skill went only to ~/.agents/skills. To set up Claude Code, Codex, Cursor, rerun with --all-detected, or pick one with --client <id>.",
    ]);
  });

  it("does not ask for --yes when there is nothing to apply", () => {
    const home = standInHome();
    va(["setup", "--home", home, "--client", "cursor", "--yes"]);
    const current = va(["setup", "--home", home, "--client", "cursor"]);
    expect(current.code).toBe(0);
    expect(current.out).not.toContain("Rerun with --yes");
    expect(current.out.trimEnd().split("\n").at(-1)).toBe("Everything is already set up.");

    const pending = va(["setup", "--home", standInHome(), "--client", "cursor"]);
    expect(pending.code).toBe(1);
    expect(pending.out).toContain("Rerun with --yes to apply");
  });
});
