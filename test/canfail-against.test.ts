import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

// main has no century rules and no test for them. The branch "fix" adds both, committed.
function fixBranch(): string {
  const base: Record<string, string> = { ...LEAP_REPO, "src/leap.js": "export function isLeapYear(year) {\n  return year % 4 === 0;\n}\n" };
  delete base["test/leap.test.js"];
  const repo = makeRepo({ ...base, "test/smoke.test.js": "import { test } from 'node:test';\ntest('smoke', () => {});\n" });
  git(repo, "checkout", "-q", "-b", "fix");
  writeFiles(repo, { "src/leap.js": LEAP_REPO["src/leap.js"]!, "test/leap.test.js": LEAP_REPO["test/leap.test.js"]! });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix");
  return repo;
}

describe("can-fail --against", () => {
  it("leaves untracked files in place during the broken run", async () => {
    const repo = fixBranch();
    writeFileSync(join(repo, "scratch.txt"), "notes\n");
    const seen = join(tempDir("va-seen-"), "seen");
    const command = `node -e "require('fs').appendFileSync(process.argv[1], require('fs').existsSync('scratch.txt') ? 'yes\\n' : 'no\\n')" ${seen} && npm test`;
    const res = await checkCanFail(repo, { command, againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(readFileSync(seen, "utf8")).toBe("yes\nyes\n");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("works beside an untracked symlink that points outside the repo, like node_modules in a worktree", async () => {
    const repo = fixBranch();
    const outside = tempDir("va-modules-");
    mkdirSync(join(outside, "pkg"));
    symlinkSync(outside, join(repo, "node_modules"));
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("lists untracked product files as not touched, with a hint to commit or stage them", async () => {
    const repo = fixBranch();
    writeFiles(repo, { "src/new-rule.js": "export const x = 1;\n", "test/new-rule.test.js": "import { test } from 'node:test';\ntest('x', () => {});\n" });
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.untracked).toEqual(["src/new-rule.js"]);
    expect(res.explanation).toMatch(/Not touched: src\/new-rule\.js \(untracked\)\. If it is part of the change, commit or stage it \(git add\) and rerun\./);
  });

  it("removes a staged new product file for the broken run and brings it back after", async () => {
    const repo = fixBranch();
    writeFiles(repo, { "src/helper.js": "export const y = 2;\n" });
    git(repo, "add", "src/helper.js");
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.brokenFiles).toEqual(["src/helper.js", "src/leap.js"]);
    expect(readFileSync(join(repo, "src/helper.js"), "utf8")).toBe("export const y = 2;\n");
  });
});
