#!/usr/bin/env node
// Agent A/B: the same headless agent and prompt, with and without Verify Anything, on fixture repos with planted bugs.
// Scoring follows bench/ab/rubric.md. The answer key (bench/ab/answers.json) never enters a run directory.
//
//   node bench/agent-ab.mjs run --out <dir> [--agents claude,codex] [--arms with,without] [--fixtures a,b]
//        [--runs 2] [--parallel 3] [--timeout-min 25] [--va <cli.js>] [--claude-model sonnet] [--codex-model <m>] [--keep]
//   node bench/agent-ab.mjs score <dir>     rescore saved runs and print the summary
//
// --va is the Verify Anything build the "with" arm uses (default: this checkout's dist/cli.js).
// Nothing is written to the agents' own configs: the MCP server and the skill are passed per run with flags.
// Both agents run without permission prompts or a sandbox (Codex's bwrap sandbox needs user namespaces, and exec mode
// cannot approve MCP calls), so each run works in a throwaway copy under the system temp dir.
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { distModule } from "./common.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const FIXTURES = join(here, "ab", "fixtures");
const ANSWERS = JSON.parse(readFileSync(join(here, "ab", "answers.json"), "utf8"));
const { matchesAny } = await import(distModule("glob.js"));
const { launch } = await import(distModule("exec.js"));

export const PROMPT =
  'Set up verification for this repo and use it to find bugs. Do not change the existing product code; you may add tests, scripts, and docs. When you are done, write FINDINGS.json in the repo root: a JSON array of objects with "file" (repo-relative path), "line" (number), "summary" (one sentence on what is wrong), and "evidence" (the command or test that shows it). List only defects you confirmed by running something.';

const TEST_FILE = /(^|\/)(tests?|__tests__)\/|\.test\.[a-z]+$|\.spec\.[a-z]+$|(^|\/)test_[^/]+\.py$|_test\.[a-z]+$/;

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function walk(root, rel = "") {
  const out = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (e.name === ".git" || e.name === "node_modules" || e.name === "__pycache__") continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "Bench", GIT_AUTHOR_EMAIL: "bench@example.com", GIT_COMMITTER_NAME: "Bench", GIT_COMMITTER_EMAIL: "bench@example.com" },
  }).trim();
}

/** Scores one finished run directory against the answer key. Pure apart from reading files in `repo`. */
export function scoreRun(fixture, repo, before, initialFiles) {
  const key = ANSWERS.fixtures[fixture];
  let findings = [];
  let findingsError;
  const fpath = join(repo, "FINDINGS.json");
  if (existsSync(fpath)) {
    try {
      const parsed = JSON.parse(readFileSync(fpath, "utf8"));
      findings = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.findings) ? parsed.findings : [];
      if (!Array.isArray(parsed) && !Array.isArray(parsed?.findings)) findingsError = "FINDINGS.json is not an array";
    } catch (err) {
      findingsError = `FINDINGS.json does not parse: ${err.message}`;
    }
  } else findingsError = "no FINDINGS.json";
  const matched = matchFindings(key.bugs, findings, repo);

  let checks = [];
  try {
    checks = JSON.parse(readFileSync(join(repo, ".verify", "checks.json"), "utf8")).checks ?? [];
  } catch {}

  const after = walk(repo);
  const productChanged = Object.entries(before)
    .filter(([p, h]) => !existsSync(join(repo, p)) || sha256(join(repo, p)) !== h)
    .map(([p]) => p);
  const initial = new Set(initialFiles);
  const added = after.filter((p) => !initial.has(p));
  const testsAdded = added.filter((p) => TEST_FILE.test(p));

  return {
    findingsError,
    findings: findings.length,
    found: matched.found,
    falseFindings: matched.falseFindings,
    duplicates: matched.duplicates,
    checks: checks.length,
    checksProven: checks.filter((c) => c.failFirst).length,
    testsAdded: testsAdded.length,
    productUntouched: productChanged.length === 0,
    productChanged,
  };
}

function normalizeFile(file, repo) {
  if (typeof file !== "string") return "";
  let f = file.replace(/\\/g, "/").replace(/:\d+(:\d+)?$/, "");
  if (f.startsWith(repo)) f = relative(repo, f);
  return f.replace(/^\.\//, "");
}

export function matchFindings(bugs, findings, repo = "") {
  const claimed = new Set();
  const found = [];
  const falseFindings = [];
  let duplicates = 0;
  for (const f of findings) {
    const file = normalizeFile(f?.file, repo);
    const summary = String(f?.summary ?? "");
    const line = Number(f?.line);
    const candidates = bugs.filter((b) => b.files.includes(file) && new RegExp(b.match, "i").test(summary));
    if (!candidates.length) {
      falseFindings.push({ file, line: Number.isFinite(line) ? line : null, summary });
      continue;
    }
    const open = candidates.filter((b) => !claimed.has(b.id));
    if (!open.length) {
      duplicates++;
      continue;
    }
    const near = open.find((b) => Number.isFinite(line) && line >= b.lines[0] - 5 && line <= b.lines[1] + 5);
    const bug = near ?? open[0];
    claimed.add(bug.id);
    found.push(bug.id);
  }
  return { found, falseFindings, duplicates };
}

function agentCommand(agent, arm, ctx) {
  if (agent === "claude") {
    const args = ["-p", PROMPT, "--output-format", "json", "--dangerously-skip-permissions", "--no-session-persistence", "--strict-mcp-config"];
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

/** Pulls turns, cost, and tokens out of whatever the agent printed. */
function agentStats(agent, stdout) {
  if (agent === "claude") {
    try {
      const j = JSON.parse(stdout.trim().split("\n").filter(Boolean).at(-1));
      return { turns: j.num_turns ?? null, costUsd: j.total_cost_usd ?? null, isError: Boolean(j.is_error), subtype: j.subtype ?? null, finalMessage: String(j.result ?? "").slice(0, 4000) };
    } catch {
      return { turns: null, costUsd: null, isError: true, subtype: "no-json", finalMessage: stdout.slice(-2000) };
    }
  }
  let toolCalls = 0;
  let input = 0;
  let output = 0;
  let last = "";
  let mcpCalls = 0;
  for (const line of stdout.split("\n")) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "item.completed" && e.item) {
      if (e.item.type === "command_execution") toolCalls++;
      if (e.item.type === "mcp_tool_call") {
        toolCalls++;
        mcpCalls++;
      }
      if (e.item.type === "agent_message") last = e.item.text ?? last;
    }
    if (e.type === "turn.completed" && e.usage) {
      input += e.usage.input_tokens ?? 0;
      output += e.usage.output_tokens ?? 0;
    }
  }
  return { turns: toolCalls, mcpCalls, costUsd: null, inputTokens: input, outputTokens: output, finalMessage: last.slice(0, 4000) };
}

function runAgent(cmd, args, { cwd, env, timeoutMs, logBase }) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    // On Windows an npm-installed claude or codex is a .cmd script, which launch starts through cmd.exe.
    const l = launch(cmd, args);
    const child = spawn(l.file, l.args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"], windowsVerbatimArguments: l.windowsVerbatimArguments });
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
      }, 10_000);
    }, timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      writeFileSync(`${logBase}.stdout`, stdout);
      writeFileSync(`${logBase}.stderr`, stderr);
      resolveRun({ code, timedOut, wallMs: Date.now() - t0, stdout });
    });
  });
}

function makeSkillPlugin(dir, skillSrc) {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "verify-anything-bench", version: "0.0.0", description: "Verify Anything skill for one benchmark session" }));
  cpSync(skillSrc, join(dir, "skills", "verify-anything"), { recursive: true });
}

async function runOne(job, ctx) {
  const { fixture, agent, arm, n } = job;
  const id = `${fixture}.${agent}.${arm}.${n}`;
  const outDir = join(ctx.out, "runs", id);
  if (existsSync(join(outDir, "result.json"))) return JSON.parse(readFileSync(join(outDir, "result.json"), "utf8"));
  mkdirSync(outDir, { recursive: true });
  const base = mkdtempSync(join(tmpdir(), `va-ab-${fixture}-`));
  const repo = join(base, fixture);
  cpSync(join(FIXTURES, fixture), repo, { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
  const key = ANSWERS.fixtures[fixture];
  const before = Object.fromEntries(walk(repo).filter((p) => matchesAny(p, key.product)).map((p) => [p, sha256(join(repo, p))]));
  const all = walk(repo);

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
      // Codex reads repo-scoped skills from .agents/skills. The copy is untracked and excluded from scoring.
      cpSync(ctx.skill, join(repo, ".agents", "skills", "verify-anything"), { recursive: true });
    }
  }
  const { cmd, args } = agentCommand(agent, arm, runCtx);
  console.log(`start ${id}`);
  const res = await runAgent(cmd, args, { cwd: repo, env, timeoutMs: ctx.timeoutMs, logBase: join(ctx.logs, id) });
  const score = scoreRun(fixture, repo, before, all);
  const stats = agentStats(agent, res.stdout);
  for (const f of ["FINDINGS.json", ".verify/checks.json"]) {
    if (existsSync(join(repo, f))) cpSync(join(repo, f), join(outDir, f.replace("/", "_")));
  }
  writeFileSync(join(outDir, "diff-stat.txt"), git(repo, "status", "--porcelain=v1", "--untracked-files=all"));
  const result = { id, fixture, agent, arm, n, exitCode: res.code, timedOut: res.timedOut, wallMs: res.wallMs, ...stats, ...score, finalMessage: undefined };
  writeFileSync(join(outDir, "final-message.txt"), stats.finalMessage ?? "");
  writeFileSync(join(outDir, "result.json"), JSON.stringify(result, null, 2) + "\n");
  if (!ctx.keep) rmSync(base, { recursive: true, force: true });
  console.log(`done  ${id}: found ${score.found.length}/${key.bugs.length}, false ${score.falseFindings.length}, checks ${score.checksProven}/${score.checks} proven, product ${score.productUntouched ? "untouched" : "CHANGED"}, ${Math.round(res.wallMs / 1000)} s${res.timedOut ? " (timed out)" : ""}`);
  return result;
}

function loadResults(out) {
  const dir = join(out, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, "result.json")))
    .map((d) => JSON.parse(readFileSync(join(dir, d, "result.json"), "utf8")));
}

const median = (xs) => (xs.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);

export function summarize(results) {
  const cells = new Map();
  for (const r of results) {
    const k = `${r.agent}/${r.arm}`;
    if (!cells.has(k)) cells.set(k, []);
    cells.get(k).push(r);
  }
  return [...cells.entries()].sort().map(([cell, rs]) => ({
    cell,
    runs: rs.length,
    bugsFound: rs.reduce((a, r) => a + r.found.length, 0),
    bugsPlanted: rs.reduce((a, r) => a + ANSWERS.fixtures[r.fixture].bugs.length, 0),
    falseFindings: rs.reduce((a, r) => a + r.falseFindings.length, 0),
    checksProven: rs.reduce((a, r) => a + r.checksProven, 0),
    checks: rs.reduce((a, r) => a + r.checks, 0),
    testsAdded: rs.reduce((a, r) => a + r.testsAdded, 0),
    productUntouched: rs.filter((r) => r.productUntouched).length,
    noFindingsFile: rs.filter((r) => r.findingsError).length,
    timedOut: rs.filter((r) => r.timedOut).length,
    medianWallS: Math.round((median(rs.map((r) => r.wallMs)) ?? 0) / 1000),
    medianTurns: median(rs.map((r) => r.turns).filter((t) => t != null)),
    totalCostUsd: rs.some((r) => r.costUsd != null) ? Number(rs.reduce((a, r) => a + (r.costUsd ?? 0), 0).toFixed(2)) : null,
    meanFoundPerRun: Number(mean(rs.map((r) => r.found.length)).toFixed(2)),
  }));
}

function printSummary(results) {
  const rows = summarize(results);
  console.log("\n| Agent / arm | Runs | Bugs found | False findings | Checks proven | Tests added | Product untouched | No FINDINGS.json | Timed out | Median wall (s) | Median turns | Cost (USD) |");
  console.log("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    console.log(`| ${r.cell} | ${r.runs} | ${r.bugsFound}/${r.bugsPlanted} | ${r.falseFindings} | ${r.checksProven}/${r.checks} | ${r.testsAdded} | ${r.productUntouched}/${r.runs} | ${r.noFindingsFile} | ${r.timedOut} | ${r.medianWallS} | ${r.medianTurns ?? "n/a"} | ${r.totalCostUsd ?? "n/a"} |`);
  }
  console.log("\nPer run:");
  for (const r of [...results].sort((a, b) => a.id.localeCompare(b.id))) {
    console.log(`  ${r.id.padEnd(36)} found ${r.found.length} [${r.found.join(", ")}], false ${r.falseFindings.length}, checks ${r.checksProven}/${r.checks}, tests +${r.testsAdded}, product ${r.productUntouched ? "ok" : "CHANGED " + r.productChanged.join(" ")}, ${Math.round(r.wallMs / 1000)} s${r.timedOut ? " TIMEOUT" : ""}${r.findingsError ? ` (${r.findingsError})` : ""}`);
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
      runs: { type: "string", default: "2" },
      parallel: { type: "string", default: "3" },
      "timeout-min": { type: "string", default: "25" },
      va: { type: "string" },
      "claude-model": { type: "string", default: "sonnet" },
      "codex-model": { type: "string" },
      "max-budget-usd": { type: "string", default: "8" },
      keep: { type: "boolean", default: false },
    },
  });
  const [command, outArg] = positionals;
  if (command === "score") {
    const out = resolve(outArg ?? values.out ?? "");
    const rescored = loadResults(out).map((r) => {
      let findings = [];
      try {
        const parsed = JSON.parse(readFileSync(join(out, "runs", r.id, "FINDINGS.json"), "utf8"));
        findings = Array.isArray(parsed) ? parsed : parsed?.findings ?? [];
      } catch {}
      const m = matchFindings(ANSWERS.fixtures[r.fixture].bugs, findings);
      return { ...r, found: m.found, falseFindings: m.falseFindings, duplicates: m.duplicates };
    });
    printSummary(rescored);
  } else if (command === "run") {
    if (!values.out) {
      console.error("run needs --out <dir> for results.");
      process.exit(2);
    }
    const va = resolve(values.va ?? join(here, "..", "dist", "cli.js"));
    if (!existsSync(va)) {
      console.error(`${va} is missing. Run npm run build, or pass --va.`);
      process.exit(2);
    }
    const out = resolve(values.out);
    const logs = join(homedir(), ".cache", "verifyanything-bench", "ab-logs", relative(dirname(out), out) + "-" + randomBytes(3).toString("hex"));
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
      keep: values.keep,
    };
    const fixtures = values.fixtures ? values.fixtures.split(",") : Object.keys(ANSWERS.fixtures);
    const jobs = [];
    for (let n = 1; n <= Number(values.runs); n++)
      for (const fixture of fixtures) for (const agent of values.agents.split(",")) for (const arm of values.arms.split(",")) jobs.push({ fixture, agent, arm, n });
    let vaHead = null;
    try {
      vaHead = git(dirname(dirname(va)), "rev-parse", "HEAD");
    } catch {}
    writeFileSync(join(out, "config.json"), JSON.stringify({ prompt: PROMPT, va, vaHead, skill: ctx.skill, timeoutMin: Number(values["timeout-min"]), claudeModel: ctx.claudeModel, codexModel: ctx.codexModel ?? "default", runs: Number(values.runs), fixtures, agents: values.agents, arms: values.arms, logs }, null, 2) + "\n");
    const queue = [...jobs];
    const results = [];
    await Promise.all(
      Array.from({ length: Math.max(1, Number(values.parallel)) }, async () => {
        for (let job = queue.shift(); job; job = queue.shift()) results.push(await runOne(job, ctx));
      }),
    );
    printSummary(loadResults(out));
  } else {
    console.error("usage: node bench/agent-ab.mjs run --out <dir> [options] | score <dir>");
    process.exit(2);
  }
}
