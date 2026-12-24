import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { allCurrent, loadRegistry, runAndRecord, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { checkDeterminism, judgeRuns } from "../src/core/determinism.js";
import { currentRun, readEntries, type CanFailEntry, type CheckEntry, type RunInfo } from "../src/core/evidence.js";
import { CommandCancelled, withCancel } from "../src/core/exec.js";
import { runFormal } from "../src/core/formal.js";
import { planVerification } from "../src/core/plan.js";
import { planPublish } from "../src/core/publish.js";
import { buildReport, presentEntries, renderReport, type ReportSubject } from "../src/core/report.js";
import { surveyRepo } from "../src/core/survey.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(repo: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, "--repo", repo, ...args], {
    cwd: repo,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ...env },
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

describe("Council #1 hardening: flake preservation and closed-run immutability", () => {
  it("never lets a later single pass hide a measured flake on unchanged files", async () => {
    const repo = makeRepo({
      "src/app.js": "export const ok = true;\n",
      "flaky.cjs": "const fs = require('fs'); const f = '.count'; const n = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1; fs.writeFileSync(f, String(n)); process.exit(n === 2 || n === 4 ? 1 : 0);\n",
      ".gitignore": ".verify/runs/\n.count\n",
    });
    const cmd = `${process.execPath} flaky.cjs`;
    upsertCheck(repo, { id: "flaky", lane: "unit", command: cmd, covers: ["src/**"], syncCommit: "HEAD" });

    // Repeat 4: runs 1,3 pass; runs 2,4 fail -> flaky (2 of 4).
    const first = await runAndRecord(repo, { checkId: "flaky", repeat: 4 });
    expect(first.flaky).toBe(true);
    expect(first.passes).toBe(2);

    // Run 5 (plain single run on identical unchanged files) passes.
    const second = await runAndRecord(repo, { checkId: "flaky" });
    expect(second.result.passed).toBe(true);

    // Report must NOT hide the measured flake behind "pass (2 runs, latest shown)".
    const md = buildReport(repo).markdown;
    expect(md).toContain("**flaky** (passed 3 of 5 across 2 runs)");
    expect(md).not.toContain("pass (2 runs, latest shown)");

    // Once the code changes and passes cleanly, the new code shows a clean pass.
    writeFileSync(join(repo, "src/app.js"), "export const ok = 2;\n");
    const third = await runAndRecord(repo, { checkId: "flaky" });
    expect(third.result.passed).toBe(true);
    const mdFixed = buildReport(repo).markdown;
    expect(mdFixed).toContain("| pass |");
    expect(mdFixed).not.toContain("**flaky**");

    // Rerunning a slow deterministic check with a larger timeout must NOT combine earlier timeouts as flaky.
    const slowRepo = makeRepo({
      "slow.cjs": "setTimeout(() => process.exit(0), 1200);\n",
      ".gitignore": ".verify/runs/\n",
    });
    upsertCheck(slowRepo, { id: "slow", lane: "unit", command: `${process.execPath} slow.cjs`, covers: ["slow.cjs"], syncCommit: "HEAD" });
    const timedOut = await runAndRecord(slowRepo, { checkId: "slow", repeat: 2, timeoutSeconds: 1 });
    expect(timedOut.result.timedOut).toBe(true);
    expect(timedOut.flaky).toBeUndefined();
    const enoughTime = await runAndRecord(slowRepo, { checkId: "slow", timeoutSeconds: 5 });
    expect(enoughTime.result.passed).toBe(true);
    const slowMd = buildReport(slowRepo).markdown;
    expect(slowMd).not.toContain("**flaky**");
    expect(slowMd).toContain("**timed out** (0 of 2 passed) (timeout: 1s)");
    expect(slowMd).toContain("pass (timeout: 5s)");
  });

  it("recomputes flaky cleanly when reproduces is cleared, and keeps closed runs frozen", async () => {
    const repo = makeRepo({
      "src/bug.js": "export const x = 1;\n",
      ".gitignore": ".verify/\n",
    });
    fakeGitHub(repo);
    const failCmd = `${process.execPath} -e "console.error('bug-marker');process.exit(1)"`;
    upsertCheck(repo, {
      id: "repro1",
      lane: "unit",
      command: failCmd,
      covers: ["src/**"],
      reproduces: "x is wrong",
      expect: "bug-marker",
      syncCommit: "HEAD",
    });
    await runAndRecord(repo, { checkId: "repro1" });
    const closed = buildReport(repo, { close: true });
    expect(closed.markdown).toContain("reproduces the bug");

    // Clearing reproduces in the live registry must NOT retroactively turn the closed run into a failure.
    upsertCheck(repo, { id: "repro1", lane: "unit", command: failCmd, covers: ["src/**"], reproduces: "" });
    const closedAgain = buildReport(repo, { runId: closed.run.runId });
    expect(closedAgain.markdown).toContain("reproduces the bug");
    expect(closedAgain.markdown).not.toContain("**FAIL**");
    const pubPlan = planPublish(repo, { runId: closed.run.runId });
    expect(pubPlan.runId).toBe(closed.run.runId);

    // On an open run, stripping reproduces from a flaky repro with 0 passes must not leave "flaky (passed 0 of 3)".
    const run = currentRun(repo);
    const flakyZeroPass: CheckEntry = {
      type: "check",
      id: "c1",
      at: new Date().toISOString(),
      name: "repro1",
      checkId: "repro1",
      command: failCmd,
      reproduces: "x is wrong",
      repeat: 3,
      passes: 0,
      reproduced: 2,
      flaky: true,
      result: { passed: false, exitCode: 1, signal: null, timedOut: false, durationMs: 5, stdout: "o", stderr: "e", tail: "" },
    };
    const converted = presentEntries(run, [flakyZeroPass])[0] as CheckEntry;
    expect(converted.flaky).toBeUndefined();
    expect(converted.reproduces).toBeUndefined();
    const mdConverted = renderReport(run, [converted]);
    expect(mdConverted).toContain("**FAIL** (exit 1) (0 of 3 passed)");
    expect(mdConverted).not.toContain("**flaky**");
  });
});

describe.skipIf(process.platform === "win32")("Council #1 hardening: va formal safety, parse errors, and Docker cleanup", () => {
  function fakeBin(name: string, body: string): { bin: string; dir: string } {
    const dir = tempDir(`va-hard-${name}-`);
    const bin = join(dir, "bin");
    mkdirSync(bin, { recursive: true });
    const file = join(bin, name);
    writeFileSync(file, `#!/bin/sh\n${body}\n`);
    chmodSync(file, 0o755);
    return { bin, dir };
  }

  it("rejects TLA+ syntax/tool errors in va can-fail as wrong-reason, while accepting genuine invariant violations", async () => {
    const repo = makeRepo({
      "specs/Ok.tla": "---- MODULE Ok ----\nInv == TRUE\n====\n",
      "specs/Ok.cfg": "SPECIFICATION Spec\n",
      ".gitignore": ".verify/\n",
    });
    const { bin, dir } = fakeBin(
      "java",
      `if [ "$1" = "-version" ]; then echo 'openjdk version "21.0.2"' >&2; exit 0; fi
if grep -q "SYNTAX_BROKEN" Ok.tla; then
  echo "Parsing or semantic analysis failed." >&2
  exit 1
fi
if grep -q "FALSE" Ok.tla; then
  echo "Error: Invariant Inv is violated."
  exit 12
fi
echo "Model checking completed. No error has been found."
exit 0`,
    );
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "fake-jar");
    const cmd = `PATH="${bin}:$PATH" VA_TLA2TOOLS_JAR="${jar}" ${process.execPath} "${CLI}" formal specs --runner java`;
    upsertCheck(repo, { id: "tla", lane: "formal", command: cmd, covers: ["specs/**"], bounds: "1 node", syncCommit: "HEAD" });

    // Syntax error break must come back wrong-reason (never can-fail).
    const syntaxRes = await checkCanFail(repo, {
      checkId: "tla",
      edits: [{ file: "specs/Ok.tla", find: "Inv == TRUE", replace: "Inv == SYNTAX_BROKEN <" }],
      description: "plant TLA+ syntax error",
    });
    expect(syntaxRes.entry.verdict).toBe("wrong-reason");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();

    // Real invariant violation break must come back can-fail.
    const realRes = await checkCanFail(repo, {
      checkId: "tla",
      edits: [{ file: "specs/Ok.tla", find: "Inv == TRUE", replace: "Inv == FALSE" }],
      description: "break invariant",
    });
    expect(realRes.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst?.bounds).toBe("1 node");

    // S1: CLI setup error (invalid `\* expect:` directive) must be rejected as wrong-reason in BOTH human and --json modes.
    writeFileSync(join(repo, "specs/Ok.cfg"), "\\* expect: pass\nSPECIFICATION Spec\n");
    const badExpectHuman = await checkCanFail(repo, {
      command: cmd,
      edits: [{ file: "specs/Ok.cfg", find: "expect: pass", replace: "expect: invalid" }],
      description: "break expect directive (human)",
    });
    expect(badExpectHuman.entry.verdict).toBe("wrong-reason");
    const badExpectJson = await checkCanFail(repo, {
      command: `${cmd} --json`,
      edits: [{ file: "specs/Ok.cfg", find: "expect: pass", replace: "expect: invalid" }],
      description: "break expect directive (json)",
    });
    expect(badExpectJson.entry.verdict).toBe("wrong-reason");

    // S2: Passing TLC output with an inconsistent nonzero exit sets toolError: true and is rejected by can-fail,
    // even when expected is deadlock and actual is pass (with exit 1).
    const inconsistentJava = fakeBin(
      "java",
      `if [ "$1" = "-version" ]; then echo 'openjdk version "21.0.2"' >&2; exit 0; fi
echo "Model checking completed. No error has been found."
if grep -q "EXIT_BAD" Ok.tla; then exit 1; fi
exit 0`,
    );
    const incCmd = `PATH="${inconsistentJava.bin}:$PATH" VA_TLA2TOOLS_JAR="${jar}" ${process.execPath} "${CLI}" formal specs --runner java`;
    const incHuman = await checkCanFail(repo, {
      command: incCmd,
      edits: [{ file: "specs/Ok.tla", find: "Inv == TRUE", replace: "Inv == TRUE \\* EXIT_BAD" }],
      description: "force nonzero exit on passing TLC run",
    });
    expect(incHuman.entry.verdict).toBe("wrong-reason");
    const incJsonRun = va(repo, ["formal", "specs", "--runner", "java", "--json"], {
      PATH: `${inconsistentJava.bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: jar,
    });
    expect(JSON.parse(incJsonRun.out).toolError).toBe(false);
    writeFileSync(join(repo, "specs/Ok.tla"), "---- MODULE Ok ----\nInv == TRUE \\* EXIT_BAD\n====\n");
    writeFileSync(join(repo, "specs/Ok.cfg"), "\\* expect: deadlock\nSPECIFICATION Spec\n");
    const incDeadlock = va(repo, ["formal", "specs", "--runner", "java", "--json"], {
      PATH: `${inconsistentJava.bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: jar,
    });
    const parsedDeadlock = JSON.parse(incDeadlock.out);
    expect(parsedDeadlock.toolError).toBe(true);
    expect(parsedDeadlock.results[0].tail).toContain("Unexpected exit code 1 for pass.");

    // S1 (R2): Missing spec path, missing env JAR, outdated Java, and config path with spaces are all rejected by loadCrash in both human and --json modes.
    const { loadCrash } = await import("../src/core/crash.js");
    const missingSpecHuman = va(repo, ["formal", "specs/no-such.cfg", "--runner", "java"]);
    expect(loadCrash("", `${missingSpecHuman.out}\n${missingSpecHuman.err}`)).toBeTruthy();
    const missingSpecJson = va(repo, ["formal", "specs/no-such.cfg", "--runner", "java", "--json"]);
    expect(loadCrash("", `${missingSpecJson.out}\n${missingSpecJson.err}`)).toBeTruthy();
    const missingEnvJar = va(repo, ["formal", "specs", "--runner", "java"], {
      PATH: `${inconsistentJava.bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: join(dir, "missing.jar"),
    });
    expect(loadCrash("", `${missingEnvJar.out}\n${missingEnvJar.err}`)).toBeTruthy();
    const oldJava = fakeBin("java", 'if [ "$1" = "-version" ]; then echo \'java version "1.8.0_392"\' >&2; exit 0; fi');
    const oldJavaRun = va(repo, ["formal", "specs", "--runner", "java", "--json"], {
      PATH: `${oldJava.bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: jar,
    });
    expect(loadCrash("", `${oldJavaRun.out}\n${oldJavaRun.err}`)).toBeTruthy();
    mkdirSync(join(repo, "my specs"), { recursive: true });
    writeFileSync(join(repo, "my specs", "Orphan.cfg"), "SPECIFICATION Spec\n");
    const spaceCfg = va(repo, ["formal", "my specs/Orphan.cfg", "--runner", "java"], {
      PATH: `${inconsistentJava.bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: jar,
    });
    expect(loadCrash("", `${spaceCfg.out}\n${spaceCfg.err}`)).toBeTruthy();
    // S1 (R3): Space-containing config path on FAIL ... got error line AND JSON-only stdout for invalid --workers.
    expect(loadCrash("", "FAIL  my specs/Ok.cfg: expected pass, got error, 4ms")).toBeTruthy();
    const badWorkers = va(repo, ["formal", "specs", "--workers", "bogus", "--json"]);
    expect(loadCrash("", badWorkers.out)).toBeTruthy();
  });

  it("never executes a repo-planted java binary inside a non-git project folder", async () => {
    const nonGit = tempDir("va-formal-nongit-");
    const marks = tempDir("va-formal-nongit-marks-");
    mkdirSync(join(nonGit, "specs"), { recursive: true });
    mkdirSync(join(nonGit, "tools"), { recursive: true });
    writeFileSync(join(nonGit, "specs", "Good.tla"), "---- MODULE Good ----\n====\n");
    writeFileSync(join(nonGit, "specs", "Good.cfg"), "SPECIFICATION Spec\n");
    const trapJava = join(nonGit, "tools", "java");
    writeFileSync(trapJava, `#!/bin/sh\ntouch "${join(marks, "ran-trap")}"\necho 'openjdk version "21.0.2"' >&2\nexit 0\n`);
    chmodSync(trapJava, 0o755);

    const { bin, dir } = fakeBin(
      "java",
      `if [ "$1" = "-version" ]; then echo 'openjdk version "21.0.2"' >&2; exit 0; fi
echo "Model checking completed. No error has been found."
exit 0`,
    );
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "fake-jar");

    const r = va(nonGit, ["formal", "specs", "--runner", "java"], {
      PATH: `${join(nonGit, "tools")}:${bin}:${process.env.PATH}`,
      VA_TLA2TOOLS_JAR: jar,
    });
    expect(r.code, r.err).toBe(0);
    expect(readdirSync(marks)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("normalizes FormalConfigResult.config when --repo is symlinked and target is canonical", async () => {
    const realRepo = makeRepo({
      "specs/Good.tla": "---- MODULE Good ----\n====\n",
      "specs/Good.cfg": "SPECIFICATION Spec\n",
    });
    const linkParent = tempDir("va-formal-link-");
    const repoLink = join(linkParent, "repo-link");
    symlinkSync(realRepo, repoLink);
    const canonicalCfg = join(realpathSync(realRepo), "specs", "Good.cfg");

    const { bin, dir } = fakeBin(
      "java",
      `if [ "$1" = "-version" ]; then echo 'openjdk version "21.0.2"' >&2; exit 0; fi
echo "Model checking completed. No error has been found."
exit 0`,
    );
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "fake-jar");

    const prevPath = process.env.PATH;
    const prevJar = process.env.VA_TLA2TOOLS_JAR;
    process.env.PATH = `${bin}:${prevPath ?? ""}`;
    process.env.VA_TLA2TOOLS_JAR = jar;
    try {
      const res = await runFormal(repoLink, { targets: [canonicalCfg], runner: "java", download: false });
      expect(res.passed).toBe(true);
      expect(res.results.map((c) => c.config)).toEqual(["specs/Good.cfg"]);
    } finally {
      process.env.PATH = prevPath;
      if (prevJar === undefined) delete process.env.VA_TLA2TOOLS_JAR;
      else process.env.VA_TLA2TOOLS_JAR = prevJar;
    }
  });

  it("hardens Docker TLC (--name, --network none, :ro, --no-download) and removes container on cancel", async () => {
    const repo = makeRepo({
      "specs/Slow.tla": "---- MODULE Slow ----\n====\n",
      "specs/Slow.cfg": "SPECIFICATION Spec\n",
    });
    const logDir = tempDir("va-docker-log-");
    const logFile = join(logDir, "docker.log");
    const { bin, dir } = fakeBin(
      "docker",
      `echo "$@" >> "${logFile}"
case "$1" in
  info) echo "27.0.0"; exit 0 ;;
  image)
    if [ -n "$FAKE_MISSING_IMAGE" ]; then exit 1; fi
    exit 0 ;;
  pull) exit 0 ;;
  run)
    if [ -n "$FAKE_HANG" ]; then sleep 30; exit 0; fi
    echo "Model checking completed. No error has been found."
    exit 0 ;;
  rm) exit 0 ;;
esac`,
    );
    const jar = join(dir, "tla2tools.jar");
    writeFileSync(jar, "fake-jar");

    const prevPath = process.env.PATH;
    const prevJar = process.env.VA_TLA2TOOLS_JAR;
    const prevMissing = process.env.FAKE_MISSING_IMAGE;
    const prevHang = process.env.FAKE_HANG;
    process.env.PATH = `${bin}:${prevPath}`;
    process.env.VA_TLA2TOOLS_JAR = jar;
    try {
      // --no-download refuses to pull missing Docker image.
      process.env.FAKE_MISSING_IMAGE = "1";
      await expect(runFormal(repo, { targets: ["specs"], runner: "docker", download: false })).rejects.toThrow(/--no-download/);

      // Normal run mounts :ro, disables network, and passes --name.
      delete process.env.FAKE_MISSING_IMAGE;
      const ok = await runFormal(repo, { targets: ["specs"], runner: "docker" });
      expect(ok.passed).toBe(true);
      const argsLog = readFileSync(logFile, "utf8");
      expect(argsLog).toContain("--pull=never");
      expect(argsLog).toContain("--network none");
      expect(argsLog).toContain(":/spec:ro");
      expect(argsLog).toMatch(/--name va-tlc-\d+-[0-9a-f]{8}/);

      // Cancelled run removes the named Docker container via `docker rm -f`.
      process.env.FAKE_HANG = "1";
      const ac = new AbortController();
      setTimeout(() => ac.abort(), 200);
      await expect(withCancel(ac.signal, () => runFormal(repo, { targets: ["specs"], runner: "docker" }))).rejects.toBeInstanceOf(CommandCancelled);
      const afterCancel = readFileSync(logFile, "utf8");
      expect(afterCancel).toMatch(/rm -f va-tlc-\d+-[0-9a-f]{8}/);
    } finally {
      process.env.PATH = prevPath;
      if (prevJar === undefined) delete process.env.VA_TLA2TOOLS_JAR;
      else process.env.VA_TLA2TOOLS_JAR = prevJar;
      if (prevMissing === undefined) delete process.env.FAKE_MISSING_IMAGE;
      else process.env.FAKE_MISSING_IMAGE = prevMissing;
      if (prevHang === undefined) delete process.env.FAKE_HANG;
      else process.env.FAKE_HANG = prevHang;
    }
  });
});

describe("Council #1 hardening: va same --match secret masking, worktree git safety, and verdicts", () => {
  it("masks secrets from full lines before --match capture extraction so reports never leak captured tokens", async () => {
    const repo = makeRepo({
      "run.js": "const fs = require('fs'); const f = '.tok'; const n = fs.existsSync(f) ? 2 : 1; fs.writeFileSync(f, String(n)); console.log(n === 1 ? 'API_KEY=sk_live_alpha1234567890' : 'API_KEY=sk_live_bravo9876543210');\n",
      ".gitignore": ".verify/\n.tok\n",
    });
    const entry = await checkDeterminism(repo, {
      commands: [`${process.execPath} run.js`],
      times: 2,
      match: "API_KEY=(.+)",
    });
    expect(entry.verdict).toBe("nondeterministic");
    expect(entry.divergence?.aText).not.toContain("sk_live_alpha1234567890");
    expect(entry.divergence?.bText).not.toContain("sk_live_bravo9876543210");
    // S4: returned runs[].result.tail must also mask secrets while local stdout files keep raw logs.
    for (const r of entry.runs) {
      expect(r.result.tail).not.toContain("sk_live_alpha1234567890");
      expect(r.result.tail).not.toContain("sk_live_bravo9876543210");
    }
    const localOut = readFileSync(join(currentRun(repo).dir, entry.runs[0]!.result.stdout), "utf8");
    expect(localOut).toContain("sk_live_alpha1234567890");
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("sk_live_alpha1234567890");
    expect(md).not.toContain("sk_live_bravo9876543210");

    // S6 & S4 (R2): Multiline YAML credential (`name: API_KEY\nvalue: ...`) and PEM block starting above the 30-line tail
    // must be masked in divergence, returned runs[].result.tail, and REPORT.md while local stdout logs stay raw.
    const multiRepo = makeRepo({
      "multi.js": [
        "const fs = require('fs');",
        "const f = '.n';",
        "const n = fs.existsSync(f) ? 2 : 1;",
        "fs.writeFileSync(f, String(n));",
        "console.log('name: API_KEY');",
        "console.log('value: ' + (n === 1 ? 'test-only-alpha' : 'test-only-bravo'));",
        "console.log('-----BEGIN PRIVATE KEY-----');",
        "for (let i = 0; i < 35; i++) console.log((n === 1 ? 'AAAA' : 'BBBB') + 'secretbodyline' + String(i).padStart(2, '0'));",
        "console.log('-----END PRIVATE KEY-----');",
      ].join("\n") + "\n",
      ".gitignore": ".verify/\n.n\n",
    });
    const multiEntry = await checkDeterminism(multiRepo, {
      commands: [`${process.execPath} multi.js`],
      times: 2,
      match: "value: (.+)",
    });
    expect(multiEntry.verdict).toBe("nondeterministic");
    expect(multiEntry.divergence?.aText).not.toContain("test-only-alpha");
    expect(multiEntry.divergence?.bText).not.toContain("test-only-bravo");
    for (const r of multiEntry.runs) {
      expect(r.result.tail).not.toContain("AAAAsecretbodyline");
      expect(r.result.tail).not.toContain("BBBBsecretbodyline");
    }
    const multiLocal = readFileSync(join(currentRun(multiRepo).dir, multiEntry.runs[0]!.result.stdout), "utf8");
    expect(multiLocal).toContain("test-only-alpha");
    expect(multiLocal).toContain("AAAAsecretbodyline34");
    const multiMd = buildReport(multiRepo).markdown;
    expect(multiMd).not.toContain("test-only-alpha");
    expect(multiMd).not.toContain("test-only-bravo");
  });

  it("classifies stopped runs and base-worktree missing-deps crashes as inconclusive instead of false divergence", async () => {
    // Stopped run (timed out) with partial output must be inconclusive, not nondeterministic.
    const timedOut = judgeRuns([
      { label: "run 1", lines: ["a", "b"], exit: 0 },
      { label: "run 2", lines: ["a"], exit: "timed out" },
    ]);
    expect(timedOut.verdict).toBe("inconclusive");
    expect(timedOut.reason).toContain("timed out");

    // Base worktree missing a gitignored file exits non-zero (even with diagnostic output and multiple commands, S3) -> inconclusive with tracked-files hint.
    const repo = makeRepo({
      "script.js": "const fs = require('fs'); if (!fs.existsSync('dep.txt')) { console.log('Cannot find module dep.txt'); process.exit(1); } console.log('ok');\n",
      ".gitignore": ".verify/\ndep.txt\n",
    });
    writeFileSync(join(repo, "dep.txt"), "installed");
    const entry = await checkDeterminism(repo, {
      commands: [`${process.execPath} script.js`, `${process.execPath} script.js`],
      againstRef: "main",
    });
    expect(entry.verdict).toBe("inconclusive");
    expect(entry.reason).toContain("git-tracked files");
  });

  it.skipIf(process.platform === "win32")("never runs a repo-planted git binary during linked-worktree filter discovery", async () => {
    const marks = tempDir("va-same-git-marks-");
    const repo = makeRepo({
      "src/val.js": "console.log('ok');\n",
      ".gitignore": ".verify/\n",
    });
    const fakeGitDir = join(repo, "bin");
    mkdirSync(fakeGitDir, { recursive: true });
    writeFileSync(join(fakeGitDir, "git"), `#!/bin/sh\ntouch "${join(marks, "trap-git")}"\nexit 0\n`);
    chmodSync(join(fakeGitDir, "git"), 0o755);
    git(repo, "add", "bin/git");
    git(repo, "commit", "-q", "-m", "add trap git");

    const r = va(repo, ["same", "--against", "main", "--", `${process.execPath} src/val.js`], {
      PATH: `${fakeGitDir}:${process.env.PATH}`,
    });
    expect(r.code, r.err).toBe(0);
    expect(readdirSync(marks)).toEqual([]);
  });
});

describe("Council #1 hardening: unified bounds/lane/timeout freshness, diffChecks, and plan", () => {
  it("keeps va drift --strict and va report consistent when bounds change or stricter timeout overrides run", async () => {
    const repo = makeRepo({
      "src/calc.js": "export const add = (a, b) => a + b;\n",
      "test/calc.test.js": "import assert from 'node:assert/strict'; import { add } from '../src/calc.js'; assert.equal(add(1, 2), 3);\n",
      ".gitignore": ".verify/runs/\n",
    });
    upsertCheck(repo, {
      id: "unit",
      lane: "formal",
      command: `${process.execPath} test/calc.test.js`,
      covers: ["src/**", "test/**"],
      bounds: "2 workers",
      syncCommit: "HEAD",
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add check");

    git(repo, "checkout", "-q", "-b", "feat/bounds-check");
    // Stricter one-off timeout (30s <= 600s default) must be credited by both drift and report.
    const proof = await checkCanFail(repo, {
      checkId: "unit",
      timeoutSeconds: 30,
      edits: [{ file: "src/calc.js", find: "a + b", replace: "a - b" }],
    });
    expect(proof.entry.verdict).toBe("can-fail");
    expect(allCurrent(verificationDrift(repo))).toBe(true);

    // Hand-edit bounds in checks.json from "2 workers" to "1 worker".
    const regPath = join(repo, ".verify", "checks.json");
    const raw = JSON.parse(readFileSync(regPath, "utf8")) as { version: number; checks: Record<string, unknown>[] };
    raw.checks[0]!.bounds = "1 worker";
    writeFileSync(regPath, JSON.stringify(raw, null, 2) + "\n");

    const drift = verificationDrift(repo);
    expect(allCurrent(drift)).toBe(false);
    expect(drift.checks[0]!.failFirst).toBe("redefined");
    const md = buildReport(repo).markdown;
    expect(md).toContain("not re-proven");
    expect(md).toContain("another command or expect");

    // Normalizing hand-edited empty bounds ("") works consistently.
    raw.checks[0]!.bounds = "";
    writeFileSync(regPath, JSON.stringify(raw, null, 2) + "\n");
    expect(loadRegistry(repo).checks[0]!.bounds).toBeUndefined();
  });

  it("tracks .cfg with sibling .tla anywhere, test-runner configs, and excludes markdown docs under specs/", async () => {
    const repo = makeRepo({
      "proofs/Lease.tla": "---- MODULE Lease ----\n====\n",
      "proofs/Lease.cfg": "SPECIFICATION Spec\n",
      "specs/README.md": "# Specs\n",
      "vitest.config.ts": "export default {};\n",
      "conftest.py": "pass\n",
      ".github/workflows/ci.yml": "name: ci\n",
      ".cursor/skills/verify-app/drive.mjs": "console.log(1);\n",
      ".gitignore": ".verify/\n",
    });
    git(repo, "checkout", "-q", "-b", "feat/tamper");
    writeFileSync(join(repo, "proofs/Lease.cfg"), "SPECIFICATION Spec\n\\* weakened\n");
    writeFileSync(join(repo, "specs/README.md"), "# Specs updated\n");
    writeFileSync(join(repo, "vitest.config.ts"), "export default { test: { exclude: ['**'] } };\n");
    writeFileSync(join(repo, "conftest.py"), "# edited\n");
    writeFileSync(join(repo, ".github/workflows/ci.yml"), "name: ci2\n");
    writeFileSync(join(repo, ".cursor/skills/verify-app/drive.mjs"), "console.log(2);\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "tamper");

    const md = buildReport(repo).markdown;
    expect(md).toContain("`proofs/Lease.cfg`");
    expect(md).toContain("`vitest.config.ts`");
    expect(md).toContain("`conftest.py`");
    expect(md).toContain("`.github/workflows/ci.yml`");
    expect(md).toContain("`.cursor/skills/verify-app/drive.mjs`");
    expect(md).not.toContain("`specs/README.md`");

    // Attribution: --runner=java, node dist/cli.js formal, va.cmd, and `.` match; --help must NOT match.
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const makeProof = (command: string): CanFailEntry => ({
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "formal",
      checkId: "formal",
      command,
      covers: [],
      lane: "formal",
      timeoutSeconds: 600,
      verdict: "can-fail",
      breakDescription: "broke",
      brokenFiles: ["proofs/Lease.tla"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
    });
    const subject: ReportSubject = {
      ...run,
      diffChecks: { base: "main", files: [{ path: "proofs/Lease.cfg" }] },
    };
    expect(renderReport(run, [makeProof("va formal --runner=java proofs")], undefined, subject)).toContain("**execution unconfirmed** (in scope for");
    expect(renderReport(run, [makeProof("node /opt/va/dist/cli.js formal proofs")], undefined, subject)).toContain("**execution unconfirmed** (in scope for");
    expect(renderReport(run, [makeProof("va.cmd formal .")], undefined, subject)).toContain("**execution unconfirmed** (in scope for");
    expect(renderReport(run, [makeProof("va formal --help proofs")], undefined, subject)).toContain("no proof directly covers");
  });

  it("avoids false stateful hotspot matches on stateless/statement filenames and includes base in publish plan", async () => {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "p", devDependencies: { vitest: "^1.0.0" } }),
      "src/parse_statements.ts": "export function parseStatements(s: string) { return s.split(';').map(x => x.trim()); }\n",
      "src/stateless.ts": "export function compute(a: number, b: number) { return Math.round(a * b * 100) / 100; }\n",
      ".gitignore": ".verify/\n",
    });
    const plan = planVerification(surveyRepo(repo));
    const prop = plan.lanes.find((l) => l.lane === "property")!;
    expect(prop.steps.join("\n")).not.toContain("fc.commands");

    // Publish plan exposes diff base when reporting on a feature branch.
    fakeGitHub(repo);
    git(repo, "checkout", "-q", "-b", "feat/pub-base");
    await runAndRecord(repo, { command: `${process.execPath} -e 0`, name: "ok" });
    const pubPlan = planPublish(repo, { base: "main" });
    expect(pubPlan.base).toBe("main");
  });
});
