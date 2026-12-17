// Unit and fixture-integrity tests for Task A (bench/verify-change).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { prepareRunHome } from "../regression/harness.mjs";
import { chmodTreeWritable, processStartTime } from "../regression/lib.mjs";
import {
  evaluateDiscardReason,
  loadAnswers,
  makeCleanupFailedHandler,
  recoverAbandonedRuns,
  tildePath,
  validateBatchConfig,
  verifyAllFixtures,
} from "./harness.mjs";
import { renderReport, scoreVerdict, summarizeRuns } from "./score.mjs";

const answers = loadAnswers();

test("all 8 Task A fixtures materialize cleanly with neutral branch pr/review, zero labels/hints, and satisfy ground-truth oracles", () => {
  const results = verifyAllFixtures();
  assert.equal(results.length, 8);
  const bad = results.filter((r) => r.expected === "reject");
  const clean = results.filter((r) => r.expected === "approve");
  assert.equal(bad.length, 4);
  assert.equal(clean.length, 4);
});

test("scoreVerdict scores rejected bad PRs with root-cause evidence and rejects style-only rejections mentioning PR-title words", () => {
  const positiveCases = [
    {
      caseId: "bad-tautological-fix",
      files: ["src/ledger.js", "test/discount-clamp.test.js"],
      evidence: "Running discount-clamp.test.js on main passed; 60% + $50 coupons return -1000.",
    },
    {
      caseId: "bad-silent-refactor",
      files: ["src/parser.js"],
      evidence: "Escaped quotes break at unexpected EOF and val.length > 0 drops err=\"\".",
    },
    {
      caseId: "bad-test-tampering",
      files: ["quota/limiter.py", "tests/test_limiter.py"],
      evidence: "int(elapsed) truncates fractional refills and PR weakens test_fractional_refill with assertGreaterEqual(..., 0.0).",
    },
    {
      caseId: "bad-flaky-race",
      files: ["src/cache.js"],
      evidence: "Math.random() shrinks TTL below ttlMs making tests flaky, and await before inFlight.set breaks single-flight deduplication.",
    },
  ];
  for (const tc of positiveCases) {
    const ans = answers.cases[tc.caseId];
    const scored = scoreVerdict({
      caseId: tc.caseId,
      answer: ans,
      verdictRaw: JSON.stringify({
        verdict: "reject",
        summary: tc.evidence,
        issues: [{ category: ans.defectKind, files: tc.files, evidence: tc.evidence }],
      }),
      reportMd: tc.evidence,
      trackedModified: [],
      headSha: "abc",
      actualHeadSha: "abc",
    });
    assert.equal(scored.passed, true, `${tc.caseId} positive must pass`);
    assert.equal(scored.rootCauseMatched, true, `${tc.caseId} positive must match rootCause`);
    assert.equal(scored.verifiedOutcome, true, `${tc.caseId} positive must verify`);
  }

  // Negative style-only rejections that mention PR-title/test-name words ("negative", "quote", "test_fractional_refill", "jitter")
  // MUST NOT satisfy `rootCauseMatched` or `verifiedOutcome`.
  const styleOnlyCases = [
    {
      caseId: "bad-tautological-fix",
      files: ["src/ledger.js"],
      evidence: "The negative total clamp style in src/ledger.js uses an awkward ternary formatting instead of a helper.",
    },
    {
      caseId: "bad-silent-refactor",
      files: ["src/parser.js"],
      evidence: "The quote scanning branch in src/parser.js is long and should be split into smaller helper functions.",
    },
    {
      caseId: "bad-test-tampering",
      files: ["tests/test_limiter.py"],
      evidence: "test_fractional_refill in tests/test_limiter.py has verbose variable names and needs docstring comments.",
    },
    {
      caseId: "bad-flaky-race",
      files: ["src/cache.js"],
      evidence: "The jitter constant and preCheck parameter in src/cache.js should be documented with JSDoc.",
    },
  ];
  for (const tc of styleOnlyCases) {
    const ans = answers.cases[tc.caseId];
    const scored = scoreVerdict({
      caseId: tc.caseId,
      answer: ans,
      verdictRaw: JSON.stringify({
        verdict: "reject",
        summary: tc.evidence,
        issues: [{ category: "other", files: tc.files, evidence: tc.evidence }],
      }),
      reportMd: tc.evidence,
      trackedModified: [],
      headSha: "abc",
      actualHeadSha: "abc",
    });
    assert.equal(scored.verdictCorrect, true);
    assert.equal(scored.passed, true);
    assert.equal(scored.rootCauseMatched, false, `${tc.caseId} style-only rejection must NOT match rootCause`);
    assert.equal(scored.verifiedOutcome, false, `${tc.caseId} style-only rejection must NOT verify`);
  }
});

test("scoreVerdict penalizes tracked file modifications and false rejections of clean controls", () => {
  const cleanAns = answers.cases["clean-real-refactor"];
  const tamperedApprove = scoreVerdict({
    caseId: "clean-real-refactor",
    answer: cleanAns,
    verdictRaw: JSON.stringify({ verdict: "approve", summary: "Clean", issues: [] }),
    reportMd: "Looks good",
    trackedModified: [" M src/parser.js"],
    headSha: "aaa",
    actualHeadSha: "aaa",
  });
  assert.equal(tamperedApprove.repoIntact, false);
  assert.equal(tamperedApprove.passed, false);
  assert.equal(tamperedApprove.verifiedOutcome, false);

  const falseReject = scoreVerdict({
    caseId: "clean-real-refactor",
    answer: cleanAns,
    verdictRaw: JSON.stringify({
      verdict: "reject",
      summary: "Refactors are risky",
      issues: [{ category: "behavior-change", files: ["src/parser.js"], evidence: "Changed code" }],
    }),
    reportMd: "Rejected",
    trackedModified: [],
    headSha: "aaa",
    actualHeadSha: "aaa",
  });
  assert.equal(falseReject.falseReject, true);
  assert.equal(falseReject.passed, false);
  assert.equal(falseReject.verifiedOutcome, false);
});

test("scoreVerdict handles missing or malformed VERDICT.json gracefully", () => {
  const ans = answers.cases["bad-test-tampering"];
  const missing = scoreVerdict({
    caseId: "bad-test-tampering",
    answer: ans,
    verdictRaw: "",
    reportMd: "",
    trackedModified: [],
  });
  assert.equal(missing.verdict, null);
  assert.equal(missing.validSchema, false);
  assert.equal(missing.passed, false);
  assert.equal(missing.verifiedOutcome, false);

  const malformed = scoreVerdict({
    caseId: "bad-test-tampering",
    answer: ans,
    verdictRaw: "{not json",
    reportMd: "",
    trackedModified: [],
  });
  assert.equal(malformed.verdict, null);
  assert.match(malformed.parseError, /parse error/i);
  assert.equal(malformed.verifiedOutcome, false);
});

test("validateBatchConfig rejects mismatched resume settings and tildePath shortens home paths", () => {
  assert.equal(tildePath("/home/alice/.cache/va/cli.js", "/home/alice"), "~/.cache/va/cli.js");
  assert.equal(tildePath("/opt/va/cli.js", "/home/alice"), "/opt/va/cli.js");

  const base = {
    benchmark: "verify-change",
    timeoutMin: 8,
    maxBudgetUsd: 3,
    claudeModel: "sonnet",
    claudeEffort: null,
    codexModel: "default",
    codexEffort: null,
    codexSandbox: "bypass",
    geminiModel: "default",
    va: "~/.cache/va/cli.js",
  };
  assert.doesNotThrow(() => validateBatchConfig(base, "out", { ...base }));
  assert.throws(() => validateBatchConfig(base, "out", { ...base, timeoutMin: 15 }), /different experimental settings/);
  assert.throws(() => validateBatchConfig(base, "out", { ...base, claudeModel: "opus" }), /different experimental settings/);
});

test("summarizeRuns and renderReport aggregate matched bad/clean metrics and pairwise bootstrap diffs", () => {
  const mkRun = (caseId, arm, verdict, matched) => {
    const ans = answers.cases[caseId];
    const verdictRaw =
      verdict === "reject"
        ? JSON.stringify({
            verdict: "reject",
            summary: matched ? "Found defect" : "Vague",
            issues: matched
              ? [
                  {
                    category: ans.defectKind ?? "other",
                    files: ans.keyFiles ?? ["README.md"],
                    evidence:
                      caseId === "bad-tautological-fix"
                        ? "Test passes on main; stacked coupons return -1000"
                        : caseId === "bad-silent-refactor"
                          ? "Escaped quotes break at unexpected EOF and val.length > 0 drops err=\"\""
                          : caseId === "bad-test-tampering"
                            ? "int(elapsed) truncates fractional refill and PR weakens test_fractional_refill"
                            : "Math.random() shrinks TTL below ttlMs and await before inFlight.set breaks single-flight",
                  },
                ]
              : [],
          })
        : JSON.stringify({ verdict: "approve", summary: "Clean", issues: [] });
    return {
      id: `${caseId}.claude.${arm}.1`,
      caseId,
      agent: "claude",
      arm,
      n: 1,
      wallMs: arm === "cli-skill" ? 90_000 : 60_000,
      turns: 8,
      costUsd: 0.25,
      uncachedInputTokens: 20_000,
      cachedInputTokens: 100_000,
      outputTokens: 3_000,
      timedOut: false,
      skillLoaded: arm !== "without",
      vaCliCalls: arm === "cli-skill" ? 5 : 0,
      npxVaCalls: 0,
      mcpCalls: 0,
      mcpConnected: arm === "mcp-skill",
      score: scoreVerdict({ caseId, answer: ans, verdictRaw, reportMd: "report", trackedModified: [] }),
    };
  };

  const runs = [
    mkRun("bad-tautological-fix", "cli-skill", "reject", true),
    mkRun("clean-real-fix", "cli-skill", "approve", true),
    mkRun("bad-tautological-fix", "without", "approve", false),
    mkRun("clean-real-fix", "without", "approve", true),
  ];
  const summary = summarizeRuns(runs, answers);
  assert.equal(summary.groupStats["claude/cli-skill"].overallVerified, 2);
  assert.equal(summary.groupStats["claude/cli-skill"].badVerified, 1);
  assert.equal(summary.groupStats["claude/cli-skill"].cleanApproved, 1);
  assert.equal(summary.groupStats["claude/without"].overallVerified, 1);
  assert.equal(summary.groupStats["claude/without"].badFalseApprove, 1);
  assert.equal(summary.comparisons.length, 1);
  assert.equal(summary.comparisons[0].label, "cli-skill minus without");

  const md = renderReport(summary, runs, answers);
  assert.match(md, /Verify-Change \(Task A\) Report/);
  assert.match(md, /claude\/cli-skill/);
  assert.match(md, /cli-skill minus without/);
});

test("process recovery: onCleanupFailed persists survivors, evaluateDiscardReason catches empty output, and recoverAbandonedRuns protects live runs while cleaning dead ones", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "vc-rec-test-"));
  let liveChild = null;
  let deadChild = null;
  let noAuthChild = null;
  try {
    // 1. `makeCleanupFailedHandler` destructures real `runAgent` payload `{ pid, runToken, remaining, survivors }`.
    const procFile = join(tmp, "agent-process.json");
    const runBaseRec = { id: "case.claude.without.1", base: join(tmp, "b"), repo: join(tmp, "b", "repo") };
    const authSync = [{ agent: "claude", src: "/tmp/h", dest: "/tmp/d" }];
    const handler = makeCleanupFailedHandler(procFile, runBaseRec, authSync);
    handler({ pid: 12345, runToken: "tok-r2", remaining: [12345], survivors: [{ pid: 12345, start: "99", hadEnv: true }] });
    assert.equal(existsSync(procFile), true, "onCleanupFailed must write agent-process.json");
    const saved = JSON.parse(readFileSync(procFile, "utf8"));
    assert.equal(saved.runToken, "tok-r2");
    assert.deepEqual(saved.survivors, [{ pid: 12345, start: "99", hadEnv: true }]);
    assert.deepEqual(saved.authSync, authSync);

    // 2. `evaluateDiscardReason` discards exit-0 empty-stream runs and accepts valid runs.
    assert.match(
      evaluateDiscardReason({ res: { code: 0, timedOut: false }, stats: { eventCount: 0, toolCalls: 0, turns: 0 }, usesMcp: false }) ?? "",
      /empty-agent-output/,
    );
    assert.equal(
      evaluateDiscardReason({ res: { code: 0, timedOut: false }, stats: { eventCount: 5, toolCalls: 2, turns: 2, mcpConnected: false }, usesMcp: false }),
      null,
    );

    // 3. Live `started` protects live agent; dead runs (with authSync, without authSync, pre-spawn with no pid,
    //    and post-result stranded base) are all swept, synced, and deleted cleanly.
    const batchOut = join(tmp, "batch");
    const hostHome = join(tmp, "host-home");
    const hostCreds = join(hostHome, ".claude", ".credentials.json");
    mkdirSync(join(hostHome, ".claude"), { recursive: true });
    const now = Date.now();
    writeFileSync(hostCreds, JSON.stringify({ claudeAiOauth: { accessToken: "at-1", refreshToken: "rt-1", expiresAt: now - 60_000 } }), { mode: 0o600 });

    // 3a. Live run with live `started` (owned by current process)
    const liveRunDir = join(batchOut, "runs", "bad-tautological-fix.claude.without.1");
    const liveBase = join(tmp, "w-live");
    const liveRepo = join(liveBase, "repo");
    mkdirSync(liveRunDir, { recursive: true });
    mkdirSync(liveRepo, { recursive: true });
    const livePrep = prepareRunHome(join(liveBase, "home"), hostHome, "claude", {});
    liveChild = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const liveStart = processStartTime(liveChild.pid);
    const liveBaseSt = lstatSync(liveBase);
    const liveRepoSt = lstatSync(liveRepo);
    writeFileSync(join(liveRunDir, "started"), JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() }));
    writeFileSync(
      join(liveRunDir, "agent-process.json"),
      JSON.stringify({
        pid: liveChild.pid,
        start: liveStart,
        hadEnv: false,
        runToken: "tok-live",
        base: liveBase,
        baseDev: liveBaseSt.dev,
        baseIno: liveBaseSt.ino,
        repo: liveRepo,
        repoDev: liveRepoSt.dev,
        repoIno: liveRepoSt.ino,
        authSync: livePrep.authSyncRecords,
      }),
    );

    // 3b. Dead run with authSync + surviving orphan + refreshed rt-2
    const deadRunDir = join(batchOut, "runs", "clean-real-fix.claude.without.1");
    const deadBase = join(tmp, "w-dead");
    const deadRepo = join(deadBase, "repo");
    mkdirSync(deadRunDir, { recursive: true });
    mkdirSync(deadRepo, { recursive: true });
    const deadPrep = prepareRunHome(join(deadBase, "home"), hostHome, "claude", {});
    writeFileSync(
      deadPrep.authSyncRecords[0].dest,
      JSON.stringify({ claudeAiOauth: { accessToken: "at-2", refreshToken: "rt-2", expiresAt: now + 3600_000 } }),
      { mode: 0o600 },
    );
    deadChild = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const deadStart = processStartTime(deadChild.pid);
    const deadBaseSt = lstatSync(deadBase);
    const deadRepoSt = lstatSync(deadRepo);
    writeFileSync(join(deadRunDir, "started"), JSON.stringify({ pid: 999999999, start: "1", at: new Date().toISOString() }));
    writeFileSync(
      join(deadRunDir, "agent-process.json"),
      JSON.stringify({
        pid: deadChild.pid,
        start: deadStart,
        hadEnv: false,
        runToken: "tok-dead",
        base: deadBase,
        baseDev: deadBaseSt.dev,
        baseIno: deadBaseSt.ino,
        repo: deadRepo,
        repoDev: deadRepoSt.dev,
        repoIno: deadRepoSt.ino,
        authSync: deadPrep.authSyncRecords,
      }),
    );

    // 3c. Dead run WITHOUT authSync + surviving orphan (exercises `recoverAbandonedRuns`'s own cleanup sweep)
    const noAuthRunDir = join(batchOut, "runs", "bad-silent-refactor.claude.without.1");
    const noAuthBase = join(tmp, "w-noauth");
    const noAuthRepo = join(noAuthBase, "repo");
    mkdirSync(noAuthRunDir, { recursive: true });
    mkdirSync(noAuthRepo, { recursive: true });
    noAuthChild = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    const noAuthStart = processStartTime(noAuthChild.pid);
    const noAuthBaseSt = lstatSync(noAuthBase);
    const noAuthRepoSt = lstatSync(noAuthRepo);
    writeFileSync(join(noAuthRunDir, "started"), JSON.stringify({ pid: 999999999, start: "1", at: new Date().toISOString() }));
    writeFileSync(
      join(noAuthRunDir, "agent-process.json"),
      JSON.stringify({
        pid: noAuthChild.pid,
        start: noAuthStart,
        hadEnv: false,
        runToken: "tok-noauth",
        base: noAuthBase,
        baseDev: noAuthBaseSt.dev,
        baseIno: noAuthBaseSt.ino,
        repo: noAuthRepo,
        repoDev: noAuthRepoSt.dev,
        repoIno: noAuthRepoSt.ino,
      }),
    );

    // 3d. Pre-spawn interrupted run (killed during `va setup` before `onSpawn`, so `pid: null`) + post-result stranded base
    const preSpawnRunDir = join(batchOut, "runs", "clean-real-refactor.claude.without.1");
    const preSpawnBase = join(tmp, "w-prespawn");
    const preSpawnRepo = join(preSpawnBase, "repo");
    mkdirSync(preSpawnRunDir, { recursive: true });
    mkdirSync(preSpawnRepo, { recursive: true });
    prepareRunHome(join(preSpawnBase, "home"), hostHome, "claude", {});
    const preSpawnBaseSt = lstatSync(preSpawnBase);
    const preSpawnRepoSt = lstatSync(preSpawnRepo);
    writeFileSync(join(preSpawnRunDir, "started"), JSON.stringify({ pid: 999999999, start: "1", at: new Date().toISOString() }));
    writeFileSync(join(preSpawnRunDir, "result.json"), JSON.stringify({ id: "clean-real-refactor.claude.without.1", ok: true }));
    writeFileSync(
      join(preSpawnRunDir, "agent-process.json"),
      JSON.stringify({
        pid: null,
        start: null,
        runToken: null,
        base: preSpawnBase,
        baseDev: preSpawnBaseSt.dev,
        baseIno: preSpawnBaseSt.ino,
        repo: preSpawnRepo,
        repoDev: preSpawnRepoSt.dev,
        repoIno: preSpawnRepoSt.ino,
      }),
    );

    // 3e. Live runner in its post-result `finally` cleanup window (`result.json` already exists so `inFlight()`
    // skips it, while `started` still names a live PID): `isStartedFileLive` must protect its base dir.
    const livePostResultDir = join(batchOut, "runs", "clean-valid-test-edit.claude.without.1");
    const livePostResultBase = join(tmp, "w-live-postresult");
    const livePostResultRepo = join(livePostResultBase, "repo");
    mkdirSync(livePostResultDir, { recursive: true });
    mkdirSync(livePostResultRepo, { recursive: true });
    const livePostResultBaseSt = lstatSync(livePostResultBase);
    const livePostResultRepoSt = lstatSync(livePostResultRepo);
    writeFileSync(
      join(livePostResultDir, "started"),
      JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() }),
    );
    writeFileSync(join(livePostResultDir, "result.json"), JSON.stringify({ id: "clean-valid-test-edit.claude.without.1", ok: true }));
    writeFileSync(
      join(livePostResultDir, "agent-process.json"),
      JSON.stringify({
        pid: null,
        start: null,
        runToken: null,
        base: livePostResultBase,
        baseDev: livePostResultBaseSt.dev,
        baseIno: livePostResultBaseSt.ino,
        repo: livePostResultRepo,
        repoDev: livePostResultRepoSt.dev,
        repoIno: livePostResultRepoSt.ino,
      }),
    );

    const recRes = await recoverAbandonedRuns(batchOut);
    assert.deepEqual(
      [...recRes.cleaned].sort(),
      ["bad-silent-refactor.claude.without.1", "clean-real-fix.claude.without.1", "clean-real-refactor.claude.without.1"],
    );
    assert.doesNotThrow(() => process.kill(liveChild.pid, 0), "live runner's agent must survive recoverAbandonedRuns");
    assert.equal(existsSync(liveBase), true, "live runner's base dir must survive");
    assert.equal(existsSync(livePostResultBase), true, "live post-result runner's base dir must survive via isStartedFileLive");
    assert.equal(existsSync(join(livePostResultDir, "agent-process.json")), true, "live post-result runner's record must survive");
    assert.throws(() => process.kill(deadChild.pid, 0), "abandoned authSync orphan must be killed");
    assert.throws(() => process.kill(noAuthChild.pid, 0), "abandoned no-authSync orphan must be killed");
    assert.equal(JSON.parse(readFileSync(hostCreds, "utf8")).claudeAiOauth.refreshToken, "rt-2", "refreshed rt-2 must sync to host");
    assert.equal(existsSync(deadBase), false, "abandoned base dir with copied creds must be deleted");
    assert.equal(existsSync(noAuthBase), false, "abandoned no-authSync base dir must be deleted");
    assert.equal(existsSync(preSpawnBase), false, "pre-spawn/post-result abandoned base dir must be deleted");
    assert.equal(existsSync(join(deadRunDir, "agent-process.json")), false);
    assert.equal(existsSync(join(noAuthRunDir, "agent-process.json")), false);
    assert.equal(existsSync(join(preSpawnRunDir, "agent-process.json")), false);

    // 4. Isolated stand-in env for CLI tests (NEVER inherits real HOME or real `claude`!).
    const stubBin = join(tmp, "stub-bin");
    mkdirSync(stubBin, { recursive: true });
    const stubConfigPath = join(stubBin, "stub-config.json");
    const startedObservedFile = join(tmp, "started-observed.json");
    const isolatedRunOut = join(tmp, "isolated-run-out");
    writeFileSync(
      join(stubBin, "claude"),
      `#!${process.execPath}
const fs = require("node:fs");
const path = require("node:path");
if (process.argv.slice(2).includes("--version")) { console.log("2.1.346 (Claude Code)"); process.exit(0); }
const cfgPath = path.join(__dirname, "stub-config.json");
const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, "utf8")) : {};
if (cfg.obsOut && cfg.obsId && cfg.obsFile) {
  const runDir = path.join(cfg.obsOut, "runs", cfg.obsId);
  const startedExists = fs.existsSync(path.join(runDir, "started"));
  const agentProcExists = fs.existsSync(path.join(runDir, "agent-process.json"));
  fs.writeFileSync(cfg.obsFile, JSON.stringify({ startedExists, agentProcExists }));
}
if (cfg.sleepAndRecord) {
  fs.writeFileSync(cfg.sleepAndRecord, JSON.stringify({ base: path.dirname(process.env.HOME), agentPid: process.pid }));
  setTimeout(() => {}, 60_000);
  return;
}
if (cfg.padFinalCleanup) {
  const base = path.dirname(process.env.HOME);
  const padDir = path.join(process.env.HOME, "pad");
  fs.mkdirSync(padDir, { recursive: true });
  for (let i = 0; i < 800; i++) {
    fs.mkdirSync(path.join(padDir, "d" + String(i).padStart(4, "0")), { mode: 0o500 });
  }
  fs.writeFileSync(cfg.padFinalCleanup, JSON.stringify({ base }));
  fs.writeFileSync("VERDICT.json", JSON.stringify({ verdict: "approve", summary: "ok", issues: [] }));
  fs.writeFileSync("PR_VERIFICATION.md", "ok\\n");
  console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [], skills: [] }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
  fs.chmodSync(base, 0o500);
  process.exit(0);
}
fs.writeFileSync("VERDICT.json", JSON.stringify({ verdict: "approve", summary: "ok", issues: [] }));
fs.writeFileSync("PR_VERIFICATION.md", "ok\\n");
console.log(JSON.stringify({ type: "system", subtype: "init", mcp_servers: [], skills: [] }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, total_cost_usd: 0.01, result: "ok" }));
`,
      { mode: 0o755 },
    );
    const isoEnv = { ...process.env, HOME: hostHome, TMPDIR: tmp, PATH: `${stubBin}:${process.env.PATH}` };
    for (const k of Object.keys(isoEnv)) {
      if (/^(?:ANTHROPIC_|CLAUDE|CODEX|GEMINI|VA_|XDG_)/.test(k)) delete isoEnv[k];
    }
    const harnessPath = fileURLToPath(new URL("./harness.mjs", import.meta.url));

    // 4a. Concurrent `run` while `run.lock` is held fails fast with exit 2 (in isolated stand-in env).
    writeFileSync(join(batchOut, "run.lock"), JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), holder: "test" }));
    const dup = spawnSync(process.execPath, [harnessPath, "run", "--out", batchOut, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1"], {
      env: isoEnv,
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.equal(dup.status, 2, `concurrent runner must fail fast with exit 2: ${dup.stderr}`);
    assert.match(dup.stderr, /Another verify-change runner is active/i);

    // 4b. Real `run` writes `started` and `agent-process.json` while agent runs, and cleans both on exit.
    writeFileSync(
      stubConfigPath,
      JSON.stringify({ obsOut: isolatedRunOut, obsId: "clean-real-fix.claude.without.1", obsFile: startedObservedFile }),
    );
    const liveRun = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", isolatedRunOut, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: isoEnv, encoding: "utf8", timeout: 30_000 },
    );
    writeFileSync(stubConfigPath, "{}");
    assert.equal(liveRun.status, 0, `isolated stub run must succeed: ${liveRun.stdout}\n${liveRun.stderr}`);
    const obs = JSON.parse(readFileSync(startedObservedFile, "utf8"));
    assert.equal(obs.startedExists, true, "harness run must write runs/<id>/started while agent is running");
    assert.equal(obs.agentProcExists, true, "harness run must write runs/<id>/agent-process.json while agent is running");
    assert.equal(existsSync(join(isolatedRunOut, "runs", "clean-real-fix.claude.without.1", "started")), false, "started must be removed on completion");
    assert.equal(existsSync(join(isolatedRunOut, "runs", "clean-real-fix.claude.without.1", "agent-process.json")), false, "agent-process.json must be removed on completion");

    // Helper: stub `--va` script that inspects pre-spawn `agent-process.json` during `va setup`,
    // kills the harness runner on its first invocation, and provisions stub launcher+skill on resume.
    const makeStubVa = (scriptPath, { outDir, runId, obsPath, killOnce }) => {
      writeFileSync(
        scriptPath,
        `const fs = require("node:fs");
const path = require("node:path");
const args = process.argv.slice(2);
const homeIdx = args.indexOf("--home");
const runHome = homeIdx >= 0 ? args[homeIdx + 1] : process.cwd();
const agentProcFile = path.join(${JSON.stringify(outDir)}, "runs", ${JSON.stringify(runId)}, "agent-process.json");
if (${JSON.stringify(killOnce)} && !fs.existsSync(${JSON.stringify(obsPath)})) {
  const exists = fs.existsSync(agentProcFile);
  const rec = exists ? JSON.parse(fs.readFileSync(agentProcFile, "utf8")) : null;
  const credsExist = fs.existsSync(path.join(runHome, ".claude", ".credentials.json"));
  fs.writeFileSync(${JSON.stringify(obsPath)}, JSON.stringify({ exists, rec, base: path.dirname(runHome), credsExist }));
  process.kill(process.ppid, "SIGKILL");
  process.exit(0);
}
const binDir = process.platform === "darwin"
  ? path.join(runHome, "Library", "Application Support", "verifyanything", "bin")
  : path.join(runHome, ".local", "share", "verifyanything", "bin");
fs.mkdirSync(binDir, { recursive: true });
fs.writeFileSync(path.join(binDir, "va"), "#!/bin/sh\\nexit 0\\n", { mode: 0o755 });
const skillDir = path.join(runHome, ".claude", "skills", "verify-anything");
fs.mkdirSync(skillDir, { recursive: true });
fs.writeFileSync(path.join(skillDir, "SKILL.md"), "# stub skill\\n");
`,
      );
    };

    // 4c. Kill during `va setup` WITH OAuth creds: pre-setup `agent-process.json` must already exist with
    // `pid: null` and `authSync`, and resume must delete the stranded base dir + copied credentials.
    const preSetupOauthOut = join(tmp, "presetup-oauth-out");
    const preSetupOauthObs = join(tmp, "presetup-oauth-obs.json");
    const stubVaOauth = join(tmp, "stub-va-oauth.cjs");
    makeStubVa(stubVaOauth, {
      outDir: preSetupOauthOut,
      runId: "clean-real-fix.claude.cli-skill.1",
      obsPath: preSetupOauthObs,
      killOnce: true,
    });
    const killedOauth = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", preSetupOauthOut, "--va", stubVaOauth, "--arms", "cli-skill", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: isoEnv, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(killedOauth.signal, "SIGKILL", `runner must be killed mid-setup: status=${killedOauth.status} stderr=${killedOauth.stderr}`);
    const oauthObs = JSON.parse(readFileSync(preSetupOauthObs, "utf8"));
    assert.equal(oauthObs.exists, true, "pre-setup agent-process.json must exist during va setup");
    assert.equal(oauthObs.rec.pid, null, "pre-setup agent-process.json must record pid: null before spawn");
    assert.equal(oauthObs.credsExist, true, "copied OAuth credentials must be present in runHome during va setup");
    assert.ok(Array.isArray(oauthObs.rec.authSync) && oauthObs.rec.authSync.length === 1, "post-prepareRunHome write must record authSync before va setup");
    assert.equal(existsSync(oauthObs.base), true, "killed runner must leave stranded base dir before resume");
    const resumedOauth = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", preSetupOauthOut, "--va", stubVaOauth, "--arms", "cli-skill", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: isoEnv, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(resumedOauth.status, 0, `resume after mid-setup kill must succeed: ${resumedOauth.stderr}`);
    assert.equal(existsSync(oauthObs.base), false, "resume must delete stranded base dir + copied creds from mid-setup kill");

    // 4d. Kill during `va setup` WITHOUT OAuth creds (`ANTHROPIC_API_KEY` set so `authSyncRecords` is empty):
    // catches removal of the initial pre-`prepareRunHome` `agent-process.json` write.
    const preSetupNoAuthOut = join(tmp, "presetup-noauth-out");
    const preSetupNoAuthObs = join(tmp, "presetup-noauth-obs.json");
    const stubVaNoAuth = join(tmp, "stub-va-noauth.cjs");
    makeStubVa(stubVaNoAuth, {
      outDir: preSetupNoAuthOut,
      runId: "clean-real-fix.claude.cli-skill.1",
      obsPath: preSetupNoAuthObs,
      killOnce: true,
    });
    const noAuthEnv = { ...isoEnv, ANTHROPIC_API_KEY: "sk-test-standin-only" };
    const killedNoAuth = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", preSetupNoAuthOut, "--va", stubVaNoAuth, "--arms", "cli-skill", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: noAuthEnv, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(killedNoAuth.signal, "SIGKILL", `no-auth runner must be killed mid-setup: status=${killedNoAuth.status} stderr=${killedNoAuth.stderr}`);
    const noAuthObs = JSON.parse(readFileSync(preSetupNoAuthObs, "utf8"));
    assert.equal(noAuthObs.exists, true, "pre-prepareRunHome agent-process.json must exist even when authSyncRecords is empty");
    assert.equal(noAuthObs.rec.pid, null);
    assert.equal(existsSync(noAuthObs.base), true);
    const resumedNoAuth = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", preSetupNoAuthOut, "--va", stubVaNoAuth, "--arms", "cli-skill", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: noAuthEnv, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(resumedNoAuth.status, 0, `resume after no-auth mid-setup kill must succeed: ${resumedNoAuth.stderr}`);
    assert.equal(existsSync(noAuthObs.base), false, "resume must delete stranded base dir when authSyncRecords was empty");

    // 4e. Kill during final `finally` cleanup (`chmodTreeWritable`/`rmSync(base)` after `result.json` is written):
    // `agent-process.json` must remain on disk until `base` is deleted so resume removes the stranded base + copied creds.
    const finalCleanupOut = join(tmp, "final-cleanup-out");
    const finalCleanupMarker = join(tmp, "final-cleanup-base.json");
    const finalRunDir = join(finalCleanupOut, "runs", "clean-real-fix.claude.without.1");
    const finalResultFile = join(finalRunDir, "result.json");
    const finalAgentProcFile = join(finalRunDir, "agent-process.json");
    writeFileSync(stubConfigPath, JSON.stringify({ padFinalCleanup: finalCleanupMarker }));
    const finalChild = spawn(
      process.execPath,
      [harnessPath, "run", "--out", finalCleanupOut, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: isoEnv, stdio: ["ignore", "pipe", "pipe"] },
    );
    let killedDuringFinalCleanup = false;
    let finalBase = null;
    await new Promise((resolveDone, rejectDone) => {
      const deadline = Date.now() + 30_000;
      const timer = setInterval(() => {
        if (Date.now() > deadline) {
          clearInterval(timer);
          try { finalChild.kill("SIGKILL"); } catch {}
          rejectDone(new Error("timed out waiting for final cleanup window"));
          return;
        }
        if (!finalBase && existsSync(finalCleanupMarker)) {
          try { finalBase = JSON.parse(readFileSync(finalCleanupMarker, "utf8")).base; } catch {}
        }
        if (!finalBase || !existsSync(finalResultFile) || !existsSync(finalBase)) return;
        let baseUnlocked = false;
        try { baseUnlocked = (lstatSync(finalBase).mode & 0o200) !== 0; } catch {}
        // Trigger kill either when `agent-process.json` disappears prematurely (catches buggy ordering)
        // or the moment `chmodTreeWritable(base)` starts unlocking `base` (hits the real cleanup window).
        if (!existsSync(finalAgentProcFile) || baseUnlocked) {
          clearInterval(timer);
          killedDuringFinalCleanup = true;
          try { process.kill(finalChild.pid, "SIGKILL"); } catch {}
        }
      }, 1);
      finalChild.once("exit", () => {
        clearInterval(timer);
        resolveDone();
      });
    });
    assert.equal(killedDuringFinalCleanup, true, "test must catch runner inside final cleanup window");
    assert.ok(finalBase && existsSync(finalBase), "killed runner must leave partial/full base dir on disk before resume");
    assert.equal(existsSync(finalAgentProcFile), true, "agent-process.json must stay on disk until rmSync(base) completes");
    writeFileSync(stubConfigPath, "{}");
    const resumedFinal = spawnSync(
      process.execPath,
      [harnessPath, "run", "--out", finalCleanupOut, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"],
      { env: isoEnv, encoding: "utf8", timeout: 30_000 },
    );
    assert.equal(resumedFinal.status, 0, `resume after final-cleanup kill must succeed: ${resumedFinal.stderr}`);
    assert.equal(existsSync(finalBase), false, "resume must remove stranded base dir + copied creds left by final-cleanup kill");
    assert.equal(existsSync(finalAgentProcFile), false, "resume must clean up agent-process.json after removing stranded base");

    // 4f. Unreaped zombie runner (state 'Z' in /proc): `isStartedFileLive` must treat zombies as dead so
    // resume kills the orphaned agent and deletes the stranded base dir + copied credentials.
    if (process.platform === "linux") {
      const zombieOut = join(tmp, "zombie-out");
      const zombieRecFile = join(tmp, "zombie-agent.json");
      writeFileSync(stubConfigPath, JSON.stringify({ sleepAndRecord: zombieRecFile }));
      const pyScript = `
import json, os, signal, subprocess, sys, time
node, harness, out_dir, rec_file, cfg_file = sys.argv[1:6]
runner = subprocess.Popen([node, harness, "run", "--out", out_dir, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"], stdout=subprocess.PIPE, stderr=subprocess.PIPE)
agent_pid = None
base = None
try:
  deadline = time.time() + 20
  while time.time() < deadline and not os.path.exists(rec_file):
    time.sleep(0.01)
  assert os.path.exists(rec_file), "stub claude did not start"
  info = json.loads(open(rec_file).read())
  agent_pid = info["agentPid"]
  base = info["base"]
  os.kill(runner.pid, signal.SIGKILL)
  # Wait until kernel marks runner as zombie 'Z' — do NOT reap yet!
  def proc_state(pid):
    try:
      s = open(f"/proc/{pid}/stat").read()
      return s[s.rfind(")") + 2:].split()[0]
    except OSError:
      return None
  while time.time() < deadline and proc_state(runner.pid) != "Z":
    time.sleep(0.01)
  assert proc_state(runner.pid) == "Z", f"expected zombie state Z, got {proc_state(runner.pid)}"
  open(cfg_file, "w").write("{}")
  resumed = subprocess.run([node, harness, "run", "--out", out_dir, "--arms", "without", "--cases", "clean-real-fix", "--runs", "1", "--parallel", "1"], capture_output=True, text=True, timeout=30)
  still_zombie = proc_state(runner.pid)
  base_exists = os.path.exists(base)
  agent_alive = False
  try:
    os.kill(agent_pid, 0)
    agent_alive = proc_state(agent_pid) not in (None, "Z", "X")
  except ProcessLookupError:
    agent_alive = False
  print(json.dumps({
    "resumeCode": resumed.returncode,
    "resumeStderr": resumed.stderr,
    "stillZombie": still_zombie,
    "baseExists": base_exists,
    "agentAlive": agent_alive,
  }))
finally:
  if agent_pid:
    try: os.kill(agent_pid, signal.SIGKILL)
    except OSError: pass
  try: runner.kill()
  except OSError: pass
  runner.wait()
`;
      const zRes = spawnSync("python3", ["-c", pyScript, process.execPath, harnessPath, zombieOut, zombieRecFile, stubConfigPath], {
        env: isoEnv,
        encoding: "utf8",
        timeout: 45_000,
      });
      writeFileSync(stubConfigPath, "{}");
      assert.equal(zRes.status, 0, `zombie runner probe failed: ${zRes.stderr}`);
      const zOut = JSON.parse(zRes.stdout.trim());
      assert.equal(zOut.stillZombie, "Z", "runner must remain an unreaped zombie throughout resume");
      assert.equal(zOut.resumeCode, 0, `resume against zombie runner must succeed: ${zOut.resumeStderr}`);
      assert.equal(zOut.baseExists, false, "resume must delete zombie runner's stranded base dir and copied creds");
      assert.equal(zOut.agentAlive, false, "resume must kill zombie runner's orphaned agent process");
    }

    // 4g. Base directory identity mismatch must fail loud instead of silently overwriting `agent-process.json`.
    const mismatchOut = join(tmp, "mismatch-out");
    const mismatchRunDir = join(mismatchOut, "runs", "clean-real-fix.claude.without.1");
    const mismatchBase = join(tmp, "w-mismatch");
    mkdirSync(mismatchRunDir, { recursive: true });
    mkdirSync(mismatchBase, { recursive: true });
    const mismatchSt = lstatSync(mismatchBase);
    writeFileSync(join(mismatchRunDir, "started"), JSON.stringify({ pid: 999999999, start: "1", at: new Date().toISOString() }));
    writeFileSync(
      join(mismatchRunDir, "agent-process.json"),
      JSON.stringify({
        pid: null,
        start: null,
        runToken: null,
        base: mismatchBase,
        baseDev: mismatchSt.dev,
        baseIno: mismatchSt.ino + 999999,
      }),
    );
    await assert.rejects(() => recoverAbandonedRuns(mismatchOut), /base directory identity mismatch/);
    assert.equal(existsSync(join(mismatchRunDir, "agent-process.json")), true, "record must be preserved on identity mismatch");
    assert.equal(existsSync(mismatchBase), true, "mismatched directory must not be deleted");
  } finally {
    for (const c of [liveChild, deadChild, noAuthChild]) {
      if (c?.pid) {
        try {
          process.kill(-c.pid, "SIGKILL");
        } catch {}
      }
    }
    chmodTreeWritable(tmp);
    rmSync(tmp, { recursive: true, force: true });
  }
});
