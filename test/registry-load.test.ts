// .verify/checks.json is meant to be edited by hand (references/maintain.md says so), so a check may
// arrive without covers, with covers as a string, or the file may not parse. A missing covers means the
// check always runs, as CheckDef documents. Anything else must name the file, the check, and the fix,
// never crash with a TypeError from deep inside affected or drift.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, loadRegistry, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const registry = (checks: unknown): Record<string, string> => ({ ".verify/checks.json": JSON.stringify({ version: 1, checks }, null, 2) + "\n", "src/a.ts": "a\n" });

describe("loading .verify/checks.json", () => {
  it("reads a check with no covers as covering every file", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    expect(loadRegistry(repo).checks[0]!.covers).toEqual([]);
    writeFiles(repo, { "src/a.ts": "changed\n" });
    expect(affectedChecks(repo, "HEAD").affected).toMatchObject([{ check: { id: "unit" }, because: ["covers every file"] }]);
    git(repo, "commit", "-qam", "change");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ id: "unit", status: "unknown" });
  });

  it("lists and runs a check with no covers from the CLI", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    const list = va(repo, "checks");
    expect(list.code, list.err).toBe(0);
    expect(list.out).toContain("unit");
    const run = va(repo, "affected", "--run");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/pass\s+unit/);
  });

  it("names the file, the check, and the fix when covers is not a list", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: "src/**" }]));
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file}: check "unit" has "covers": "src/**", which is not a list. Write it as "covers": ["src/**"].`);
    const r = va(repo, "affected");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`check "unit" has "covers": "src/**", which is not a list.`);
    expect(r.err).not.toMatch(/is not a function|Cannot read/);
  });

  it("names a cover that is not a string", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: ["src/**", 3] }]));
    expect(() => loadRegistry(repo)).toThrow(`check "unit" has a cover that is not a string: 3. Each cover is a glob in quotes, such as "src/**".`);
  });

  it.each([
    [{ lane: "unit", command: "true" }, `check 1 has no "id"`],
    [{ id: "unit", lane: "unit" }, `check "unit" has no "command"`],
    ["unit", `check 1 is not an object`],
  ])("names a check that is missing what every check needs: %j", (check, message) => {
    const repo = makeRepo(registry([check]));
    expect(() => loadRegistry(repo)).toThrow(message);
  });

  it("says which file is not valid JSON and how to get it back", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    writeFiles(repo, { ".verify/checks.json": '{"version":1,"checks":[\n' });
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file} is not valid JSON`);
    const r = va(repo, "checks");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${file} is not valid JSON`);
    expect(r.err).toContain("Fix it, or put back the committed copy with: git checkout -- .verify/checks.json");
  });
});
