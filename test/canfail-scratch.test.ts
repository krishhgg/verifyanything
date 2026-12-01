import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { scratchCopyWarning } from "../src/core/checks.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const BREAK = [{ file: "src/leap.js", find: "  if (year % 100 === 0) return false;\n", replace: "" }];
const WARNING = /This repo is under the temp directory and has no git remote, so it looks like a scratch copy\. A proof recorded here does not reach the real repo's \.verify\/checks\.json\. Run can-fail on the real repo: it restores every file byte for byte\./;

describe("recording into a scratch copy", () => {
  it("warns when the repo is under the temp directory and has no remote", async () => {
    const repo = makeRepo(LEAP_REPO);
    const res = await checkCanFail(repo, { command: "npm test", edits: BREAK });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.explanation).toMatch(WARNING);
  });

  it("warns on va checks add too", () => {
    const repo = makeRepo(LEAP_REPO);
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), "checks", "add", "unit", "--lane", "unit", "--", "npm", "test"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(WARNING);
  });

  it("does not warn once the repo has a remote", async () => {
    const repo = makeRepo(LEAP_REPO);
    git(repo, "remote", "add", "origin", "https://example.com/leap.git");
    expect(scratchCopyWarning(repo)).toBeUndefined();
    const res = await checkCanFail(repo, { command: "npm test", edits: BREAK });
    expect(res.explanation).not.toMatch(/scratch copy/);
  });

  it("does not warn for a repo outside the temp directory", () => {
    // Decided from the path alone, so nothing is read or created there.
    expect(scratchCopyWarning("/srv/code/leap")).toBeUndefined();
  });
});
