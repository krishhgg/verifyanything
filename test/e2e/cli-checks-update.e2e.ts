import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, LEAP_REPO, makeRepo } from "../helpers.js";
import { va } from "./support.js";

afterAll(cleanupTemp);

const checks = (repo: string): { id: string; command: string; covers: string[]; proves?: string }[] =>
  JSON.parse(readFileSync(join(repo, ".verify", "checks.json"), "utf8")).checks;

describe("va checks add on an existing check", () => {
  it("keeps its covered files when --covers is left out", () => {
    const repo = makeRepo(LEAP_REPO);
    expect(va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--covers", "src/**", "--covers", "test/**", "--sync", "--", "npm", "test"]).code).toBe(0);
    const update = va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--proves", "isLeapYear follows the Gregorian rules", "--", "node", "--test"]);
    expect(update.code, update.err).toBe(0);
    expect(update.out).toContain("Updated unit.");
    expect(checks(repo)[0]).toMatchObject({ command: "node --test", covers: ["src/**", "test/**"], proves: "isLeapYear follows the Gregorian rules" });
    // Drift can still tell whether the check matches the code.
    expect(va(["drift", "--repo", repo]).out).toMatch(/in sync\s+unit \[unit\]/);
  });

  it("replaces its covered files when --covers is given", () => {
    const repo = makeRepo(LEAP_REPO);
    va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--covers", "src/**", "--", "npm", "test"]);
    va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--covers", "src/leap.js,test/**", "--", "npm", "test"]);
    expect(checks(repo)[0]!.covers).toEqual(["src/leap.js", "test/**"]);
  });

  it("adds a new check with no covered files when --covers is left out", () => {
    const repo = makeRepo(LEAP_REPO);
    va(["checks", "add", "unit", "--repo", repo, "--lane", "unit", "--", "npm", "test"]);
    expect(checks(repo)[0]!.covers).toEqual([]);
  });
});
