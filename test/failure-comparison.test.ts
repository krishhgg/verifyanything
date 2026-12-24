import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { getCheck, upsertCheck } from "../src/core/checks.js";
import { buildReport, explicitCheckFiles } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);
const input = { againstRef: "main", checkId: "calendar", times: 2 };

function project(base: string, candidate = "bad", pattern: string | undefined = "^century mismatch") {
  const repo = makeRepo({
    "src/state": base,
    "test/check.cjs": [
      "const fs = require('node:fs');",
      "const state = fs.readFileSync('src/state', 'utf8');",
      "if (state === 'first' || state === 'last') {",
      "  const first = !fs.existsSync('.verify/runs/warned');",
      "  fs.writeFileSync('.verify/runs/warned', '1');",
      "  if (first === (state === 'first')) console.error('SyntaxError: handled in a parser test');",
      "  process.exit(0);",
      "}",
      "if (state === 'noisy' || state === 'noisy-bad') console.error('SyntaxError: handled in a parser test');",
      "if (state === 'noisy') process.exit(0);",
      "if (state === 'quiet') { console.error('Ran 1 test in 0.001s\\n\\nOK (skipped=1)'); process.exit(0); }",
      "if (fs.existsSync('.verify/runs/pass-' + state)) process.exit(0);",
      "if (state === 'good') process.exit(0);",
      "if (state === 'crash') require('./missing.cjs');",
      "if (state === 'none') { console.log('# tests 0'); process.exit(0); }",
      "if (state === 'skipped') { require('node:test').skip('century', () => {}); return; }",
      "if (state === 'timeout') { setTimeout(() => {}, 10000); return; }",
      "if (state === 'flip') {",
      "  const n = fs.existsSync('.verify/runs/count') ? Number(fs.readFileSync('.verify/runs/count')) : 0;",
      "  fs.writeFileSync('.verify/runs/count', String(n+1));",
      "  if (n === 2) process.exit(0);",
      "}",
      "console.error('century mismatch for ' + (state === 'different' ? '2100' : '1900'));",
      "if (state === 'both') console.error('leap day missing');",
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
    ["skipped", "bad", "no tests"],
    ["quiet", "bad", "skipped"],
    ["timeout", "bad", "time"],
  ])("withholds attribution for %s on base and %s on the change", async (before, candidate, detail) => {
    const repo = project(before, candidate);
    const { entry } = await checkCanFail(repo, { ...input, timeoutSeconds: 1 });
    expect(entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining(detail) });
    expect(entry.restored).toBe(true);
    expect(readFileSync(join(repo, "src/state"), "utf8")).toBe(candidate);
  });

  it("ignores a handled load warning from a passing base suite", async () => {
    for (const candidate of ["bad", "noisy-bad"]) {
      const result = await checkCanFail(project("noisy", candidate), input);
      expect(result.entry.comparison?.status).toBe("candidate-only");
    }
  });

  it("requires a handled exception in every passing base attempt regardless of order", async () => {
    for (const base of ["first", "last"]) {
      const result = await checkCanFail(project(base, "noisy-bad"), input);
      expect(result.entry.comparison?.status).toBe("inconclusive");
    }
  });

  it("keeps ordinary fail-first output unless the user repeats with a diagnostic", async () => {
    const repo = project("old", "bad", "");
    for (const override of [{ times: 1, expect: "century" }, {}]) {
      const { entry, explanation } = await checkCanFail(repo, { ...input, ...override });
      expect(entry.comparison).toBeUndefined();
      expect(explanation).not.toContain("inconclusive");
    }
    for (const override of [{ expect: ".*" }, { expect: "wrong reason" }]) {
      const { entry } = await checkCanFail(repo, { ...input, ...override });
      expect(entry.comparison?.status).toBe("inconclusive");
    }
    expect((await checkCanFail(repo, { ...input, expect: "century mismatch" })).entry.comparison?.status).toBe("also-on-base");
  });

  it("ignores unrelated notes but names a changed input and custom keep rules separately", async () => {
    const repo = project("old");
    writeFiles(repo, { "AGENTS.md": "notes", ".verify/PROMISES.md": "notes" });
    git(repo, "add", "AGENTS.md");
    expect((await checkCanFail(repo, input)).entry.comparison?.status).toBe("also-on-base");
    const custom = await checkCanFail(repo, { ...input, keep: ["test/**"] });
    expect(custom.entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("--keep") });
    writeFiles(repo, { "test/other.test.js": "changed" });
    git(repo, "add", "test/other.test.js");
    const result = await checkCanFail(repo, input);
    expect(result.entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining("test/other.test.js") });
    expect(result.explanation).toContain("unchanged");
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

  it("withholds attribution when the command swaps the gate script itself", async () => {
    const repo = makeRepo({ "verify.mjs": "process.exit(0)" });
    writeFiles(repo, { "verify.mjs": "console.error('calendar failed'); process.exit(1)" });
    const { entry } = await checkCanFail(repo, { againstRef: "main", command: "node verify.mjs", times: 2, expect: "calendar failed" });
    expect(entry.comparison?.status).toBe("inconclusive");
  });

  it.each([
    ["node scripts/check-calendar.js", "scripts/check-calendar.js"],
    ["node --use-strict scripts/check-calendar.js", "scripts/check-calendar.js"],
    ["node scripts/check-calendar", "scripts/check-calendar"],
    ["node scripts/check-calendar.js --root .", "scripts/check-calendar.js"],
    ["cd scripts && node 'calendar rules.js'", "scripts/calendar rules.js"],
    ["node scripts/setup.js && node --test", "scripts/setup.js"],
    ["node --test", "src/test-year.mjs"],
    ["node --test --test-reporter=tap", "src/year_test.cjs"],
  ])("does not blame product code when a script in %s changed", async (command, path) => {
    const repo = makeRepo({ [path]: "process.exit(0)", "test.cjs": "require('node:test')('ok', () => {});" });
    const changed = "console.error('calendar failed'); process.exit(1)";
    writeFiles(repo, { [path]: changed });
    const { entry } = await checkCanFail(repo, { againstRef: "main", command, times: 2, expect: "calendar failed" });
    expect(entry.comparison).toMatchObject({ status: "inconclusive", reason: expect.stringContaining(path) });
    expect(readFileSync(join(repo, path), "utf8")).toBe(changed);
    expect(entry.restored).toBe(true);
  });

  it("does not treat related-test inputs as scripts", () => {
    const repo = makeRepo({ "src/year.js": "" });
    for (const command of ["vitest related src/year.js", "jest --findRelatedTests src/year.js"]) {
      expect(explicitCheckFiles(repo, command).has("src/year.js"), command).toBe(false);
    }
    expect(explicitCheckFiles(repo, "./scripts/test-year.sh --root .")).toContain("scripts/test-year.sh");
    for (const command of ["bash scripts/check-calendar", "./scripts/check-calendar"]) {
      expect(explicitCheckFiles(repo, command)).toContain("scripts/check-calendar");
    }
    expect(explicitCheckFiles(repo, "vitest run scripts/calendar.js -t related")).toContain("scripts/calendar.js");
    expect(explicitCheckFiles(repo, "vitest --root src related year.js")).not.toContain("src/year.js");
  });

  it("still compares changed product inputs passed to an unchanged script", async () => {
    const repo = makeRepo({
      "scripts/check-calendar.js": "if (!require('../' + process.argv[2])) { console.error('calendar failed'); process.exit(1); }",
      "src/year.js": "module.exports = true;",
    });
    writeFiles(repo, { "src/year.js": "module.exports = false;" });
    const command = "node scripts/check-calendar.js src/year.js";
    const { entry } = await checkCanFail(repo, { againstRef: "main", command, times: 2, expect: "calendar failed" });
    expect(entry.comparison?.status).toBe("candidate-only");
  });

  it("keeps conflicting base observations visible even after another retry", async () => {
    const repo = project("old");
    expect((await checkCanFail(repo, input)).entry.comparison?.status).toBe("also-on-base");
    writeFiles(repo, { ".verify/runs/pass-old": "" });
    for (const opts of [input, { ...input, description: "another try" }]) {
      expect((await checkCanFail(repo, opts)).entry.comparison?.status).toBe("candidate-only");
    }
    const report = buildReport(repo).markdown;
    expect(report).toContain("comparisons disagree");
    expect(report).not.toContain("Investigate this change");
  });

  it("separates a custom keep comparison from a retry using default inputs", async () => {
    const repo = project("old");
    await checkCanFail(repo, { ...input, keep: ["test/**"] });
    await checkCanFail(repo, input);
    const report = buildReport(repo).markdown;
    expect(report).toContain("also failed on the base");
    expect(report).not.toContain("comparisons disagree");
  });

  it("separates additional diagnostics for the same registered check", async () => {
    const repo = project("old", "both");
    const first = await checkCanFail(repo, { ...input, expect: "1900" });
    const second = await checkCanFail(repo, { ...input, expect: "leap day missing" });
    expect(first.entry.comparison?.status).toBe("also-on-base");
    expect(second.entry.comparison?.status).toBe("inconclusive");
    const report = buildReport(repo).markdown;
    expect(report).not.toContain("comparisons disagree");
    expect(report).toContain("also failed on the base");
    expect(report).toContain("The base reported a different failure");
    expect(report).toContain("leap day missing");
    expect(second.entry.comparison).toMatchObject({ patterns: ["^century mismatch", "leap day missing"] });
  });

  it.each([1, 2])("disputes earlier credit when the unbroken check fails and the break runs no tests (%i attempts)", async (times) => {
    const repo = project("good");
    writeFiles(repo, { ".verify/runs/pass-bad": "" });
    const attempt = (replace: string) => checkCanFail(repo, { checkId: "calendar", times, description: `state becomes ${replace}`, edits: [{ file: "src/state", find: "bad", replace }] });
    expect((await attempt("different")).entry.verdict).toBe("can-fail");
    expect((await attempt("none")).entry.verdict).toBe("no-tests");
    expect(buildReport(repo).markdown).toContain("passes on this code");
    rmSync(join(repo, ".verify/runs/pass-bad"));
    expect((await attempt("skipped")).entry.verdict).toBe("no-tests");
    const report = buildReport(repo).markdown;
    expect(report).toContain("conflicting results");
    expect(report).not.toContain("passes on this code");
  });

  it("withdraws proof credit when the candidate fails and the base runs zero tests", async () => {
    const repo = project("none");
    writeFiles(repo, { ".verify/runs/pass-bad": "" });
    const proof = await checkCanFail(repo, { checkId: "calendar", edits: [{ file: "src/state", find: "bad", replace: "different" }] });
    expect(proof.entry.verdict).toBe("can-fail");
    rmSync(join(repo, ".verify/runs/pass-bad"));
    const { entry } = await checkCanFail(repo, input);
    expect(entry.verdict).toBe("no-tests");
    const report = buildReport(repo).markdown;
    expect(report).toContain("conflicting results");
    expect(report).toContain("inconclusive");
    expect(report).toContain("no tests");
    expect(report).not.toContain("passes on this code");
  });
});
