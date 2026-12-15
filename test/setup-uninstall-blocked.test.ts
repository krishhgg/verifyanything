import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Uninstall must never report success while setup's entry is still in a config it could not read or
// edit. It says which file, why, and what to do, and the run exits non-zero.

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function home(): string {
  const h = tempDir("va-uninstall-blocked-");
  for (const d of [".cursor", ".codex"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

/** A typo elsewhere in the person's mcp.json, after setup added its entry. */
function brokenCursor(h: string): string {
  const ctx = makeContext({ home: h, launcher: "local" });
  expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
  const path = join(h, ".cursor", "mcp.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("{", '{\n  "theme": "dark" "fontSize": 14,'));
  return path;
}

describe("uninstall with a config it cannot change", () => {
  it("plans a blocked removal for a config it cannot read, and still removes the skill", () => {
    const h = home();
    const path = brokenCursor(h);
    const before = readFileSync(path, "utf8");
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planUninstall(ctx, ["cursor"]);
    const mcp = plan.find((a) => a.kind === "remove-mcp");
    expect(mcp?.blocked).toContain(path);
    expect(mcp?.blocked).toMatch(/could not be read/);

    const results = applyActions(ctx, plan);
    expect(results.map((r) => [r.action.kind, r.ok])).toEqual([
      ["remove-mcp", false],
      ["remove-skill", true],
      ["remove-launcher", true],
    ]);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  it("plans a blocked removal for a Codex file left with sub-tables of setup's entry and no table for them", () => {
    const h = home();
    const path = join(h, ".codex", "config.toml");
    // What an older uninstall left: it took out setup's table but not a sub-table further down.
    const text = `model = "gpt-5"\n\n[profiles.fast]\nmodel = "m"\n\n[mcp_servers.${SERVER_NAME}.env]\nVA_TOKEN = "abc"\n`;
    writeFileSync(path, text);
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planUninstall(ctx, ["codex"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp"]);
    expect(plan[0]!.blocked).toMatch(/Codex cannot load/);
    expect(plan[0]!.blocked).toMatch(/by hand/);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([false]);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("va uninstall --yes says which file it could not change and exits 1", () => {
    const h = home();
    const path = brokenCursor(h);
    const r = spawnSync(process.execPath, [CLI, "uninstall", "--client", "cursor", "--yes", "--home", h], { encoding: "utf8" });
    expect(r.stdout).toMatch(new RegExp(`fail .*Cursor MCP server: .*${path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
    expect(r.status).toBe(1);
    expect(existsSync(join(h, ".cursor", "skills", "verify-anything"))).toBe(false);
  });
});
