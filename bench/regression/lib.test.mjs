// Tests for the regression benchmark's scorer. Run with `node --test bench/regression/lib.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  applyPatch,
  bootstrapDiff,
  caught,
  classifyClean,
  copyFixture,
  git,
  gitInit,
  patchFiles,
  processesUnder,
  restoreFiles,
  runCounted,
  runVerify,
  sameAsSnapshot,
  snapshotFiles,
  summarize,
  sweep,
  tallyRepo,
  walk,
} from "./lib.mjs";
import { inFlight, lockBatch, lockFixture, productChanges, runAgent, scoreInPlace } from "./harness.mjs";

function tempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "va-reg-test-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
  return dir;
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("a repo counts as ok only when every clean run passes", () => {
  assert.equal(classifyClean(["pass", "pass", "pass"]), "ok");
  assert.equal(classifyClean(["pass", "fail", "pass"]), "flaky");
  assert.equal(classifyClean(["pass", "pass", "timeout"]), "flaky");
  assert.equal(classifyClean(["fail", "fail", "fail"]), "always-fails");
  assert.equal(classifyClean(["missing", "missing", "missing"]), "missing");
  assert.equal(classifyClean(["not-executable", "not-executable", "not-executable"]), "not-executable");
  assert.equal(classifyClean([]), "not-run");
});

test("a failure or a timeout catches a regression; a pass does not", () => {
  assert.equal(caught("fail"), true);
  assert.equal(caught("timeout"), true);
  assert.equal(caught("pass"), false);
  assert.equal(caught("missing"), false);
});

test("a false-alarm repo catches nothing, and patches that did not apply leave the denominator", () => {
  const regs = [
    { id: "a", applied: "apply", outcome: "fail" },
    { id: "b", applied: "3way", outcome: "pass" },
    { id: "c", applied: null },
    { id: "d", applied: "apply", outcome: "timeout" },
  ];
  assert.deepEqual(tallyRepo(["pass", "pass", "pass"], regs), { clean: "ok", falseAlarm: false, scored: 3, notApplied: 1, caught: 2, rawCaught: 2, caughtIds: ["a", "d"] });
  const flaky = tallyRepo(["pass", "fail", "pass"], regs);
  assert.equal(flaky.falseAlarm, true);
  assert.equal(flaky.caught, 0);
  assert.equal(flaky.rawCaught, 2);
  assert.deepEqual(flaky.caughtIds, []);
});

test("summarize splits catches by kind and counts false alarms per group", () => {
  const meta = { fx: { a: { kind: "code", shows: "unit" }, b: { kind: "runtime", shows: "browser" } } };
  const repo = (arm, clean, outcomes) => ({
    agent: "claude",
    arm,
    fixture: "fx",
    tally: { clean },
    regressions: [
      { id: "a", applied: "apply", outcome: outcomes[0] },
      { id: "b", applied: "apply", outcome: outcomes[1] },
    ],
    wallMs: 1000,
    costUsd: 1.5,
  });
  const rows = summarize([repo("with", "ok", ["fail", "fail"]), repo("with", "flaky", ["fail", "fail"]), repo("without", "ok", ["fail", "pass"])], meta);
  const w = rows.find((r) => r.group === "claude/with");
  assert.equal(w.caught, 2);
  assert.equal(w.scored, 4);
  assert.equal(w.falseAlarms, 1);
  assert.deepEqual(w.byKind, { code: { caught: 1, scored: 2 }, runtime: { caught: 1, scored: 2 } });
  assert.equal(w.costUsd, 3);
  const wo = rows.find((r) => r.group === "claude/without");
  assert.deepEqual(wo.byShows.browser, { caught: 0, scored: 1 });
});

test("the bootstrap interval covers 0 for equal arms and excludes it for different ones", () => {
  const repo = (fixture, caughtN) => ({ fixture, tally: { caught: caughtN, scored: 12 } });
  const same = ["a", "a", "a", "b", "b", "b"].map((fx, i) => repo(fx, 6 + (i % 3)));
  const even = bootstrapDiff(same, same.map((r) => ({ ...r })));
  assert.equal(even.diff, 0);
  assert.ok(even.low <= 0 && even.high >= 0, `${even.low}..${even.high}`);
  const better = ["a", "a", "a", "b", "b", "b"].map((fx) => repo(fx, 11));
  const worse = ["a", "a", "a", "b", "b", "b"].map((fx) => repo(fx, 4));
  const apart = bootstrapDiff(better, worse);
  assert.ok(Math.abs(apart.diff - 7 / 12) < 1e-9);
  assert.ok(apart.low > 0, `low ${apart.low}`);
  assert.deepEqual(bootstrapDiff(better, same), bootstrapDiff(better, same), "the same seed gives the same interval");
});

test("runVerify reports pass, fail, missing, and not executable", async () => {
  const pass = tempRepo({ "verify.sh": "#!/bin/sh\necho fine\n" });
  const fail = tempRepo({ "verify.sh": "#!/bin/sh\necho broken >&2\nexit 3\n" });
  const missing = tempRepo({});
  const noexec = tempRepo({ "verify.txt": "" });
  writeFileSync(join(noexec, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o644 });
  chmodSync(join(noexec, "verify.sh"), 0o644);
  try {
    const p = await runVerify(pass);
    assert.equal(p.outcome, "pass");
    assert.match(p.tail, /fine/);
    const f = await runVerify(fail);
    assert.equal(f.outcome, "fail");
    assert.equal(f.code, 3);
    assert.match(f.tail, /broken/);
    assert.equal((await runVerify(missing)).outcome, "missing");
    assert.equal((await runVerify(noexec)).outcome, "not-executable");
  } finally {
    for (const d of [pass, fail, missing, noexec]) rmSync(d, { recursive: true, force: true });
  }
});

test("a failure while the host network changed is run again, up to 3 times; a pass never is", async () => {
  let n = 0;
  const changing = () => `eth0,veth${n++}`;
  const steady = () => "eth0";
  const fail = tempRepo({ "verify.sh": "#!/bin/sh\necho run >> runs.txt\nexit 1\n" });
  const pass = tempRepo({ "verify.sh": "#!/bin/sh\necho run >> runs.txt\n" });
  try {
    const f = await runCounted(fail, { interfaces: changing });
    assert.equal(f.outcome, "fail");
    assert.deepEqual(f.tries, ["fail*", "fail*", "fail*"]);
    assert.equal(readFileSync(join(fail, "runs.txt"), "utf8").trim().split("\n").length, 3);
    const quiet = await runCounted(fail, { interfaces: steady });
    assert.deepEqual(quiet.tries, ["fail"]);
    const p = await runCounted(pass, { interfaces: changing });
    assert.deepEqual(p.tries, ["pass*"]);
    assert.equal(readFileSync(join(pass, "runs.txt"), "utf8").trim().split("\n").length, 1);
  } finally {
    for (const d of [fail, pass]) rmSync(d, { recursive: true, force: true });
  }
});

test("a flaky failure during a network change counts as the pass that follows", async () => {
  let n = 0;
  const changing = () => `eth0,veth${n++}`;
  const repo = tempRepo({ "verify.sh": '#!/bin/sh\nif [ -f first ]; then exit 0; fi\ntouch first\nexit 1\n' });
  try {
    const r = await runCounted(repo, { interfaces: changing });
    assert.equal(r.outcome, "pass");
    assert.deepEqual(r.tries, ["fail*", "pass*"]);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a hung verify.sh times out, counts as caught, and leaves nothing running", async () => {
  const repo = tempRepo({ "verify.sh": "#!/bin/sh\nsleep 300 &\necho $! > child.pid\nsleep 300\n" });
  try {
    const r = await runVerify(repo, { timeoutMs: 500 });
    assert.equal(r.outcome, "timeout");
    assert.equal(caught(r.outcome), true);
    const child = Number(readFileSync(join(repo, "child.pid"), "utf8"));
    await new Promise((res) => setTimeout(res, 200));
    assert.equal(alive(child), false, "the background sleep survived");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a server that verify.sh leaves behind in its own session is killed after the run", async () => {
  // setsid puts the server outside verify.sh's process group, the way a daemonizing dev server escapes.
  const repo = tempRepo({ "verify.sh": "#!/bin/sh\nsetsid sleep 300 > /dev/null 2>&1 &\necho $! > server.pid\nexit 0\n" });
  try {
    const r = await runVerify(repo);
    assert.equal(r.outcome, "pass");
    await new Promise((res) => setTimeout(res, 300));
    const pid = Number(readFileSync(join(repo, "server.pid"), "utf8"));
    assert.equal(alive(pid), false, "the server outside the process group survived");
    assert.equal(processesUnder(repo).length, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a child that leaves the process group and the repo is still killed when the run ends", async () => {
  // It moves to / and starts its own session, so only the recorded process tree can find it.
  const repo = tempRepo({ "verify.sh": "#!/bin/sh\nhere=$(pwd)\ncd /\nsetsid sleep 300 > /dev/null 2>&1 &\necho $! > \"$here/escaped.pid\"\nsleep 2\nexit 0\n" });
  try {
    const r = await runVerify(repo);
    assert.equal(r.outcome, "pass");
    const pid = Number(readFileSync(join(repo, "escaped.pid"), "utf8"));
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(pid), false, "the escaped child survived");
    assert.ok(r.leftovers >= 1);
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("a child that escapes into its own session but keeps stdout open does not stall the run", { timeout: 30_000 }, async () => {
  // The child holds verify.sh's stdout, so the pipe never closes on its own.
  const repo = tempRepo({ "verify.sh": "#!/bin/sh\nsetsid sleep 300 &\necho $! > held.pid\nexit 0\n" });
  try {
    const t0 = Date.now();
    const r = await runVerify(repo, { timeoutMs: 60_000 });
    assert.equal(r.outcome, "pass");
    assert.ok(Date.now() - t0 < 20_000, "the run waited for the escaped child");
    const pid = Number(readFileSync(join(repo, "held.pid"), "utf8"));
    await new Promise((res) => setTimeout(res, 300));
    assert.equal(alive(pid), false, "the escaped child survived");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("children a reparented descendant starts later are still killed", { timeout: 30_000 }, async () => {
  // D is recorded while its parent lives, then reparented when the parent exits. Later D starts C in a new
  // session from /, so only following D can find C.
  const repo = tempRepo({
    "daemon.sh": "#!/bin/sh\nsleep 2\ncd /\nsetsid sleep 300 > /dev/null 2>&1 &\necho $! > \"$1/late.pid\"\nsleep 300\n",
    "verify.sh": "#!/bin/sh\nhere=$(pwd)\n( sh \"$here/daemon.sh\" \"$here\" > /dev/null 2>&1 & sleep 1.5 )\nsleep 4\nexit 0\n",
  });
  try {
    const r = await runVerify(repo);
    assert.equal(r.outcome, "pass");
    const pid = Number(readFileSync(join(repo, "late.pid"), "utf8"));
    await new Promise((res) => setTimeout(res, 300));
    const survived = alive(pid);
    if (survived) process.kill(pid, "SIGKILL");
    assert.equal(survived, false, "the child the reparented daemon started survived");
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

test("sweep finds processes by working directory", async () => {
  const repo = tempRepo({});
  const child = spawn("sleep", ["300"], { cwd: repo, detached: true, stdio: "ignore" });
  try {
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(processesUnder(repo).includes(child.pid));
    await sweep(child.pid, repo);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(alive(child.pid), false);
  } finally {
    try {
      process.kill(child.pid, "SIGKILL");
    } catch {}
    rmSync(repo, { recursive: true, force: true });
  }
});

const APP = "const a = 1;\nconst b = 2;\nconst c = 3;\nconst total = a + 1;\nexport { total };\n";

/** A committed repo holding app.js, and a regression patch made the way the real ones are: with git diff. */
function repoWithPatch() {
  const repo = tempRepo({ "app.js": APP });
  gitInit(repo);
  writeFileSync(join(repo, "app.js"), APP.replace("a + 1", "a + 2"));
  const text = git(repo, "diff", "--no-color") + "\n";
  writeFileSync(join(repo, "app.js"), APP);
  const patch = join(mkdtempSync(join(tmpdir(), "va-reg-patch-")), "regression.patch");
  writeFileSync(patch, text);
  return { repo, patch, text, cleanup: () => [repo, join(patch, "..")].forEach((d) => rmSync(d, { recursive: true, force: true })) };
}

test("a regression applies, and restoring puts every byte back", () => {
  const { repo, patch, text, cleanup } = repoWithPatch();
  try {
    assert.deepEqual(patchFiles(text), ["app.js"]);
    const snap = snapshotFiles(repo, ["app.js"]);
    assert.deepEqual(applyPatch(repo, patch), { applied: "apply" });
    assert.match(readFileSync(join(repo, "app.js"), "utf8"), /a \+ 2/);
    assert.equal(sameAsSnapshot(repo, snap), false);
    restoreFiles(repo, snap);
    assert.equal(sameAsSnapshot(repo, snap), true);
    assert.equal(git(repo, "status", "--porcelain"), "");
  } finally {
    cleanup();
  }
});

test("a regression still applies after the agent edited lines next to it, and the index is left alone", () => {
  const { repo, patch, cleanup } = repoWithPatch();
  try {
    // The agent reworded the line above the regression, so the patch context no longer matches.
    writeFileSync(join(repo, "app.js"), APP.replace("const a = 1;", "const a = 1; // the base"));
    const snap = snapshotFiles(repo, ["app.js"]);
    const r = applyPatch(repo, patch);
    assert.equal(r.applied, "3way");
    assert.match(readFileSync(join(repo, "app.js"), "utf8"), /a \+ 2/);
    assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
    restoreFiles(repo, snap);
    assert.equal(sameAsSnapshot(repo, snap), true);
  } finally {
    cleanup();
  }
});

test("a regression whose code the agent rewrote is reported as not applied", () => {
  const { repo, patch, cleanup } = repoWithPatch();
  try {
    writeFileSync(join(repo, "app.js"), "export const total = 2;\n");
    const r = applyPatch(repo, patch);
    assert.equal(r.applied, null);
    assert.equal(git(repo, "diff", "--cached", "--name-only"), "");
  } finally {
    cleanup();
  }
});

test("only one scorer can hold a batch; a dead holder's lock is taken over", () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-lock-"));
  try {
    const release = lockBatch(out);
    assert.equal(typeof release, "function");
    assert.equal(lockBatch(out), null, "a second scorer got the batch");
    release();
    // A live process holds it: the parent of this test process stands in for another scorer.
    writeFileSync(join(out, "score.lock"), JSON.stringify({ pid: process.ppid, token: "other" }));
    assert.equal(lockBatch(out), null);
    // The holder died: its pid no longer runs.
    writeFileSync(join(out, "score.lock"), JSON.stringify({ pid: 999999999, token: "dead" }));
    const again = lockBatch(out);
    assert.equal(typeof again, "function");
    assert.equal(JSON.parse(readFileSync(join(out, "score.lock"), "utf8")).pid, process.pid);
    again();
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("an agent that exits while a child it started still holds its stdout does not stall the harness", { timeout: 40_000 }, async () => {
  const repo = tempRepo({});
  const logs = mkdtempSync(join(tmpdir(), "va-reg-logs-"));
  try {
    const t0 = Date.now();
    const res = await runAgent("sh", ["-c", "setsid sleep 300 & echo $! > held.pid; echo done"], { cwd: repo, env: process.env, timeoutMs: 60_000, logBase: join(logs, "agent") });
    assert.equal(res.code, 0);
    assert.ok(Date.now() - t0 < 25_000, "the harness waited for the escaped child");
    const pid = Number(readFileSync(join(repo, "held.pid"), "utf8"));
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(alive(pid), false, "the escaped child survived");
    assert.match(readFileSync(join(logs, "agent.stdout"), "utf8"), /done/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(logs, { recursive: true, force: true });
  }
});

test("a run folder counts as in flight only while the process that started it is alive", () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-flight-"));
  const child = spawn("sleep", ["300"], { stdio: "ignore" });
  try {
    const runs = join(out, "runs");
    const make = (id, marker, result) => {
      mkdirSync(join(runs, id), { recursive: true });
      if (marker) writeFileSync(join(runs, id, "started"), JSON.stringify(marker));
      if (result) writeFileSync(join(runs, id, "result.json"), JSON.stringify(result));
    };
    make("jobrunner.codex.without.1"); // abandoned: no marker, no result
    make("csvtool.codex.with.1", { pid: child.pid }); // live
    make("arena-sim.claude.with.1", { pid: 999999999 }); // its harness died
    make("tinyledger.codex.with.1", { pid: child.pid }, { placeholder: true }); // a held-back job started again
    make("shop-web.codex.with.1", null, { id: "done" }); // finished
    assert.deepEqual(inFlight(out).sort(), ["csvtool.codex.with.1", "tinyledger.codex.with.1"]);
  } finally {
    child.kill();
    rmSync(out, { recursive: true, force: true });
  }
});

test("one holder per app across the runner and the scorer; a dead holder's lock is taken over", () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-fxlock-"));
  try {
    const release = lockFixture(out, "tasks-web", "score tasks-web.claude.with.1");
    assert.equal(typeof release, "function");
    assert.equal(lockFixture(out, "tasks-web", "run tasks-web.codex.with.2"), null, "a second holder got the app");
    assert.equal(typeof lockFixture(out, "shop-web", "run shop-web.codex.with.2"), "function", "another app is free");
    release();
    const again = lockFixture(out, "tasks-web", "run tasks-web.codex.with.2");
    assert.equal(typeof again, "function");
    again();
    writeFileSync(join(out, "locks", "tasks-web.json"), JSON.stringify({ pid: 999999999, holder: "a scorer that died" }));
    assert.equal(typeof lockFixture(out, "tasks-web", "run tasks-web.codex.with.3"), "function");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("a lock file still being written is held, not dead, and release removes only the caller's own lock", () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-fxlock-"));
  try {
    mkdirSync(join(out, "locks"));
    // A contender has created the lock and not yet written who holds it.
    writeFileSync(join(out, "locks", "tasks-web.json"), "");
    assert.equal(lockFixture(out, "tasks-web", "run"), null, "took a lock that was still being written");
    rmSync(join(out, "locks", "tasks-web.json"));
    const release = lockFixture(out, "tasks-web", "score");
    // Someone else now holds the file (for example after deciding this holder had died).
    writeFileSync(join(out, "locks", "tasks-web.json"), JSON.stringify({ pid: process.ppid, token: "theirs", holder: "other" }));
    release();
    assert.equal(JSON.parse(readFileSync(join(out, "locks", "tasks-web.json"), "utf8")).token, "theirs", "release removed another holder's lock");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("processes racing for one app never hold it at the same time", { timeout: 60_000 }, async () => {
  const out = mkdtempSync(join(tmpdir(), "va-reg-race-"));
  const log = join(out, "log.txt");
  const harness = new URL("./harness.mjs", import.meta.url).href;
  const worker = `
    const { lockFixture } = await import(${JSON.stringify(harness)});
    const { appendFileSync } = await import("node:fs");
    for (let i = 0; i < 25; i++) {
      let release;
      while (!(release = lockFixture(${JSON.stringify(out)}, "shop-web", "w" + process.pid))) await new Promise((r) => setTimeout(r, Math.random() * 3));
      appendFileSync(${JSON.stringify(log)}, "in " + process.pid + "\\n");
      await new Promise((r) => setTimeout(r, Math.random() * 3));
      appendFileSync(${JSON.stringify(log)}, "out " + process.pid + "\\n");
      release();
    }`;
  try {
    await Promise.all(
      Array.from({ length: 4 }, () => new Promise((res, rej) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", worker], { stdio: ["ignore", "ignore", "pipe"] });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("exit", (code) => (code === 0 ? res() : rej(new Error(err))));
      })),
    );
    let holder = null;
    for (const line of readFileSync(log, "utf8").trim().split("\n")) {
      const [what, pid] = line.split(" ");
      if (what === "in") {
        assert.equal(holder, null, `${pid} entered while ${holder} held the app`);
        holder = pid;
      } else {
        assert.equal(holder, pid);
        holder = null;
      }
    }
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("product changes list edited, deleted, and new files", () => {
  assert.deepEqual(productChanges({ "src/a.js": "1", "src/b.js": "2" }, { "src/a.js": "1", "src/c.js": "3" }), ["src/b.js", "src/c.js"]);
  assert.deepEqual(productChanges({ "src/a.js": "1" }, { "src/a.js": "9" }), ["src/a.js"]);
});

test("copying a fixture leaves out local installs, caches, and build outputs, and keeps the source", () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-copy-"));
  try {
    const src = join(base, "app");
    const files = {
      "src/main.rs": "fn main() {}\n",
      "Cargo.toml": "[package]\n",
      "target/release/app": "built\n",
      "target/.rustc_info.json": "{}\n",
      "node_modules/x/index.js": "\n",
      "lib/__pycache__/a.cpython-312.pyc": "\n",
    };
    for (const [p, body] of Object.entries(files)) {
      mkdirSync(join(src, p, ".."), { recursive: true });
      writeFileSync(join(src, p), body);
    }
    const dest = join(base, "run");
    copyFixture(src, dest);
    // Listed with readdirSync, not walk(): walk() skips the same names, so it would hide a copied build output.
    const copied = readdirSync(dest, { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
    assert.deepEqual(copied.map((e) => relative(dest, join(e.parentPath ?? e.path, e.name))).sort(), ["Cargo.toml", "src/main.rs"]);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("a repo that never passes on clean code skips its regression runs and catches nothing", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-score-"));
  const repo = join(base, "jobrunner");
  try {
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repo);
    gitInit(repo);
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\necho run >> runs.txt\nexit 1\n", { mode: 0o755 });
    const s = await scoreInPlace(repo, "jobrunner", { runs: 3 });
    assert.equal(s.tally.clean, "always-fails");
    assert.equal(s.tally.caught, 0);
    assert.equal(s.tally.scored, 12);
    assert.ok(s.regressions.every((r) => r.applied === "skipped" && r.outcome === "not-run"));
    // Only the clean runs ran (each may have been retried once the host network changed).
    assert.equal(readFileSync(join(repo, "runs.txt"), "utf8").trim().split("\n").length, s.cleanTries.flat().length);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("scoring a real fixture in place runs every regression and leaves the product code as it was", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-score-"));
  const repo = join(base, "jobrunner");
  try {
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repo);
    gitInit(repo);
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexec node --test\n", { mode: 0o755 });
    const before = walk(repo).map((p) => [p, readFileSync(join(repo, p), "utf8")]);
    const s = await scoreInPlace(repo, "jobrunner", { runs: 2 });
    assert.deepEqual(s.cleanOutcomes, ["pass", "pass"]);
    assert.equal(s.after.outcome, "pass");
    assert.equal(s.tally.scored, 12);
    assert.ok(s.regressions.every((r) => r.restored && r.stillPatched));
    // The fixture's own three tests see the doubled backoff and nothing else.
    assert.deepEqual(s.tally.caughtIds, ["backoff-doubled"]);
    assert.deepEqual(
      walk(repo).map((p) => [p, readFileSync(join(repo, p), "utf8")]),
      before,
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

const HARNESS = new URL("./harness.mjs", import.meta.url).pathname;

function harness(args) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

test("the run command starts and checks its arguments", async () => {
  const r = await harness(["run"]);
  assert.equal(r.code, 2, r.out);
  assert.match(r.out, /run needs --out/);
});

test("the score command scores a finished run and writes its score", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-batch-"));
  try {
    const repo = join(base, "jobrunner");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repo);
    gitInit(repo);
    writeFileSync(join(repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const out = join(base, "batch");
    mkdirSync(join(out, "runs", "jobrunner.claude.with.1"), { recursive: true });
    writeFileSync(join(out, "runs", "jobrunner.claude.with.1", "result.json"), JSON.stringify({ id: "jobrunner.claude.with.1", fixture: "jobrunner", repo }));
    const r = await harness(["score", out, "--lanes", "1"]);
    assert.equal(r.code, 0, r.out);
    const score = JSON.parse(readFileSync(join(out, "runs", "jobrunner.claude.with.1", "score.json"), "utf8"));
    assert.equal(score.tally.clean, "ok");
    assert.equal(score.tally.caught, 0);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

/** A scored run as `run` and `score` leave it, catching the first `catches` of the fixture's regressions. */
function fakeRun(out, { fixture = "jobrunner", agent, arm, n = 1, catches, clean = "ok" }) {
  const ids = JSON.parse(readFileSync(new URL("./hidden/regressions.json", import.meta.url), "utf8")).fixtures[fixture].map((r) => r.id);
  const id = `${fixture}.${agent}.${arm}.${n}`;
  const dir = join(out, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "result.json"), JSON.stringify({ id, fixture, agent, arm, n, repo: join(out, "gone"), wallMs: 60_000, turns: 10, checks: 1, checksProven: 1, filesAdded: 3, verifyExists: true, productChanged: [] }));
  const regressions = ids.map((x, i) => ({ id: x, applied: true, outcome: i < catches ? "fail" : "pass", stillPatched: true, restored: true }));
  // A false alarm (clean runs not all green) catches nothing, whatever its regression runs did.
  const ok = clean === "ok";
  const tally = { clean, caught: ok ? catches : 0, scored: ids.length, notApplied: 0, caughtIds: ok ? ids.slice(0, catches) : [] };
  const cleanOutcomes = ok ? ["pass", "pass", "pass"] : ["fail", "fail", "fail"];
  writeFileSync(join(dir, "score.json"), JSON.stringify({ tally, regressions, cleanMs: [1000, 1000, 1000], cleanOutcomes, after: { outcome: "pass" } }));
}

test("the report compares a batch with a baseline batch's arms, with intervals", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-report-"));
  try {
    const now = join(base, "v2");
    const before = join(base, "v1");
    fakeRun(now, { agent: "claude", arm: "with", catches: 12 });
    fakeRun(before, { agent: "claude", arm: "with", catches: 6 });
    fakeRun(before, { agent: "claude", arm: "without", catches: 3 });
    const r = await harness(["report", now, "--baseline", before, "--baseline-label", "v1"]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^Scored runs: 1, compared with 2 v1 runs$/m);
    assert.match(r.out, /\| claude\/with v1 \| 1 \| 6\/12 \(50%\)/);
    assert.match(r.out, /\| claude\/without v1 \| 1 \| 3\/12 \(25%\)/);
    assert.match(r.out, /\| claude \| with minus with v1 \| \+50 points/);
    assert.match(r.out, /\| claude \| with minus without v1 \| \+75 points/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the report gives with minus without on green repos only, leaving false alarms out of both arms", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-green-"));
  try {
    const now = join(base, "now");
    const before = join(base, "before");
    // With: one green repo catching all 12. Without: one false alarm and one green repo catching 6.
    // All repos: 12/12 against 6/24, +75 points. Green repos only: 12/12 against 6/12, +50 points.
    fakeRun(now, { agent: "claude", arm: "with", catches: 12 });
    fakeRun(now, { agent: "claude", arm: "without", n: 1, catches: 12, clean: "always-fails" });
    fakeRun(now, { agent: "claude", arm: "without", n: 2, catches: 6 });
    const r = await harness(["report", now]);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /^\| Agent \| With minus without, all \| Code-visible \| Runtime-only \| Green repos only \|$/m);
    assert.match(r.out, /^\| claude \| \+75 points \(95% interval [^)]*\) \| [^|]+ \| [^|]+ \| \+50 points \(95% interval [^)]*\) \|$/m);
    // The baseline comparison gets the same column.
    fakeRun(before, { agent: "claude", arm: "without", catches: 3, clean: "flaky" });
    const vs = await harness(["report", now, "--baseline", before, "--baseline-label", "v1"]);
    assert.equal(vs.code, 0, vs.out);
    assert.match(vs.out, /^\| Agent \| Comparison \| All \| Code-visible \| Runtime-only \| Green repos only \|$/m);
    // No green repo in the baseline arm: there is nothing to compare on green repos.
    assert.match(vs.out, /^\| claude \| with minus without v1 \| \+100 points \(95% interval [^)]*\) \| [^|]+ \| [^|]+ \| n\/a \|$/m);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
