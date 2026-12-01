import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const HUNK = [
  "@@ -1,5 +1,4 @@",
  " export function isLeapYear(year) {",
  "-  if (year % 400 === 0) return true;",
  "   if (year % 100 === 0) return false;",
  "   return year % 4 === 0;",
  " }",
];

describe("can-fail --patch", () => {
  it("applies a diff whose paths have no a/ and b/ prefixes, as mutmut show prints them", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- src/leap.js", "+++ src/leap.js", ...HUNK].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
    expect(git(repo, "status", "--porcelain", "--", "src", "test")).toBe("");
  });

  it("still applies a diff with a/ and b/ prefixes", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- a/src/leap.js", "+++ b/src/leap.js", ...HUNK].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("says why when a diff applies with neither -p1 nor -p0", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- a/src/nope.js", "+++ b/src/nope.js", ...HUNK].join("\n");
    await expect(checkCanFail(repo, { command: "npm test", patch })).rejects.toThrow(/The patch does not apply/);
  });

  it("says the patch is empty instead of asking for one break", async () => {
    const repo = makeRepo(LEAP_REPO);
    await expect(checkCanFail(repo, { command: "npm test", patch: "" })).rejects.toThrow(/The patch is empty/);
    await expect(checkCanFail(repo, { command: "npm test", patch: "\n  \n" })).rejects.toThrow(/The patch is empty/);
  });

  it("names the empty patch file on the command line", () => {
    const repo = makeRepo(LEAP_REPO);
    const file = join(tempDir("va-patch-"), "break.diff");
    writeFileSync(file, "");
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), "can-fail", "--patch", file, "--", "npm", "test"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/The patch is empty/);
  });
});
