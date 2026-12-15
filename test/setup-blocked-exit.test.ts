// A setup or uninstall plan whose only changes are blocked, for example by a config file that does not
// parse, cannot do anything. With --yes it exits 1, since the blocked change fails. Without --yes, or
// with --dry-run, it printed "Nothing can change until the blocked lines above are fixed." and exited 0,
// so a script read the same plan as fine. Blocked means a non-zero exit either way.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** va with a stand-in home, so nothing here can reach the real agent configs. */
function va(home: string, args: string[]): { code: number | null; out: string; err: string } {
  const env = { ...process.env, NO_COLOR: "1", VA_HOME: home, HOME: home, CLAUDE_CONFIG_DIR: join(home, "claude"), CODEX_HOME: join(home, "codex") };
  const r = spawnSync(process.execPath, [CLI, ...args, "--home", home], { encoding: "utf8", input: "", env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A home where setup added Cursor's entry, then a typo broke Cursor's mcp.json. */
function brokenCursor(): string {
  const home = tempDir("va-home-");
  expect(va(home, ["setup", "--client", "cursor", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
  appendFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers": {');
  return home;
}

const BLOCKED = "Nothing can change until the blocked lines above are fixed.";

describe("a plan whose only changes are blocked", () => {
  it.each([
    ["uninstall", ["uninstall", "--client", "cursor"]],
    ["setup", ["setup", "--client", "cursor", "--mcp", "--no-skill"]],
  ])("exits 1 from %s without --yes, as it does with --yes", (_, args) => {
    const home = brokenCursor();
    const plan = va(home, args);
    expect(plan.out).toContain("blocked Cursor");
    expect(plan.out.trimEnd().split("\n").at(-1)).toBe(BLOCKED);
    expect(plan.code).toBe(1);
    expect(va(home, [...args, "--yes"]).code).toBe(1);
  });

  it("exits 1 from a dry run too", () => {
    const home = brokenCursor();
    const r = va(home, ["uninstall", "--client", "cursor", "--dry-run"]);
    expect(r.out).toContain("blocked Cursor");
    expect(r.code).toBe(1);
  });

  it("still exits 0 for a plan with nothing blocked and nothing to do", () => {
    const home = tempDir("va-home-");
    expect(va(home, ["setup", "--client", "cursor", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
    const r = va(home, ["setup", "--client", "cursor", "--mcp", "--no-skill"]);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("Everything is already set up.");
    expect(r.code).toBe(0);
  });
});
