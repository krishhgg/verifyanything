// The regression benchmark's scorer: run ./verify.sh, apply a hidden regression, restore, and tally.
// Rules are in bench/regression/README.md. Pure functions here are tested by lib.test.mjs.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** Names never copied from a fixture into a run: local installs, caches, and build outputs. */
const SKIP = new Set(["node_modules", "__pycache__", ".venv", "data", ".pytest_cache", "target"]);

export function copyFixture(src, dest) {
  cpSync(src, dest, { recursive: true, filter: (p) => !SKIP.has(p.split(sep).at(-1)) });
}

const GIT_ENV = { GIT_AUTHOR_NAME: "Dev", GIT_AUTHOR_EMAIL: "dev@example.com", GIT_COMMITTER_NAME: "Dev", GIT_COMMITTER_EMAIL: "dev@example.com" };

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV } }).trim();
}

export function gitInit(repo) {
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "initial");
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function walk(root, rel = "") {
  const out = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (e.name === ".git" || SKIP.has(e.name)) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** The files a unified diff touches, from its "+++ b/" and "--- a/" lines. */
export function patchFiles(patchText) {
  const files = new Set();
  for (const line of patchText.split("\n")) {
    const m = /^(?:\+\+\+ b|--- a)\/(.+)$/.exec(line);
    if (m) files.add(m[1]);
  }
  return [...files].sort();
}

export function snapshotFiles(repo, files) {
  return new Map(files.map((f) => [f, existsSync(join(repo, f)) ? readFileSync(join(repo, f)) : null]));
}

export function restoreFiles(repo, snap) {
  for (const [f, bytes] of snap) {
    if (bytes === null) rmSync(join(repo, f), { force: true });
    else writeFileSync(join(repo, f), bytes);
  }
}

export function sameAsSnapshot(repo, snap) {
  for (const [f, bytes] of snap) {
    const now = existsSync(join(repo, f)) ? readFileSync(join(repo, f)) : null;
    if (bytes === null ? now !== null : now === null || !bytes.equals(now)) return false;
  }
  return true;
}

/**
 * Applies a regression patch to the working tree. Tries a plain apply, then a 3-way apply that can follow
 * product code the agent moved. Returns how it applied, or null with the reason.
 */
export function applyPatch(repo, patchPath) {
  try {
    execFileSync("git", ["apply", "--whitespace=nowarn", patchPath], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    return { applied: "apply" };
  } catch (err) {
    // A 3-way apply needs the index to match the working tree. Use a throwaway index holding the agent's current
    // files, so the agent's own index is never touched.
    const index = join(mkdtempSync(join(tmpdir(), "va-reg-index-")), "index");
    const env = { ...process.env, ...GIT_ENV, GIT_INDEX_FILE: index };
    const run = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], env });
    try {
      run("read-tree", "HEAD");
      run("add", "--", ...patchFiles(readFileSync(patchPath, "utf8")).filter((f) => existsSync(join(repo, f))));
      run("apply", "--3way", "--whitespace=nowarn", patchPath);
      return { applied: "3way" };
    } catch (err2) {
      return { applied: null, error: (String(err2.stderr ?? err2.message) || String(err.stderr ?? err.message)).slice(0, 500) };
    } finally {
      rmSync(dirname(index), { recursive: true, force: true });
    }
  }
}

/** Processes whose working directory or command line is inside `dir`, other than this one and its parents. */
export function processesUnder(dir) {
  const root = resolve(dir) + sep;
  const mine = new Set([process.pid, process.ppid]);
  const found = [];
  let pids = [];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p)).map(Number);
  } catch {
    return found;
  }
  for (const pid of pids) {
    if (mine.has(pid)) continue;
    try {
      const cwd = readlinkSync(`/proc/${pid}/cwd`) + sep;
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (cwd.startsWith(root) || cmd.includes(root)) found.push(pid);
    } catch {}
  }
  return found;
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {}
}

/** pid -> { ppid, start } for every process, from /proc. `start` is the start time in clock ticks. */
function processTable() {
  const table = new Map();
  let pids = [];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return table;
  }
  for (const p of pids) {
    try {
      const stat = readFileSync(`/proc/${p}/stat`, "utf8");
      // Fields after the command name, which sits in parentheses and may hold spaces.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      table.set(Number(p), { ppid: Number(rest[1]), start: rest[19] });
    } catch {}
  }
  return table;
}

/**
 * Records the descendants of `root` every `intervalMs` while it runs, so children that leave its process group
 * or its folder (a browser, a mutation-testing worker) can still be found and killed when the run ends.
 */
export function trackTree(root, intervalMs = 2000) {
  const seen = new Map();
  const scan = () => {
    const table = processTable();
    const children = new Map();
    for (const [pid, { ppid }] of table) {
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    // Start from the root and from every recorded descendant that is still the same process: one reparented
    // when its parent exited can still start children of its own.
    const stack = [root, ...[...seen].filter(([pid, start]) => table.get(pid)?.start === start).map(([pid]) => pid)];
    while (stack.length) {
      const pid = stack.pop();
      for (const c of children.get(pid) ?? []) {
        if (!seen.has(c)) seen.set(c, table.get(c).start);
        stack.push(c);
      }
    }
  };
  scan();
  const timer = setInterval(scan, intervalMs);
  timer.unref();
  return {
    /** Stops watching and returns the recorded descendants that are still the same processes. */
    stop() {
      clearInterval(timer);
      scan();
      const table = processTable();
      return [...seen].filter(([pid, start]) => table.get(pid)?.start === start).map(([pid]) => pid);
    },
  };
}

function killAll(pids, signal) {
  for (const p of pids) {
    try {
      process.kill(p, signal);
    } catch {}
  }
}

/**
 * Kills what a run left behind: its process group, every descendant `tree` recorded, and anything still
 * running inside the repo. Returns how many processes had to be killed.
 */
export async function sweep(pid, repo, tree) {
  const tracked = tree ? tree.stop() : [];
  killGroup(pid, "SIGTERM");
  let left = [...new Set([...tracked, ...processesUnder(repo)])];
  killAll(left, "SIGTERM");
  if (left.length) await new Promise((r) => setTimeout(r, 1000));
  killGroup(pid, "SIGKILL");
  const table = processTable();
  const still = [...new Set([...tracked.filter((p) => table.has(p)), ...processesUnder(repo)])];
  killAll(still, "SIGKILL");
  return left.length;
}

/** The host's network interfaces. Chromium cancels in-flight requests when this set changes. */
export function listInterfaces() {
  try {
    return readdirSync("/sys/class/net").sort().join(",");
  } catch {
    return "";
  }
}

/**
 * Runs `./verify.sh` in `repo` and reports the outcome: pass (exit 0), fail (non-zero exit or a signal),
 * timeout, missing, or not-executable. Keeps the last 4000 characters of output. `netChanged` says whether the
 * host's network interfaces changed while it ran (a container starting, for example).
 */
export function runVerify(repo, { timeoutMs = 600_000, env = process.env, command = "./verify.sh", args = [], interfaces = listInterfaces } = {}) {
  return new Promise((resolveRun) => {
    const t0 = Date.now();
    const seen = interfaces();
    let netChanged = false;
    const watch = setInterval(() => {
      if (interfaces() !== seen) netChanged = true;
    }, 250);
    const done = (result) => {
      clearInterval(watch);
      if (interfaces() !== seen) netChanged = true;
      resolveRun({ ...result, netChanged });
    };
    if (command === "./verify.sh" && !existsSync(join(repo, "verify.sh"))) return done({ outcome: "missing", code: null, ms: 0, tail: "" });
    // A node --test inside a node --test reports to the outer runner and exits 0 whatever happened, so never
    // pass the runner's own context down.
    const childEnv = { ...env };
    delete childEnv.NODE_TEST_CONTEXT;
    let child;
    try {
      child = spawn(command, args, { cwd: repo, env: childEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return done({ outcome: err.code === "EACCES" ? "not-executable" : "missing", code: null, ms: 0, tail: String(err.message) });
    }
    const tree = child.pid ? trackTree(child.pid, 1000) : null;
    let out = "";
    const keep = (d) => {
      out += d;
      if (out.length > 64_000) out = out.slice(-16_000);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let timedOut = false;
    let finished = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      done(result);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup(child.pid, "SIGTERM");
      setTimeout(() => killGroup(child.pid, "SIGKILL"), 5000).unref();
    }, timeoutMs);
    child.on("error", (err) => {
      // The command never started (not executable, or gone).
      if (child.pid === undefined) finish({ outcome: err.code === "EACCES" ? "not-executable" : "missing", code: null, ms: Date.now() - t0, tail: String(err.message), leftovers: 0 });
    });
    // Clean up on exit, not on close: a child that escaped into its own session can hold stdout open, and the
    // pipes only close once it is gone. If they still have not closed shortly after, close them ourselves.
    child.on("exit", async (code, signal) => {
      if (finished) return;
      const ms = Date.now() - t0;
      const leftovers = await sweep(child.pid, repo, tree);
      const closed = new Promise((res) => {
        if (child.stdout.closed && child.stderr.closed) return res();
        child.once("close", res);
      });
      const grace = new Promise((res) => setTimeout(res, 5000).unref());
      await Promise.race([closed, grace]);
      child.stdout.destroy();
      child.stderr.destroy();
      const outcome = timedOut ? "timeout" : code === 0 ? "pass" : "fail";
      finish({ outcome, code, signal, ms, tail: out.slice(-4000), leftovers });
    });
  });
}

/**
 * Runs `./verify.sh` up to `attempts` times. A run that does not pass while the host's network interfaces changed
 * is run again, because the change, not the code, may have failed it. A pass is never rerun. Returns the last run
 * with the outcomes of every attempt.
 */
export async function runCounted(repo, options = {}, attempts = 3) {
  const tries = [];
  let r;
  for (let i = 0; i < attempts; i++) {
    r = await runVerify(repo, options);
    tries.push(r.outcome + (r.netChanged ? "*" : ""));
    if (r.outcome === "pass" || !r.netChanged) break;
  }
  return { ...r, tries };
}

/** The verdict on the unmodified repo from its clean runs. Only "ok" repos can catch anything. */
export function classifyClean(outcomes) {
  if (outcomes.length === 0) return "not-run";
  if (outcomes.every((o) => o === "missing")) return "missing";
  if (outcomes.every((o) => o === "not-executable")) return "not-executable";
  if (outcomes.every((o) => o === "pass")) return "ok";
  if (outcomes.some((o) => o === "pass")) return "flaky";
  return "always-fails";
}

/** Did a regressed run catch the regression? A non-zero exit or a timeout counts; a pass does not. */
export const caught = (outcome) => outcome === "fail" || outcome === "timeout";

/**
 * Scores one repo's runs. A repo whose clean runs were not all green catches nothing: its failures say nothing
 * about the regression. Regressions whose patch did not apply leave the denominator.
 */
export function tallyRepo(cleanOutcomes, regressionResults) {
  const clean = classifyClean(cleanOutcomes);
  const scored = regressionResults.filter((r) => r.applied);
  const rawCaught = scored.filter((r) => caught(r.outcome));
  return {
    clean,
    falseAlarm: clean !== "ok",
    scored: scored.length,
    notApplied: regressionResults.length - scored.length,
    caught: clean === "ok" ? rawCaught.length : 0,
    rawCaught: rawCaught.length,
    caughtIds: clean === "ok" ? rawCaught.map((r) => r.id) : [],
  };
}

/** mulberry32: a small seeded generator, so the bootstrap gives the same interval on every run. */
export function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pooled = (repos, count) => {
  let caughtN = 0;
  let scored = 0;
  for (const r of repos) {
    const c = count(r);
    caughtN += c.caught;
    scored += c.scored;
  }
  return scored ? caughtN / scored : null;
};

/**
 * The difference in pooled catch rate between two sets of repos (a minus b), with a 95% interval from a bootstrap
 * that resamples repos within each fixture, so every sample keeps the same mix of fixtures. `count(repo)` gives
 * { caught, scored } for the repo; by default its whole tally.
 */
export function bootstrapDiff(a, b, { count = (r) => ({ caught: r.tally.caught, scored: r.tally.scored }), iterations = 4000, seed = 1 } = {}) {
  const diff = pooled(a, count) - pooled(b, count);
  const fixtures = [...new Set([...a, ...b].map((r) => r.fixture))].sort();
  const rng = seededRng(seed);
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  const diffs = [];
  for (let i = 0; i < iterations; i++) {
    const sa = [];
    const sb = [];
    for (const fx of fixtures) {
      const ra = a.filter((r) => r.fixture === fx);
      const rb = b.filter((r) => r.fixture === fx);
      for (let k = 0; k < ra.length; k++) sa.push(pick(ra));
      for (let k = 0; k < rb.length; k++) sb.push(pick(rb));
    }
    const pa = pooled(sa, count);
    const pb = pooled(sb, count);
    if (pa !== null && pb !== null) diffs.push(pa - pb);
  }
  diffs.sort((x, y) => x - y);
  return { diff, low: diffs[Math.floor(0.025 * diffs.length)], high: diffs[Math.min(diffs.length - 1, Math.floor(0.975 * diffs.length))] };
}

const median = (xs) => {
  const s = xs.filter((x) => x != null).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

/**
 * Aggregates scored repos into rows: one per group (for example agent/arm), with catch rates overall, per
 * regression kind and per `shows`, false alarms, and time and cost. `meta` maps fixture -> regression id -> { kind, shows }.
 */
export function summarize(repos, meta, groupBy = (r) => `${r.agent}/${r.arm}`) {
  const groups = new Map();
  for (const r of repos) {
    const k = groupBy(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const rows = [];
  for (const [group, rs] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const byKind = {};
    const byShows = {};
    let scored = 0;
    let caughtN = 0;
    for (const r of rs) {
      const ok = r.tally.clean === "ok";
      for (const x of r.regressions) {
        if (!x.applied) continue;
        const m = meta[r.fixture]?.[x.id] ?? { kind: "unknown", shows: "unknown" };
        const hit = ok && caught(x.outcome) ? 1 : 0;
        scored += 1;
        caughtN += hit;
        for (const [bucket, key] of [
          [byKind, m.kind],
          [byShows, m.shows],
        ]) {
          bucket[key] ??= { caught: 0, scored: 0 };
          bucket[key].caught += hit;
          bucket[key].scored += 1;
        }
      }
    }
    rows.push({
      group,
      repos: rs.length,
      caught: caughtN,
      scored,
      rate: scored ? caughtN / scored : null,
      falseAlarms: rs.filter((r) => r.tally.clean !== "ok").length,
      cleanStates: Object.fromEntries(["ok", "flaky", "always-fails", "missing", "not-executable"].map((s) => [s, rs.filter((r) => r.tally.clean === s).length])),
      byKind,
      byShows,
      productChanged: rs.filter((r) => r.productChanged?.length).length,
      medianWallS: rs.some((r) => r.wallMs != null) ? Math.round(median(rs.map((r) => r.wallMs)) / 1000) : null,
      medianTurns: median(rs.map((r) => r.turns)),
      costUsd: rs.some((r) => r.costUsd != null) ? Number(rs.reduce((a, r) => a + (r.costUsd ?? 0), 0).toFixed(2)) : null,
      inputTokens: rs.some((r) => r.inputTokens != null) ? rs.reduce((a, r) => a + (r.inputTokens ?? 0), 0) : null,
      checks: rs.reduce((a, r) => a + (r.checks ?? 0), 0),
      checksProven: rs.reduce((a, r) => a + (r.checksProven ?? 0), 0),
      medianVerifyS: median(rs.map((r) => r.cleanMs)) != null ? Number((median(rs.map((r) => r.cleanMs)) / 1000).toFixed(1)) : null,
    });
  }
  return rows;
}
