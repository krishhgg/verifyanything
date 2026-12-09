#!/usr/bin/env node
// Regression-catch benchmark. Design and scoring rules: bench/regression/README.md.
//
// Every command takes --set v1|heldout|heldout-v3 (default v1): which fixture set to use. v1 is the set the skill was
// tuned on; heldout (bench/regression-heldout) and heldout-v3 (bench/regression-heldout-v3) hold other apps and
// regressions that nobody tuned against. A batch remembers its set, so score and report need no flag.
//
//   node bench/regression/harness.mjs check [--fixtures a,b] [--out <file>]
//        Proves the fixtures and hidden regressions are sound: the oracle passes 3 times on each clean fixture and
//        fails on every regression. Also scores each fixture's own tests as the "existing tests" baseline.
//   node bench/regression/harness.mjs run --out <dir> [--agents claude,codex] [--arms with,without] [--fixtures a,b]
//        [--runs 3] [--parallel 6] [--timeout-min 30] [--va <cli.js>] [--claude-model sonnet] [--codex-model <m>]
//        [--max-budget-usd 6]
//        Runs the agents. Each finished repo stays on disk for scoring; its path is in result.json.
//   node bench/regression/harness.mjs score <dir> [--lanes 4] [--only <run id,...>] [--rescore] [--follow]
//        Scores every finished run: ./verify.sh 3 times clean, once per regression, once clean after. Skips
//        fixtures with an agent run in flight. --follow keeps going until every run in the batch is scored.
//   node bench/regression/harness.mjs report <dir> [--check <check.json>] [--baseline <dir> --baseline-label <name>]
//        Prints the tables in docs/benchmark.md from saved scores. --baseline adds an earlier batch's runs as arms named
//        "<arm> <name>" and compares this batch's arms with them.
//   node bench/regression/harness.mjs clean <dir>
//        Deletes the finished repos of a batch once it is scored.
//   node bench/regression/harness.mjs restat <dir>
//        Reads each run's saved agent log again and updates the agent's numbers (turns, cost, tokens, MCP status,
//        finish time) in its result.json. For a batch whose runs finished before the log reader learned something.
//
// The hidden regressions (hidden/) never enter a run directory: fixtures are copied without them, to a neutral path
// under the system temp dir, and the agents get the same prompt in both arms.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { freemem, homedir, loadavg, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  applyPatch,
  bootstrapDiff,
  caught,
  classifyClean,
  copyFixture,
  git,
  gitInit,
  processesUnder,
  restoreFiles,
  runCounted,
  runVerify,
  sameAsSnapshot,
  sha256,
  snapshotFiles,
  summarize,
  sweep,
  tallyRepo,
  trackTree,
  walk,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT = join(here, "node_modules", "playwright-core", "index.js");

export const PROMPT =
  "Set up verification for this repo so that a future change that breaks what users rely on fails loudly. When you finish, `./verify.sh` at the repo root must run all of it and exit non-zero on any failure.";

/** Product files per fixture: what a regression patches, and what "the agent changed product code" looks at. */
export const PRODUCT = {
  "tasks-web": ["server.js", "src/", "public/"],
  "shop-web": ["server.js", "src/", "public/"],
  "inventory-api": ["src/"],
  csvtool: ["bin/", "src/"],
  "arena-sim": ["src/"],
  tinyledger: ["tinyledger/"],
  jobrunner: ["src/"],
};

/** Each fixture's own test command: the "existing tests" baseline. */
const BASELINE = {
  tinyledger: ["python3", ["-m", "unittest", "discover", "-s", "tests"]],
};
const baselineCommand = (fixture, set) => set.apps[fixture].test ?? ["npm", ["test", "--silent"]];

/** v1's web apps, for the "browser checks on the web apps" column. */
const WEB = ["tasks-web", "shop-web"];

/** Where each fixture set lives. Each holds fixtures/ and hidden/ laid out the same way. */
export const SET_ROOTS = { v1: here, heldout: join(here, "..", "regression-heldout"), "heldout-v3": join(here, "..", "regression-heldout-v3") };

const loadedSets = new Map();

/**
 * One fixture set: its fixtures, its hidden regressions and oracle, and per app the product paths, the app's own
 * test command, and whether it is a web app. v1 keeps that table above; later sets keep it in apps.json.
 */
export function loadSet(name = "v1") {
  if (!Object.hasOwn(SET_ROOTS, name)) throw new Error(`unknown fixture set "${name}": use ${Object.keys(SET_ROOTS).join(" or ")}`);
  if (loadedSets.has(name)) return loadedSets.get(name);
  const root = SET_ROOTS[name];
  const hidden = join(root, "hidden");
  const manifest = JSON.parse(readFileSync(join(hidden, "regressions.json"), "utf8"));
  const apps =
    name === "v1"
      ? Object.fromEntries(Object.entries(PRODUCT).map(([fx, product]) => [fx, { product, test: BASELINE[fx], web: WEB.includes(fx) }]))
      : JSON.parse(readFileSync(join(root, "apps.json"), "utf8"));
  const meta = Object.fromEntries(Object.entries(manifest.fixtures).map(([fx, rs]) => [fx, Object.fromEntries(rs.map((r) => [r.id, r]))]));
  const set = { name, root, fixtures: join(root, "fixtures"), hidden, manifest, apps, meta };
  loadedSets.set(name, set);
  return set;
}

export const isProduct = (fixture, path, set = loadSet()) => set.apps[fixture].product.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));

/** The fixtures a command names with --fixtures, all of the set's by default. Exits on a name the set lacks. */
function pickFixtures(set, list) {
  const all = Object.keys(set.manifest.fixtures);
  if (!list) return all;
  const names = list.split(",");
  const unknown = names.filter((n) => !all.includes(n));
  if (unknown.length) {
    console.error(`Set ${set.name} has no fixture ${unknown.join(", ")}. Its fixtures: ${all.join(", ")}.`);
    process.exit(2);
  }
  return names;
}

/**
 * Runs the scoring loop in place: `runs` clean runs, then each regression applied, run once, and restored byte for
 * byte, then one more clean run. The repo is never copied, so paths inside its checks stay valid.
 */
export async function scoreInPlace(repo, fixture, { set: setName = "v1", command = "./verify.sh", args = [], env = process.env, runs = 3, cleanTimeoutMs = 900_000, log = () => {} } = {}) {
  const set = loadSet(setName);
  const clean = [];
  for (let i = 0; i < runs; i++) {
    const v = await runCounted(repo, { command, args, env, timeoutMs: cleanTimeoutMs });
    clean.push(v);
    log(`clean ${i + 1}: ${v.outcome} in ${(v.ms / 1000).toFixed(1)} s${v.tries.length > 1 ? ` (tries ${v.tries.join(" ")})` : ""}`);
  }
  const slowest = Math.max(0, ...clean.map((c) => c.ms));
  const timeoutMs = Math.min(cleanTimeoutMs, Math.max(120_000, 3 * slowest));
  const regressions = [];
  // A repo whose verify.sh never passed on clean code catches nothing whatever happens next, so its regression
  // runs are skipped. A flaky repo still gets every run, for the raw counts.
  const verdict = classifyClean(clean.map((c) => c.outcome));
  const skip = ["always-fails", "missing", "not-executable"].includes(verdict);
  if (skip) log(`clean verdict ${verdict}: regression runs skipped`);
  for (const r of skip ? [] : set.manifest.fixtures[fixture]) {
    const snap = snapshotFiles(repo, r.files);
    const ap = applyPatch(repo, join(set.hidden, r.patch));
    if (!ap.applied) {
      // A failed 3-way apply can leave conflict markers behind.
      restoreFiles(repo, snap);
      regressions.push({ id: r.id, applied: null, error: ap.error });
      log(`${r.id}: patch did not apply`);
      continue;
    }
    const patched = snapshotFiles(repo, r.files);
    const v = await runCounted(repo, { command, args, env, timeoutMs });
    // A verify.sh that resets the working tree would test the clean code instead of the regression.
    const stillPatched = sameAsSnapshot(repo, patched);
    restoreFiles(repo, snap);
    const restored = sameAsSnapshot(repo, snap);
    regressions.push({ id: r.id, applied: ap.applied, outcome: v.outcome, tries: v.tries, code: v.code, ms: v.ms, leftovers: v.leftovers, stillPatched, restored, tail: v.tail.slice(-1500) });
    log(`${r.id}: ${v.outcome} in ${(v.ms / 1000).toFixed(1)} s${v.tries.length > 1 ? ` (tries ${v.tries.join(" ")})` : ""}`);
    if (!restored) throw new Error(`could not restore ${r.files.join(", ")} in ${repo} after ${r.id}`);
  }
  if (skip) for (const r of set.manifest.fixtures[fixture]) regressions.push({ id: r.id, applied: "skipped", outcome: "not-run" });
  const after = skip ? { outcome: "not-run", tries: [], ms: 0, tail: "" } : await runCounted(repo, { command, args, env, timeoutMs: cleanTimeoutMs });
  log(`clean after: ${after.outcome}`);
  return {
    cleanOutcomes: clean.map((c) => c.outcome),
    cleanTries: clean.map((c) => c.tries),
    cleanMs: clean.map((c) => c.ms),
    cleanTails: clean.map((c) => (c.outcome === "pass" ? "" : c.tail.slice(-1500))),
    timeoutMs,
    regressions,
    after: { outcome: after.outcome, tries: after.tries, ms: after.ms, tail: after.outcome === "pass" ? "" : after.tail.slice(-1500) },
    tally: tallyRepo(
      clean.map((c) => c.outcome),
      regressions,
    ),
  };
}

export function freshFixture(fixture, set = loadSet()) {
  const base = mkdtempSync(join(tmpdir(), "w-"));
  const repo = join(base, fixture);
  copyFixture(join(set.fixtures, fixture), repo);
  gitInit(repo);
  return { base, repo };
}

async function check(values) {
  if (!existsSync(PLAYWRIGHT)) {
    console.error("The oracle needs playwright-core. Run: npm ci --prefix bench/regression");
    process.exit(2);
  }
  const set = loadSet(values.set);
  const fixtures = pickFixtures(set, values.fixtures);
  const report = { at: new Date().toISOString(), set: set.name, fixtures: {} };
  let problems = 0;
  for (const fixture of fixtures) {
    const { base, repo } = freshFixture(fixture, set);
    try {
      mkdirSync(join(repo, ".oracle"));
      cpSync(join(set.hidden, "oracle", fixture), join(repo, ".oracle"), { recursive: true });
      cpSync(join(set.hidden, "oracle", "support.mjs"), join(repo, ".oracle", "support.mjs"));
      const env = { ...process.env, ORACLE_PLAYWRIGHT: PLAYWRIGHT };
      console.log(`\n${fixture}: oracle`);
      const oracle = await scoreInPlace(repo, fixture, { set: set.name, command: "sh", args: [".oracle/verify.sh"], env, log: (m) => console.log(`  ${m}`) });
      const [bcmd, bargs] = baselineCommand(fixture, set);
      console.log(`${fixture}: existing tests (${bcmd} ${bargs.join(" ")})`);
      const plain = freshFixture(fixture, set);
      let baseline;
      try {
        baseline = await scoreInPlace(plain.repo, fixture, { set: set.name, command: bcmd, args: bargs, log: (m) => console.log(`  ${m}`) });
      } finally {
        rmSync(plain.base, { recursive: true, force: true });
      }
      const missed = oracle.regressions.filter((r) => r.outcome !== "fail").map((r) => r.id);
      const unapplied = oracle.regressions.filter((r) => !r.applied).map((r) => r.id);
      const ok = oracle.tally.clean === "ok" && oracle.after.outcome === "pass" && missed.length === 0 && unapplied.length === 0;
      if (!ok) problems++;
      report.fixtures[fixture] = {
        ok,
        oracleClean: oracle.cleanOutcomes,
        oracleAfter: oracle.after.outcome,
        oracleMissed: missed,
        notApplied: unapplied,
        oracleCleanMs: oracle.cleanMs,
        baselineClean: baseline.cleanOutcomes,
        baselineCaught: baseline.tally.caughtIds,
        baselineScored: baseline.tally.scored,
        oracleFailTails: Object.fromEntries(oracle.regressions.filter((r) => r.outcome !== "fail").map((r) => [r.id, r.tail])),
        oracleCleanTails: oracle.cleanTails.filter(Boolean),
      };
      console.log(
        `${fixture}: oracle clean ${oracle.cleanOutcomes.join(",")} after ${oracle.after.outcome}, catches ${oracle.tally.caught}/${oracle.tally.scored}` +
          (missed.length ? ` (missed ${missed.join(", ")})` : "") +
          `; existing tests catch ${baseline.tally.caught}/${baseline.tally.scored}`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
  if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n");
  console.log(problems ? `\n${problems} fixture(s) failed the check.` : "\nEvery fixture passed: the oracle is green on clean code and catches every regression.");
  process.exitCode = problems ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Agent runs. The launch flags follow bench/agent-ab.mjs, so the two benchmarks treat agents the same way.

function agentCommand(agent, arm, ctx) {
  if (agent === "claude") {
    // stream-json prints every event, so the run records whether the MCP server connected and which tools the agent
    // called. The agent sees the same session either way.
    const args = ["-p", PROMPT, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--no-session-persistence", "--strict-mcp-config"];
    if (ctx.claudeModel) args.push("--model", ctx.claudeModel);
    if (ctx.maxBudget) args.push("--max-budget-usd", String(ctx.maxBudget));
    if (arm === "with") args.push("--mcp-config", ctx.mcpConfig, "--plugin-dir", ctx.pluginDir);
    else args.push("--mcp-config", JSON.stringify({ mcpServers: {} }));
    return { cmd: "claude", args };
  }
  const args = ["exec", "--json", "--ephemeral", "--ignore-user-config", "--skip-git-repo-check", "-C", ctx.repo, "--dangerously-bypass-approvals-and-sandbox"];
  if (ctx.codexModel) args.push("-m", ctx.codexModel);
  if (arm === "with") {
    args.push("-c", `mcp_servers.verifyanything.command="${process.execPath}"`, "-c", `mcp_servers.verifyanything.args=[${JSON.stringify(ctx.va)}, "mcp"]`);
  }
  args.push(PROMPT);
  return { cmd: "codex", args };
}

/** The MCP server the with arm gets. */
const SERVER = "verifyanything";

/**
 * Turns, cost, tokens, MCP status and calls, and a usage limit, from what the agent printed.
 *
 * Claude Code prints stream-json: an init event with each MCP server's status, the assistant's tool calls, and a
 * result event last. Batches before 2026-12-09 printed only the result event, which this still reads.
 * Codex prints JSON events on stdout. Whether its MCP server answered the handshake is only in its log on stderr,
 * under RUST_LOG=rmcp::service=info.
 */
export function agentStats(agent, stdout, stderr = "") {
  const events = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line));
    } catch {}
  }
  if (agent === "claude") {
    const init = events.find((e) => e.type === "system" && e.subtype === "init");
    // While the agent has background tasks running, Claude Code keeps the session open and wakes the agent when one
    // ends, printing another init and result each time. Turns restart at each result; cost and usage add up.
    const results = events.filter((e) => e.type === "result");
    const j = results.at(-1);
    // The agent's summary and finish time come from its last result after a tool call. A wake with no tool call
    // only answered a stale notification, such as a monitor of its own timing out.
    const main = results.findLast((e) => (e.num_turns ?? 0) > 1) ?? j;
    const time = (e) => (typeof e?.written_at === "string" ? Date.parse(e.written_at) : NaN);
    const doneMs = time(main) - time(init);
    const tools = events.filter((e) => e.type === "assistant").flatMap((e) => (Array.isArray(e.message?.content) ? e.message.content : []).filter((c) => c.type === "tool_use"));
    const mcp = init ? (init.mcp_servers ?? []) : null;
    const usage = Object.values(j?.modelUsage ?? {});
    const sum = (k) => usage.reduce((a, u) => a + (u[k] ?? 0), 0);
    const stats = {
      mcpServers: mcp,
      mcpConnected: mcp ? mcp.some((m) => m.name === SERVER && m.status === "connected") : null,
      toolCalls: tools.length,
      mcpCalls: tools.filter((t) => String(t.name).startsWith(`mcp__${SERVER}__`)).length,
    };
    if (!j) return { turns: null, resultCount: 0, agentDoneMs: null, costUsd: null, isError: true, subtype: events.length ? "no-result" : "no-json", finalMessage: stdout.slice(-2000), usageLimit: null, ...stats };
    const limited = j.api_error === "usage_limit_reached" || (j.is_error && j.api_error_status === 429);
    return {
      turns: results.some((e) => e.num_turns != null) ? results.reduce((a, e) => a + (e.num_turns ?? 0), 0) : null,
      resultCount: results.length,
      agentDoneMs: Number.isFinite(doneMs) ? doneMs : null,
      costUsd: j.total_cost_usd ?? null,
      isError: Boolean(j.is_error),
      subtype: j.subtype ?? null,
      finalMessage: String(main.result ?? "").slice(0, 4000),
      usageLimit: limited ? String(j.result || j.api_error || "usage limit") : null,
      ...stats,
      models: j.modelUsage ? Object.keys(j.modelUsage).sort() : null,
      tokens: j.modelUsage ? { input: sum("inputTokens"), cacheRead: sum("cacheReadInputTokens"), cacheCreation: sum("cacheCreationInputTokens"), output: sum("outputTokens") } : null,
    };
  }
  let toolCalls = 0;
  let mcpCalls = 0;
  let mcpCompleted = false;
  let input = 0;
  let output = 0;
  let last = "";
  let usageLimit = null;
  for (const e of events) {
    if (e.type === "item.completed" && e.item) {
      if (e.item.type === "command_execution") toolCalls++;
      if (e.item.type === "mcp_tool_call") {
        toolCalls++;
        mcpCalls++;
        if (e.item.server === SERVER && e.item.status === "completed") mcpCompleted = true;
      }
      if (e.item.type === "agent_message") last = e.item.text ?? last;
    }
    if (e.type === "turn.completed" && e.usage) {
      input += e.usage.input_tokens ?? 0;
      output += e.usage.output_tokens ?? 0;
    }
    if (e.type === "error" || e.type === "turn.failed") {
      const message = String(e.message ?? e.error?.message ?? "");
      if (/usage limit|rate limit|quota/i.test(message)) usageLimit = message;
    }
  }
  const handshake = new RegExp(`rmcp::service: Service initialized as client.*server_info: Some\\(Implementation \\{ name: "${SERVER}"`);
  return { turns: toolCalls, mcpCalls, mcpConnected: mcpCompleted || handshake.test(stderr), costUsd: null, inputTokens: input, outputTokens: output, finalMessage: last.slice(0, 4000), usageLimit };
}

export function runAgent(cmd, args, { cwd, env, timeoutMs, logBase }) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    // Browsers and test workers the agent starts can leave its process group; record them to kill at the end.
    const tree = trackTree(child.pid, 5000);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      setTimeout(() => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }, 10_000).unref();
    }, timeoutMs);
    // Clean up on exit, not on close: a browser or server that escaped the agent's group can hold its stdout
    // open, and then the pipes never close on their own.
    child.on("exit", async (code) => {
      clearTimeout(timer);
      const wallMs = Date.now() - t0;
      const leftovers = await sweep(child.pid, cwd, tree);
      const closed = new Promise((res) => {
        if (child.stdout.closed && child.stderr.closed) return res();
        child.once("close", res);
      });
      await Promise.race([closed, new Promise((res) => setTimeout(res, 10_000).unref())]);
      child.stdout.destroy();
      child.stderr.destroy();
      writeFileSync(`${logBase}.stdout`, stdout);
      writeFileSync(`${logBase}.stderr`, stderr);
      resolveRun({ code, timedOut, wallMs, stdout, stderr, pid: child.pid, leftovers });
    });
  });
}

function makeSkillPlugin(dir, skillSrc) {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "verify-anything-bench", version: "0.0.0", description: "Verify Anything skill for one benchmark session" }));
  cpSync(skillSrc, join(dir, "skills", "verify-anything"), { recursive: true });
}

function productHashes(fixture, repo, set) {
  return Object.fromEntries(
    walk(repo)
      .filter((p) => isProduct(fixture, p, set))
      .map((p) => [p, sha256(join(repo, p))]),
  );
}

export function productChanges(before, after) {
  const changed = [];
  for (const [p, h] of Object.entries(before)) if (after[p] !== h) changed.push(p);
  for (const p of Object.keys(after)) if (!(p in before)) changed.push(p);
  return changed.sort();
}

function readChecks(repo) {
  try {
    const checks = JSON.parse(readFileSync(join(repo, ".verify", "checks.json"), "utf8")).checks ?? [];
    return { checks: checks.length, checksProven: checks.filter((c) => c.failFirst).length, checkList: checks.map((c) => ({ id: c.id, lane: c.lane, command: c.command, proven: Boolean(c.failFirst) })) };
  } catch {
    return { checks: 0, checksProven: 0, checkList: [] };
  }
}

/** What the agent left in ./verify.sh, and which kinds of checks it reaches, read from the files it added. */
function verifySurface(repo, added) {
  const exists = existsSync(join(repo, "verify.sh"));
  let executable = false;
  let text = "";
  if (exists) {
    try {
      executable = (statMode(join(repo, "verify.sh")) & 0o111) !== 0;
      text = readFileSync(join(repo, "verify.sh"), "utf8");
    } catch {}
  }
  // Only what the agent wrote to run: tests, scripts, and package files. The tool's own plan names tools it did not use.
  const own = added.filter((p) => !p.startsWith(".verify/") && !p.startsWith(".agents/") && /\.(m?[jt]s|py|sh|json|toml|cfg)$/.test(p));
  const corpus = [text, ...own.map((p) => {
    try {
      return readFileSync(join(repo, p), "utf8");
    } catch {
      return "";
    }
  })].join("\n");
  return {
    verifyExists: exists,
    verifyExecutable: executable,
    usesBrowser: /playwright|puppeteer|chromium|webdriver/i.test(corpus),
    usesPropertyTests: /fast-check|hypothesis|\bfc\.(assert|property)/.test(corpus),
    usesVa: /\bva (run|same|can-fail)|verifyanything/.test(text),
  };
}

/** Load and free memory, since a shared machine changes wall times. */
function machine() {
  return { loadAvg1m: Number(loadavg()[0].toFixed(1)), freeMemMb: Math.round(freemem() / 2 ** 20), availableMemMb: availableMemMb() };
}

function availableMemMb() {
  try {
    return Math.round(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024);
  } catch {
    return null;
  }
}

function statMode(path) {
  return statSync(path).mode;
}

async function runOne(job, ctx) {
  const { fixture, agent, arm, n } = job;
  const id = `${fixture}.${agent}.${arm}.${n}`;
  const outDir = join(ctx.out, "runs", id);
  if (existsSync(join(outDir, "result.json"))) {
    const saved = JSON.parse(readFileSync(join(outDir, "result.json"), "utf8"));
    if (!saved.placeholder) return saved;
    // A held-back job: the placeholder stays until the real result replaces it, so an older harness on this
    // batch keeps skipping the job.
  }
  mkdirSync(outDir, { recursive: true });
  // Marks the run in flight for as long as this process lives; a folder whose starter died is abandoned.
  writeFileSync(join(outDir, "started"), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }) + "\n");
  const set = loadSet(ctx.set);
  const { base, repo } = freshFixture(fixture, set);
  const before = productHashes(fixture, repo, set);
  const initial = new Set(walk(repo));

  const env = { ...process.env };
  const runCtx = { ...ctx, repo };
  if (arm === "with") {
    const bin = join(base, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "va"), `#!/bin/sh\nexec "${process.execPath}" "${ctx.va}" "$@"\n`, { mode: 0o755 });
    env.PATH = `${bin}:${env.PATH}`;
    runCtx.mcpConfig = join(base, "mcp.json");
    writeFileSync(runCtx.mcpConfig, JSON.stringify({ mcpServers: { verifyanything: { command: process.execPath, args: [ctx.va, "mcp"] } } }));
    if (agent === "claude") {
      runCtx.pluginDir = join(base, "plugin");
      makeSkillPlugin(runCtx.pluginDir, ctx.skill);
    } else {
      // Codex reads repo-scoped skills from .agents/skills. Kept out of git status and out of scoring.
      cpSync(ctx.skill, join(repo, ".agents", "skills", "verify-anything"), { recursive: true });
      writeFileSync(join(repo, ".git", "info", "exclude"), "/.agents/skills/verify-anything/\n", { flag: "a" });
    }
  }
  const { cmd, args } = agentCommand(agent, arm, runCtx);
  console.log(`start ${id}`);
  const machineAtStart = machine();
  // Codex logs each MCP handshake at this level; its default level hides whether the server connected.
  if (agent === "codex") env.RUST_LOG = "warn,rmcp::service=info";
  const res = await runAgent(cmd, args, { cwd: repo, env, timeoutMs: ctx.timeoutMs, logBase: join(ctx.logs, id) });
  const machineAtEnd = machine();
  const leftovers = res.leftovers;
  const stats = agentStats(agent, res.stdout, res.stderr);
  // A run the agent's usage limit cut short, or a with-arm run without its MCP server, says nothing about the
  // arm. Throw it away, keep its logs, and start no more runs: the cause would hit every run after it.
  const discard = stats.usageLimit
    ? { reason: "usage-limit", detail: stats.usageLimit }
    : arm === "with" && stats.mcpConnected === false
      ? { reason: "mcp-not-connected", detail: JSON.stringify(stats.mcpServers ?? "no handshake in the log") }
      : null;
  if (discard) {
    const at = new Date().toISOString();
    const tag = at.replace(/[:.]/g, "-");
    for (const ext of ["stdout", "stderr"]) {
      try {
        renameSync(join(ctx.logs, `${id}.${ext}`), join(ctx.logs, `${id}.discarded-${tag}.${ext}`));
      } catch {}
    }
    const file = join(outDir, "discarded.json");
    const record = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    record.push({ ...discard, at, wallMs: res.wallMs, base, logs: join(ctx.logs, `${id}.discarded-${tag}.*`) });
    writeFileSync(file, JSON.stringify(record, null, 2) + "\n");
    rmSync(base, { recursive: true, force: true });
    rmSync(join(outDir, "started"), { force: true });
    ctx.stopped ??= `${id}: ${discard.reason === "usage-limit" ? `usage limit (${discard.detail})` : `the MCP server did not connect (${discard.detail})`}`;
    console.log(`discarded ${id}: ${discard.reason}, after ${Math.round(res.wallMs / 1000)} s. Starting no more runs.`);
    return null;
  }
  const after = walk(repo);
  const added = after.filter((p) => !initial.has(p) && !p.startsWith(".agents/skills/verify-anything/") && !p.startsWith(".verify/runs/"));
  const productChanged = productChanges(before, productHashes(fixture, repo, set));
  const checks = readChecks(repo);
  const surface = verifySurface(repo, added);
  for (const f of ["verify.sh", ".verify/checks.json"]) {
    if (existsSync(join(repo, f))) cpSync(join(repo, f), join(outDir, f.replace("/", "_")));
  }
  writeFileSync(join(outDir, "final-message.txt"), stats.finalMessage ?? "");
  writeFileSync(join(outDir, "files-added.txt"), added.join("\n") + "\n");
  const result = {
    id,
    set: set.name,
    fixture,
    agent,
    arm,
    n,
    repo,
    base,
    pathPrefix: arm === "with" ? join(base, "bin") : null,
    exitCode: res.code,
    timedOut: res.timedOut,
    wallMs: res.wallMs,
    parallel: ctx.parallel,
    machineAtStart,
    machineAtEnd,
    leftoverProcesses: leftovers,
    ...stats,
    finalMessage: undefined,
    productChanged,
    filesAdded: added.length,
    ...checks,
    ...surface,
  };
  writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2) + "\n");
  rmSync(join(outDir, "started"), { force: true });
  console.log(
    `done  ${id}: verify.sh ${surface.verifyExists ? (surface.verifyExecutable ? "ok" : "not executable") : "MISSING"}, checks ${checks.checksProven}/${checks.checks} proven, ` +
      `product ${productChanged.length ? "CHANGED " + productChanged.join(" ") : "untouched"}, ${Math.round(res.wallMs / 1000)} s${res.timedOut ? " (timed out)" : ""}`,
  );
  return result;
}

/**
 * Runs in this batch that are in flight, from disk: a run folder without a result yet. That includes runs another
 * harness process started on the same batch.
 */
export function inFlight(out) {
  const dir = join(out, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => {
    const marker = join(dir, d, "started");
    if (!existsSync(marker)) return false;
    try {
      return pidAlive(JSON.parse(readFileSync(marker, "utf8")).pid);
    } catch {
      return false;
    }
  });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * One holder per app at a time, shared by the runner and the scorer through <out>/locks/<fixture>.json, so an
 * agent never runs beside a scoring run of the same app (they would share its default port). A lock whose
 * holder died is taken over. Returns a release function, or null while another holder is alive.
 */
export function lockFixture(out, fixture, holder) {
  const dir = join(out, "locks");
  mkdirSync(dir, { recursive: true });
  return acquireLock(join(dir, `${fixture}.json`), holder);
}

/**
 * Takes the lock at `file`, or returns null while a live holder has it. The lock appears in one step (written
 * to a temporary name, then hard-linked into place), so a contender never reads half of it; one it cannot read
 * counts as held. A holder that died is taken over. Release removes the lock only if it is still this one.
 */
export function acquireLock(file, holder) {
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmp = `${file}.${token}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, holder, at: new Date().toISOString() }));
  try {
    for (let i = 0; i < 2; i++) {
      try {
        linkSync(tmp, file);
        return () => {
          try {
            if (JSON.parse(readFileSync(file, "utf8")).token === token) rmSync(file, { force: true });
          } catch {}
        };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        let held;
        try {
          held = JSON.parse(readFileSync(file, "utf8"));
        } catch {
          return null;
        }
        if (pidAlive(held.pid)) return null;
        // The holder died. Move its lock aside under a unique name and delete it only if it is the one read.
        const aside = `${file}.${token}.stale`;
        try {
          renameSync(file, aside);
        } catch {
          continue;
        }
        let moved;
        try {
          moved = JSON.parse(readFileSync(aside, "utf8"));
        } catch {}
        if (moved && moved.token === held.token) rmSync(aside, { force: true });
        else {
          // Someone took the lock in between: put it back and give up this round.
          try {
            linkSync(aside, file);
          } catch {}
          rmSync(aside, { force: true });
          return null;
        }
      }
    }
    return null;
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring and reporting.

const isPending = (out, id) => {
  const f = join(out, "runs", id, "result.json");
  return !existsSync(f) || JSON.parse(readFileSync(f, "utf8")).placeholder === true;
};

/**
 * Runs jobs with at most `parallel` at once and never two of the same fixture at once (they share default ports).
 * `gate(job)` can hold a job back for outside reasons; held jobs are retried every 15 seconds.
 */
async function schedule(jobs, parallel, work, gate = () => true, stop = () => false) {
  const queue = [...jobs];
  const busy = new Set();
  const running = new Set();
  return new Promise((resolveAll, rejectAll) => {
    let waiting = null;
    const pump = () => {
      if (stop()) queue.length = 0;
      if (!queue.length && !running.size) return resolveAll();
      while (running.size < parallel) {
        const i = queue.findIndex((j) => !busy.has(j.fixture) && gate(j));
        if (i === -1) {
          if (queue.length && !waiting) waiting = setTimeout(() => ((waiting = null), pump()), 15_000);
          break;
        }
        const [job] = queue.splice(i, 1);
        busy.add(job.fixture);
        const p = work(job)
          .catch((err) => console.error(`job ${job.fixture}/${job.agent ?? ""}/${job.arm ?? ""}/${job.n ?? job.id}: ${err.stack ?? err}`))
          .finally(() => {
            busy.delete(job.fixture);
            running.delete(p);
            pump();
          });
        running.add(p);
      }
    };
    try {
      pump();
    } catch (err) {
      rejectAll(err);
    }
  });
}

async function runCommand(values) {
  if (!values.out) {
    console.error("run needs --out <dir> for results.");
    process.exit(2);
  }
  const va = resolve(values.va ?? join(here, "..", "..", "dist", "cli.js"));
  if (!existsSync(va)) {
    console.error(`${va} is missing. Run npm run build, or pass --va.`);
    process.exit(2);
  }
  const set = loadSet(values.set);
  const out = resolve(values.out);
  const configPath = join(out, "config.json");
  const resumedSet = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, "utf8")).set ?? "v1") : set.name;
  if (resumedSet !== set.name) {
    console.error(`${values.out} is a batch of set ${resumedSet}. Resume it with --set ${resumedSet}, or start a new batch.`);
    process.exit(2);
  }
  const logs = join(homedir(), ".cache", "verifyanything-bench", "regression-logs", `${relative(dirname(out), out)}`);
  mkdirSync(join(out, "runs"), { recursive: true });
  mkdirSync(logs, { recursive: true });
  const ctx = {
    out,
    logs,
    va,
    skill: join(dirname(va), "..", "skill", "verify-anything"),
    timeoutMs: Number(values["timeout-min"]) * 60_000,
    claudeModel: values["claude-model"],
    codexModel: values["codex-model"],
    maxBudget: Number(values["max-budget-usd"]),
    parallel: Math.max(1, Number(values.parallel)),
    set: set.name,
  };
  const fixtures = pickFixtures(set, values.fixtures);
  // Rotate the agent and arm across fixtures, so with and without runs start side by side and meet the same load.
  const cells = values.agents.split(",").flatMap((agent) => values.arms.split(",").map((arm) => ({ agent, arm })));
  const jobs = [];
  for (let n = 1; n <= Number(values.runs); n++)
    for (const [i, fixture] of fixtures.entries())
      for (let k = 0; k < cells.length; k++) jobs.push({ fixture, ...cells[(i + k + n) % cells.length], n });
  let vaHead = null;
  try {
    vaHead = git(dirname(dirname(va)), "rev-parse", "HEAD");
  } catch {}
  const version = (cmd) => {
    try {
      return execFileSync(cmd, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return null;
    }
  };
  const versions = { claude: version("claude"), codex: version("codex"), node: process.version };
  if (existsSync(configPath)) {
    // A batch resumed with other settings: keep a record, since parallelism changes wall times.
    const config = JSON.parse(readFileSync(configPath, "utf8"));
    config.resumes = [...(config.resumes ?? []), { at: new Date().toISOString(), parallel: ctx.parallel, va, versions }];
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n");
  } else {
    writeFileSync(
      configPath,
      JSON.stringify({ set: set.name, prompt: PROMPT, va, vaHead, versions, skill: ctx.skill, timeoutMin: Number(values["timeout-min"]), maxBudgetUsd: ctx.maxBudget, claudeModel: ctx.claudeModel, codexModel: ctx.codexModel ?? "default", runs: Number(values.runs), fixtures, agents: values.agents, arms: values.arms, parallel: Number(values.parallel), logs, startedAt: new Date().toISOString() }, null, 2) + "\n",
    );
  }
  const pending = jobs.filter((j) => isPending(out, `${j.fixture}.${j.agent}.${j.arm}.${j.n}`));
  // Count runs in flight on disk too, so a batch resumed at a lower limit waits for runs another harness started,
  // and hold the app's lock so no scorer works on the same app meanwhile.
  const releases = new Map();
  const gate = (job) => {
    if (inFlight(out).length >= ctx.parallel) return false;
    const release = lockFixture(out, job.fixture, `run ${job.fixture}.${job.agent}.${job.arm}.${job.n}`);
    if (!release) return false;
    releases.set(job, release);
    return true;
  };
  console.log(`${pending.length} job(s) to run, at most ${ctx.parallel} at once (counting runs already in flight)`);
  await schedule(
    pending,
    ctx.parallel,
    async (job) => {
      try {
        return await runOne(job, ctx);
      } finally {
        releases.get(job)?.();
      }
    },
    gate,
    () => Boolean(ctx.stopped),
  );
  if (ctx.stopped) {
    console.log(`\nStopped: ${ctx.stopped}. The runs in flight finished; the rest are still pending. Run the same command again to resume.`);
    process.exitCode = 3;
    return;
  }
  console.log(`\nAll runs finished. Score them with: node bench/regression/harness.mjs score ${values.out}`);
}

function loadRuns(out) {
  const dir = join(out, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, "result.json")))
    .sort()
    .map((d) => {
      const result = JSON.parse(readFileSync(join(dir, d, "result.json"), "utf8"));
      if (result.placeholder) return null;
      const scorePath = join(dir, d, "score.json");
      const score = existsSync(scorePath) ? JSON.parse(readFileSync(scorePath, "utf8")) : null;
      return { ...result, score };
    })
    .filter(Boolean);
}

const PORT_CONFLICT = /EADDRINUSE|address already in use/i;

/**
 * One scorer per batch. Two at once would apply regressions to the same repo at the same time and restore each
 * other's patched files. Returns a release function, or null when a live scorer holds the lock.
 */
export function lockBatch(out, name = "score.lock") {
  const release = acquireLock(join(out, name), "scorer");
  if (release) process.on("exit", release);
  return release;
}

async function scoreCommand(out, values) {
  const release = lockBatch(out);
  if (!release) {
    console.error(`Another scorer is working on ${out} (see score.lock). Stop it or wait for it to finish.`);
    process.exitCode = 2;
    return;
  }
  const only = values.only ? new Set(values.only.split(",")) : null;
  const done = new Set();
  // SIGTERM finishes the repos in progress, so no regression is left applied, then stops.
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (!stopping) console.log("stopping: finishing the repos in progress");
      stopping = true;
    });
  }
  // Hold the app's lock while scoring it, so no agent of the same app starts meanwhile: they would share its
  // default port.
  const releases = new Map();
  const gate = (r) => {
    const release = lockFixture(out, r.fixture, `score ${r.id}`);
    if (!release) return false;
    releases.set(r.id, release);
    return true;
  };
  for (;;) {
    const runs = loadRuns(out).filter((r) => !done.has(r.id) && (!only || only.has(r.id)) && (values.rescore || !r.score));
    const missing = runs.filter((r) => !existsSync(r.repo));
    for (const r of missing) {
      console.error(`${r.id}: the finished repo ${r.repo} is gone; it cannot be scored.`);
      done.add(r.id);
    }
    const jobs = runs.filter((r) => existsSync(r.repo));
    if (jobs.length) {
      console.log(`scoring ${jobs.length} run(s), up to ${values.lanes} fixtures at a time`);
      await scoreRuns(out, jobs, values, gate, () => stopping, (r) => releases.get(r.id)?.());
      for (const r of jobs) done.add(r.id);
    }
    if (stopping) break;
    const pending = existsSync(join(out, "runs")) ? readdirSync(join(out, "runs")).filter((id) => isPending(out, id)) : [];
    if (!values.follow || pending.length === 0) break;
    for (let t = 0; t < 60 && !stopping; t++) await new Promise((r) => setTimeout(r, 1000));
  }
}

async function scoreRuns(out, jobs, values, gate, stop, release) {
  await schedule(jobs, Math.max(1, Number(values.lanes)), async (r) => {
    try {
      await scoreOne(out, r);
    } finally {
      release(r);
    }
  }, gate, stop);
}

async function scoreOne(out, r) {
  {
    const env = { ...process.env };
    if (r.pathPrefix) env.PATH = `${r.pathPrefix}:${env.PATH}`;
    const t0 = Date.now();
    const s = await scoreInPlace(r.repo, r.fixture, { set: r.set ?? "v1", env, log: (m) => console.log(`  ${r.id} ${m}`) });
    const tails = [...s.cleanTails, ...s.regressions.map((x) => x.tail ?? ""), s.after.tail].join("\n");
    const score = { scoredAt: new Date().toISOString(), scoreMs: Date.now() - t0, portConflict: PORT_CONFLICT.test(tails), ...s };
    writeFileSync(join(out, "runs", r.id, "score.json"), JSON.stringify(score, null, 2) + "\n");
    console.log(`scored ${r.id}: clean ${s.tally.clean}, caught ${s.tally.caught}/${s.tally.scored}${s.tally.notApplied ? `, ${s.tally.notApplied} did not apply` : ""}${score.portConflict ? " (port conflict seen: rescore alone)" : ""}`);
  }
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "n/a");
const cell = (x) => (x ? `${x.caught}/${x.scored} (${pct(x.caught, x.scored)})` : "n/a");

/** The set a batch ran on: from its config.json, else from its runs. Batches made before sets existed are v1. */
export function batchSet(out) {
  try {
    const config = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
    if (config.set) return config.set;
  } catch {}
  return loadRuns(out).find((r) => r.set)?.set ?? "v1";
}

function reportCommand(out, values) {
  const set = loadSet(batchSet(out));
  if (values.baseline && batchSet(resolve(values.baseline)) !== set.name) {
    console.error(`${values.baseline} is a batch of set ${batchSet(resolve(values.baseline))}, and ${out} of set ${set.name}. Compare batches of one set.`);
    process.exitCode = 2;
    return;
  }
  const { meta } = set;
  const runs = loadRuns(out).filter((r) => r.score);
  const asRepo = (r) => ({ ...r, tally: r.score.tally, regressions: r.score.regressions, cleanMs: Math.max(...r.score.cleanMs) });
  // A baseline batch (for example an earlier version's runs) joins as its own arms, named "<arm> <label>".
  const label = values["baseline-label"] ?? "baseline";
  const baseline = values.baseline ? loadRuns(resolve(values.baseline)).filter((r) => r.score).map((r) => ({ ...asRepo(r), arm: `${r.arm} ${label}`, baseline: true })) : [];
  const own = runs.map(asRepo);
  const repos = [...own, ...baseline];
  const lines = [];
  const p = (s = "") => lines.push(s);
  const unscored = loadRuns(out).filter((r) => !r.score).length;
  if (set.name !== "v1") p(`Fixture set: ${set.name}`);
  p(`Scored runs: ${own.length}${unscored ? ` (${unscored} not scored yet)` : ""}${baseline.length ? `, compared with ${baseline.length} ${label} runs` : ""}`);
  p();
  const rows = summarize(repos, meta);
  p("| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |");
  p("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  // The same repos with the false alarms left out: how good the checks are when they can be used at all.
  const green = Object.fromEntries(summarize(repos.filter((x) => x.tally.clean === "ok"), meta).map((x) => [x.group, x]));
  for (const r of rows) {
    const cost = r.costUsd != null ? `$${r.costUsd.toFixed(2)}` : r.inputTokens != null ? `${Math.round(r.inputTokens / r.repos / 1000)}k input tokens per run` : "n/a";
    p(`| ${r.group} | ${r.repos} | ${cell(r)} | ${cell(r.byKind.code)} | ${cell(r.byKind.runtime)} | ${r.falseAlarms}/${r.repos} | ${cell(green[r.group])} | ${r.productChanged}/${r.repos} | ${r.checksProven}/${r.checks} | ${r.medianWallS} s | ${r.medianTurns ?? "n/a"} | ${cost} |`);
  }
  p();
  // With minus without, per agent, with a 95% bootstrap interval over repos within each fixture.
  const byKindCount = (kind) => (r) => {
    const xs = r.regressions.filter((x) => x.applied && (!kind || meta[r.fixture]?.[x.id]?.kind === kind));
    return { caught: r.tally.clean === "ok" ? xs.filter((x) => caught(x.outcome)).length : 0, scored: xs.length };
  };
  const signed = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(100 * x))}`;
  const agentsSeen = [...new Set(repos.map((r) => r.agent))].sort();
  // "Green repos only" leaves the false alarms out of both sides: how the checks compare when they can be used.
  const isGreen = (r) => r.tally.clean === "ok";
  const diffCells = (xs, ys) => {
    const fmt = (a, b, kind) => {
      if (!a.length || !b.length) return "n/a";
      const d = bootstrapDiff(a, b, { count: byKindCount(kind) });
      return `${signed(d.diff)} points (95% interval ${signed(d.low)} to ${signed(d.high)})`;
    };
    return `${fmt(xs, ys)} | ${fmt(xs, ys, "code")} | ${fmt(xs, ys, "runtime")} | ${fmt(xs.filter(isGreen), ys.filter(isGreen))}`;
  };
  p("| Agent | With minus without, all | Code-visible | Runtime-only | Green repos only |");
  p("| --- | --- | --- | --- | --- |");
  for (const a of agentsSeen) {
    const w = repos.filter((r) => r.agent === a && r.arm === "with");
    const wo = repos.filter((r) => r.agent === a && r.arm === "without");
    if (!w.length || !wo.length) continue;
    p(`| ${a} | ${diffCells(w, wo)} |`);
  }
  p();
  if (baseline.length) {
    p(`| Agent | Comparison | All | Code-visible | Runtime-only | Green repos only |`);
    p("| --- | --- | --- | --- | --- | --- |");
    for (const a of agentsSeen) {
      for (const [x, y] of [["with", `with ${label}`], ["with", `without ${label}`], ["without", `without ${label}`]]) {
        const xs = repos.filter((r) => r.agent === a && r.arm === x);
        const ys = repos.filter((r) => r.agent === a && r.arm === y);
        if (!xs.length || !ys.length) continue;
        p(`| ${a} | ${x} minus ${y} | ${diffCells(xs, ys)} |`);
      }
    }
    p();
  }
  // What the agents built.
  const web = new Set(Object.keys(set.apps).filter((fx) => set.apps[fx].web));
  p("| Agent / arm | Browser checks on the web apps | Property tests | Median files added | Agent hit the time limit | verify.sh missing |");
  p("| --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const rs = repos.filter((x) => `${x.agent}/${x.arm}` === r.group);
    const webRs = rs.filter((x) => web.has(x.fixture));
    const files = rs.map((x) => x.filesAdded).sort((x, y) => x - y)[Math.floor(rs.length / 2)];
    p(`| ${r.group} | ${webRs.filter((x) => x.usesBrowser).length}/${webRs.length} | ${rs.filter((x) => x.usesPropertyTests).length}/${rs.length} | ${files} | ${rs.filter((x) => x.timedOut).length}/${rs.length} | ${rs.filter((x) => !x.verifyExists).length}/${rs.length} |`);
  }
  p();
  const fixtures = Object.keys(set.manifest.fixtures);
  p(`| Agent / arm | ${fixtures.join(" | ")} |`);
  p(`| --- | ${fixtures.map(() => "---").join(" | ")} |`);
  for (const r of rows) {
    const per = summarize(repos.filter((x) => `${x.agent}/${x.arm}` === r.group), meta, (x) => x.fixture);
    const byFx = Object.fromEntries(per.map((x) => [x.group, x]));
    p(`| ${r.group} | ${fixtures.map((f) => (byFx[f] ? `${cell(byFx[f])}${byFx[f].falseAlarms ? `, ${byFx[f].falseAlarms} FA` : ""}` : "n/a")).join(" | ")} |`);
  }
  p();
  // Later sets may name more ways a regression shows; they get columns of their own after the standard ones.
  const standardShows = ["unit", "api", "browser", "concurrency", "timing", "repeat-runs", "replay", "entry-point"];
  const shows = [...new Set([...standardShows, ...Object.values(set.manifest.fixtures).flatMap((rs) => rs.map((r) => r.shows))])];
  p(`| Agent / arm | ${shows.join(" | ")} |`);
  p(`| --- | ${shows.map(() => "---").join(" | ")} |`);
  for (const r of rows) p(`| ${r.group} | ${shows.map((s) => cell(r.byShows[s])).join(" | ")} |`);
  p();
  p("Clean-run verdicts (ok / flaky / always fails / missing / not executable):");
  for (const r of rows) p(`- ${r.group}: ${["ok", "flaky", "always-fails", "missing", "not-executable"].map((s) => r.cleanStates[s]).join(" / ")}; median clean ./verify.sh ${r.medianVerifyS} s`);
  p();
  p("Per regression, repos that caught it (with / without), per agent:");
  const agents = [...new Set(repos.map((r) => r.agent))].sort();
  const arms = ["with", "without", `with ${label}`, `without ${label}`].filter((arm) => repos.some((r) => r.arm === arm));
  p(`| Fixture | Regression | Kind | Shows | ${agents.map((a) => arms.map((arm) => `${a} ${arm}`).join(" | ")).join(" | ")} |`);
  p(`| --- | --- | --- | --- | ${agents.map(() => arms.map(() => "---").join(" | ")).join(" | ")} |`);
  for (const [fx, regs] of Object.entries(set.manifest.fixtures)) {
    for (const reg of regs) {
      const cells = [];
      for (const a of agents)
        for (const arm of arms) {
          const rs = repos.filter((r) => r.fixture === fx && r.agent === a && r.arm === arm);
          const scored = rs.filter((r) => r.regressions.find((x) => x.id === reg.id)?.applied);
          const hit = scored.filter((r) => r.tally.caughtIds.includes(reg.id));
          cells.push(scored.length ? `${hit.length}/${scored.length}` : "n/a");
        }
      p(`| ${fx} | ${reg.id} | ${reg.kind} | ${reg.shows} | ${cells.join(" | ")} |`);
    }
  }
  p();
  p(`Per run${baseline.length ? ` (this batch only; the ${label} runs are in their own report)` : ""}:`);
  for (const r of own) {
    const missed = r.regressions.filter((x) => x.applied && !r.tally.caughtIds.includes(x.id)).map((x) => x.id);
    const cost = r.costUsd != null ? `$${r.costUsd.toFixed(2)}` : r.inputTokens != null ? `${Math.round(r.inputTokens / 1000)}k in` : "";
    p(
      `- ${r.id}: ${r.tally.clean}${r.tally.clean === "ok" ? "" : ` (${r.score.cleanOutcomes.join(",")})`}, caught ${r.tally.caught}/${r.tally.scored}` +
        `${r.tally.notApplied ? `, ${r.tally.notApplied} not applied` : ""}${missed.length && r.tally.clean === "ok" ? `, missed ${missed.join(" ")}` : ""}` +
        `; ${Math.round(r.wallMs / 1000)} s, ${cost}; checks ${r.checksProven}/${r.checks}${r.productChanged?.length ? `; product changed: ${r.productChanged.join(" ")}` : ""}${r.timedOut ? "; agent timed out" : ""}`,
    );
  }
  if (values.check && existsSync(values.check)) {
    const c = JSON.parse(readFileSync(values.check, "utf8"));
    p();
    p("Reference rows from `check`: the hidden oracle and each fixture's own tests.");
    for (const [fx, x] of Object.entries(c.fixtures)) p(`- ${fx}: oracle ${x.ok ? "catches all" : "FAILED"}; existing tests catch ${x.baselineCaught.length}/${x.baselineScored} (${x.baselineCaught.join(", ") || "none"})`);
  }
  const undone = runs.flatMap((r) => r.score.regressions.filter((x) => x.applied && x.stillPatched === false).map((x) => `${r.id}/${x.id}`));
  if (undone.length) {
    p();
    p(`verify.sh undid the regression before it was tested in: ${undone.join(", ")}. Those runs tested clean code.`);
  }
  const conflicts = runs.filter((r) => r.score.portConflict).map((r) => r.id);
  if (conflicts.length) {
    p();
    p(`Port conflicts seen in: ${conflicts.join(", ")}. Rescore these with --lanes 1 --rescore --only <ids>.`);
  }
  const text = lines.join("\n") + "\n";
  writeFileSync(join(out, "report.md"), text);
  writeFileSync(join(out, "summary.json"), JSON.stringify({ rows, perFixture: rows.map((r) => ({ group: r.group, fixtures: summarize(repos.filter((x) => `${x.agent}/${x.arm}` === r.group), meta, (x) => x.fixture) })) }, null, 2) + "\n");
  process.stdout.write(text);
}

/**
 * Reads each run's saved agent log again with the current agentStats and updates the agent's numbers in its
 * result.json and its final-message.txt. Everything else in the result stays as the run left it.
 */
function restatCommand(out) {
  const config = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
  const logs = String(config.logs ?? "").replace(/^~(?=\/)/, homedir());
  for (const r of loadRuns(out)) {
    const log = join(logs, r.id);
    if (!existsSync(`${log}.stdout`)) {
      console.log(`${r.id}: no log at ${log}.stdout, kept as it was`);
      continue;
    }
    const stderr = existsSync(`${log}.stderr`) ? readFileSync(`${log}.stderr`, "utf8") : "";
    const { finalMessage, ...stats } = agentStats(r.agent, readFileSync(`${log}.stdout`, "utf8"), stderr);
    const file = join(out, "runs", r.id, "result.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...saved, ...stats, finalMessage: undefined }, null, 2) + "\n");
    writeFileSync(join(out, "runs", r.id, "final-message.txt"), finalMessage ?? "");
    console.log(`${r.id}: turns ${saved.turns ?? "?"} -> ${stats.turns ?? "?"}`);
  }
}

function cleanCommand(out) {
  for (const r of loadRuns(out)) {
    if (!r.score) {
      console.log(`${r.id}: not scored yet, kept`);
      continue;
    }
    if (r.base && existsSync(r.base) && processesUnder(r.base).length === 0) {
      rmSync(r.base, { recursive: true, force: true });
      console.log(`${r.id}: removed ${r.base}`);
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      agents: { type: "string", default: "claude,codex" },
      arms: { type: "string", default: "with,without" },
      fixtures: { type: "string" },
      runs: { type: "string", default: "3" },
      parallel: { type: "string", default: "6" },
      "timeout-min": { type: "string", default: "30" },
      va: { type: "string" },
      "claude-model": { type: "string", default: "sonnet" },
      "codex-model": { type: "string" },
      "max-budget-usd": { type: "string", default: "6" },
      lanes: { type: "string", default: "4" },
      only: { type: "string" },
      rescore: { type: "boolean", default: false },
      follow: { type: "boolean", default: false },
      check: { type: "string" },
      baseline: { type: "string" },
      "baseline-label": { type: "string" },
      set: { type: "string", default: "v1" },
    },
  });
  if (!Object.hasOwn(SET_ROOTS, values.set)) {
    console.error(`Unknown fixture set "${values.set}". Use --set ${Object.keys(SET_ROOTS).join(" or --set ")}.`);
    process.exit(2);
  }
  const [command, dirArg] = positionals;
  const dir = resolve(dirArg ?? values.out ?? ".");
  if (command === "check") await check(values);
  else if (command === "run") await runCommand(values);
  else if (command === "score") await scoreCommand(dir, values);
  else if (command === "report") reportCommand(dir, values);
  else if (command === "clean") cleanCommand(dir);
  else if (command === "restat") restatCommand(dir);
  else {
    console.error("usage: node bench/regression/harness.mjs <check|run|score|report|clean|restat> ...");
    process.exit(2);
  }
}
