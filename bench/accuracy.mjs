#!/usr/bin/env node
// Scores `va survey` and `va plan` against the hand labels in bench/corpus.json.
// Usage: node bench/accuracy.mjs [--corpus bench/heldout.json] [--only owner/name,...] [--json out.json] [--no-fetch] [--quiet]
// Needs `npm run build` first. Clones live in $VA_BENCH_CACHE (default ~/.cache/verifyanything-bench).
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, "..", "dist", "core");
if (!existsSync(join(dist, "survey.js"))) {
  console.error("dist/ is missing. Run `npm run build` first.");
  process.exit(2);
}
const { surveyRepo } = await import(join(dist, "survey.js"));
const { planVerification } = await import(join(dist, "plan.js"));
const { JUDGED_LANES, scoreRepo, summarize } = await import(join(here, "score.mjs"));

const { values } = parseArgs({
  options: {
    corpus: { type: "string" },
    only: { type: "string" },
    json: { type: "string" },
    "no-fetch": { type: "boolean", default: false },
    quiet: { type: "boolean", default: false },
  },
});

const cache = process.env.VA_BENCH_CACHE ?? join(homedir(), ".cache", "verifyanything-bench");
const corpus = JSON.parse(readFileSync(values.corpus ?? join(here, "corpus.json"), "utf8"));
const only = values.only ? new Set(values.only.split(",")) : undefined;
const entries = corpus.repos.filter((r) => !only || only.has(r.repo));

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A shallow checkout of the pinned commit. Fetches only when the clone is missing or at another commit. */
function checkout(repo, sha, { fetch = true } = {}) {
  const dir = join(cache, "corpus", ...repo.split("/"));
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

const pct = (n, d) => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);

function printResult(r, ms) {
  const s = r.surface.strict ? "ok" : r.surface.lenient ? "ok (alt)" : "MISS";
  const lines = [`${r.repo} [${r.category}] surface ${s}: got ${r.surface.got ?? "none"}, want ${r.surface.expected} (${ms} ms)`];
  if (r.lanes.fp.length) lines.push(`  lanes flagged but not needed: ${r.lanes.fp.map((l) => `${l}=${r.verdicts[l]}`).join(", ")}`);
  if (r.lanes.fn.length) lines.push(`  lanes needed but not flagged: ${r.lanes.fn.map((l) => `${l}=${r.verdicts[l]}`).join(", ")}`);
  if (r.hotspots.falsePositives.length) lines.push(`  hotspots not in the labels: ${r.hotspots.falsePositives.join(", ")}`);
  const missed = r.hotspots.expected.filter((g) => !r.hotspots.globsFound.includes(g));
  if (missed.length) lines.push(`  labeled hotspots not reported: ${missed.join(", ")}`);
  console.log(lines.join("\n"));
}

function printSummary(s) {
  console.log("");
  console.log(`Repos: ${s.repos}`);
  console.log(`Primary surface: ${s.surfaceStrict}/${s.repos} exact (${pct(s.surfaceStrict, s.repos)}), ${s.surfaceLenient}/${s.repos} counting accepted alternatives (${pct(s.surfaceLenient, s.repos)})`);
  console.log(`Lanes (${JUDGED_LANES.join(", ")}): precision ${pct(s.lanes.tp, s.lanes.tp + s.lanes.fp)} (${s.lanes.tp}/${s.lanes.tp + s.lanes.fp}), recall ${pct(s.lanes.tp, s.lanes.tp + s.lanes.fn)} (${s.lanes.tp}/${s.lanes.tp + s.lanes.fn}), optional on a not-needed lane: ${s.lanes.softNoise}`);
  for (const [lane, c] of Object.entries(s.perLane)) console.log(`  ${lane.padEnd(12)} tp ${c.tp}  fp ${c.fp}  fn ${c.fn}`);
  const h = s.hotspots;
  console.log(`Formal hotspots: precision ${pct(h.hits, h.reported)} (${h.hits}/${h.reported}), labeled globs found ${pct(h.globsFound, h.expectedGlobs)} (${h.globsFound}/${h.expectedGlobs}), repos with hotspots where none were labeled: ${h.reposWithNoneExpectedButReported}`);
}

const results = [];
for (const label of entries) {
  let dir;
  try {
    dir = checkout(label.repo, label.sha, { fetch: !values["no-fetch"] });
  } catch (err) {
    console.error(`${label.repo}: could not check out ${label.sha.slice(0, 12)}: ${err.message.split("\n")[0]}`);
    process.exitCode = 1;
    continue;
  }
  const t0 = performance.now();
  const survey = surveyRepo(dir);
  const plan = planVerification(survey);
  const ms = Math.round(performance.now() - t0);
  const r = scoreRepo(label, survey, plan);
  results.push({ ...r, ms });
  if (!values.quiet) printResult(r, ms);
}
const summary = summarize(results);
printSummary(summary);
if (values.json) {
  writeFileSync(values.json, JSON.stringify({ corpus: corpus.version, summary, results }, null, 2) + "\n");
  console.log(`\nWrote ${values.json}`);
}
