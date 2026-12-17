import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail, loadCrash } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// f.js doubles a number and t.js asserts it. A break that leaves f.js unparseable fails t.js without
// ever reaching the assertion.
const DOUBLE = {
  "f.js": "exports.double = (x) => x * 2;\n",
  "t.js": "const assert = require('node:assert');\nconst { double } = require('./f.js');\nassert.strictEqual(double(2), 4);\n",
};
const SYNTAX_BREAK = [{ file: "f.js", find: "x * 2", replace: "x * 2 +" }];
const LOGIC_BREAK = [{ file: "f.js", find: "x * 2", replace: "x * 3" }];

describe("can-fail checks the reason for the failure", () => {
  it("returns wrong-reason when the broken output does not match expect", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js" });
    const res = await checkCanFail(repo, { checkId: "double", edits: SYNTAX_BREAK, expect: "AssertionError" });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.explanation).toMatch(/AssertionError/);
    expect(res.explanation).toMatch(/SyntaxError/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("returns can-fail and records expect when the broken output matches it", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js" });
    const res = await checkCanFail(repo, { checkId: "double", edits: LOGIC_BREAK, expect: "AssertionError" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst?.expect).toBe("AssertionError");
  });

  it("uses the expect stored on the check", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", expect: "AssertionError" });
    expect(loadRegistry(repo).checks[0]!.expect).toBe("AssertionError");
    const res = await checkCanFail(repo, { checkId: "double", edits: SYNTAX_BREAK });
    expect(res.entry.verdict).toBe("wrong-reason");
  });

  it("without expect, names a load crash, quotes the line, and records no proof", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js" });
    const res = await checkCanFail(repo, { checkId: "double", edits: SYNTAX_BREAK });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.entry.crash).toMatch(/^SyntaxError: /);
    expect(res.explanation).not.toMatch(/It can catch this break/);
    expect(res.explanation).toContain(res.entry.crash!);
    expect(res.explanation).toMatch(/no proof is recorded/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("without expect, records no proof when the broken run times out", async () => {
    const repo = makeRepo({ ...DOUBLE, "t.js": "const { double } = require('./f.js');\nif (double(2) !== 4) for (;;) {}\n" });
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", timeoutSeconds: 2 });
    const res = await checkCanFail(repo, { checkId: "double", edits: LOGIC_BREAK });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.explanation).toMatch(/timed out after 2s/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  // A run that timed out shows only that the check never finished, not that the code has a bug.
  it("says the check timed out on the current code when the unbroken run times out", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n" });
    upsertCheck(repo, { id: "hang", lane: "e2e", command: "sleep 5", timeoutSeconds: 1 });
    const res = await checkCanFail(repo, { checkId: "hang", edits: [{ file: "a.txt", find: "ok", replace: "no" }] });
    expect(res.entry.verdict).toBe("baseline-fails");
    expect(res.explanation).toMatch(/^The check timed out after 1s on the current code, so it never finished and the break proves nothing\. Make it finish, or raise its timeout, then rerun can-fail\./);
    expect(res.explanation).not.toMatch(/bug|finding/);
  });

  it("says the check timed out on the current code when it hangs there and passes on the break", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n" });
    upsertCheck(repo, { id: "hang", lane: "e2e", command: `node -e "if (require('node:fs').readFileSync('a.txt','utf8').includes('ok')) setTimeout(() => {}, 5000)"`, timeoutSeconds: 1 });
    const res = await checkCanFail(repo, { checkId: "hang", edits: [{ file: "a.txt", find: "ok", replace: "no" }] });
    expect(res.entry.verdict).toBe("inverted");
    expect(res.explanation).toMatch(/^The check timed out after 1s on the current code and passed on the broken code\. Make it finish, or raise its timeout, then rerun can-fail\./);
  });

  it("says the run with the fix timed out when a repro check hangs with the candidate fix", async () => {
    const repo = makeRepo({ "f.txt": "BUG\n" });
    upsertCheck(repo, { id: "repro", lane: "unit", command: `node -e "if (require('node:fs').readFileSync('f.txt','utf8').includes('FIXED')) setTimeout(() => process.exit(1), 5000); else process.exit(1)"`, timeoutSeconds: 1, reproduces: "f.txt says BUG" });
    const res = await checkCanFail(repo, { checkId: "repro", edits: [{ file: "f.txt", find: "BUG", replace: "FIXED" }], description: "f.txt is fixed" });
    expect(res.entry.verdict).toBe("fix-fails");
    expect(res.explanation).toMatch(/^The check fails on the current code and timed out after 1s when f\.txt is fixed, so the run with the fix never finished\. Make it finish, or raise its timeout, then rerun can-fail\./);
  });

  it("a repro check that crashes on the current code does not reproduce its bug", async () => {
    const repo = makeRepo({ ...DOUBLE, "f.js": "exports.double = (x) => x * 2 +;\n" });
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", reproduces: "double is broken" });
    const res = await checkCanFail(repo, { checkId: "double", edits: [{ file: "f.js", find: "x * 2 +", replace: "x * 2" }] });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.explanation).toMatch(/crashed/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("does not call an assertion failure a crash", async () => {
    const repo = makeRepo(DOUBLE);
    const res = await checkCanFail(repo, { command: "node t.js", edits: LOGIC_BREAK });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.crash).toBeUndefined();
    expect(res.explanation).toMatch(/It can catch this break/);
  });

  it("refuses an expect that is not a valid regular expression before touching anything", async () => {
    const repo = makeRepo(DOUBLE);
    await expect(checkCanFail(repo, { command: "node t.js", edits: LOGIC_BREAK, expect: "(" })).rejects.toThrow(/regular expression/);
  });
});

// The check fails when f.js holds the break. It also misbehaves on the runs listed in FLAKE, counted
// across every run in a counter file outside the repo, the way a flaky test misbehaves at random.
function flakyRepo(flakeOn: number[]): { repo: string; command: string } {
  const repo = makeRepo(DOUBLE);
  const side = tempDir("va-flaky-");
  const counter = join(side, "count");
  writeFileSync(counter, "0");
  writeFileSync(
    join(side, "check.cjs"),
    [
      "const fs = require('node:fs');",
      `const n = Number(fs.readFileSync(${JSON.stringify(counter)}, 'utf8')) + 1;`,
      `fs.writeFileSync(${JSON.stringify(counter)}, String(n));`,
      "const broken = fs.readFileSync('f.js', 'utf8').includes('x * 3');",
      `const flake = ${JSON.stringify(flakeOn)}.includes(n);`,
      "process.exit(broken !== flake ? 1 : 0);",
    ].join("\n"),
  );
  return { repo, command: `node ${join(side, "check.cjs")}` };
}

describe("can-fail with times", () => {
  it("returns flaky when the unbroken check fails on one of its runs", async () => {
    // Runs 1-3 are unbroken, 4-6 broken. Run 2 fails by chance.
    const { repo, command } = flakyRepo([2]);
    const res = await checkCanFail(repo, { command, edits: LOGIC_BREAK, times: 3 });
    expect(res.entry.verdict).toBe("flaky");
    expect(res.entry.cleanPasses).toBe(2);
    expect(res.entry.brokenPasses).toBe(0);
    expect(res.explanation).toMatch(/2 of 3/);
  });

  it("returns flaky when the broken check passes on one of its runs", async () => {
    const { repo, command } = flakyRepo([5]);
    const res = await checkCanFail(repo, { command, edits: LOGIC_BREAK, times: 3 });
    expect(res.entry.verdict).toBe("flaky");
    expect(res.entry.cleanPasses).toBe(3);
    expect(res.entry.brokenPasses).toBe(1);
  });

  it("returns can-fail when every run agrees, and records the count", async () => {
    const { repo, command } = flakyRepo([]);
    upsertCheck(repo, { id: "steady", lane: "unit", command });
    const res = await checkCanFail(repo, { checkId: "steady", edits: LOGIC_BREAK, times: 3 });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.times).toBe(3);
    expect(loadRegistry(repo).checks[0]!.failFirst?.times).toBe(3);
  });
});

describe("the report and the CLI", () => {
  it("shows a crash, a wrong reason, and a flaky check in the report", async () => {
    const repo = makeRepo(DOUBLE);
    await checkCanFail(repo, { command: "node t.js", name: "crashes", edits: SYNTAX_BREAK });
    await checkCanFail(repo, { command: "node t.js", name: "wrong", edits: SYNTAX_BREAK, expect: "AssertionError" });
    const { repo: flaky, command } = flakyRepo([2]);
    await checkCanFail(flaky, { command, name: "flips", edits: LOGIC_BREAK, times: 3 });
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/\*\*`crashes` failed for another reason\*\* when .*: the broken run stopped early: `SyntaxError: /);
    expect(md).toMatch(/\*\*`wrong` failed for another reason\*\*.*does not match `AssertionError`/);
    expect(buildReport(flaky).markdown).toMatch(/\*\*`flips` is flaky\.\*\* Unbroken it passed 2 of 3 runs, broken 0 of 3\./);
  });

  it("takes --expect and --times on the command line and stores --expect on a check", () => {
    const repo = makeRepo(DOUBLE);
    const add = va(repo, "checks", "add", "double", "--lane", "unit", "--expect", "AssertionError", "--", "node", "t.js");
    expect(add.code).toBe(0);
    expect(loadRegistry(repo).checks[0]!.expect).toBe("AssertionError");
    const r = va(repo, "can-fail", "--check", "double", "--edit", "f.js", "--find", "x * 2", "--replace", "x * 2 +", "--times", "2");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^wrong-reason double/);
    expect(r.out).toMatch(/unbroken: passed 2 of 2, broken: passed 0 of 2/);
    expect(r.out).toMatch(/SyntaxError/);
  });
});

function va(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("a check's expect and its proof", () => {
  it("drops the proof when expect changes to a failure the proof did not show, and keeps it otherwise", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js" });
    expect((await checkCanFail(repo, { checkId: "double", edits: LOGIC_BREAK, expect: "AssertionError" })).entry.verdict).toBe("can-fail");
    const proof = () => loadRegistry(repo).checks[0]!.failFirst;
    // The expect the proof matched, and clearing expect, ask nothing the proof did not show.
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", expect: "AssertionError" });
    expect(proof()?.expect).toBe("AssertionError");
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", expect: "" });
    expect(proof()).toBeDefined();
    // The same proof run with this expect now returns wrong-reason, so the old one no longer counts.
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", expect: "UNRELATED_FAILURE" });
    expect(proof()).toBeUndefined();
  });

  it("drops a proof run without expect once the check gains one", async () => {
    const repo = makeRepo(DOUBLE);
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js" });
    await checkCanFail(repo, { checkId: "double", edits: LOGIC_BREAK });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeDefined();
    upsertCheck(repo, { id: "double", lane: "unit", command: "node t.js", expect: "AssertionError" });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });
});

// A check that builds before it tests writes its build output from whatever source is on disk. After the
// restore, the unbroken side runs once more on every verdict, so that output comes from the restored source,
// not from the break, whatever the verdict says.
describe("build output a check writes during the broken run", () => {
  // "Builds" src/a.txt into out.txt, then fails unless out.txt says good.
  const BUILD = { "src/a.txt": "good\n", ".gitignore": "out.txt\n" };
  const build = `node -e "const fs = require('fs'); fs.writeFileSync('out.txt', fs.readFileSync('src/a.txt')); process.exit(fs.readFileSync('out.txt', 'utf8').includes('good') ? 0 : 1)"`;
  const bad = [{ file: "src/a.txt", find: "good", replace: "bad" }];

  it("is rebuilt from the restored source after a wrong-reason verdict", async () => {
    const repo = makeRepo(BUILD);
    const res = await checkCanFail(repo, { command: build, edits: bad, expect: "never printed" });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(readFileSync(join(repo, "out.txt"), "utf8")).toBe("good\n");
    expect(res.explanation).not.toMatch(/build output/);
  });

  it("is rebuilt from the restored source after a never-fails verdict", async () => {
    const repo = makeRepo(BUILD);
    const always = build.replace("process.exit(fs.readFileSync('out.txt', 'utf8').includes('good') ? 0 : 1)", "process.exit(0)");
    const res = await checkCanFail(repo, { command: always, edits: bad });
    expect(res.entry.verdict).toBe("never-fails");
    expect(readFileSync(join(repo, "out.txt"), "utf8")).toBe("good\n");
  });

  it("is named as possibly stale when a file was not put back, so the check could not run again", async () => {
    const repo = makeRepo(BUILD);
    // The broken run also edits the source, so the restore leaves it for the person to choose.
    const edits = `${build.replace("process.exit(", "if (fs.readFileSync('src/a.txt', 'utf8').includes('bad')) fs.writeFileSync('src/a.txt', 'mine\\n'); process.exit(")}`;
    const res = await checkCanFail(repo, { command: edits, edits: bad });
    expect(res.entry.restored).toBe(false);
    expect(res.explanation).toMatch(/out of date|stale/);
    expect(res.explanation).toMatch(/build output/);
  });
});

describe("loadCrash", () => {
  it.each([
    ["node", "    at x\nSyntaxError: Unexpected token ';'\n", "SyntaxError: Unexpected token ';'"],
    ["node esm", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/r/f.js' imported from /r/t.js\n", "Error [ERR_MODULE_NOT_FOUND]: Cannot find module '/r/f.js' imported from /r/t.js"],
    ["typescript", "src/f.ts(3,7): error TS2304: Cannot find name 'y'.\n", "src/f.ts(3,7): error TS2304: Cannot find name 'y'."],
    ["vitest", " FAIL  test/f.test.ts [ test/f.test.ts ]\nError: Transform failed with 1 error:\n", "Error: Transform failed with 1 error:"],
    ["pytest", "E   ModuleNotFoundError: No module named 'f'\n", "E   ModuleNotFoundError: No module named 'f'"],
    ["python", '  File "f.py", line 2\nIndentationError: unexpected indent\n', "IndentationError: unexpected indent"],
    ["rust", "error[E0425]: cannot find value `y` in this scope\n", "error[E0425]: cannot find value `y` in this scope"],
    ["go", "# example.com/f\n./f.go:3:9: undefined: y\nFAIL\texample.com/f [build failed]\n", "./f.go:3:9: undefined: y"],
    ["gcc", "lib.c: In function 'add':\nlib.c:1:37: error: expected ';' before '}' token\n", "lib.c:1:37: error: expected ';' before '}' token"],
    ["clang header", "t.cpp:1:10: fatal error: 'nope.h' file not found\n", "t.cpp:1:10: fatal error: 'nope.h' file not found"],
    ["swiftc", "Sources/f.swift:3:5: error: cannot find 'y' in scope\n", "Sources/f.swift:3:5: error: cannot find 'y' in scope"],
    ["GNU ld", "/usr/bin/ld: /tmp/cc.o: in function `main':\nt.c:(.text+0x18): undefined reference to `add3'\ncollect2: error: ld returned 1 exit status\n", "t.c:(.text+0x18): undefined reference to `add3'"],
    ["collect2", "collect2: error: ld returned 1 exit status\n", "collect2: error: ld returned 1 exit status"],
    ["lld", "ld.lld: error: undefined symbol: add3\n", "ld.lld: error: undefined symbol: add3"],
    ["Apple ld", "Undefined symbols for architecture arm64:\n  \"_add3\", referenced from:\nld: symbol(s) not found for architecture arm64\n", "Undefined symbols for architecture arm64:"],
    ["MSVC", "lib.c(1): error C2143: syntax error: missing ';' before '}'\n", "lib.c(1): error C2143: syntax error: missing ';' before '}'"],
    ["MSVC link", "t.obj : error LNK2019: unresolved external symbol add3 referenced in function main\n", "t.obj : error LNK2019: unresolved external symbol add3 referenced in function main"],
    ["javac", "src/F.java:3: error: cannot find symbol\n", "src/F.java:3: error: cannot find symbol"],
    ["maven", "[ERROR] COMPILATION ERROR : \n", "[ERROR] COMPILATION ERROR :"],
    ["C#", "F.cs(3,9): error CS0103: The name 'y' does not exist in the current context\n", "F.cs(3,9): error CS0103: The name 'y' does not exist in the current context"],
  ])("recognizes a %s crash", (_lang, broken, line) => {
    expect(loadCrash("ok\n", broken)).toBe(line.trim());
  });

  it("ignores an assertion failure and a crash line the passing run printed too", () => {
    expect(loadCrash("", "AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n6 !== 4\n")).toBeUndefined();
    expect(loadCrash("ok: SyntaxError: bad input is rejected\n", "ok: SyntaxError: bad input is rejected\nAssertionError: 1 !== 2\n")).toBeUndefined();
  });

  it.each([
    ["make", "make: *** [Makefile:2: test] Error 1\n"],
    ["cmocka", "[   LINE   ] --- tests/t.c:12: error: Failure!\n"],
    ["Boost.Test", 't.cpp(12): error: in "s/add": check add(2, 3) == 5 has failed [-1 != 5]\n'],
    ["GoogleTest", "t.cc:12: Failure\nExpected equality of these values:\n"],
    ["Unity", "tests/t.c:12:test_add:FAIL: Expected 5 Was -1\n"],
  ])("ignores a failed %s test", (_runner, broken) => {
    expect(loadCrash("ok\n", broken)).toBeUndefined();
  });
});
