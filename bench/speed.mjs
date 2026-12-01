#!/usr/bin/env node
// Measures survey + plan wall time and peak RSS on large repos, each run in a fresh Node process.
// Usage: node bench/speed.mjs [--runs 3] [--only owner/name,...] [--json out.json] [--no-fetch]
// Needs `npm run build` first. Clones live in $VA_BENCH_CACHE (default ~/.cache/verifyanything-bench).
// Exits 1 when a repo's median time or peak RSS is over its budget in bench/speed.json. The first run of each repo
// is reported apart from the median because it pays for a colder file cache. CPU time is reported too, because
// wall time on a shared machine depends on what else is running.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, loadavg, cpus } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist", "core");

// Child mode: one survey + plan, then print the numbers as JSON.
if (process.argv[2] === "--child") {
  const dir = process.argv[3];
  const { surveyRepo } = await import(join(dist, "survey.js"));
  const { planVerification } = await import(join(dist, "plan.js"));
  const c0 = process.cpuUsage();
  const t0 = performance.now();
  const survey = surveyRepo(dir);
  const t1 = performance.now();
  planVerification(survey);
  const t2 = performance.now();
  const usage = process.resourceUsage();
  const cpu = process.cpuUsage(c0);
  process.stdout.write(
    JSON.stringify({
      surveyMs: t1 - t0,
      planMs: t2 - t1,
      totalMs: t2 - t0,
      cpuMs: (cpu.user + cpu.system) / 1000,
      maxRssMB: usage.maxRSS / 1024,
      files: survey.files.total,
      truncated: survey.files.truncated,
    }),
  );
  process.exit(0);
}

if (!existsSync(join(dist, "survey.js"))) {
  console.error("dist/ is missing. Run `npm run build` first.");
  process.exit(2);
}

const { values } = parseArgs({
  options: {
    runs: { type: "string", default: "3" },
    only: { type: "string" },
    json: { type: "string" },
    "no-fetch": { type: "boolean", default: false },
  },
});

const cache = process.env.VA_BENCH_CACHE ?? join(homedir(), ".cache", "verifyanything-bench");
const config = JSON.parse(readFileSync(join(here, "speed.json"), "utf8"));
const only = values.only ? new Set(values.only.split(",")) : undefined;
const runs = Math.max(1, Number(values.runs));

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function checkout(repo, sha, fetch) {
  const dir = join(cache, "speed", ...repo.split("/"));
  const head = existsSync(join(dir, ".git")) ? git(dir, "rev-parse", "HEAD") : undefined;
  if (head === sha) return dir;
  if (!fetch) throw new Error(`${repo} is not checked out at ${sha.slice(0, 12)} in ${dir}. Run without --no-fetch.`);
  if (!head) {
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", `https://github.com/${repo}.git`);
  }
  git(dir, "fetch", "-q", "--depth", "1", "origin", sha);
  git(dir, "checkout", "-q", "--detach", sha);
  return dir;
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const results = [];
let over = false;
for (const r of config.repos.filter((x) => !only || only.has(x.repo))) {
  const dir = checkout(r.repo, r.sha, !values["no-fetch"]);
  const samples = [];
  for (let i = 0; i < runs; i++) {
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url), "--child", dir], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    if (child.status !== 0) {
      console.error(`${r.repo}: run ${i + 1} failed\n${child.stderr}`);
      process.exit(1);
    }
    samples.push(JSON.parse(child.stdout));
  }
  const budget = { ms: r.budgetMs ?? config.budget.ms, rssMB: r.budgetRssMB ?? config.budget.rssMB };
  const res = {
    repo: r.repo,
    sha: r.sha,
    files: samples[0].files,
    truncated: samples[0].truncated,
    firstMs: Math.round(samples[0].totalMs),
    maxMs: Math.round(Math.max(...samples.map((s) => s.totalMs))),
    medianMs: Math.round(median(samples.map((s) => s.totalMs))),
    medianSurveyMs: Math.round(median(samples.map((s) => s.surveyMs))),
    medianCpuMs: Math.round(median(samples.map((s) => s.cpuMs))),
    maxRssMB: Math.round(Math.max(...samples.map((s) => s.maxRssMB))),
    runs: samples.length,
    budget,
  };
  res.withinBudget = res.medianMs <= budget.ms && res.maxRssMB <= budget.rssMB;
  if (!res.withinBudget) over = true;
  results.push(res);
  console.log(
    `${r.repo.padEnd(24)} ${String(res.files).padStart(6)} files${res.truncated ? " (truncated)" : ""}  median ${String(res.medianMs).padStart(6)} ms (cpu ${String(res.medianCpuMs).padStart(5)} ms)  first ${String(res.firstMs).padStart(6)} ms  peak ${String(res.maxRssMB).padStart(4)} MB  ${res.withinBudget ? "within budget" : `OVER budget (${budget.ms} ms, ${budget.rssMB} MB)`}`,
  );
}
const load = loadavg().map((x) => Number(x.toFixed(1)));
console.log(`Load average ${load.join(", ")} on ${cpus().length} CPUs. Wall time grows with load; CPU time is this process only (git subprocesses not included).`);
if (values.json) writeFileSync(values.json, JSON.stringify({ node: process.version, cpus: cpus().length, loadAverage: load, runs, results }, null, 2) + "\n");
process.exit(over ? 1 : 0);
