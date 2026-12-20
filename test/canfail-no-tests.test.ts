// A check whose test runner ran no tests, such as a vitest -t filter that matches nothing, passes or fails
// whatever the code does. can-fail must say so instead of calling it never-fails or a proof.
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
import { ranNoTests } from "../src/core/crash.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

describe("ranNoTests", () => {
  it.each(["#", "ℹ"])("uses Node outcomes instead of the %s tests discovery count", (prefix) => {
    const summary = (pass: number, fail: number, skipped: number, todo: number) =>
      ["tests " + (pass + fail + skipped + todo), "suites 0", "pass " + pass, "fail " + fail, "cancelled 0", "skipped " + skipped, "todo " + todo]
        .map((line) => prefix + " " + line).join("\n");
    const skipped = summary(0, 0, 1, 0);
    expect(ranNoTests(skipped)).toContain("skipped 1");
    expect(ranNoTests(summary(0, 0, 0, 1))).toContain("todo 1");
    expect(ranNoTests(summary(0, 0, 1, 2))).toBeDefined();
    expect(ranNoTests(summary(1, 0, 1, 0))).toBeUndefined();
    expect(ranNoTests(summary(0, 1, 1, 0))).toBeUndefined();
    expect(ranNoTests(skipped + "\n" + summary(1, 0, 0, 0))).toBeUndefined();
    expect(ranNoTests("# tests 0\n" + skipped)).toBeDefined();
  });

  it("finds the summary after long log separators without backtracking over the whole line", () => {
    // Bound the old implementation in a child so a regression cannot hang the test worker.
    const code = [
      "import { ranNoTests } from './dist/core/crash.js';",
      "const noise = '='.repeat(100000) + '\\n' + '1 passed '.repeat(20000);",
      "console.log(ranNoTests(noise + '\\n# tests 0'));",
    ].join("\n");
    const result = spawnSync(process.execPath, ["--input-type=module", "-e", code], { encoding: "utf8", timeout: 4000 });
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("# tests 0");
  });

  it("recognizes Python unittest counts including a suite followed by an empty one", () => {
    const empty = "Ran 0 tests in 0.000s";
    expect(ranNoTests(empty)).toBe(empty);
    expect(ranNoTests("Ran 1 test in 0.001s\n" + empty)).toBeUndefined();
    expect(ranNoTests(empty + "\nRan 441 tests in 5.123s")).toBeUndefined();
  });

  it("does not let skipped Python tests conceal an empty suite", () => {
    const empty = "Ran 0 tests in 0.000s\n\nOK";
    const skipped = "s\n----------------------------------------------------------------------\nRan 1 test in 0.001s\n\nOK (skipped=1)";
    expect(ranNoTests(skipped)).toBeDefined();
    expect(ranNoTests("s".repeat(1025) + "\nRan 1025 tests in 1.234s\n\nOK (skipped=1025)")).toBeDefined();
    expect(ranNoTests("s".repeat(1025) + ".\nRan 1025 tests in 1.234s\n\nOK (skipped=1025)")).toBeUndefined();
    expect(ranNoTests(empty + "\n" + skipped)).toBeDefined();
    expect(ranNoTests("Ran 2 tests in 0.001s\n\nOK (skipped=1)\n" + empty)).toBeUndefined();
  });

  it("counts Python successes despite skipped classes and multiple skipped subtests", () => {
    const separator = "-".repeat(70);
    expect(ranNoTests(`.s\n${separator}\nRan 1 test in 0.001s\n\nOK (skipped=1)`)).toBeUndefined();
    expect(ranNoTests(`.ss\n${separator}\nRan 2 tests in 0.003s\n\nOK (skipped=2)`)).toBeUndefined();
    expect(ranNoTests(`test_good (Live.test_good) ... ok\nsetUpClass (Skip) ... skipped 'disabled'\n\n${separator}\nRan 1 test in 0.001s\n\nOK (skipped=1)`)).toBeUndefined();
    expect(ranNoTests(`test_good (Live.test_good) ... info\nok\nsetUpClass (Skip) ... skipped 'disabled'\n\n${separator}\nRan 1 test in 0.001s\n\nOK (skipped=1)`)).toBeUndefined();
    expect(ranNoTests(`${separator}\nRan 1 test in 0.001s\n\nOK (skipped=1)`)).toBeUndefined();
  });
  it.each([
    ["vitest -t", " Test Files  1 skipped (1)\n      Tests  3 skipped (3)\n   Start at  08:27:13\n", "Tests  3 skipped (3)"],
    ["vitest, colored", "      \x1b[2mTests \x1b[22m \x1b[2m2 skipped | 1 todo\x1b[22m\x1b[90m (3)\x1b[39m\n", "Tests  2 skipped | 1 todo (3)"],
    ["jest -t", "Test Suites: 1 skipped, 0 of 1 total\nTests:       3 skipped, 3 total\n", "Tests:       3 skipped, 3 total"],
    ["vitest --passWithNoTests", "No test files found, exiting with code 0\n", "No test files found, exiting with code 0"],
    ["jest --passWithNoTests", "No tests found, exiting with code 0\n", "No tests found, exiting with code 0"],
    ["pytest", "collected 0 items\n\n============================ no tests ran in 0.01s =============================\n", "============================ no tests ran in 0.01s ============================="],
    ["pytest -k", "=========================== 3 deselected in 0.01s ===========================\n", "=========================== 3 deselected in 0.01s ==========================="],
    ["go test, no test files", "?   \texample.com/f\t[no test files]\n", "?   \texample.com/f\t[no test files]"],
    ["go test -run", "testing: warning: no tests to run\nPASS\nok  \texample.com/f\t0.002s [no tests to run]\n", "ok  \texample.com/f\t0.002s [no tests to run]"],
    ["go test -cover -run", "ok  \texample.com/review\t0.002s\tcoverage: 0.0% of statements [no tests to run]\n", "ok  \texample.com/review\t0.002s\tcoverage: 0.0% of statements [no tests to run]"],
    ["cargo test", "\nrunning 0 tests\n\ntest result: ok. 0 passed; 0 failed; 0 ignored; 0 measured; 1 filtered out; finished in 0.00s\n", "running 0 tests"],
    ["mocha", "\n  0 passing (2ms)\n\n", "0 passing (2ms)"],
    ["node --test", "ℹ tests 0\nℹ suites 0\nℹ pass 0\n", "ℹ tests 0"],
  ])("finds the line in %s output", (_runner, output, line) => {
    expect(ranNoTests(output)).toBe(line);
  });

  it.each([
    ["vitest", "      Tests  2 passed | 1 skipped (3)\n"],
    ["jest", "Tests:       1 skipped, 2 passed, 3 total\n"],
    ["pytest", "================= 1 passed, 2 deselected in 0.01s =================\n"],
    ["cargo with doc tests", "running 3 tests\ntest result: ok. 3 passed\n\n   Doc-tests f\n\nrunning 0 tests\n"],
    ["go test over packages", "ok  \texample.com/f\t0.002s\n?   \texample.com/g\t[no test files]\n"],
    ["go test -cover", "ok  \texample.com/f\t0.002s\tcoverage: 80.0% of statements\n"],
    ["mocha", "  2 passing (3ms)\n"],
    ["a failure", "AssertionError: expected 1 to be 2\n"],
  ])("finds none when %s ran tests", (_runner, output) => {
    expect(ranNoTests(output)).toBeUndefined();
  });
});

describe("can-fail on a check that runs no tests", () => {
  const ROOT = join(import.meta.dirname, "..");

  it("checks the original bug diagnostic even when the candidate fix runs no tests", async () => {
    const repo = makeRepo({
      "state": "bug",
      "check.cjs": [
        "const fs = require('node:fs');",
        "const state = fs.readFileSync('state', 'utf8');",
        "if (state === 'fixed') process.exit(0);",
        "if (state === 'skipped') { require('node:test').skip('year', () => {}); return; }",
        "console.error(fs.existsSync('.verify/runs/offline') ? 'missing dependency' : 'wrong year');",
        "process.exit(1);",
      ].join("\n"),
    });
    upsertCheck(repo, { id: "year", command: "node check.cjs", lane: "unit", covers: ["state"], reproduces: "century", expect: "wrong year" });
    const attempt = (replace: string, expect?: string) => checkCanFail(repo, { checkId: "year", description: replace, expect, edits: [{ file: "state", find: "bug", replace }] });
    expect((await attempt("fixed")).entry.verdict).toBe("reproduces");
    expect((await attempt("skipped")).entry.verdict).toBe("no-tests");
    expect(buildReport(repo).markdown).toContain("### Reproduced bugs");
    expect((await attempt("skipped", "extra diagnostic")).entry.verdict).toBe("no-tests");
    expect(buildReport(repo).markdown).toContain("### Reproduced bugs");
    writeFileSync(join(repo, ".verify/runs/offline"), "1");
    expect((await attempt("skipped")).entry.verdict).toBe("no-tests");
    const report = buildReport(repo).markdown;
    expect(report).not.toContain("### Reproduced bugs");
    expect(report).toContain("conflicting results");
  });

  it("does not record a proof if all Node tests skip after restoration", async () => {
    const repo = makeRepo({
      "src/year": "1900",
      "test.cjs": [
        "const fs = require('node:fs');",
        "const marker = '.verify/runs/changed';",
        "const skip = fs.existsSync(marker);",
        "require('node:test')('century', { skip }, () => {",
        "  if (fs.readFileSync('src/year', 'utf8') !== '1900') { fs.writeFileSync(marker, '1'); throw new Error('wrong year'); }",
        "});",
      ].join("\n"),
    });
    upsertCheck(repo, { id: "year", command: "node --test test.cjs", lane: "unit", covers: ["src/year"] });
    const proof = await checkCanFail(repo, { checkId: "year", edits: [{ file: "src/year", find: "1900", replace: "1901" }] });
    expect(proof.entry.verdict).toBe("no-tests");
    expect(proof.explanation).toContain("after the restore");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("says no-tests for a vitest -t filter that matches nothing, where it said never-fails", async () => {
    const repo = makeRepo({
      "add.mjs": "export const add = (a, b) => a + b;\n",
      "add.test.mjs": 'import { expect, it } from "vitest";\nimport { add } from "./add.mjs";\nit("adds", () => expect(add(2, 3)).toBe(5));\n',
      ".gitignore": "node_modules\n",
    });
    symlinkSync(join(ROOT, "node_modules"), join(repo, "node_modules"), "junction");
    const vitest = join(ROOT, "node_modules", "vitest", "vitest.mjs");
    upsertCheck(repo, { id: "add", lane: "unit", command: `node "${vitest}" run --root . -t "adds two numbers"`, covers: ["add.mjs"] });
    const res = await checkCanFail(repo, { checkId: "add", edits: [{ file: "add.mjs", find: "a + b", replace: "a - b" }] });
    expect(res.entry.verdict).toBe("no-tests");
    expect(res.entry.crash).toMatch(/^Tests\s+1 skipped \(1\)$/);
    expect(res.explanation).toMatch(/^The check ran no tests on the current code: "Tests\s+1 skipped \(1\)"\./);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(buildReport(repo).markdown).toContain("ran no tests");
  });

  it("says no-tests where pytest exits 5 on both sides, which read as baseline-fails", async () => {
    const repo = makeRepo({ "lib.txt": "ok\n" });
    const side = tempDir("va-no-tests-");
    writeFileSync(join(side, "pytest.cjs"), 'console.log("collected 0 items\\n\\n===== no tests ran in 0.01s =====");\nprocess.exit(5);\n');
    const res = await checkCanFail(repo, { command: `node "${join(side, "pytest.cjs")}"`, edits: [{ file: "lib.txt", find: "ok", replace: "broken" }] });
    expect(res.entry.verdict).toBe("no-tests");
    expect(res.entry.crash).toBe("===== no tests ran in 0.01s =====");
  });

  it("says no-tests when only the broken run ran none, so a failure there is no proof", async () => {
    const repo = makeRepo({ "lib.txt": "ok\n" });
    const side = tempDir("va-no-tests-");
    // Runs its one test while lib.txt reads ok; with the break it collects nothing and exits 5, as pytest does.
    writeFileSync(
      join(side, "runner.cjs"),
      'const ok = require("fs").readFileSync("lib.txt", "utf8") === "ok\\n";\nconsole.log(ok ? "===== 1 passed in 0.01s =====" : "===== no tests ran in 0.01s =====");\nprocess.exit(ok ? 0 : 5);\n',
    );
    const res = await checkCanFail(repo, { command: `node "${join(side, "runner.cjs")}"`, edits: [{ file: "lib.txt", find: "ok", replace: "broken" }] });
    expect(res.entry.verdict).toBe("no-tests");
    expect(res.explanation).toMatch(/^The check ran no tests when /);
  });
});
