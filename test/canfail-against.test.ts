import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail, loadCrash } from "../src/core/canFail.js";
import { getCheck, upsertCheck } from "../src/core/checks.js";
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
    // Unbroken, broken, and unbroken again after the restore.
    expect(readFileSync(seen, "utf8")).toBe("yes\nyes\nyes\n");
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

  // The branch adds an npm script for a new test that asserts nothing. Putting package.json back to main
  // removes the script, so the broken run fails with "Missing script" and never runs the test.
  function scriptBranch(fixToo: boolean): string {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "r", private: true, scripts: { test: "node test/add.test.js" } }),
      "src/add.js": "exports.add = (a, b) => a + b;\n",
      "test/add.test.js": "if (require('../src/add').add(1, 2) !== 3) process.exit(1);\n",
    });
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(repo, {
      "package.json": JSON.stringify({ name: "r", private: true, scripts: { test: "node test/add.test.js", "test:mul": "node test/mul.test.js" } }),
      "test/mul.test.js": "console.log('mul ok');\n",
      ...(fixToo ? { "src/add.js": "exports.add = (a, b) => a + b;\nexports.mul = (a, b) => a * b;\n" } : {}),
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add mul");
    return repo;
  }

  it("keeps package.json, so a test that asserts nothing is not seen failing for a missing npm script", async () => {
    const repo = scriptBranch(true);
    upsertCheck(repo, { id: "mul", lane: "unit", command: "npm run test:mul" });
    const res = await checkCanFail(repo, { checkId: "mul", againstRef: "main" });
    expect(res.entry.brokenFiles).toEqual(["src/add.js"]);
    expect(res.entry.verdict).toBe("never-fails");
    expect(res.explanation).toMatch(/Kept as they are now, since they hold dependencies or test settings: package\.json\./);
    expect(getCheck(repo, "mul").failFirst).toBeUndefined();
  });

  it("has nothing to put back when only package.json and tests changed", async () => {
    const repo = scriptBranch(false);
    upsertCheck(repo, { id: "mul", lane: "unit", command: "npm run test:mul" });
    await expect(checkCanFail(repo, { checkId: "mul", againstRef: "main" })).rejects.toThrow(/Nothing to put back/);
    expect(getCheck(repo, "mul").failFirst).toBeUndefined();
  });

  it("puts package.json back when keep names its own globs", async () => {
    const repo = scriptBranch(true);
    const res = await checkCanFail(repo, { command: "npm run test:mul", againstRef: "main", keep: ["test/**"] });
    expect(res.entry.brokenFiles).toEqual(["package.json", "src/add.js"]);
    expect(res.entry.crash).toMatch(/Missing script: "test:mul"/);
  });
});

describe("loadCrash names a check that could not run on the broken code", () => {
  it.each([
    ["npm", 'npm error Missing script: "test:mul"\nnpm error\n', 'npm error Missing script: "test:mul"'],
    ["old npm", 'npm ERR! Missing script: "test:mul"\n', 'npm ERR! Missing script: "test:mul"'],
    ["pnpm", " ERR_PNPM_NO_SCRIPT  Missing script: test:mul\n", "ERR_PNPM_NO_SCRIPT  Missing script: test:mul"],
    ["yarn", 'error Command "test:mul" not found.\n', 'error Command "test:mul" not found.'],
    ["vitest", "No test files found, exiting with code 1\n", "No test files found, exiting with code 1"],
    ["jest", "No tests found, exiting with code 1\n", "No tests found, exiting with code 1"],
    ["pytest", "ERROR: file or directory not found: tests/test_mul.py\n", "ERROR: file or directory not found: tests/test_mul.py"],
    ["sh", "sh: 1: mul-test: not found\n", "sh: 1: mul-test: not found"],
    ["bash", "bash: line 1: mul-test: command not found\n", "bash: line 1: mul-test: command not found"],
  ])("from %s", (_tool, broken, line) => {
    expect(loadCrash("ok\n", broken)).toBe(line.trim());
  });
});
