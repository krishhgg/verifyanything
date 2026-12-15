import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, runAndRecord, upsertCheck } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

// halve() rounds down, and the test that found the bug expects it to round to the nearest even number.
const BUGGY = {
  "f.js": "exports.half = (x) => Math.floor(x / 2);\n",
  "t.js": "const assert = require('node:assert');\nconst { half } = require('./f.js');\nassert.strictEqual(half(5), 3);\n",
};
const FIX = [{ file: "f.js", find: "Math.floor(x / 2)", replace: "Math.ceil(x / 2)" }];
const FINDING = "half(5) returns 2, not 3";

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("repro checks", () => {
  it("are proven by failing on the current code and passing with a candidate fix", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    const res = await checkCanFail(repo, { checkId: "half-rounding", edits: FIX, description: "half rounds up" });
    expect(res.entry.verdict).toBe("reproduces");
    expect(res.entry.reproduces).toBe(FINDING);
    expect(res.explanation).toMatch(/fails on the current code and passes when half rounds up\. It reproduces the bug: half\(5\) returns 2, not 3\./);
    expect(res.entry.restored).toBe(true);
    expect(git(repo, "status", "--porcelain", "--", "f.js")).toBe("");
    const ff = loadRegistry(repo).checks[0]!.failFirst!;
    expect(ff.fix).toBe("half rounds up");
    expect(ff.break).toBe("the current code");
  });

  it("returns fix-fails when the candidate fix does not make the check pass", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    const res = await checkCanFail(repo, { checkId: "half-rounding", edits: [{ file: "f.js", find: "Math.floor", replace: "Math.trunc" }] });
    expect(res.entry.verdict).toBe("fix-fails");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("returns does-not-reproduce when the check passes on the current code", async () => {
    const repo = makeRepo({ ...BUGGY, "t.js": "const assert = require('node:assert');\nconst { half } = require('./f.js');\nassert.strictEqual(half(4), 2);\n" });
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    const res = await checkCanFail(repo, { checkId: "half-rounding", edits: FIX });
    expect(res.entry.verdict).toBe("does-not-reproduce");
  });

  it("show as reproducing, not failing, in va run and va affected --run", () => {
    const repo = makeRepo(BUGGY);
    expect(va(repo, "checks", "add", "half-rounding", "--lane", "unit", "--reproduces", FINDING, "--", "node", "t.js").code).toBe(0);
    expect(loadRegistry(repo).checks[0]!.reproduces).toBe(FINDING);
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^reproduces half-rounding: half\(5\) returns 2, not 3/);
    expect(run.out).not.toMatch(/FAIL/);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    git(repo, "checkout", "-q", "-b", "work");
    // Touch a file so the check is affected.
    va(repo, "checks", "add", "half-rounding", "--lane", "unit", "--covers", "f.js", "--", "node", "t.js");
    spawnSync("sh", ["-c", "echo '// note' >> f.js"], { cwd: repo });
    const affected = va(repo, "affected", "--base", "main", "--run");
    expect(affected.code).toBe(0);
    expect(affected.out).toMatch(/reproduces half-rounding/);
  });

  it("flag a repro check that starts passing", async () => {
    const repo = makeRepo({ ...BUGGY, "f.js": "exports.half = (x) => Math.ceil(x / 2);\n" });
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    const entry = await runAndRecord(repo, { checkId: "half-rounding" });
    expect(entry.result.passed).toBe(true);
    expect(entry.reproduces).toBe(FINDING);
    // A repro check left in the gate after its fix would hide the bug coming back, so a pass fails the
    // run until the check is converted, as the skill's repro wrapper does in verify.sh.
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/half-rounding now passes; the bug looks fixed\. Clear `reproduces` and re-prove it\. Until then va run fails\./);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fixed");
    git(repo, "checkout", "-q", "-b", "work");
    spawnSync("sh", ["-c", "echo '// note' >> f.js"], { cwd: repo });
    expect(va(repo, "affected", "--base", "main", "--run").code).toBe(1);
  });

  // verify-change.md asks for the base-branch proof once a fix lands. With --against the other side is the base
  // code, not a fix: a repro check that passes here and fails there shows the bug is fixed on this code.
  it("say the bug looks fixed, and how to clear reproduces, when the check passes here and fails against the base", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", covers: ["f.js"], reproduces: FINDING });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "pin the bug");
    git(repo, "checkout", "-q", "-b", "fix");
    writeFileSync(join(repo, "f.js"), "exports.half = (x) => Math.ceil(x / 2);\n");
    git(repo, "commit", "-q", "-am", "round half up");
    const res = await checkCanFail(repo, { checkId: "half-rounding", againstRef: "main" });
    expect(res.entry.verdict).toBe("does-not-reproduce");
    expect(res.explanation).not.toMatch(/backwards/);
    expect(res.explanation).toMatch(/^The check passes on the current code and fails when product code put back to main \(1 file\), tests kept as they are now, so the bug looks fixed here: half\(5\) returns 2, not 3\./);
    expect(res.explanation).toContain(`va checks add half-rounding --lane unit --reproduces "" -- node t.js`);
    expect(res.explanation).toContain("register_check with reproduces");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    // Following that advice proves it as a regular check.
    expect(va(repo, "checks", "add", "half-rounding", "--lane", "unit", "--reproduces", "", "--", "node", "t.js").code).toBe(0);
    const again = await checkCanFail(repo, { checkId: "half-rounding", againstRef: "main" });
    expect(again.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst?.break).toMatch(/put back to main/);
  });

  // The test on the branch uses a function the base does not have. The base run then fails with a TypeError,
  // not the bug, so it shows nothing about whether the bug was there.
  it("do not call the bug fixed when the base fails for another reason", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", covers: ["f.js"], expect: "Expected values to be strictly equal", reproduces: FINDING });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "pin the bug");
    git(repo, "checkout", "-q", "-b", "fix");
    writeFileSync(join(repo, "f.js"), "exports.halve = (x) => Math.ceil(x / 2);\n");
    writeFileSync(join(repo, "t.js"), "const assert = require('node:assert');\nconst { halve } = require('./f.js');\nassert.strictEqual(halve(5), 3);\n");
    git(repo, "commit", "-q", "-am", "rename and fix");
    const res = await checkCanFail(repo, { checkId: "half-rounding", againstRef: "main", keep: ["t.js"] });
    expect(res.entry.verdict).toBe("does-not-reproduce");
    expect(res.explanation).not.toMatch(/looks fixed|backwards/);
    expect(res.explanation).toMatch(/^The check passes on the current code, so it does not reproduce the bug \(half\(5\) returns 2, not 3\)\. It failed when product code put back to main \(1 file\), tests kept as they are now, but its output does not match \/Expected values to be strictly equal\/, so that run does not show the bug was there\./);
    expect(res.explanation).toContain("Read broken.tail, the run on main. Once you know the bug is fixed, clear reproduces with va checks add half-rounding");
    expect(res.entry.broken?.tail).toMatch(/TypeError: halve is not a function/);
  });

  it("lose their proof when reproduces is cleared, so the check is proven again as a regular one", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    await checkCanFail(repo, { checkId: "half-rounding", edits: FIX });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeDefined();
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: "" });
    const check = loadRegistry(repo).checks[0]!;
    expect(check.reproduces).toBeUndefined();
    expect(check.failFirst).toBeUndefined();
  });
});

describe("a repro check that fails for another reason", () => {
  // The bug is half(5) returning 2. A missing test file, a hang, or a load crash says nothing about it.
  function registered(...flags: string[]): string {
    const repo = makeRepo(BUGGY);
    expect(va(repo, "checks", "add", "half-rounding", "--lane", "unit", "--covers", "f.js", "--reproduces", FINDING, ...flags).code).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    git(repo, "checkout", "-q", "-b", "work");
    spawnSync("sh", ["-c", "echo '// note' >> f.js"], { cwd: repo });
    return repo;
  }

  it("fails va run, va affected --run, and the report when its output misses expect, as a missing test file's does", async () => {
    const repo = registered("--expect", "AssertionError", "--", "node", "missing-test.cjs");
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/^FAIL \(exit 1\) half-rounding/);
    expect(run.out).toMatch(/not the bug: its output does not match expect \/AssertionError\//);
    expect(run.out).toMatch(/Cannot find module/);
    expect(va(repo, "affected", "--base", "main", "--run").code).toBe(1);
    const entry = await runAndRecord(repo, { checkId: "half-rounding" });
    expect(entry.notReproduced).toMatch(/does not match expect/);
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/\| half-rounding: `node missing-test\.cjs` \| \*\*FAIL\*\* \(exit 1\), not the bug: its output does not match expect/);
    expect(md).not.toMatch(/### Reproduced bugs/);
  });

  it("fails va run when it times out", () => {
    const repo = registered("--timeout", "1", "--", "node", "-e", "setTimeout(() => {}, 30000)");
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/not the bug: it timed out/);
  });

  it("fails va run on a load crash when it has no expect, and says to add expect if the crash is the bug", () => {
    const repo = registered("--", "node", "missing-test.cjs");
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(1);
    expect(run.out).toMatch(/not the bug: it crashed before the check could run: "Error: Cannot find module.*If that crash is the bug, add expect matching it/);
  });

  it("still counts a failure that matches expect as the bug", () => {
    const repo = registered("--expect", "AssertionError", "--", "node", "t.js");
    const run = va(repo, "run", "--check", "half-rounding");
    expect(run.code).toBe(0);
    expect(run.out).toMatch(/^reproduces half-rounding/);
    expect(va(repo, "affected", "--base", "main", "--run").code).toBe(0);
  });
});

describe("repro checks in the report", () => {
  it("lists reproduced bugs in their own section and not as failures", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    await checkCanFail(repo, { checkId: "half-rounding", edits: FIX, description: "half rounds up" });
    await runAndRecord(repo, { checkId: "half-rounding" });
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/\| half-rounding: `node t\.js` \| reproduces the bug \|/);
    expect(md).not.toMatch(/FAIL/);
    expect(md).toContain("### Reproduced bugs\n\n- `half-rounding`: half(5) returns 2, not 3. Fails on this code and passes when half rounds up.\n");
    expect(md).not.toMatch(/### Seen failing first/);
  });

  it("flags a repro check that now passes", async () => {
    const repo = makeRepo({ ...BUGGY, "f.js": "exports.half = (x) => Math.ceil(x / 2);\n" });
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    await runAndRecord(repo, { checkId: "half-rounding" });
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/\| half-rounding: `node t\.js` \| pass, \*\*the bug looks fixed\*\*: clear `reproduces` and re-prove it \|/);
    expect(md).not.toMatch(/### Reproduced bugs/);
  });

  it("keeps a finding's text as text: it cannot add a section or a link", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: "half rounds down\n### Injected\n[click](https://evil.example)" });
    await runAndRecord(repo, { checkId: "half-rounding" });
    const md = buildReport(repo).markdown;
    expect(md).not.toMatch(/^### Injected/m);
    expect(md).not.toMatch(/\]\(https/);
    expect(md).toContain("### Reproduced bugs");
  });

  it("shows a repro proof that failed in the fail-first section", async () => {
    const repo = makeRepo(BUGGY);
    upsertCheck(repo, { id: "half-rounding", lane: "unit", command: "node t.js", reproduces: FINDING });
    await checkCanFail(repo, { checkId: "half-rounding", edits: [{ file: "f.js", find: "Math.floor", replace: "Math.trunc" }], description: "half truncates" });
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/\*\*`half-rounding` still fails with the fix\*\* \(half truncates\)\./);
  });
});
