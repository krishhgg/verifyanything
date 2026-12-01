import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, git, LEAP_REPO, makeRepo } from "../helpers.js";
import { va } from "./support.js";

afterAll(cleanupTemp);

/** The output file a human-readable run result points at, opened from the repo root. */
function outputFile(repo: string, printed: string): string {
  const m = /output: (\S+)/.exec(printed);
  expect(m, printed).not.toBeNull();
  const file = join(repo, m![1]!);
  expect(existsSync(file), `${m![1]} does not exist`).toBe(true);
  return readFileSync(file, "utf8");
}

describe("the output path a run prints", () => {
  it("opens from the repo root after va run", () => {
    const repo = makeRepo(LEAP_REPO);
    va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--covers", "src/**", "--", "npm", "test"]);
    const r = va(["run", "--repo", repo, "--check", "unit"]);
    expect(r.code).toBe(0);
    expect(outputFile(repo, r.out)).toMatch(/^\$ npm test\n/);
  });

  it("opens from the repo root after va affected --run, for a failing check too", () => {
    const repo = makeRepo(LEAP_REPO);
    va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--covers", "src/**", "--", "npm", "test"]);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "Register unit");
    git(repo, "checkout", "-qb", "change");
    const src = join(repo, "src", "leap.js");
    writeFileSync(src, readFileSync(src, "utf8").replace("year % 4 === 0", "year % 4 === 1"));
    const r = va(["affected", "--repo", repo, "--base", "main", "--run"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("FAIL (exit 1) unit");
    expect(outputFile(repo, r.out)).toContain("# exit: 1");
  });
});
