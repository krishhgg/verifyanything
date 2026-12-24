import { spawnSync } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { removeCheck, runAndRecord, syncCheck, upsertCheck } from "../src/core/checks.js";
import { currentRun, startRun, type CanFailEntry, type RunInfo } from "../src/core/evidence.js";
import { fileShare, shareSum } from "../src/core/freshness.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { buildReport, isTestOrCheckFile, renderReport, reportSubject, type ReportSubject } from "../src/core/report.js";
import { cleanupTemp, fakeGitHub, git, LEAP_REPO, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("isTestOrCheckFile", () => {
  it("identifies test, gate, registry, formal, and verify-skill script files", () => {
    for (const p of [
      "test/leap.test.js",
      "tests/test_billing.py",
      "src/cart.spec.ts",
      "pkg/lock_test.go",
      "spec/models/user_spec.rb",
      "e2e/checkout.spec.ts",
      "verify.sh",
      ".verify/checks.json",
      "specs/can-fail/CanFailCore.tla",
      "specs/can-fail/CanFailCore.cfg",
      "proofs/Theorem.lean",
      ".agents/skills/verify-app/drive.mjs",
    ]) {
      expect(isTestOrCheckFile(p), p).toBe(true);
    }
  });

  it("ignores source files, docs, setup.cfg, skill markdown, and evidence runs", () => {
    for (const p of [
      "src/leap.js",
      "README.md",
      "setup.cfg",
      "package.json",
      ".agents/skills/verify-app/SKILL.md",
      ".verify/runs/2026-01-01/REPORT.md",
      ".verify/PLAN.md",
    ]) {
      expect(isTestOrCheckFile(p), p).toBe(false);
    }
  });
});

describe("changed test and check files in va report", () => {
  it("flags modified test files that were not re-proven with va can-fail", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/weaken");
    writeFileSync(join(repo, "test", "leap.test.js"), "import { test } from 'node:test';\ntest('passes', () => {});\n");
    git(repo, "commit", "-q", "-am", "weaken test");

    await runAndRecord(repo, { checkId: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("### Changed test and check files");
    expect(md).toContain("Changed since `main`:");
    expect(md).toContain("- `test/leap.test.js`: **not re-proven** on this code with `va can-fail`.");
  });

  it("catches test tampering done after a fail-first proof", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/tamper");
    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    // Now weaken the test after the proof ran.
    writeFileSync(join(repo, "test", "leap.test.js"), "import { test } from 'node:test';\ntest('empty', () => {});\n");
    await runAndRecord(repo, { checkId: "unit" });

    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **not re-proven** on this code (earlier proof for `unit` ran before this code).");
  });

  it("does not credit a second test named in literal covers when only the first ran", async () => {
    const repo = makeRepo(LEAP_REPO);
    const target = "test/leap.test.js";
    const other = "test/search.test.js";
    upsertCheck(repo, { id: "calendar", lane: "unit", command: `node --test ${target}`, covers: ["src/**", target, other] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "record both paths");
    git(repo, "checkout", "-q", "-b", "change-two-tests");
    writeFiles(repo, { [target]: LEAP_REPO[target] + "\n// touched\n", [other]: "throw new Error('search ran');\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "edit two tests");

    const proof = await checkCanFail(repo, { checkId: "calendar", edits: [{ file: "src/leap.js", find: "year % 400 === 0", replace: "false" }] });
    expect(proof.entry.verdict).toBe("can-fail");
    const control = spawnSync(process.execPath, ["--test", other], { cwd: repo, encoding: "utf8" });
    expect(control.status).toBe(1);
    expect(control.stdout + control.stderr).toContain("search ran");
    const report = buildReport(repo, { base: "main", close: true });
    expect(report.markdown).toContain("- `test/search.test.js`: **no proof directly covers this path**");
    expect(report.markdown).toContain("- `test/leap.test.js`: **execution unconfirmed** (in scope for `calendar`).");
    expect(report.markdown).not.toContain("re-proven on this code");
    expect(buildReport(repo, { runId: report.run.runId }).markdown).toBe(report.markdown);
  });

  it("shows the scope of a current proof without claiming individual tests ran", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/extra-test");
    const orig = LEAP_REPO["test/leap.test.js"]!;
    writeFileSync(join(repo, "test", "leap.test.js"), `${orig}\ntest('year 2400', () => { assert.equal(isLeapYear(2400), true); });\n`);
    git(repo, "commit", "-q", "-am", "add test case");

    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 400 === 0", replace: "false" }] });
    // Routine failFirst metadata written to .verify/checks.json must not falsely flag checks.json.
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **execution unconfirmed** (in scope for `unit`).");
    expect(md).not.toContain("`.verify/checks.json`");
    expect(md).not.toContain("re-proven on this code");
  });

  it("withholds registry credit if the same check also failed on the unbroken files", async () => {
    const repo = makeRepo({
      "src/answer.cjs": "module.exports = 42;\n",
      "test/answer.cjs": "if (process.env.BAD_ANSWER || require('../src/answer.cjs') !== 42) process.exit(1);\n",
    });
    upsertCheck(repo, { id: "answer", lane: "unit", command: "node test/answer.cjs", covers: ["src/**", "test/**"] });
    const proof = await checkCanFail(repo, { checkId: "answer", edits: [{ file: "src/answer.cjs", find: "42", replace: "24" }] });
    expect(proof.entry.verdict).toBe("can-fail");
    expect(buildReport(repo).markdown).toContain("`.verify/checks.json`: re-proven on this code: `answer`.");
    await runAndRecord(repo, { checkId: "answer", env: { BAD_ANSWER: "1" } });
    await runAndRecord(repo, { checkId: "answer" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("**flaky**");
    expect(md).toContain("`.verify/checks.json`: **not re-proven** on this code: `answer`.");
    expect(md).toContain("conflicting results on this code");
    const disputed = currentRun(repo).runId;
    expect(md).toContain(`\`va report --run ${disputed} --close\``);
    buildReport(repo, { close: true });
    await runAndRecord(repo, { checkId: "answer" });
    const newer = currentRun(repo).runId;
    const archived = buildReport(repo, { runId: disputed, close: true });
    expect(archived.markdown).toContain(`\`va report --run ${disputed} --close\``);
    expect(currentRun(repo).runId).toBe(newer);
    expect(md).not.toContain("`answer` passes on this code");
  });

  it("does not let an earlier proof hide a failed unbroken run for a different break", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"] });
    const { entry } = await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 400 === 0", replace: "false" }] });
    expect(entry.verdict).toBe("can-fail");
    const run = currentRun(repo);
    const subject = reportSubject(repo, run);
    const unstableBreak: CanFailEntry = {
      ...entry, id: "unstable", breakDescription: "different break", verdict: "flaky", times: 2,
      cleanPasses: 2, brokenPasses: 1, rerun: undefined,
    };
    const stable = renderReport(run, [entry, unstableBreak], undefined, subject);
    expect(stable).toContain("`unit` passes on this code");
    expect(stable).toContain("`.verify/checks.json`: re-proven on this code: `unit`.");
    for (const verdict of ["baseline-fails", "inverted", "flaky"] as const) {
      const conflict: CanFailEntry = { ...entry, id: "later", breakDescription: "another break", verdict, clean: entry.broken!, rerun: undefined };
      const md = renderReport(run, [entry, conflict], undefined, subject);
      expect(md, verdict).toContain("conflicting results on this code");
      expect(md, verdict).toContain("`.verify/checks.json`: **not re-proven** on this code: `unit`.");
      expect(md, verdict).not.toContain("`unit` passes on this code");
    }
  });

  it("distinguishes proofs that do not directly cover or name the modified test path", async () => {
    const repo = makeRepo(LEAP_REPO);
    // Covers only src/** and runs generic `npm test`, so va cannot prove statically that it ran test/leap.test.js.
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/indirect");
    writeFileSync(join(repo, "test", "leap.test.js"), `${LEAP_REPO["test/leap.test.js"]}\n// touched\n`);
    git(repo, "commit", "-q", "-am", "edit test");

    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **no proof directly covers this path** (current proofs on this code: `unit` — confirm one runs this file).");
  });

  it("surfaces deleted files before files in scope for a current proof", async () => {
    const repo = makeRepo({
      ...LEAP_REPO,
      "test/keep.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isLeapYear } from '../src/leap.js';\ntest('basic', () => assert.equal(isLeapYear(2024), true));\n",
    });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/delete-test");
    rmSync(join(repo, "test", "leap.test.js"));
    writeFileSync(join(repo, "test", "keep.test.js"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isLeapYear } from '../src/leap.js';\ntest('basic2', () => assert.equal(isLeapYear(2024), true));\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "delete century test");

    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 4 === 0", replace: "false" }] });
    const md = buildReport(repo).markdown;
    const deletedIdx = md.indexOf("- `test/leap.test.js` (deleted): **removed test or check file** — confirm this was intended.");
    const keptIdx = md.indexOf("- `test/keep.test.js`: **execution unconfirmed** (in scope for `unit`).");
    expect(deletedIdx).toBeGreaterThan(-1);
    expect(keptIdx).toBeGreaterThan(deletedIdx);
  });

  it("reports semantic additions, edits, and removals in .verify/checks.json using merge-base", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    upsertCheck(repo, { id: "lint", lane: "unit", command: "node -e 'process.exit(0)'", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register checks");

    git(repo, "checkout", "-q", "-b", "feat/registry-edit");
    // Remove lint, weaken unit's command, and add a new check without proving.
    removeCheck(repo, "lint");
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node -e 'process.exit(0)'", covers: ["src/**", "test/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "change checks");

    // Advance main with an unrelated check after the branch diverged: merge-base must not flag it as removed.
    git(repo, "checkout", "-q", "main");
    upsertCheck(repo, { id: "main-only", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main adds check");

    git(repo, "checkout", "-q", "feat/registry-edit");
    await runAndRecord(repo, { checkId: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `.verify/checks.json`: **removed** `lint`; **not re-proven** on this code: `unit`.");
    expect(md).not.toContain("`main-only`");
  });

  it("does not flag .verify/checks.json when only syncCommit changes", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");

    git(repo, "checkout", "-q", "-b", "feat/sync-only");
    writeFiles(repo, { "src/note.txt": "hello\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add note");
    syncCheck(repo, "unit");

    await runAndRecord(repo, { checkId: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("### Changed test and check files");
  });

  it("preserves changed test visibility in closed runs and supports --base via CLI", async () => {
    const repo = makeRepo(LEAP_REPO);
    git(repo, "checkout", "-q", "-b", "release");
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "release baseline");

    git(repo, "checkout", "-q", "-b", "feat/on-release");
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nnode --test\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add verify.sh");

    await runAndRecord(repo, { checkId: "unit" });
    const cliRes = va(repo, "report", "--base", "release", "--close");
    expect(cliRes.code).toBe(0);
    expect(cliRes.out).toContain("Changed since `release`:");
    expect(cliRes.out).toContain("- `verify.sh`: **not re-proven** on this code with `va can-fail`.");

    // Switching back to main must still preserve the closed run's changed-test report.
    git(repo, "checkout", "-q", "main");
    const closedReport = buildReport(repo).markdown;
    expect(closedReport).toContain("Changed since `release`:");
    expect(closedReport).toContain("- `verify.sh`: **not re-proven** on this code with `va can-fail`.");
  });

  it("omits the section outside git and rejects --base outside git or on unknown refs", async () => {
    const dir = makeRepo(LEAP_REPO, { git: false });
    await runAndRecord(dir, { command: "node --test", name: "unit" });
    const md = buildReport(dir).markdown;
    expect(md).not.toContain("### Changed test and check files");
    expect(() => buildReport(dir, { base: "main" })).toThrow(/not a git repository/);

    const repo = makeRepo(LEAP_REPO);
    await runAndRecord(repo, { command: "node --test", name: "unit" });
    expect(() => buildReport(repo, { base: "no-such-ref" })).toThrow(/Could not resolve base "no-such-ref"/);
  });

  // S1: post-proof widening of covers cannot retroactively grant direct attribution.
  it("uses proof-time covers rather than post-proof edits to checks.json", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");

    git(repo, "checkout", "-q", "-b", "feat/post-proof-cover");
    writeFileSync(join(repo, "test", "leap.test.js"), `${LEAP_REPO["test/leap.test.js"]}\n// edited\n`);
    git(repo, "commit", "-q", "-am", "edit test");

    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    // Now widen covers in checks.json after the proof ran without re-proving.
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**", "test/**"] });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **no proof directly covers this path**");
    expect(md).not.toContain("- `test/leap.test.js`: **execution unconfirmed**");
    // S13: .verify/checks.json must agree and NOT mark `unit` as re-proven after its covers changed.
    expect(md).toContain("- `.verify/checks.json`: **not re-proven** on this code: `unit`.");
  });

  // S1 (mid-run): addEntry must not overwrite proof-time covers (including empty []) if checks.json changed during execution.
  it("preserves proof-time empty covers even when checks.json widens covers before addEntry runs", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: [] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");

    git(repo, "checkout", "-q", "-b", "feat/mid-run-cover");
    writeFileSync(join(repo, "test", "leap.test.js"), `${LEAP_REPO["test/leap.test.js"]}\n// touched\n`);
    git(repo, "commit", "-q", "-am", "edit test");

    // Mutate checks.json during the check command itself before addEntry persists the proof.
    upsertCheck(repo, {
      id: "unit",
      lane: "unit",
      command: `node -e "const fs=require('fs');const p='.verify/checks.json';const r=JSON.parse(fs.readFileSync(p,'utf8'));r.checks[0].covers=['src/**','test/**'];fs.writeFileSync(p,JSON.stringify(r,null,2)+'\\n')" && node --test`,
      covers: [],
    });
    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **no proof directly covers this path**");
    expect(md).not.toContain("- `test/leap.test.js`: **execution unconfirmed**");
  });

  // S2: --exclude, comments, arbitrary `node script formal`, and non-TLC files under `va formal` never grant direct attribution.
  it("treats ambiguous commands, arbitrary node formal scripts, and non-TLC files as indirect evidence", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const makeProof = (command: string): CanFailEntry => ({
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "unit",
      command,
      verdict: "can-fail",
      breakDescription: "broke src",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
    });
    for (const [command, file] of [
      ['npx vitest run --exclude "test/pay.test.js"', "test/pay.test.js"],
      ["npm test # test/pay.test.js", "test/pay.test.js"],
      ["node tools/other.js formal --exclude test/pay.test.js", "test/pay.test.js"],
      ["va formal --exclude specs/Lock.cfg specs", "specs/Lock.cfg"],
      ["va formal specs", "specs/helper.test.js"],
      ["va formal specs", "specs/Proof.lean"],
      // S15: va formal discovers .cfg files only, never standalone .tla proof modules under a directory.
      ["va formal specs/can-fail", "specs/can-fail/CanFailCoreProof.tla"],
      // S17: adjacent quoted and unquoted fragments concatenate into one argument (test/a.test.js.real.js).
      ["node 'test/a.test.js'.real.js", "test/a.test.js"],
      // S20: va formal skips TOOL_DIRS, requires lowercase .cfg, and --repo redirects outside this repo.
      ["va formal specs", "specs/vendor/A.cfg"],
      ["va formal specs", "specs/A.CFG"],
      ["va formal --repo ../other specs", "specs/Lock.cfg"],
      // S21: bare `verify.sh` searches PATH instead of executing ./verify.sh.
      ["verify.sh", "verify.sh"],
    ] as const) {
      const subject: ReportSubject = { ...run, diffChecks: { base: "main", files: [{ path: file }] } };
      const md = renderReport(run, [makeProof(command)], undefined, subject);
      expect(md, `${command} -> ${file}`).toContain(`- \`${file}\`: **no proof directly covers this path**`);
      expect(md, `${command} -> ${file}`).not.toContain(`- \`${file}\`: **execution unconfirmed**`);
    }
    // Positive checks: genuine `va formal specs` credits lowercase .cfg; explicit `./verify.sh` credits verify.sh.
    const tlcSubject: ReportSubject = { ...run, diffChecks: { base: "main", files: [{ path: "specs/Lock.cfg" }] } };
    expect(renderReport(run, [makeProof("va formal specs")], undefined, tlcSubject)).toContain("- `specs/Lock.cfg`: **execution unconfirmed** (in scope for `unit`).");
    const gateSubject: ReportSubject = { ...run, diffChecks: { base: "main", files: [{ path: "verify.sh" }] } };
    expect(renderReport(run, [makeProof("./verify.sh")], undefined, gateSubject)).toContain("- `verify.sh`: **execution unconfirmed** (in scope for `unit`).");
  });

  // S3: va new-run preserves diffChecks in closed runs for both report and publish after switching branches.
  it("preserves changed test warnings when closed via startRun (va new-run) for report and publish", async () => {
    const repo = makeRepo(LEAP_REPO);
    fakeGitHub(repo);
    git(repo, "checkout", "-q", "-b", "feat/new-run-close");
    writeFileSync(join(repo, "test", "leap.test.js"), "import { test } from 'node:test';\ntest('weak', () => {});\n");
    git(repo, "commit", "-q", "-am", "weaken test");

    await runAndRecord(repo, { command: "node --test", name: "unit" });
    const oldId = currentRun(repo).runId;
    startRun(repo);
    git(repo, "checkout", "-q", "main");

    const rep = buildReport(repo, { runId: oldId }).markdown;
    expect(rep).toContain("- `test/leap.test.js`: **not re-proven** on this code with `va can-fail`.");
    const plan = planPublish(repo, { runId: oldId });
    const pub = await publishEvidence(repo, { runId: oldId, fingerprint: plan.fingerprint });
    expect(pub.markdown).toContain("- `test/leap.test.js`: **not re-proven** on this code with `va can-fail`.");
  });

  // S4: shared registry validation handles omitted covers, unsupported version, and unreadable baselines.
  it("handles omitted covers in baseline, rejects unsupported versions, and flags unreadable baselines", async () => {
    const repo = makeRepo(LEAP_REPO);
    mkdirSync(join(repo, ".verify"), { recursive: true });
    // Valid registry entry with omitted covers (accepted by loadRegistry as []).
    writeFileSync(join(repo, ".verify", "checks.json"), JSON.stringify({ version: 1, checks: [{ id: "smoke", lane: "unit", command: "node --test" }] }) + "\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline without covers");

    git(repo, "checkout", "-q", "-b", "feat/remove-all");
    writeFileSync(join(repo, ".verify", "checks.json"), JSON.stringify({ version: 1, checks: [] }) + "\n");
    git(repo, "commit", "-q", "-am", "remove all checks");
    await runAndRecord(repo, { command: "node --test", name: "smoke" });
    expect(buildReport(repo).markdown).toContain("- `.verify/checks.json`: **removed** `smoke`.");

    // Unsupported version must be flagged as unreadable.
    writeFileSync(join(repo, ".verify", "checks.json"), JSON.stringify({ version: 2, checks: [] }) + "\n");
    expect(buildReport(repo).markdown).toContain("- `.verify/checks.json`: **could not be parsed** — fix before merging");

    // Unreadable baseline registry must be flagged rather than treated as empty.
    const badBase = makeRepo(LEAP_REPO);
    mkdirSync(join(badBase, ".verify"), { recursive: true });
    writeFileSync(join(badBase, ".verify", "checks.json"), "{broken json\n");
    git(badBase, "add", "-A");
    git(badBase, "commit", "-q", "-m", "broken baseline");
    git(badBase, "checkout", "-q", "-b", "feat/fix-json");
    writeFileSync(join(badBase, ".verify", "checks.json"), JSON.stringify({ version: 1, checks: [] }) + "\n");
    git(badBase, "commit", "-q", "-am", "replace registry");
    await runAndRecord(badBase, { command: "node --test", name: "smoke" });
    expect(buildReport(badBase).markdown).toContain("**baseline registry could not be parsed**");
  });

  // S5: committed removals/deletions stay visible even if temporarily restored in uncommitted local files.
  it("retains committed test deletions and registry removals even when restored locally", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline");

    git(repo, "checkout", "-q", "-b", "feat/hide-deletion");
    rmSync(join(repo, "test", "leap.test.js"));
    removeCheck(repo, "unit");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "delete test and check");

    // Restore both locally without committing, attempting to hide the committed PR deletions.
    git(repo, "checkout", "main", "--", "test/leap.test.js", ".verify/checks.json");
    // Unstage so only the working tree holds the restored copies while HEAD still has the deletions.
    git(repo, "reset", "-q", "HEAD", "--", "test/leap.test.js", ".verify/checks.json");

    await runAndRecord(repo, { command: "node --test", name: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **deleted in committed branch** (recreated only in uncommitted local files — commit it or confirm removal).");
    expect(md).toContain("**removed in committed branch** (restored only locally): `unit`");
  });

  // S5 (committed command swap + committed addition removed locally): local alternative proof cannot hide committed `true`.
  it("surfaces committed registry edits and additions that differ from local working tree", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline");

    git(repo, "checkout", "-q", "-b", "feat/committed-swap");
    // Commit weakened command `true` and a new check `extra`.
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**", "test/**"] });
    upsertCheck(repo, { id: "extra", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "weaken unit and add extra");

    // Locally switch `unit` to a passing real test command, prove it, and remove `extra` locally.
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test test/leap.test.js", covers: ["src/**", "test/**"] });
    removeCheck(repo, "extra");
    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });

    const md = buildReport(repo).markdown;
    expect(md).toContain("**modified in committed branch** (differs from local working tree): `unit`");
    expect(md).toContain("**added in committed branch** (missing or altered locally): `extra`");
  });

  // S6: publish carries --base on open runs, empty diffs still preserve --base on close, and closed runs reject conflicting --base.
  it("carries --base into publish, preserves --base on empty-diff close, and rejects conflicting --base without saving notes", async () => {
    const repo = makeRepo(LEAP_REPO);
    fakeGitHub(repo);
    git(repo, "checkout", "-q", "-b", "release");
    writeFiles(repo, { "src/r.js": "export const r = 1;\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "release");

    git(repo, "checkout", "-q", "-b", "feat/rel-test");
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nnode --test\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add verify.sh");

    await runAndRecord(repo, { command: "node --test", name: "unit" });
    // S14: invalid --base must fail before persisting findings/notVerified notes.
    expect(() => buildReport(repo, { base: "no-such-ref", notVerified: ["never saved"], findings: ["never saved finding"] })).toThrow(/Could not resolve base/);
    const cleanReport = buildReport(repo, { base: "release" }).markdown;
    expect(cleanReport).not.toContain("never saved");

    const plan = planPublish(repo, { base: "release" });
    const pub = await publishEvidence(repo, { base: "release", fingerprint: plan.fingerprint });
    expect(pub.markdown).toContain("Changed since `release`:");
    expect(pub.markdown).toContain("- `verify.sh`: **not re-proven**");

    // Close against release, then reject a conflicting --base without saving notes.
    buildReport(repo, { base: "release", close: true });
    expect(() => buildReport(repo, { base: "main", notVerified: ["conflict gap"] })).toThrow(/already closed.*--base "main" cannot be applied/);
    expect(() => buildReport(repo, { base: "no-such-ref" })).toThrow(/already closed.*--base "no-such-ref" cannot be applied/);
    const reopened = buildReport(repo, { base: "release" }).markdown;
    expect(reopened).toContain("Changed since `release`:");
    expect(reopened).not.toContain("conflict gap");

    // S6 empty-diff close: branch with only product changes still remembers --base release when closed.
    const emptyRepo = makeRepo(LEAP_REPO);
    git(emptyRepo, "checkout", "-q", "-b", "release");
    git(emptyRepo, "checkout", "-q", "-b", "feat/src-only");
    writeFiles(emptyRepo, { "src/extra.js": "export const x = 1;\n" });
    git(emptyRepo, "add", "-A");
    git(emptyRepo, "commit", "-q", "-m", "src only");
    await runAndRecord(emptyRepo, { command: "node --test", name: "unit" });
    const closedEmpty = buildReport(emptyRepo, { base: "release", close: true }).markdown;
    expect(closedEmpty).not.toContain("### Changed test and check files");
    expect(buildReport(emptyRepo, { base: "release" }).markdown).not.toContain("### Changed test and check files");
    expect(() => buildReport(emptyRepo, { base: "main" })).toThrow(/already closed.*--base "main" cannot be applied/);
  });

  // S7: disjoint/shallow history reports a warning instead of silently omitting committed changes.
  it("warns when committed branch changes cannot be compared against the default base", async () => {
    const repo = makeRepo(LEAP_REPO);
    git(repo, "checkout", "--orphan", "shallow-like");
    git(repo, "commit", "-q", "-m", "unrelated root");
    await runAndRecord(repo, { command: "node --test", name: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("### Changed test and check files");
    expect(md).toContain("Could not compare committed branch changes against main");
  });

  // S8: un-restored or crashed proofs never count as re-proven.
  it("does not credit un-restored or crashed proofs as re-proven", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const subject: ReportSubject = { ...run, diffChecks: { base: "main", files: [{ path: "test/a.test.js" }] } };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const unrestored: CanFailEntry = {
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "unit",
      command: "node test/a.test.js",
      covers: ["test/**"],
      verdict: "can-fail",
      breakDescription: "broke",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: false,
      head: run.head,
      code: run.code,
    };
    const crashedRepro: CanFailEntry = { ...unrestored, id: "p2", verdict: "reproduces", restored: true, crash: "SyntaxError: bad" };
    for (const entry of [unrestored, crashedRepro]) {
      const md = renderReport(run, [entry], undefined, subject);
      expect(md).toContain("- `test/a.test.js`: **not re-proven** on this code with `va can-fail`.");
    }
  });

  // S9: deletions outrank ordinary unproven edits and overflow reports hidden counts by category.
  it("ranks deletions above ordinary unproven edits and categorizes hidden overflow counts", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const files = [
      ...Array.from({ length: 22 }, (_, i) => ({ path: `test/a${String(i).padStart(2, "0")}.test.js` })),
      { path: "test/zzz.test.js", deleted: true as const },
    ];
    const subject: ReportSubject = { ...run, diffChecks: { base: "main", files } };
    const md = renderReport(run, [], undefined, subject);
    expect(md).toContain("- `test/zzz.test.js` (deleted): **removed test or check file**");
    expect(md).toContain("- ...and 3 more changed test or check files (3 not re-proven).");
  });

  // S10: replacing a test directory with a file (ENOTDIR), replacing with a symlink, or committing a symlink then restoring locally is flagged.
  it.skipIf(process.platform === "win32")("handles ENOTDIR deletions and flags working-tree and committed symlink replacements", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "test/sub/a.test.js": "export const a = 1;\n", "test/sym.test.js": "export const b = 1;\n", "test/csym.test.js": "export const c = 1;\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline");

    git(repo, "checkout", "-q", "-b", "feat/type-change");
    // Commit a symlink replacement for test/csym.test.js, then restore it as a regular file locally.
    rmSync(join(repo, "test", "csym.test.js"));
    symlinkSync("../src/leap.js", join(repo, "test", "csym.test.js"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "commit symlink");
    rmSync(join(repo, "test", "csym.test.js"));
    writeFileSync(join(repo, "test", "csym.test.js"), "export const c = 1;\n");

    rmSync(join(repo, "test", "sub"), { recursive: true, force: true });
    writeFileSync(join(repo, "test", "sub"), "now a regular file\n");
    rmSync(join(repo, "test", "sym.test.js"));
    symlinkSync("../src/leap.js", join(repo, "test", "sym.test.js"));

    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/sub/a.test.js` (deleted): **removed test or check file**");
    expect(md).toContain("- `test/sym.test.js`: **replaced with a symbolic link** — confirm this was intended.");
    expect(md).toContain("- `test/csym.test.js`: **replaced with a symbolic link in committed branch** (restored only in uncommitted local files");
  });

  // S11 & S12: distinct non-UTF-8 vs literal \x80 paths stay distinct, and secrets preceded by control chars are masked first.
  it("escapes backslashes and raw bytes distinctly and masks secrets before escaping control chars", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const pRaw = `test/\udc80.test.js`;
    const pLit = `test/\\x80.test.js`;
    const secret = `ghp_${"a".repeat(36)}`;
    const pSecret = `test/\t${secret}.test.js`;
    const subject: ReportSubject = { ...run, diffChecks: { base: "main", files: [{ path: pRaw }, { path: pLit }, { path: pSecret }] } };
    const md = renderReport(run, [], undefined, subject);
    expect(md).toContain("- `test/\\x80.test.js`: **not re-proven**");
    expect(md).toContain("- `test/\\\\x80.test.js`: **not re-proven**");
    expect(md).not.toContain(secret);
    expect(md).toContain("- `test/\\x09***`: **not re-proven**");
  });

  // S16: committing a weakened test, restoring original locally, and proving locally flags the committed-vs-local mismatch.
  it("flags a committed test edit whose local working copy differs when proven only locally", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline");

    git(repo, "checkout", "-q", "-b", "feat/committed-weak-test");
    writeFileSync(join(repo, "test", "leap.test.js"), "import { test } from 'node:test';\ntest('empty', () => {});\n");
    git(repo, "commit", "-q", "-am", "commit weakened test");

    // Restore strong test locally (uncommitted) and prove it locally.
    writeFileSync(join(repo, "test", "leap.test.js"), LEAP_REPO["test/leap.test.js"]!);
    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });

    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/leap.test.js`: **committed version differs from local working tree** (only the local copy was in scope for `unit`");
    expect(md).not.toContain("- `test/leap.test.js`: **execution unconfirmed**");
  });

  // S18: changing timeoutSeconds in checks.json invalidates registry proof credit until re-proven.
  it("does not credit registry edits to timeoutSeconds using an earlier proof with another timeout", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], timeoutSeconds: 60, syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "baseline");

    git(repo, "checkout", "-q", "-b", "feat/lower-timeout");
    await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/leap.js", find: "year % 100 === 0", replace: "false" }] });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], timeoutSeconds: 5 });

    const md = buildReport(repo).markdown;
    expect(md).toContain("- `.verify/checks.json`: **not re-proven** on this code: `unit`.");

    // Legacy proof missing recorded lane/timeoutSeconds cannot credit a registry lane edit either.
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const legacyProof: CanFailEntry = {
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "unit",
      checkId: "unit",
      command: "node --test",
      covers: ["src/**"],
      verdict: "can-fail",
      breakDescription: "broke",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
    };
    const subject: ReportSubject = {
      ...run,
      checks: { unit: { command: "node --test", covers: ["src/**"], lane: "formal" } },
      diffChecks: { base: "main", files: [{ path: ".verify/checks.json", checks: { added: [], modified: ["unit"], removed: [] } }] },
    };
    expect(renderReport(run, [legacyProof], undefined, subject)).toContain("- `.verify/checks.json`: **not re-proven** on this code: `unit`.");
  });

  // S19: overflow summary says "without direct proof" for non-direct proofs.
  it("labels hidden overflow items without direct proof consistently with visible rows", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const proof: CanFailEntry = {
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "other",
      command: "node other.js",
      verdict: "can-fail",
      breakDescription: "broke",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
    };
    const files = Array.from({ length: 22 }, (_, i) => ({ path: `test/a${String(i).padStart(2, "0")}.test.js` }));
    const subject: ReportSubject = { ...run, diffChecks: { base: "main", files } };
    const md = renderReport(run, [proof], undefined, subject);
    expect(md).toContain("- ...and 2 more changed test or check files (2 without direct proof).");
    const mapped = renderReport(run, [{ ...proof, command: "npm test", covers: ["test/**"] }], undefined, subject);
    expect(mapped).toContain("- ...and 2 more changed test or check files (2 with execution unconfirmed).");
    expect(mapped).not.toContain("re-proven on this code");
    for (const command of [
      "node test/one.js", "npm run build && node --test test/one.js", "vitest run --root other",
      "node --test --test-name-pattern=alpha test/one.js", "npm run build && vitest run --root other",
      "npm run build && node --test --test-name-pattern alpha test/one.js",
      "node scripts/setup.js && node --test --test-name-pattern=alpha --trace-warnings test/one.js",
    ]) {
      const scoped = { ...proof, command, covers: ["test/one.js", "test/other.js"] };
      const md = renderReport(run, [scoped], undefined, { ...run, diffChecks: { files: [{ path: "test/other.js" }] } });
      expect(md, command).toContain("`test/other.js`: **no proof directly covers this path**");
    }
    for (const command of [
      "node scripts/build.js && node --test",
      "node --test && node scripts/cleanup.js",
      "node scripts/setup.js && node --test --test-name-pattern=alpha",
      "node scripts/setup.js && vitest run -t alpha",
    ]) {
      const file = "test/other.js";
      const md = renderReport(run, [{ ...proof, command, covers: [file] }], undefined, { ...run, diffChecks: { files: [{ path: file }] } });
      expect(md, command).toContain("`test/other.js`: **execution unconfirmed**");
    }
    for (const [command, target] of [
      ["node scripts/setup.js && node --test --test-name-pattern=alpha test/one.js", "test/one.js"],
      ["node scripts/setup.js && node --test --test-name-pattern=alpha --trace-warnings test/one.js", "test/one.js"],
      ["cd pkg && npm run build && node --test --test-name-pattern=alpha test/one.js", "pkg/test/one.js"],
      ["cd pkg && echo ready && node --test test/one.js", "pkg/test/one.js"],
      ["cd pkg && npm run build && vitest run --root other", "pkg/other/test.js"],
    ] as const) {
      const covers = [target, "pkg/test/other.js"];
      const md = renderReport(run, [{ ...proof, command, covers }], undefined, { ...run, diffChecks: { files: covers.map((path) => ({ path })) } });
      expect(md, command).toContain(`\`${target}\`: **execution unconfirmed**`);
      expect(md, command).toContain("`pkg/test/other.js`: **no proof directly covers this path**");
    }
  });

  // S22, S23, S24: untracked output blob checks apply to both file rows and registry credit, and consider all run proofs.
  it("enforces untracked output blob matching for both file rows and registry credit across all proofs", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 1, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const proofV1: CanFailEntry = {
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "a",
      checkId: "a",
      command: "node test/a.test.js",
      covers: ["src/**"],
      lane: "unit",
      timeoutSeconds: 600,
      verdict: "can-fail",
      breakDescription: "broke",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
      untrackedBlobs: { "test/a.test.js": "100644 blob-v1" },
    };
    const proofV2: CanFailEntry = {
      ...proofV1,
      id: "p2",
      at: "2026-01-01T00:01:00Z",
      untrackedBlobs: { "test/a.test.js": "100644 blob-v2" },
    };
    const baseSubject: ReportSubject = {
      ...run,
      checks: { a: { command: "node test/a.test.js", covers: ["src/**"], lane: "unit" } },
      outputs: ["test/a.test.js"],
      untrackedBlobs: { "test/a.test.js": "100644 blob-v3" },
      diffChecks: {
        files: [
          { path: "test/a.test.js" },
          { path: ".verify/checks.json", checks: { added: ["a"], modified: [], removed: [] } },
        ],
      },
    };
    // S22 & S23: neither the test file nor its registry entry receives credit when blob-v3 was never proven.
    const mdStale = renderReport(run, [proofV1], undefined, baseSubject);
    expect(mdStale).toContain("- `test/a.test.js`: **not re-proven** on this code (earlier proof for `a` ran before this code).");
    expect(mdStale).toContain("- `.verify/checks.json`: **not re-proven** on this code: `a`.");

    // S24: when file returns to blob-v1 after a later proof ran on blob-v2, earlier proofV1 still counts for both.
    const revertedSubject: ReportSubject = { ...baseSubject, untrackedBlobs: { "test/a.test.js": "100644 blob-v1" } };
    const mdReverted = renderReport(run, [proofV1, proofV2], undefined, revertedSubject);
    expect(mdReverted).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `a`).");
    expect(mdReverted).toContain("- `.verify/checks.json`: re-proven on this code: `a`.");

    // S25: a deleted untracked output (absent from subject.untrackedBlobs) loses registry credit.
    const deletedOutputSubject: ReportSubject = { ...baseSubject, untrackedBlobs: {} };
    const mdDeleted = renderReport(run, [proofV1], undefined, deletedOutputSubject);
    expect(mdDeleted).toContain("- `.verify/checks.json`: **not re-proven** on this code: `a`.");

    // S26: a later never-fails for the same break on identical code supersedes an earlier can-fail for both file and registry.
    const neverFailsV1: CanFailEntry = {
      ...proofV1,
      id: "p3",
      at: "2026-01-01T00:02:00Z",
      verdict: "never-fails",
      broken: out,
    };
    const mdSuperseded = renderReport(run, [proofV1, neverFailsV1], undefined, revertedSubject);
    expect(mdSuperseded).toContain("- `test/a.test.js`: **not re-proven** on this code with `va can-fail`.");
    expect(mdSuperseded).toContain("- `.verify/checks.json`: **not re-proven** on this code: `a`.");

    // S27 & S30: when `node test/a.test.js` covers `test/b.test.js` and untracked `test/a.test.js` is deleted,
    // `test/b.test.js` loses credit AND header + Seen failing first + Reproduced bugs consistently treat it as stale.
    const proofCoveringB: CanFailEntry = { ...proofV1, covers: ["test/b.test.js"] };
    const deletedASubject: ReportSubject = {
      ...run,
      checks: { a: { command: "node test/a.test.js", covers: ["test/b.test.js"], lane: "unit" } },
      outputs: ["test/a.test.js"],
      untrackedBlobs: {},
      diffChecks: { files: [{ path: "test/b.test.js" }] },
    };
    const mdDeletedA = renderReport(run, [proofCoveringB], undefined, deletedASubject);
    expect(mdDeletedA).not.toContain("- `test/b.test.js`: **execution unconfirmed**");
    expect(mdDeletedA).toContain("- `test/b.test.js`: **not re-proven** on this code");
    expect(mdDeletedA).toContain("Uncommitted files changed after these ran: `a` fail-first. Rerun them on this code.");
    expect(mdDeletedA).toContain("that proof ran on other code. Prove it again on this code.");
    expect(mdDeletedA).not.toContain("`a` passes on this code");

    const reproCoveringB: CanFailEntry = { ...proofCoveringB, verdict: "reproduces", reproduces: "bug x", breakDescription: "fix x" };
    const mdDeletedRepro = renderReport(run, [reproCoveringB], undefined, {
      ...deletedASubject,
      checks: { a: { command: "node test/a.test.js", covers: ["test/b.test.js"], lane: "unit", reproduces: "bug x" } },
    });
    expect(mdDeletedRepro).toContain("Uncommitted files changed after these ran: `a` fail-first. Rerun them on this code.");
    expect(mdDeletedRepro).toContain("Failed on other code and passed when fix x.");
    expect(mdDeletedRepro).not.toContain("Fails on this code");

    // S28: proofV1 passes on V1, never-fails on V2, reverted to V1 -> Seen failing first and Changed files both select proofV1.
    const neverFailsV2: CanFailEntry = { ...proofV2, id: "p4", at: "2026-01-01T00:03:00Z", verdict: "never-fails", broken: out };
    const mdConsistent = renderReport(run, [proofV1, neverFailsV2], undefined, revertedSubject);
    expect(mdConsistent).toContain("- `a` passes on this code and fails when broke");
    expect(mdConsistent).not.toContain("did not fail");
    expect(mdConsistent).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `a`).");

    // S29: a second proof with a one-off timeout override does not discard an earlier proof matching the registered timeout.
    const proofOverrideTimeout: CanFailEntry = { ...proofV1, id: "p5", at: "2026-01-01T00:04:00Z", timeoutSeconds: 10 };
    const mdTimeout = renderReport(run, [proofV1, proofOverrideTimeout], undefined, revertedSubject);
    expect(mdTimeout).toContain("- `.verify/checks.json`: re-proven on this code: `a`.");

    // S31: staging an unchanged covered test that was created as an untracked output retains proof credit while deletion is still rejected.
    const share = fileShare("test/a.test.js", "100644 blob-v1");
    const baseZero = shareSum([]);
    const withStaged = shareSum([share]);
    const coveredProof: CanFailEntry = {
      ...proofV1,
      covers: ["test/**"],
      code: baseZero,
      untrackedBlobs: { "test/a.test.js": "100644 blob-v1" },
    };
    const stagedSubject: ReportSubject = {
      ...run,
      code: withStaged,
      base: baseZero,
      outputs: ["test/a.test.js"],
      untrackedBlobs: {},
      checks: { a: { command: "node test/a.test.js", covers: ["test/**"], lane: "unit" } },
      diffChecks: {
        files: [
          { path: "test/a.test.js" },
          { path: ".verify/checks.json", checks: { added: ["a"], modified: [], removed: [] } },
        ],
      },
    };
    const mdStaged = renderReport(run, [coveredProof], undefined, stagedSubject);
    expect(mdStaged).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `a`).");
    expect(mdStaged).toContain("- `.verify/checks.json`: re-proven on this code: `a`.");
    // Deleting the covered file changes `code` back to baseZero without the untracked blob, so standing() rejects it.
    const deletedCoveredSubject: ReportSubject = { ...stagedSubject, code: baseZero };
    const mdDeletedCovered = renderReport(run, [coveredProof], undefined, deletedCoveredSubject);
    expect(mdDeletedCovered).not.toContain("- `test/a.test.js`: **execution unconfirmed**");
    expect(mdDeletedCovered).toContain("- `.verify/checks.json`: **not re-proven** on this code: `a`.");
  });
});
