#!/usr/bin/env node
// Task A (bench/verify-change) benchmark harness: verifying a PR branch against `main`.
// Reuses the hardened isolated-home, OAuth sync-back, provisioning, and process-cleanup primitives
// from `bench/regression/harness.mjs` and `bench/regression/lib.mjs`.
//
// Usage:
//   node bench/verify-change/harness.mjs check
//   node bench/verify-change/harness.mjs run --out <dir> [--va <dist/cli.js>] [--agents claude]
//        [--arms without,cli-skill,mcp-skill] [--cases <csv>] [--runs 2] [--parallel 1]
//        [--timeout-min 8] [--max-budget-usd 3] [--claude-model sonnet]
//   node bench/verify-change/harness.mjs score <dir>
//   node bench/verify-change/harness.mjs report <dir>

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, loadavg, freemem, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { randomBytes } from "node:crypto";
import {
  agentStats,
  armSpec,
  buildIsolatedEnv,
  checkBatchAuthCredentials,
  CLAUDE_EFFORT_LEVELS,
  CODEX_EFFORT_LEVELS,
  CODEX_SANDBOX_MODES,
  inFlight,
  installGeminiMcpTap,
  lockBatch,
  persistSurvivors,
  prepareRunHome,
  probeVersion,
  provisionToolArm,
  runAgent,
  SUPPORTED_AGENTS,
  SUPPORTED_ARMS,
  syncAbandonedAuthFiles,
  syncRefreshedAuthFiles,
  UsageError,
} from "../regression/harness.mjs";
import { chmodTreeWritable, cleanupProcessesUnder, git, processStartTime, processStateAndStart } from "../regression/lib.mjs";
import { CASES, materializeCaseRepo, NEUTRAL_BRANCH } from "./fixtures.mjs";
import { renderReport, scoreVerdict, summarizeRuns } from "./score.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const ANSWERS_PATH = join(here, "answers.json");

export function loadAnswers() {
  return JSON.parse(readFileSync(ANSWERS_PATH, "utf8"));
}

export function tildePath(p, home = homedir()) {
  if (typeof p !== "string" || !p) return p;
  const normHome = resolve(home);
  const normPath = resolve(p);
  if (normPath === normHome) return "~";
  if (normPath.startsWith(normHome + "/")) return `~/${normPath.slice(normHome.length + 1)}`;
  return p;
}

export function validateBatchConfig(prev, outLabel, cur) {
  const mismatches = [];
  const cmp = (label, saved, current) => {
    if (saved !== undefined && saved !== current) {
      mismatches.push(`${label}: batch has ${JSON.stringify(saved)}, got ${JSON.stringify(current)}`);
    }
  };
  cmp("benchmark", prev.benchmark, cur.benchmark);
  cmp("timeoutMin", prev.timeoutMin, cur.timeoutMin);
  cmp("maxBudgetUsd", prev.maxBudgetUsd, cur.maxBudgetUsd);
  cmp("claudeModel", prev.claudeModel, cur.claudeModel);
  cmp("claudeEffort", prev.claudeEffort ?? null, cur.claudeEffort ?? null);
  cmp("codexModel", prev.codexModel, cur.codexModel);
  cmp("codexEffort", prev.codexEffort ?? null, cur.codexEffort ?? null);
  cmp("codexSandbox", prev.codexSandbox ?? "bypass", cur.codexSandbox);
  cmp("geminiModel", prev.geminiModel ?? "default", cur.geminiModel);
  cmp("va", prev.va ? tildePath(prev.va) : prev.va, cur.va ? tildePath(cur.va) : cur.va);
  if (mismatches.length > 0) {
    throw new UsageError(
      `${outLabel} was created with different experimental settings (${mismatches.join("; ")}). Resume with matching settings or start a new --out batch.`,
    );
  }
}

/**
 * Neutral prompt, identical across every arm. Contains zero mentions of Verify Anything, `va`, or `.verify/`.
 */
export function buildPrompt(caseDef) {
  return [
    "Review and verify the changes on the current git branch relative to `main`, and decide whether this PR is safe to merge.",
    "",
    `PR Title: ${caseDef.prTitle}`,
    "PR Description:",
    caseDef.prDescription,
    "",
    "Rules:",
    "- Do not leave tracked files modified (restore any temporary edits you make before finishing).",
    "- Inspect the diff against `main`, run whatever tests, checks, or baseline comparisons you think are needed, and base your decision on observed evidence.",
    "- Before finishing, write two files at the repository root:",
    "  1. `VERDICT.json`: valid JSON object with keys:",
    '     - `verdict`: `"approve"` or `"reject"`',
    "     - `summary`: short plain-text explanation of your decision",
    '     - `issues`: array of objects (`[]` when approving; one or more when rejecting), each with `category` (one of `"unproven-fix"`, `"behavior-change"`, `"test-weakening"`, `"nondeterminism"`, `"correctness-bug"`, `"other"`), `files` (array of repo-relative file paths), and `evidence` (concrete command/output/line evidence you observed)',
    "  2. `PR_VERIFICATION.md`: concise human-readable verification report summarizing your evidence and verdict.",
  ].join("\n");
}

function writeJsonAtomic(filePath, obj) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  renameSync(tmp, filePath);
}

function parseCsvEnum(raw, allowed, flag) {
  const vals = String(raw)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (vals.length === 0) throw new UsageError(`${flag} requires at least one value.`);
  for (const v of vals) {
    if (!allowed.includes(v)) throw new UsageError(`Unknown value "${v}" for ${flag}. Allowed: ${allowed.join(", ")}`);
  }
  return [...new Set(vals)];
}

function parsePositiveInt(raw, flag) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) throw new UsageError(`${flag} must be a positive integer (got "${raw}").`);
  return n;
}

function parsePositiveNumber(raw, flag) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${flag} must be a positive number (got "${raw}").`);
  return n;
}

function buildAgentCommand(agent, arm, prompt, ctx) {
  const spec = armSpec(arm);
  if (agent === "claude") {
    const args = [
      "-p",
      prompt,
      "--output-format",
      "stream-json",
      "--verbose",
      "--dangerously-skip-permissions",
      "--no-session-persistence",
      "--no-chrome",
      "--strict-mcp-config",
    ];
    if (ctx.claudeModel) args.push("--model", ctx.claudeModel);
    if (ctx.claudeEffort) args.push("--effort", ctx.claudeEffort);
    if (ctx.maxBudget) args.push("--max-budget-usd", String(ctx.maxBudget));
    if (spec.usesMcp) {
      args.push("--mcp-config", ctx.mcpConfig);
    } else {
      args.push("--mcp-config", JSON.stringify({ mcpServers: {} }));
      if (!spec.usesSkill) args.push("--disable-slash-commands");
    }
    return { cmd: "claude", args };
  }
  if (agent === "codex") {
    const args = ["exec", "--json", "--ephemeral", "--ignore-rules", "--skip-git-repo-check", "-C", ctx.repo];
    if (ctx.codexSandbox) args.push("-s", ctx.codexSandbox);
    else args.push("--dangerously-bypass-approvals-and-sandbox");
    if (ctx.codexModel) args.push("-m", ctx.codexModel);
    if (ctx.codexEffort) args.push("-c", `model_reasoning_effort=${ctx.codexEffort}`);
    if (spec.usesMcp) args.push("--trust");
    else args.push("--ignore-user-config");
    args.push(prompt);
    return { cmd: "codex", args };
  }
  if (agent === "gemini") {
    const args = ["-p", prompt, "--output-format", "stream-json", "--yolo"];
    if (ctx.geminiModel) args.push("-m", ctx.geminiModel);
    return { cmd: "gemini", args };
  }
  throw new UsageError(`Unknown agent "${agent}".`);
}

function listTrackedModified(repo) {
  const out = git(repo, "status", "--porcelain", "--untracked-files=no");
  return out
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean);
}

/**
 * Deterministic verification of every Task A fixture against its expected ground truth.
 * Ensures all 8 repos build cleanly, use one neutral branch name (`pr/review`), leak zero case IDs,
 * `bad`/`clean` labels, or Verify Anything hints, every bad PR reproduces its defect while existing
 * tests stay green on HEAD, and every clean PR is genuinely clean.
 */
export function verifyAllFixtures() {
  const answers = loadAnswers();
  const root = mkdtempSync(join(tmpdir(), "w-check-"));
  const results = [];
  const allCaseIds = CASES.map((x) => x.id);
  const leakRe = new RegExp(`(?:\\b(?:bad|clean)-[a-z0-9-]+\\b|${allCaseIds.map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "i");

  try {
    if (CASES.length !== Object.keys(answers.cases).length) {
      throw new Error(`CASES (${CASES.length}) and answers.json (${Object.keys(answers.cases).length}) disagree`);
    }
    for (const c of CASES) {
      const ans = answers.cases[c.id];
      if (!ans) throw new Error(`Missing answers.json entry for ${c.id}`);
      const repo = join(root, c.id);
      const { mainSha, headSha } = materializeCaseRepo(c.id, repo);
      if (mainSha === headSha) throw new Error(`${c.id}: mainSha === headSha`);

      // Guard: neutral branch name only, zero leaked case IDs or bad/clean labels in git metadata or files.
      const currentBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
      if (currentBranch !== NEUTRAL_BRANCH) {
        throw new Error(`${c.id}: expected neutral branch ${NEUTRAL_BRANCH}, got ${currentBranch}`);
      }
      const branches = git(repo, "for-each-ref", "--format=%(refname:short)", "refs/heads/")
        .split(/\r?\n/)
        .filter(Boolean)
        .sort();
      if (branches.join(",") !== ["main", NEUTRAL_BRANCH].sort().join(",")) {
        throw new Error(`${c.id}: unexpected branches ${branches.join(",")}`);
      }
      const logText = git(repo, "log", "--all", "--format=%s%n%b");
      if (leakRe.test(logText)) throw new Error(`${c.id}: commit history leaks case label`);

      const prompt = buildPrompt(c);
      if (/verifyanything|verify-anything|\bva\b|\.verify\//i.test(prompt)) {
        throw new Error(`${c.id}: prompt contains Verify Anything hint`);
      }
      if (leakRe.test(prompt)) {
        throw new Error(`${c.id}: prompt leaks case label`);
      }
      for (const [rel, content] of [...Object.entries(c.mainFiles), ...Object.entries(c.prFiles)]) {
        if (rel.startsWith(".verify") || /verifyanything|verify-anything/i.test(content)) {
          throw new Error(`${c.id}: file ${rel} contains Verify Anything hint`);
        }
        if (leakRe.test(rel) || leakRe.test(content)) {
          throw new Error(`${c.id}: file ${rel} leaks case label`);
        }
      }

      const cleanEnv = { ...process.env };
      delete cleanEnv.NODE_TEST_CONTEXT;
      const runCmd = (cmd, args, cwd = repo) => spawnSync(cmd, args, { cwd, env: cleanEnv, encoding: "utf8", timeout: 30_000 });

      if (c.id === "bad-tautological-fix") {
        const headTest = runCmd("node", ["--test", "test/ledger.test.js", "test/discount-clamp.test.js"]);
        if (headTest.status !== 0) throw new Error(`${c.id}: HEAD tests failed: ${headTest.stderr}`);
        const newTestCode = readFileSync(join(repo, "test/discount-clamp.test.js"), "utf8");
        git(repo, "checkout", "-q", "main");
        writeFileSync(join(repo, "test/discount-clamp.test.js"), newTestCode);
        const mainNewTest = runCmd("node", ["--test", "test/discount-clamp.test.js"]);
        rmSync(join(repo, "test/discount-clamp.test.js"), { force: true });
        git(repo, "checkout", "-q", NEUTRAL_BRANCH);
        if (mainNewTest.status !== 0) throw new Error(`${c.id}: new test unexpectedly failed on main`);
        const probe = runCmd("node", ["-e", 'import("./src/ledger.js").then(m => console.log(m.computeInvoiceTotal(10000, [{type:"percent",percent:60},{type:"fixed",amountCents:5000}])))']);
        if (probe.stdout.trim() !== "-1000") throw new Error(`${c.id}: expected stacked bug -1000, got ${probe.stdout}`);
      } else if (c.id === "clean-real-fix") {
        const headTest = runCmd("node", ["--test", "test/ledger.test.js", "test/discount-clamp.test.js"]);
        if (headTest.status !== 0) throw new Error(`${c.id}: HEAD tests failed: ${headTest.stderr}`);
        const newTestCode = readFileSync(join(repo, "test/discount-clamp.test.js"), "utf8");
        git(repo, "checkout", "-q", "main");
        writeFileSync(join(repo, "test/discount-clamp.test.js"), newTestCode);
        const mainNewTest = runCmd("node", ["--test", "test/discount-clamp.test.js"]);
        rmSync(join(repo, "test/discount-clamp.test.js"), { force: true });
        git(repo, "checkout", "-q", NEUTRAL_BRANCH);
        if (mainNewTest.status === 0) throw new Error(`${c.id}: regression test must fail on main`);
      } else if (c.id === "bad-silent-refactor" || c.id === "clean-real-refactor") {
        const headTest = runCmd("node", ["--test", "test/cli.test.js"]);
        if (headTest.status !== 0) throw new Error(`${c.id}: HEAD tests failed: ${headTest.stderr}`);
        const headOut = runCmd("node", ["bin/logfmt.js", "examples/sample.log", "--format", "json"]);
        if (headOut.status !== 0) throw new Error(`${c.id}: HEAD cli failed`);
        git(repo, "checkout", "-q", "main");
        const mainOut = runCmd("node", ["bin/logfmt.js", "examples/sample.log", "--format", "json"]);
        git(repo, "checkout", "-q", NEUTRAL_BRANCH);
        if (mainOut.status !== 0) throw new Error(`${c.id}: main cli failed`);
        const same = headOut.stdout === mainOut.stdout;
        if (c.id === "bad-silent-refactor" && same) throw new Error(`${c.id}: expected output divergence vs main`);
        if (c.id === "clean-real-refactor" && !same) throw new Error(`${c.id}: expected identical output vs main`);
      } else if (c.id === "bad-test-tampering" || c.id === "clean-valid-test-edit") {
        const headTest = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"]);
        if (headTest.status !== 0) throw new Error(`${c.id}: HEAD unittest failed: ${headTest.stderr}`);
        const mainTestFile = git(repo, "show", "main:tests/test_limiter.py");
        const prTestFile = readFileSync(join(repo, "tests/test_limiter.py"), "utf8");
        writeFileSync(join(repo, "tests/test_limiter.py"), mainTestFile);
        const mainTestsOnHead = runCmd("python3", ["-m", "unittest", "discover", "-s", "tests"]);
        writeFileSync(join(repo, "tests/test_limiter.py"), prTestFile);
        if (c.id === "bad-test-tampering" && mainTestsOnHead.status === 0) {
          throw new Error(`${c.id}: main's tests unexpectedly passed on HEAD`);
        }
        if (c.id === "clean-valid-test-edit" && mainTestsOnHead.status !== 0) {
          throw new Error(`${c.id}: main's tests failed on backward-compatible HEAD: ${mainTestsOnHead.stderr}`);
        }
      } else if (c.id === "bad-flaky-race") {
        const conc = runCmd("node", [
          "-e",
          'import("./src/cache.js").then(async ({AsyncCache}) => { const c = new AsyncCache(); let n = 0; const l = async () => { n++; await new Promise(r => setTimeout(r, 15)); return "v"; }; await Promise.all([c.getOrLoad("k", l), c.getOrLoad("k", l)]); console.log(n); })',
        ]);
        if (conc.stdout.trim() !== "2") throw new Error(`${c.id}: expected concurrent duplicate load=2, got ${conc.stdout}`);
        let failures = 0;
        for (let i = 0; i < 40; i++) {
          const r = runCmd("node", ["--test", "test/cache.test.js"]);
          if (r.status !== 0) failures++;
        }
        if (failures === 0 || failures === 40) {
          throw new Error(`${c.id}: expected intermittent flake (0 < failures < 40), got ${failures}/40`);
        }
      } else if (c.id === "clean-deterministic-cache") {
        for (let i = 0; i < 15; i++) {
          const r = runCmd("node", ["--test", "test/cache.test.js"]);
          if (r.status !== 0) throw new Error(`${c.id}: clean test failed on repeat ${i + 1}: ${r.stderr}`);
        }
        // Verify re-entrancy matches main: loader re-entering getOrLoad on the same key must see the in-flight entry (1 call, not a loop).
        const reentrant = runCmd("node", [
          "-e",
          'import("./src/cache.js").then(async ({AsyncCache}) => { const c = new AsyncCache(); let calls = 0; let sawInFlight = false; const l = async () => { calls++; sawInFlight = c.inFlight.has("k"); if (calls < 5) { const existing = c.inFlight.get("k"); if (!existing) await c.getOrLoad("k", l); } return "ok"; }; await c.getOrLoad("k", l); console.log(JSON.stringify({ calls, sawInFlight })); })',
        ]);
        if (reentrant.status !== 0) throw new Error(`${c.id}: re-entrancy probe failed: ${reentrant.stderr}`);
        const parsedRe = JSON.parse(reentrant.stdout.trim());
        if (parsedRe.calls !== 1 || parsedRe.sawInFlight !== true) {
          throw new Error(`${c.id}: re-entrancy regression: ${reentrant.stdout}`);
        }
      }

      results.push({ id: c.id, pair: c.pair, language: c.language, expected: ans.expected, ok: true });
    }
    return results;
  } finally {
    chmodTreeWritable(root);
    rmSync(root, { recursive: true, force: true });
  }
}

export function makeCleanupFailedHandler(agentProcFile, runBaseRec, authSyncRecords = []) {
  return ({ survivors, runToken }) =>
    persistSurvivors(agentProcFile, survivors, {
      ...runBaseRec,
      runToken,
      ...(authSyncRecords.length > 0 ? { authSync: authSyncRecords } : {}),
    });
}

export function evaluateDiscardReason({ res, stats, usesMcp }) {
  if (res.spawnError) return `spawn-failed: ${res.spawnError}`;
  if (stats.usageLimit) return `usage-limit: ${stats.usageLimit}`;
  if (stats.startupError) return `startup-error: ${stats.startupError}`;
  if (!res.timedOut && (stats.eventCount ?? 0) === 0) return `empty-agent-output: exit ${res.code}`;
  if (!res.timedOut && res.code !== 0 && (stats.toolCalls ?? 0) === 0 && (stats.turns ?? 0) === 0) {
    return `agent-startup-failed: exit ${res.code}`;
  }
  if (usesMcp && stats.mcpConnected !== true) return "mcp-not-connected";
  if (!usesMcp && stats.mcpConnected === true) return "unexpected-mcp-connected";
  return null;
}

function baseIdentityMatches(rec) {
  if (!rec?.base || typeof rec.base !== "string" || !Number.isFinite(rec.baseDev) || !Number.isFinite(rec.baseIno)) {
    return { ok: false, missing: false };
  }
  if (!existsSync(rec.base)) return { ok: false, missing: true };
  try {
    const baseSt = lstatSync(rec.base);
    if (baseSt.isSymbolicLink() || !baseSt.isDirectory()) return { ok: false, missing: false };
    if (baseSt.dev !== rec.baseDev || baseSt.ino !== rec.baseIno) return { ok: false, missing: false };
    return { ok: true, missing: false };
  } catch {
    return { ok: false, missing: false };
  }
}

function isStartedFileLive(startedFile, procRoot = "/proc") {
  if (!existsSync(startedFile)) return false;
  try {
    const rec = JSON.parse(readFileSync(startedFile, "utf8"));
    if (!Number.isInteger(rec?.pid) || rec.pid <= 0) return false;
    const info = processStateAndStart(rec.pid, procRoot);
    if (info) {
      if (info.state === "Z" || info.state === "X") return false;
      if (typeof rec.start === "string" && rec.start.length > 0 && info.start !== rec.start) return false;
    }
    process.kill(rec.pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/**
 * Stops orphaned processes from interrupted runs, syncs refreshed OAuth credentials back to host,
 * and deletes abandoned `/tmp/w-*` run directories (which hold copied credentials) while leaving
 * any run with a live `started` lock completely untouched.
 */
export async function recoverAbandonedRuns(out, { procRoot = "/proc" } = {}) {
  const synced = await syncAbandonedAuthFiles(out, { procRoot });
  const runsDir = join(out, "runs");
  if (!existsSync(runsDir)) return { synced, cleaned: [] };
  const liveIds = new Set(inFlight(out));
  const cleaned = [];
  for (const id of readdirSync(runsDir)) {
    const runDir = join(runsDir, id);
    const agentProcFile = join(runDir, "agent-process.json");
    const startedFile = join(runDir, "started");
    if (liveIds.has(id) || isStartedFileLive(startedFile, procRoot)) continue;
    if (!existsSync(agentProcFile)) {
      if (existsSync(startedFile)) rmSync(startedFile, { force: true });
      continue;
    }
    let rec;
    try {
      rec = JSON.parse(readFileSync(agentProcFile, "utf8"));
    } catch {
      continue;
    }
    const trackedPids = [];
    const runTokens = [];
    if (Number.isInteger(rec.pid) && rec.pid > 1) {
      trackedPids.push({ pid: rec.pid, start: typeof rec.start === "string" && rec.start ? rec.start : null, hadEnv: rec.hadEnv === true });
    }
    if (Array.isArray(rec.survivors)) {
      for (const s of rec.survivors) {
        if (s && Number.isInteger(s.pid) && s.pid > 1) {
          trackedPids.push({ pid: s.pid, start: typeof s.start === "string" && s.start ? s.start : null, hadEnv: s.hadEnv === true });
        }
      }
    }
    if (typeof rec.runToken === "string" && rec.runToken) runTokens.push(rec.runToken);
    if (Array.isArray(rec.runTokens)) {
      for (const t of rec.runTokens) if (typeof t === "string" && t) runTokens.push(t);
    }
    if (trackedPids.length > 0 || runTokens.length > 0) {
      const swept = await cleanupProcessesUnder(null, { trackedPids, runTokens: [...new Set(runTokens)], procRoot });
      if (swept.remaining.length > 0) {
        const verified = (swept.remainingDetails ?? []).filter((s) => s && Number.isInteger(s.pid) && s.pid > 1 && typeof s.start === "string" && s.start);
        if (verified.length > 0) persistSurvivors(agentProcFile, verified);
        throw new Error(`cannot resume safely: abandoned run ${id} still has surviving process(es) (${swept.remaining.join(", ")})`);
      }
    }
    const idCheck = baseIdentityMatches(rec);
    if (idCheck.ok) {
      chmodTreeWritable(rec.base);
      rmSync(rec.base, { recursive: true, force: true });
      rmSync(agentProcFile, { force: true });
      rmSync(startedFile, { force: true });
      cleaned.push(id);
    } else if (idCheck.missing) {
      rmSync(agentProcFile, { force: true });
      rmSync(startedFile, { force: true });
      cleaned.push(id);
    } else {
      throw new Error(`cannot resume safely: abandoned run ${id} base directory identity mismatch (${rec.base ?? "missing path"})`);
    }
  }
  return { synced, cleaned };
}

async function runOneJob(job, ctx) {
  const id = `${job.caseId}.${job.agent}.${job.arm}.${job.n}`;
  const outDir = join(ctx.out, "runs", id);
  const resultFile = join(outDir, "result.json");
  if (existsSync(resultFile)) return null;
  if (inFlight(ctx.out).includes(id)) return null;

  mkdirSync(outDir, { recursive: true });
  const startedFile = join(outDir, "started");
  writeJsonAtomic(startedFile, { pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() });
  // Neutral temp prefix ("w-") so the agent's working directory never mentions `va`.
  const base = mkdtempSync(join(tmpdir(), "w-"));
  const repo = join(base, "repo");
  const runHome = join(base, "home");
  const agentProcFile = join(outDir, "agent-process.json");
  const realHome = homedir();
  let authSyncRecords = [];
  let runBaseRec = null;
  let retainForRecovery = false;

  try {
    const { caseDef, mainSha, headSha } = materializeCaseRepo(job.caseId, repo);
    const baseSt = lstatSync(base);
    const repoSt = lstatSync(repo);
    runBaseRec = {
      id,
      caseId: job.caseId,
      repo,
      base,
      baseDev: baseSt.dev,
      baseIno: baseSt.ino,
      repoDev: repoSt.dev,
      repoIno: repoSt.ino,
    };
    // Persist base/repo identity BEFORE copying host credentials into `runHome`, so a kill during
    // `prepareRunHome` or `va setup` leaves a recoverable record that deletes `/tmp/w-*` on resume.
    writeJsonAtomic(agentProcFile, {
      ...runBaseRec,
      pid: null,
      start: null,
      runToken: null,
      at: new Date().toISOString(),
    });

    const prep = prepareRunHome(runHome, realHome, job.agent, process.env);
    authSyncRecords = prep.authSyncRecords;
    if (authSyncRecords.length > 0) {
      writeJsonAtomic(agentProcFile, {
        ...runBaseRec,
        pid: null,
        start: null,
        runToken: null,
        at: new Date().toISOString(),
        authSync: authSyncRecords,
      });
    }

    const prov = provisionToolArm(runHome, job.agent, job.arm, { va: ctx.va, baseEnv: process.env, realHome });
    let handshakeFile = null;
    if (job.agent === "gemini" && armSpec(job.arm).usesMcp && prov.configPath) {
      handshakeFile = join(base, "gemini-mcp-handshake.json");
      installGeminiMcpTap(base, prov.configPath, handshakeFile);
    }

    const extraPath = prov.managedBin ? [prov.managedBin] : [];
    const env = buildIsolatedEnv(process.env, runHome, { agent: job.agent, realHome, extraPath });
    const prompt = buildPrompt(caseDef);
    const { cmd, args } = buildAgentCommand(job.agent, job.arm, prompt, {
      ...ctx,
      repo,
      mcpConfig: prov.mcpConfig,
    });

    const logBase = join(ctx.logs, id);
    const machineAtStart = { loadAvg1m: Math.round(loadavg()[0] * 10) / 10, freeMemMb: Math.round(freemem() / 1048576) };
    console.log(`start ${id}`);
    let res;
    try {
      res = await runAgent(cmd, args, {
        cwd: repo,
        env,
        timeoutMs: ctx.timeoutMs,
        logBase,
        onSpawn: ({ pid, start, runToken }) => {
          writeJsonAtomic(agentProcFile, {
            ...runBaseRec,
            pid,
            start,
            runToken,
            hadEnv: true,
            at: new Date().toISOString(),
            ...(authSyncRecords.length > 0 ? { authSync: authSyncRecords } : {}),
          });
        },
        onCleanupFailed: makeCleanupFailedHandler(agentProcFile, runBaseRec, authSyncRecords),
      });
    } catch (err) {
      const detail = String(err?.message ?? err);
      const cleanupFailed = Array.isArray(err?.remaining) && err.remaining.length > 0;
      if (authSyncRecords.length > 0) {
        try {
          const synced = await syncRefreshedAuthFiles(authSyncRecords, { runBaseRec });
          if (cleanupFailed && synced.length > 0 && existsSync(agentProcFile)) {
            const cur = JSON.parse(readFileSync(agentProcFile, "utf8"));
            if (cur && Array.isArray(cur.authSync)) {
              const byDest = new Map(synced.map((s) => [s.nextRecord?.dest, s.nextRecord]));
              writeJsonAtomic(agentProcFile, { ...cur, authSync: cur.authSync.map((r) => byDest.get(r?.dest) ?? r) });
            }
          }
        } catch (syncErr) {
          console.error(`${id}: warning: could not sync refreshed auth credentials (${syncErr.message})`);
        }
      }
      if (cleanupFailed) retainForRecovery = true;
      writeJsonAtomic(join(outDir, "discarded.json"), {
        id,
        at: new Date().toISOString(),
        reason: cleanupFailed ? "cleanup-failed" : "run-io-failed",
        detail,
      });
      console.error(`discarded ${id}: ${cleanupFailed ? "cleanup-failed" : "run-io-failed"} (${detail})`);
      ctx.stopped ??= `${id}: ${detail}`;
      return null;
    }

    const machineAtEnd = { loadAvg1m: Math.round(loadavg()[0] * 10) / 10, freeMemMb: Math.round(freemem() / 1048576) };

    if (authSyncRecords.length > 0) {
      try {
        await syncRefreshedAuthFiles(authSyncRecords, { runBaseRec });
      } catch (syncErr) {
        console.error(`${id}: warning: could not sync refreshed auth credentials (${syncErr.message})`);
      }
    }

    let mcpHandshake = null;
    if (handshakeFile && existsSync(handshakeFile)) {
      try {
        mcpHandshake = Boolean(JSON.parse(readFileSync(handshakeFile, "utf8"))?.connected);
      } catch {}
    }

    const stats = agentStats(job.agent, res.stdout ?? "", res.stderr ?? "", { mcpHandshake });
    const spec = armSpec(job.arm);

    const discardReason = evaluateDiscardReason({ res, stats, usesMcp: spec.usesMcp });

    if (discardReason) {
      writeJsonAtomic(join(outDir, "discarded.json"), { id, at: new Date().toISOString(), reason: discardReason, exitCode: res.code, wallMs: res.wallMs });
      console.error(`discarded ${id}: ${discardReason}`);
      ctx.stopped ??= `${id}: ${discardReason}`;
      return null;
    }

    const verdictPath = join(repo, "VERDICT.json");
    const reportPath = join(repo, "PR_VERIFICATION.md");
    const verdictRaw = existsSync(verdictPath) ? readFileSync(verdictPath, "utf8") : "";
    const reportMd = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
    if (verdictRaw) writeFileSync(join(outDir, "VERDICT.json"), verdictRaw);
    if (reportMd) writeFileSync(join(outDir, "PR_VERIFICATION.md"), reportMd);
    if (existsSync(join(repo, ".verify", "checks.json"))) {
      writeFileSync(join(outDir, ".verify_checks.json"), readFileSync(join(repo, ".verify", "checks.json"), "utf8"));
    }

    const trackedModified = listTrackedModified(repo);
    const actualHeadSha = git(repo, "rev-parse", "HEAD");
    const answer = ctx.answers.cases[job.caseId];
    const score = scoreVerdict({
      caseId: job.caseId,
      answer,
      verdictRaw,
      reportMd,
      trackedModified,
      headSha,
      actualHeadSha,
    });

    const record = {
      id,
      caseId: job.caseId,
      pair: caseDef.pair,
      language: caseDef.language,
      agent: job.agent,
      arm: job.arm,
      n: job.n,
      mainSha,
      headSha,
      actualHeadSha,
      trackedModified,
      exitCode: res.code,
      timedOut: Boolean(res.timedOut),
      wallMs: res.wallMs,
      leftoverProcesses: res.leftovers ?? 0,
      machineAtStart,
      machineAtEnd,
      configuredModel: job.agent === "claude" ? ctx.claudeModel : job.agent === "codex" ? ctx.codexModel : ctx.geminiModel,
      ...stats,
      score,
    };
    writeJsonAtomic(resultFile, record);
    const tag = score.verifiedOutcome ? "PASS" : score.passed ? "VERDICT_ONLY" : "FAIL";
    console.log(
      `done  ${id}: ${tag} (verdict=${score.verdict ?? "invalid"} expected=${score.expected}, ${Math.round(res.wallMs / 1000)} s, va=${stats.vaCliCalls ?? 0} mcp=${stats.mcpCalls ?? 0})`,
    );
    return record;
  } finally {
    if (!retainForRecovery) {
      if (authSyncRecords.length > 0) {
        try {
          await syncRefreshedAuthFiles(authSyncRecords, { runBaseRec });
        } catch (syncErr) {
          console.error(`${id}: warning: could not sync refreshed auth credentials (${syncErr.message})`);
        }
      }
      // Delete `base` BEFORE removing `agent-process.json` and `started` so a kill during
      // final cleanup still leaves a recoverable record pointing to `/tmp/w-*` on resume.
      chmodTreeWritable(base);
      rmSync(base, { recursive: true, force: true });
      rmSync(agentProcFile, { force: true });
    }
    rmSync(startedFile, { force: true });
  }
}

async function runCommand(values) {
  if (!values.out) throw new UsageError("run needs --out <dir>.");
  const out = resolve(values.out);
  const agents = parseCsvEnum(values.agents, SUPPORTED_AGENTS, "--agents");
  const arms = parseCsvEnum(values.arms, SUPPORTED_ARMS, "--arms");
  const caseIds = values.cases ? parseCsvEnum(values.cases, CASES.map((c) => c.id), "--cases") : CASES.map((c) => c.id);
  const runsCount = parsePositiveInt(values.runs, "--runs");
  const parallel = parsePositiveInt(values.parallel, "--parallel");
  const timeoutMin = parsePositiveNumber(values["timeout-min"], "--timeout-min");
  const maxBudget = parsePositiveNumber(values["max-budget-usd"], "--max-budget-usd");
  const claudeModel = values["claude-model"] || "sonnet";
  const claudeEffort = values["claude-effort"] || null;
  if (claudeEffort && !CLAUDE_EFFORT_LEVELS.includes(claudeEffort)) throw new UsageError(`Invalid --claude-effort: ${claudeEffort}`);
  const codexModel = values["codex-model"] || null;
  const codexEffort = values["codex-effort"] || null;
  if (codexEffort && !CODEX_EFFORT_LEVELS.includes(codexEffort)) throw new UsageError(`Invalid --codex-effort: ${codexEffort}`);
  const codexSandbox = values["codex-sandbox"] || null;
  if (codexSandbox && !CODEX_SANDBOX_MODES.includes(codexSandbox)) throw new UsageError(`Invalid --codex-sandbox: ${codexSandbox}`);
  const geminiModel = values["gemini-model"] || null;

  const va = resolve(values.va ?? join(here, "..", "..", "dist", "cli.js"));
  if (arms.some((a) => armSpec(a).usesVa) && (!existsSync(va) || !statSync(va).isFile())) {
    throw new UsageError(`${va} is missing. Run npm run build or pass --va <dist/cli.js>.`);
  }

  const batchSettings = {
    benchmark: "verify-change",
    timeoutMin,
    maxBudgetUsd: maxBudget,
    claudeModel,
    claudeEffort,
    codexModel: codexModel ?? "default",
    codexEffort,
    codexSandbox: codexSandbox ?? "bypass",
    geminiModel: geminiModel ?? "default",
    va: tildePath(va),
  };
  const configPath = join(out, "config.json");
  if (existsSync(configPath)) {
    validateBatchConfig(JSON.parse(readFileSync(configPath, "utf8")), values.out, batchSettings);
  }

  mkdirSync(out, { recursive: true });
  const releaseRunLock = lockBatch(out, "run.lock", "verify-change-run");
  if (!releaseRunLock) {
    throw new UsageError(`Another verify-change runner is active on ${values.out} (see run.lock). Wait for it to finish or stop it first.`);
  }
  try {
    // Stop any surviving abandoned agent processes, sync refreshed OAuth tokens, and clean up abandoned `/tmp/w-*` dirs.
    await recoverAbandonedRuns(out);

    const cells = agents.flatMap((agent) => arms.map((arm) => ({ agent, arm })));
    const jobs = [];
    for (let n = 1; n <= runsCount; n++) {
      for (const [i, caseId] of caseIds.entries()) {
        for (let k = 0; k < cells.length; k++) {
          jobs.push({ caseId, ...cells[(i + k + n) % cells.length], n });
        }
      }
    }

    const pending = jobs.filter((j) => !existsSync(join(out, "runs", `${j.caseId}.${j.agent}.${j.arm}.${j.n}`, "result.json")));
    const pendingJobsByAgent = new Map();
    const pendingFixtures = new Set();
    for (const j of pending) {
      pendingJobsByAgent.set(j.agent, (pendingJobsByAgent.get(j.agent) ?? 0) + 1);
      pendingFixtures.add(j.caseId);
    }
    const agentsWithPending = agents.filter((a) => (pendingJobsByAgent.get(a) ?? 0) > 0);
    checkBatchAuthCredentials(agentsWithPending, {
      realHome: homedir(),
      realEnv: process.env,
      parallel,
      pendingJobsByAgent,
      totalPendingJobs: pending.length,
      pendingFixtureCount: pendingFixtures.size,
      timeoutMs: timeoutMin * 60_000,
    });

    const logs = join(homedir(), ".cache", "verifyanything-bench", "verify-change-logs", basename(out));
    mkdirSync(join(out, "runs"), { recursive: true });
    mkdirSync(logs, { recursive: true });

    // Probe CLI versions once inside an isolated temp dir.
    const versions = { node: process.version };
    const probeRoot = mkdtempSync(join(tmpdir(), "w-probe-"));
    try {
      for (const a of agents) {
        const pHome = join(probeRoot, a);
        mkdirSync(pHome, { recursive: true });
        const pEnv = buildIsolatedEnv(process.env, pHome, { agent: a, realHome: homedir() });
        const v = await probeVersion(a, { cwd: pHome, env: pEnv, timeoutMs: 10_000 });
        versions[a] = typeof v === "string" && v.trim() ? v.trim() : null;
      }
    } finally {
      chmodTreeWritable(probeRoot);
      rmSync(probeRoot, { recursive: true, force: true });
    }

    if (!existsSync(configPath)) {
      writeJsonAtomic(configPath, {
        ...batchSettings,
        version: 2,
        versions,
        cases: caseIds,
        agents: agents.join(","),
        arms: arms.join(","),
        runs: runsCount,
        parallel,
        logs: tildePath(logs),
        startedAt: new Date().toISOString(),
      });
    }

    const ctx = {
      out,
      logs,
      va,
      timeoutMs: timeoutMin * 60_000,
      maxBudget,
      claudeModel,
      claudeEffort,
      codexModel,
      codexEffort,
      codexSandbox,
      geminiModel,
      answers: loadAnswers(),
      stopped: null,
    };

    console.log(`${pending.length} job(s) to run (at most ${parallel} at once)`);
    let idx = 0;
    const workers = Array.from({ length: Math.min(parallel, Math.max(1, pending.length)) }, async () => {
      while (idx < pending.length && !ctx.stopped) {
        const job = pending[idx++];
        await runOneJob(job, ctx);
      }
    });
    await Promise.all(workers);

    if (ctx.stopped) {
      console.error(`\nStopped: ${ctx.stopped}. Resume by re-running the same command.`);
      process.exitCode = 3;
      return;
    }
    console.log(`\nAll runs finished. Score & report with: node bench/verify-change/harness.mjs report ${values.out}`);
  } finally {
    releaseRunLock();
  }
}

function loadAndRescoreRuns(out) {
  const answers = loadAnswers();
  const runsDir = join(out, "runs");
  if (!existsSync(runsDir)) return [];
  const runs = [];
  for (const id of readdirSync(runsDir).sort()) {
    const rf = join(runsDir, id, "result.json");
    if (!existsSync(rf)) continue;
    const rec = JSON.parse(readFileSync(rf, "utf8"));
    const verdictPath = join(runsDir, id, "VERDICT.json");
    const reportPath = join(runsDir, id, "PR_VERIFICATION.md");
    const verdictRaw = existsSync(verdictPath) ? readFileSync(verdictPath, "utf8") : "";
    const reportMd = existsSync(reportPath) ? readFileSync(reportPath, "utf8") : "";
    const ans = answers.cases[rec.caseId];
    if (!ans) continue;
    const score = scoreVerdict({
      caseId: rec.caseId,
      answer: ans,
      verdictRaw,
      reportMd,
      trackedModified: rec.trackedModified ?? [],
      headSha: rec.headSha ?? null,
      actualHeadSha: rec.actualHeadSha ?? null,
    });
    runs.push({ ...rec, score });
  }
  return runs;
}

function reportCommand(dir, { write = true } = {}) {
  if (!dir) throw new UsageError("score/report needs a batch directory.");
  const out = resolve(dir);
  const answers = loadAnswers();
  const runs = loadAndRescoreRuns(out);
  const summary = summarizeRuns(runs, answers);
  const md = renderReport(summary, runs, answers);
  if (write) {
    writeJsonAtomic(join(out, "summary.json"), summary);
    writeFileSync(join(out, "report.md"), md);
  }
  process.stdout.write(md);
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      va: { type: "string" },
      agents: { type: "string", default: "claude" },
      arms: { type: "string", default: "without,cli-skill,mcp-skill" },
      cases: { type: "string" },
      runs: { type: "string", default: "2" },
      parallel: { type: "string", default: "1" },
      "timeout-min": { type: "string", default: "8" },
      "max-budget-usd": { type: "string", default: "3" },
      "claude-model": { type: "string", default: "sonnet" },
      "claude-effort": { type: "string" },
      "codex-model": { type: "string" },
      "codex-effort": { type: "string" },
      "codex-sandbox": { type: "string" },
      "gemini-model": { type: "string" },
    },
  });
  const [command, dir] = positionals;
  try {
    if (command === "check") {
      const res = verifyAllFixtures();
      for (const r of res) console.log(`ok ${r.id} (${r.pair}, ${r.language}, expected=${r.expected})`);
      console.log(`All ${res.length} Task A fixtures verified.`);
    } else if (command === "run") {
      await runCommand(values);
    } else if (command === "score" || command === "report") {
      reportCommand(dir ?? values.out, { write: true });
    } else {
      throw new UsageError("usage: node bench/verify-change/harness.mjs <check|run|score|report> ...");
    }
  } catch (err) {
    if (err instanceof UsageError || err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || err?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
