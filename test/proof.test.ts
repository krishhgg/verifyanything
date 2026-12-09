import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, readFileSync, statSync, writeFileSync, mkdirSync, copyFileSync, symlinkSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { assertNoBreakOnDisk, checkCanFail, recoverInterruptedBreak } from "../src/core/canFail.js";
import { checkDeterminism } from "../src/core/determinism.js";
import { affectedChecks, loadRegistry, runAndRecord, syncCheck, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { currentRun, recordArtifact, recordNote } from "../src/core/evidence.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const sha = (p: string): string => createHash("sha256").update(readFileSync(p)).digest("hex");
/** The pid of a process that has already exited. */
const deadPid = (): number => spawnSync(process.execPath, ["-e", ""]).pid!;

describe("check_can_fail", () => {
  it("proves a test suite catches a planted bug and restores the file byte for byte", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**"] });
    const before = sha(join(repo, "src/leap.js"));
    const res = await checkCanFail(repo, {
      checkId: "unit",
      description: "the century rule is removed",
      edits: [{ file: "src/leap.js", find: "  if (year % 100 === 0) return false;\n", replace: "" }],
    });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.restored).toBe(true);
    expect(sha(join(repo, "src/leap.js"))).toBe(before);
    expect(git(repo, "status", "--porcelain", "--", "src")).toBe("");
    const check = loadRegistry(repo).checks[0]!;
    expect(check.failFirst?.break).toBe("the century rule is removed");
    expect(check.failFirst?.commit).toBe(git(repo, "rev-parse", "HEAD"));
  });

  it("reports never-fails when the break is not covered by the tests", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "src/unused.js": "export const x = 1;\n" });
    const res = await checkCanFail(repo, { command: "npm test", edits: [{ file: "src/unused.js", find: "1", replace: "2" }] });
    expect(res.entry.verdict).toBe("never-fails");
    expect(res.explanation).toMatch(/does not detect this break/);
  });

  it("reports baseline-fails when the check already fails", async () => {
    const repo = makeRepo(LEAP_REPO);
    const res = await checkCanFail(repo, { command: "exit 3", edits: [{ file: "src/leap.js", find: "400", replace: "401" }] });
    expect(res.entry.verdict).toBe("baseline-fails");
  });

  it("applies a unified diff", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = [
      "--- a/src/leap.js",
      "+++ b/src/leap.js",
      "@@ -1,5 +1,4 @@",
      " export function isLeapYear(year) {",
      "-  if (year % 400 === 0) return true;",
      "   if (year % 100 === 0) return false;",
      "   return year % 4 === 0;",
      " }",
    ].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
    expect(git(repo, "status", "--porcelain", "--", "src", "test")).toBe("");
  });

  it("applies a patch that adds and deletes files, then restores both", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "src/old.js": "export const old = 1;\n" });
    const patch = [
      "--- a/src/old.js",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-export const old = 1;",
      "--- /dev/null",
      "+++ b/src/new.js",
      "@@ -0,0 +1 @@",
      "+export const added = 2;",
      "",
    ].join("\n");
    const check = "node -e \"process.exit(require('fs').existsSync('src/new.js') ? 1 : 0)\"";
    const res = await checkCanFail(repo, { command: check, patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles.sort()).toEqual(["src/new.js", "src/old.js"]);
    expect(readFileSync(join(repo, "src/old.js"), "utf8")).toBe("export const old = 1;\n");
    expect(existsSync(join(repo, "src/new.js"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--", "src")).toBe("");
  });

  it.skipIf(process.platform === "win32")("keeps a file's mode through the break and the restore", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "bin/run.sh": "#!/bin/sh\nexit 0\n" });
    chmodSync(join(repo, "bin/run.sh"), 0o755);
    const res = await checkCanFail(repo, { command: "./bin/run.sh", edits: [{ file: "bin/run.sh", find: "exit 0", replace: "exit 1" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(statSync(join(repo, "bin/run.sh")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(repo, "bin/run.sh"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
  });

  // A backup holds the file's bytes for as long as the run folder stays. Under a umask of 002 it was 0664, so a
  // 0600 .env became readable by the group and everyone else.
  it.skipIf(process.platform === "win32")("writes the backup of a private file with the file's own mode", async () => {
    const repo = makeRepo({ "env.check.cjs": 'process.exit(/API_KEY=\\S+/.test(require("fs").readFileSync(".env", "utf8")) ? 0 : 1);\n' });
    writeFileSync(join(repo, ".env"), "API_KEY=sk-live-4f9a2c\n", { mode: 0o600 });
    chmodSync(join(repo, ".env"), 0o600);
    writeFileSync(join(repo, "run.sh"), "exit 0\n");
    chmodSync(join(repo, "run.sh"), 0o640);
    const umask = process.umask(0o002);
    try {
      const env = await checkCanFail(repo, { command: "node env.check.cjs", edits: [{ file: ".env", find: "API_KEY=sk-live-4f9a2c", replace: "API_KEY=" }] });
      expect(env.entry.verdict).toBe("can-fail");
      const patch = await checkCanFail(repo, { command: "sh run.sh", patch: "--- a/run.sh\n+++ b/run.sh\n@@ -1 +1 @@\n-exit 0\n+exit 1\n" });
      expect(patch.entry.verdict).toBe("can-fail");
    } finally {
      process.umask(umask);
    }
    const runs = join(repo, ".verify", "runs");
    const backups = spawnSync("find", [runs, "-name", "*.bak"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean).sort();
    expect(backups).toHaveLength(2);
    const modes = backups.map((b) => [readFileSync(b, "utf8"), (statSync(b).mode & 0o777).toString(8)]);
    expect(modes).toEqual(
      expect.arrayContaining([
        ["API_KEY=sk-live-4f9a2c\n", "600"],
        ["exit 0\n", "640"],
      ]),
    );
    const patches = spawnSync("find", [runs, "-name", "break.patch"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
    expect(patches.map((p) => (statSync(p).mode & 0o777).toString(8))).toEqual(["600"]);
    expect(statSync(join(repo, ".env")).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(repo, ".env"), "utf8")).toBe("API_KEY=sk-live-4f9a2c\n");
  });

  it("shows a bug-fix test fails against the base branch (againstRef)", async () => {
    const noTests: Record<string, string> = { ...LEAP_REPO, "src/leap.js": "export function isLeapYear(year) {\n  return year % 4 === 0;\n}\n" };
    delete noTests["test/leap.test.js"];
    const repo = makeRepo({ ...noTests, "test/smoke.test.js": "import { test } from 'node:test';\ntest('smoke', () => {});\n" });
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(repo, { "src/leap.js": LEAP_REPO["src/leap.js"]!, "test/leap.test.js": LEAP_REPO["test/leap.test.js"]! });
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
    // The uncommitted fix and new test are still in place.
    expect(readFileSync(join(repo, "src/leap.js"), "utf8")).toBe(LEAP_REPO["src/leap.js"]);
    expect(existsSync(join(repo, "test/leap.test.js"))).toBe(true);
  });

  it("refuses ambiguous edits without touching anything", async () => {
    const repo = makeRepo(LEAP_REPO);
    await expect(checkCanFail(repo, { command: "npm test", edits: [{ file: "src/leap.js", find: "return", replace: "throw" }] })).rejects.toThrow(/appears 3 times/);
    await expect(checkCanFail(repo, { command: "npm test", edits: [{ file: "../outside.js", find: "a", replace: "b" }] })).rejects.toThrow(/outside the repository/);
    expect(git(repo, "status", "--porcelain", "--", "src")).toBe("");
  });

  it("accepts a repo reached through a symlink and refuses a symlink that leads outside", async () => {
    // macOS temp dirs live under /var, a symlink to /private/var; git reports the real path.
    const repo = realpathSync(makeRepo(LEAP_REPO));
    const link = join(tempDir(), "repo-link");
    symlinkSync(repo, link);
    const before = sha(join(repo, "src/leap.js"));
    const r = await checkCanFail(link, { command: "npm test", edits: [{ file: join(repo, "src/leap.js"), find: "year % 400 === 0", replace: "false" }] });
    expect(r.entry.verdict).toBe("can-fail");
    expect(sha(join(repo, "src/leap.js"))).toBe(before);

    const outside = join(tempDir(), "outside.js");
    writeFileSync(outside, "keep me\n");
    symlinkSync(outside, join(repo, "src/escape.js"));
    await expect(checkCanFail(repo, { command: "npm test", edits: [{ file: "src/escape.js", find: "keep", replace: "lose" }] })).rejects.toThrow(/outside the repository/);
    expect(readFileSync(outside, "utf8")).toBe("keep me\n");
  });

  it("restores files left broken by a killed run, and leaves files someone changed since", () => {
    const repo = makeRepo({ ...LEAP_REPO, "src/other.js": "export const other = 1;\n" });
    const hash = (b: Buffer | string): string => createHash("sha256").update(b).digest("hex");
    const original = readFileSync(join(repo, "src/leap.js"));
    const other = readFileSync(join(repo, "src/other.js"));
    const backupDir = join(repo, ".verify", "runs", "x", "can-fail-dead");
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(join(repo, "src/leap.js"), join(backupDir, "0.bak"));
    copyFileSync(join(repo, "src/other.js"), join(backupDir, "1.bak"));
    writeFileSync(join(repo, "src/leap.js"), "broken\n");
    writeFileSync(join(repo, "src/other.js"), "someone's edit\n");
    writeFileSync(join(repo, "src/.leap.js.va-dead.tmp"), "half");
    mkdirSync(join(repo, ".verify", "can-fail.lock"), { recursive: true });
    writeFileSync(
      join(repo, ".verify", "can-fail.lock", "1.json"),
      JSON.stringify({
        version: 2,
        id: "dead",
        pid: deadPid(),
        host: hostname(),
        startedAt: "",
        state: "breaking",
        backupDir,
        snapshots: [
          { path: "src/leap.js", existed: true, sha256: hash(original), backup: join(backupDir, "0.bak"), brokenExists: true, brokenSha256: hash("broken\n") },
          { path: "src/other.js", existed: true, sha256: hash(other), backup: join(backupDir, "1.bak"), brokenExists: true, brokenSha256: hash("other broken\n") },
        ],
      }),
    );
    const r = recoverInterruptedBreak(repo);
    expect(r.recovered).toBe(true);
    // Only the file recovery put back is reported as restored; the edited one is reported as a problem.
    expect(r.files).toEqual(["src/leap.js"]);
    expect(readFileSync(join(repo, "src/leap.js"))).toEqual(original);
    expect(readFileSync(join(repo, "src/other.js"), "utf8")).toBe("someone's edit\n");
    expect(r.problems).toEqual([`src/other.js changed while the break was applied, so it was left as it is, and may still hold the break. The original is in .verify/runs/x/can-fail-dead/1.bak.`]);
    expect(r.unresolved).toEqual(["src/other.js"]);
    expect(existsSync(join(repo, "src/.leap.js.va-dead.tmp"))).toBe(false);
    // The lock stays until the person chooses, so the backup is still there to take.
    expect(existsSync(join(repo, ".verify", "can-fail.lock", "1.json"))).toBe(true);
    expect(recoverInterruptedBreak(repo).unresolved).toEqual(["src/other.js"]);
    expect(recoverInterruptedBreak(repo, { resolve: "keep" }).unresolved).toEqual([]);
    expect(readFileSync(join(repo, "src/other.js"), "utf8")).toBe("someone's edit\n");
    expect(existsSync(join(repo, ".verify", "can-fail.lock", "1.json"))).toBe(false);
    expect(recoverInterruptedBreak(repo).recovered).toBe(false);
  });

  it("keeps a 0.1.0 lock and a file it cannot check as they are, and says how to put the original back", () => {
    const repo = makeRepo(LEAP_REPO);
    const original = readFileSync(join(repo, "src/leap.js"));
    const backupDir = join(repo, ".verify", "runs", "x", "can-fail-old");
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(join(repo, "src/leap.js"), join(backupDir, "0.bak"));
    writeFileSync(join(repo, "src/leap.js"), "broken\n");
    const lock = join(repo, ".verify", "can-fail.lock");
    writeFileSync(lock, JSON.stringify({ pid: deadPid(), startedAt: "", backupDir, snapshots: [{ path: "src/leap.js", existed: true, sha256: createHash("sha256").update(original).digest("hex"), backup: join(backupDir, "0.bak") }] }));
    // The lock does not say what the break wrote, so "broken" may be the break or someone's edit.
    const says = /src\/leap\.js differs from before an interrupted can-fail run\..*cannot tell the break from later edits.*cp -- \.verify\/runs\/x\/can-fail-old\/0\.bak src\/leap\.js.*delete \.verify\/can-fail\.lock/s;
    expect(() => recoverInterruptedBreak(repo)).toThrow(says);
    expect(readFileSync(join(repo, "src/leap.js"), "utf8")).toBe("broken\n");
    expect(statSync(lock).isFile()).toBe(true);
    // Until the person picks, a check would run against what may be the break, so it refuses, and so does restore.
    expect(() => assertNoBreakOnDisk(repo)).toThrow(/may have left its break in src\/leap\.js\. Run va restore/);
    expect(() => recoverInterruptedBreak(repo)).toThrow(says);
    copyFileSync(join(backupDir, "0.bak"), join(repo, "src/leap.js"));
    expect(recoverInterruptedBreak(repo).recovered).toBe(false);
    expect(statSync(lock).isDirectory()).toBe(true);
    expect(() => assertNoBreakOnDisk(repo)).not.toThrow();
  });

  it("gives a command that restores only the named file, whatever its name holds", () => {
    // Unquoted, sh would read src/[ab] it's.js as a glob, two words, and an open quote.
    const name = "src/[ab] it's.js";
    const repo = makeRepo({ ...LEAP_REPO, [name]: "original\n", "src/a.js": "other\n" });
    const backupDir = join(repo, ".verify", "runs", "x", "can-fail-old");
    mkdirSync(backupDir, { recursive: true });
    copyFileSync(join(repo, name), join(backupDir, "0.bak"));
    writeFileSync(join(repo, name), "broken\n");
    writeFileSync(join(repo, ".verify", "can-fail.lock"), JSON.stringify({ pid: deadPid(), startedAt: "", backupDir, snapshots: [{ path: name, existed: true, sha256: createHash("sha256").update("original\n").digest("hex"), backup: join(backupDir, "0.bak") }] }));
    let message = "";
    try {
      recoverInterruptedBreak(repo);
    } catch (e) {
      message = (e as Error).message;
    }
    const command = /with: (cp .*)\. To keep it as it is/s.exec(message)?.[1];
    expect(command).toBeDefined();
    spawnSync("sh", ["-c", command!], { cwd: repo });
    expect(readFileSync(join(repo, name), "utf8")).toBe("original\n");
    expect(readFileSync(join(repo, "src/a.js"), "utf8")).toBe("other\n");
    expect(recoverInterruptedBreak(repo).recovered).toBe(false);
  });
});

describe("check_determinism", () => {
  it("passes a repeatable command and catches a random one", async () => {
    const repo = makeRepo(LEAP_REPO);
    const ok = await checkDeterminism(repo, { commands: ["node -e \"for (let i=0;i<3;i++) console.log('frame', i, 'hash', i*7)\""] });
    expect(ok.verdict).toBe("deterministic");
    const bad = await checkDeterminism(repo, { commands: ["node -e \"console.log('frame 0 hash', Math.random())\""], times: 2 });
    expect(bad.verdict).toBe("nondeterministic");
    expect(bad.divergence?.line).toBe(1);
  });

  it("compares two runtimes on matching lines only", async () => {
    const repo = makeRepo(LEAP_REPO);
    const e = await checkDeterminism(repo, {
      commands: ["node -e \"console.log('took', Date.now()); console.log('hash=abc')\"", "node -e \"console.log('elapsed', process.hrtime()); console.log('hash=abc')\""],
      match: "hash=(\\w+)",
    });
    expect(e.verdict).toBe("deterministic");
    expect(e.runs).toHaveLength(2);
    const none = await checkDeterminism(repo, { commands: ["echo nothing"], match: "hash=(\\w+)" });
    expect(none.verdict).toBe("inconclusive");
  });

  // va same caps --times at 1000. The MCP tool and the core took any count, so an agent could start a
  // million runs. All three now share one limit.
  it("refuses times past 1000, or not a whole number, before it runs anything", async () => {
    const repo = makeRepo(LEAP_REPO);
    const marker = join(tempDir("va-times-"), "ran");
    const command = `node -e "require('fs').appendFileSync(process.argv[1], 'x')" "${marker}"`;
    for (const times of [0, 2.5, 1001]) {
      await expect(checkDeterminism(repo, { commands: [command], times })).rejects.toThrow("times must be a whole number from 1 to 1000.");
    }
    expect(existsSync(marker)).toBe(false);
  });
});

describe("checks, affected, drift, report", () => {
  it("selects affected checks, flags drift, and writes a report", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "docs/leap.md": "# Leap years\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    upsertCheck(repo, { id: "docs", lane: "unit", command: "true", covers: ["docs/**"], syncCommit: "HEAD" });
    upsertCheck(repo, { id: "always", lane: "unit", command: "true" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register checks");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFiles(repo, { "src/leap.js": LEAP_REPO["src/leap.js"]!.replace("year % 4 === 0", "(year & 3) === 0") });
    git(repo, "commit", "-qam", "faster leap check");

    const aff = affectedChecks(repo, "main");
    expect(aff.changed).toEqual(["src/leap.js"]);
    expect(aff.affected.map((a) => a.check.id).sort()).toEqual(["always", "unit"]);
    expect(aff.unaffected.map((c) => c.id)).toEqual(["docs"]);

    const drift = verificationDrift(repo);
    const unit = drift.checks.find((c) => c.id === "unit")!;
    expect(unit.status).toBe("needs-review");
    expect(unit.commits[0]?.subject).toBe("faster leap check");
    expect(unit.failFirst).toBe("never");
    expect(drift.checks.find((c) => c.id === "docs")!.status).toBe("in-sync");
    expect(drift.checks.find((c) => c.id === "always")!.status).toBe("unknown");
    syncCheck(repo, "unit");
    expect(verificationDrift(repo).checks.find((c) => c.id === "unit")!.status).toBe("in-sync");

    const run = await runAndRecord(repo, { checkId: "unit" });
    expect(run.result.passed).toBe(true);
    await runAndRecord(repo, { command: "node -e \"process.exit(4)\"", name: "broken thing" });
    writeFiles(repo, { "shot.png": "not really a png" });
    recordArtifact(repo, { path: "shot.png", label: "Leap year result", feature: "leap-check", proves: "1900 shows as a common year" });
    recordNote(repo, "finding", "2100 was wrong before this change");
    const report = buildReport(repo, { notVerified: ["Years before 1582 (Julian calendar)"] });
    expect(report.markdown).toContain("| unit: `npm test` | pass |");
    expect(report.markdown).toContain("**FAIL** (exit 4)");
    expect(report.markdown).toContain("![Leap year result](artifacts/01-leap-year-result.png)");
    expect(report.markdown).toContain("- Years before 1582 (Julian calendar)");
    expect(report.markdown).toContain("### Findings");
    expect(existsSync(join(currentRun(repo).dir, "artifacts", "01-leap-year-result.png"))).toBe(true);
    // Evidence stays out of git.
    expect(git(repo, "status", "--porcelain", "--", ".verify/runs")).toBe("");
  });

  it("separates uncommitted changes from committed drift, and labels named runs and videos in the report", async () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    writeFiles(repo, { "test/new.property.test.js": "import { test } from 'node:test';\ntest('p', () => {});\n" });
    const d = verificationDrift(repo).checks[0]!;
    expect(d.status).toBe("uncommitted");
    expect(d.changedFiles).toEqual(["test/new.property.test.js"]);
    expect(d.reason).toContain("va checks sync unit");

    await runAndRecord(repo, { command: "node -e 0", name: "skill: launch and doctor" });
    writeFiles(repo, { "run.webm": "video", "after.png": "png" });
    recordArtifact(repo, { path: "run.webm", label: "Checkout video" });
    recordArtifact(repo, { path: "after.png", label: "After checkout" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("| skill: launch and doctor: `node -e 0` | pass |");
    expect(md).toMatch(/Video: \[Checkout video\]\(artifacts\/01-checkout-video\.webm\)\n\n\*\*After checkout\*\*/);
  });

  it("drops the fail-first record when the command changes", () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test" });
    const reg = loadRegistry(repo);
    reg.checks[0]!.failFirst = { at: "now", break: "x" };
    writeFileSync(join(repo, ".verify", "checks.json"), JSON.stringify(reg));
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test", proves: "leap years" });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeDefined();
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test -- --only" });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(() => upsertCheck(repo, { id: "Bad Id", lane: "unit", command: "x" })).toThrow(/lowercase/);
  });

  it("finds structural problems in verify skills", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": "---\nname: verify-app\ndescription: x\n---\n# Launch\n# Doctor\n# Drive\n# Evidence\n",
      ".agents/skills/verify-app/features/README.md": "- [Search](./search.md)\n- [Gone](./gone.md)\n",
      ".agents/skills/verify-app/features/search.md": "# Search\n## Sub-features\n## How to get to it (user POV)\n## Driving it with x\n## Gotchas\n",
      ".agents/skills/verify-app/features/orphan.md": "# Orphan\n",
    });
    const issues = verificationDrift(repo).featureMaps.map((f) => f.issue);
    expect(issues).toContain("SKILL.md has no Cleanup section");
    expect(issues).toContain("features/orphan.md is not listed in features/README.md");
    expect(issues).toContain("features/README.md links gone.md, which does not exist");
    expect(issues).toContain('features/orphan.md has no "Gotchas" section');
    expect(issues.some((i) => i.startsWith("features/search.md"))).toBe(false);
  });

  it("does not count a link out of features/ as a missing feature file", () => {
    const repo = makeRepo({
      ".agents/skills/verify-app/SKILL.md": "---\nname: verify-app\ndescription: x\n---\n# Launch\n# Doctor\n# Drive\n# Evidence\n# Cleanup\n",
      ".agents/skills/verify-app/features/README.md": "- [Search](./search.md#drive)\n\nSee [SKILL.md](../SKILL.md#launch) and [SKILL.md](../SKILL.md).\n",
      ".agents/skills/verify-app/features/search.md": "# Search\n## Sub-features\n## How to get to it (user POV)\n## Driving it with x\n## Gotchas\n",
    });
    expect(verificationDrift(repo).featureMaps).toEqual([]);
  });
});
