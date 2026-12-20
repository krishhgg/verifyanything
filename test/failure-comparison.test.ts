import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { getCheck, upsertCheck } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);
const input = { againstRef: "main", checkId: "calendar", times: 2 };

function project(base: string, candidate = "bad", pattern: string | undefined = "^century mismatch") {
  const repo = makeRepo({
    "src/state": base,
    "test/check.cjs": [
      "const fs = require('node:fs');",
      "const state = fs.readFileSync('src/state', 'utf8');",
      "if (state === 'good') process.exit(0);",
      "if (state === 'crash') require('./missing.cjs');",
      "if (state === 'none') { console.log('# tests 0'); process.exit(0); }",
      "if (state === 'timeout') { setTimeout(() => {}, 10000); return; }",
      "if (state === 'flip') {",
      "  const n = fs.existsSync('.verify/runs/count') ? Number(fs.readFileSync('.verify/runs/count')) : 0;",
      "  fs.writeFileSync('.verify/runs/count', String(n+1));",
      "  if (n === 2) process.exit(0);",
      "}",
      "console.error('century mismatch for ' + (state === 'different' ? '2100' : '1900'));",
      "process.exit(1);",
    ].join("\n"),
  });
  upsertCheck(repo, { id: "calendar", command: "node test/check.cjs", lane: "unit", covers: ["src/**"], expect: pattern });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "calendar check");
  git(repo, "switch", "-qc", "candidate");
  writeFiles(repo, { "src/state": candidate });
  git(repo, "commit", "-qam", "change calendar");
  return repo;
}

describe("failure comparison against a base", () => {
  it.each([
    ["good", "candidate-only", "inverted", "passed on the base"],
    ["old", "also-on-base", "baseline-fails", "also failed on the base"],
  ])("keeps a red result for %s, through the real CLI and the saved report", (before, status, verdict, message) => {
    const repo = project(before);
    const baseCommit = git(repo, "rev-parse", "main").trim();
    const result = spawnSync(process.execPath, [join(import.meta.dirname, "../dist/cli.js"), "can-fail", "--check", "calendar", "--against", "main", "--times", "2", "--json"], { cwd: repo, encoding: "utf8" });
    expect(result.status, result.stderr).toBe(1);
    const data = JSON.parse(result.stdout);
    expect(data).toMatchObject({ verdict, restored: true, comparison: { status, baseCommit, afterRestore: { passed: false } } });
    expect(data.explanation).toContain(message);
    const report = buildReport(repo).markdown;
    expect(report).toContain(baseCommit.slice(0, 10));
    expect(report).toContain(message);
    expect(report).not.toContain("break is backwards");
    expect(getCheck(repo, "calendar").failFirst).toBeUndefined();
    expect(readFileSync(join(repo, "src/state"), "utf8")).toBe("bad");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it.each([
    ["different", "bad", "different"],
    ["good", "flip", "restor"],
    ["crash", "bad", "load"],
    ["none", "bad", "no tests"],
    ["timeout", "bad", "time"],
  ])("withholds attribution for %s on base and %s on the change", async (before, candidate, detail) => {
    const repo = project(before, candidate);
    const { entry } = await checkCanFail(repo, { ...input, timeoutSeconds: 1 });
    expect(entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining(detail) });
    expect(entry.restored).toBe(true);
    expect(readFileSync(join(repo, "src/state"), "utf8")).toBe(candidate);
  });

  it("requires repetition and a specific failure pattern", async () => {
    const repo = project("old", "bad", "");
    for (const override of [{ times: 1, expect: "century" }, {}, { expect: ".*" }, { expect: "wrong reason" }]) {
      const { entry } = await checkCanFail(repo, { ...input, ...override });
      expect(entry.comparison?.status).toBe("inconclusive");
    }
    expect((await checkCanFail(repo, { ...input, expect: "century mismatch" })).entry.comparison?.status).toBe("also-on-base");
  });

  it("withholds attribution if a test, manifest or untracked input stays in the base run", async () => {
    const repo = project("old");
    for (const path of ["test/extra.cjs", "package.json", "src/untracked.js"]) {
      writeFiles(repo, { [path]: "{}" });
      if (!path.includes("untracked")) git(repo, "add", path);
      const { entry } = await checkCanFail(repo, input);
      expect(entry.comparison?.status, path).toBe("inconclusive");
      if (!path.includes("untracked")) git(repo, "restore", "--staged", path);
      rmSync(join(repo, path));
    }
  });

  it("refuses to call a change on an unrelated branch a regression", async () => {
    const repo = project("good");
    git(repo, "switch", "-q", "main");
    git(repo, "commit", "--allow-empty", "-qm", "diverge");
    git(repo, "switch", "-q", "candidate");
    const { entry } = await checkCanFail(repo, input);
    expect(entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("ancestor") });
  });
});
