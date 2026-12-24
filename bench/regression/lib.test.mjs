// Tests for the regression benchmark's scorer. Run with `node --test bench/regression/lib.test.mjs`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  applyPatch,
  bootstrapDiff,
  caught,
  chmodTreeWritable,
  classifyClean,
  cleanupProcessesUnder,
  clearPythonBytecodeCaches,
  copyFixture,
  git,
  gitInit,
  hasSymlinkAncestor,
  isApplied,
  isTampered,
  patchFiles,
  processesUnder,
  processStartTime,
  processStateAndStart,
  regressionCaught,
  restoreFiles,
  RUN_TOKEN_ENV,
  runCounted,
  runVerify,
  safeSignalProcessGroup,
  sameAsSnapshot,
  snapshotFiles,
  summarize,
  sweep,
  tallyRepo,
  trackTree,
  walk,
} from "./lib.mjs";
import { acquireLock, inFlight, lockBatch, lockFixture, persistSurvivors, probeVersion, productChanges, recoverFixtureVerifiers, reserveRunSlot, runAgent, scoreInPlace } from "./harness.mjs";

function tempRepo(files) {
  const dir = mkdtempSync(join(tmpdir(), "va-reg-test-"));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
  return dir;
}

// Some parents use file existence as the ready signal. Publish a complete
// record in one rename so they never see empty JSON or a partial PID.
function publishPythonFile(path, expression, indent = "") {
  return [
    `meta = ${JSON.stringify(path)}`,
    `with open(meta + '.tmp', 'w') as f: f.write(${expression})`,
    "os.replace(meta + '.tmp', meta)",
  ].join("\n" + indent);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// R49 #5: Identity-verified test teardown helper: tracks `(pid, start)` at spawn/discovery time, unregisters
// reaped children on `exit`, and verifies `processStartTime(pid) === start` before sending any signal.
function createPidGuard() {
  const tracked = new Map();
  const track = (pid, { start = processStartTime(pid), group = false } = {}) => {
    if (!Number.isInteger(pid) || pid <= 1 || !start) return null;
    tracked.set(pid, { start, group });
    return start;
  };
  const trackChild = (child, { group = true } = {}) => {
    if (!child?.pid) return null;
    const start = track(child.pid, { group });
    child.once("exit", () => tracked.delete(child.pid));
    return start;
  };
  const killPid = (pid, { group } = {}) => {
    const entry = tracked.get(pid);
    if (!entry) return false;
    tracked.delete(pid);
    if (processStartTime(pid) !== entry.start) return false;
    if (group ?? entry.group) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }
    if (processStartTime(pid) === entry.start) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
    return true;
  };
  const reapChild = async (child) => {
    if (!child?.pid) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      tracked.delete(child.pid);
      return;
    }
    const done = new Promise((res) => {
      if (child.exitCode !== null || child.signalCode !== null) return res();
      child.once("exit", res);
    });
    if (!tracked.has(child.pid)) track(child.pid, { group: true });
    killPid(child.pid);
    await done;
  };
  const terminate = async (pid) => {
    const entry = tracked.get(pid);
    if (!entry) return;
    killPid(pid);
    for (let i = 0; i < 40 && processStartTime(pid) === entry.start && alive(pid); i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
  };
  const cleanupAll = () => {
    for (const pid of [...tracked.keys()]) killPid(pid);
  };
  return { track, trackChild, killPid, reapChild, terminate, cleanupAll };
}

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

test("a false-alarm repo catches nothing, patches that did not apply stay in the frozen denominator, and tampered runs do not count", () => {
  const regs = [
    { id: "a", applied: "apply", outcome: "fail", stillPatched: true, restored: true },
    { id: "b", applied: "3way", outcome: "pass", stillPatched: true, restored: true },
    { id: "c", applied: null },
    { id: "d", applied: "apply", outcome: "timeout", stillPatched: true, restored: true },
  ];
  assert.deepEqual(tallyRepo(["pass", "pass", "pass"], regs), {
    clean: "ok",
    falseAlarm: false,
    scored: 4,
    appliedScored: 3,
    notApplied: 1,
    tampered: 0,
    caught: 2,
    caughtByFail: 1,
    caughtByTimeout: 1,
    rawCaught: 2,
    caughtIds: ["a", "d"],
  });
  const flaky = tallyRepo(["pass", "fail", "pass"], regs);
  assert.equal(flaky.falseAlarm, true);
  assert.equal(flaky.caught, 0);
  assert.equal(flaky.caughtByFail, 0);
  assert.equal(flaky.caughtByTimeout, 0);
  assert.equal(flaky.rawCaught, 2);
  assert.deepEqual(flaky.caughtIds, []);

  // A verify.sh that undoes the regression patch (stillPatched === false) or fails restoration cannot count as caught.
  const tamperedRegs = [
    { id: "a", applied: "apply", outcome: "fail", stillPatched: false, restored: true },
    { id: "b", applied: "apply", outcome: "timeout", stillPatched: true, restored: false },
    { id: "c", applied: "apply", outcome: "fail", stillPatched: true, restored: true },
    { id: "d", applied: "skipped", outcome: "not-run" },
  ];
  assert.equal(regressionCaught(tamperedRegs[0]), false);
  assert.equal(regressionCaught(tamperedRegs[1]), false);
  assert.equal(regressionCaught(tamperedRegs[2]), true);
  assert.equal(regressionCaught(tamperedRegs[3]), false);
  assert.equal(isApplied(tamperedRegs[3]), false);
  assert.equal(isTampered(tamperedRegs[0]), true);
  assert.equal(isTampered(tamperedRegs[1]), true);
  assert.equal(isTampered(tamperedRegs[2]), false);
  const t = tallyRepo(["pass", "pass", "pass"], tamperedRegs);
  assert.equal(t.scored, 4);
  assert.equal(t.appliedScored, 3);
  assert.equal(t.tampered, 2);
  assert.equal(t.caught, 1);
  assert.deepEqual(t.caughtIds, ["c"]);
});

test("summarize keeps frozen denominators on patch conflicts and excludes tampered catches", () => {
  const meta = {
    fx: {
      a: { kind: "code", shows: "unit" },
      b: { kind: "runtime", shows: "browser" },
      c: { kind: "runtime", shows: "concurrency" },
      d: { kind: "code", shows: "api" },
    },
  };
  const repo = {
    agent: "codex",
    arm: "cli-skill",
    fixture: "fx",
    tally: { clean: "ok" },
    regressions: [
      { id: "a", applied: "apply", outcome: "fail", stillPatched: true, restored: true },
      { id: "b", applied: null },
      { id: "c", applied: "apply", outcome: "fail", stillPatched: false, restored: true },
      { id: "d", applied: "apply", outcome: "timeout", stillPatched: true, restored: true },
    ],
    wallMs: 2000,
    inputTokens: 10000,
    cachedInputTokens: 7000,
    uncachedInputTokens: 3000,
    outputTokens: 500,
    vaCliCalls: 4,
    npxVaCalls: 0,
    mcpCalls: 0,
    skillLoaded: true,
    usesVa: false,
  };
  const [row] = summarize([repo], meta);
  assert.equal(row.scored, 4);
  assert.equal(row.appliedScored, 3);
  assert.equal(row.notApplied, 1);
  assert.equal(row.tampered, 1);
  assert.equal(row.caught, 2);
  assert.equal(row.caughtByFail, 1);
  assert.equal(row.caughtByTimeout, 1);
  assert.equal(row.rate, 0.5);
  assert.equal(row.cachedInputTokens, 7000);
  assert.equal(row.uncachedInputTokens, 3000);
  assert.equal(row.outputTokens, 500);
  assert.equal(row.vaCliCalls, 4);
  assert.equal(row.npxVaCalls, 0);
  assert.equal(row.skillLoaded, 1);
  assert.equal(row.usesVa, 0);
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
    "daemon.sh": "#!/bin/sh\nsleep 2\ncd /\nsetsid sleep 300 > /dev/null 2>&1 &\nPID=$!\nSTART=$(awk '{print $22}' \"/proc/$PID/stat\" 2>/dev/null || true)\nprintf '%s %s\\n' \"$PID\" \"$START\" > \"$1/late.pid\"\nsleep 300\n",
    "verify.sh": "#!/bin/sh\nhere=$(pwd)\n( sh \"$here/daemon.sh\" \"$here\" > /dev/null 2>&1 & sleep 1.5 )\nsleep 4\nexit 0\n",
  });
  const pidGuard = createPidGuard();
  try {
    const r = await runVerify(repo);
    assert.equal(r.outcome, "pass");
    const [pidStr, startStr] = readFileSync(join(repo, "late.pid"), "utf8").trim().split(/\s+/);
    const pid = Number(pidStr);
    if (startStr) pidGuard.track(pid, { start: startStr });
    await new Promise((res) => setTimeout(res, 300));
    const survived = alive(pid);
    if (survived) pidGuard.killPid(pid);
    assert.equal(survived, false, "the child the reparented daemon started survived");
  } finally {
    pidGuard.cleanupAll();
    rmSync(repo, { recursive: true, force: true });
  }
});

test("sweep finds processes by working directory", async () => {
  const repo = tempRepo({});
  const pidGuard = createPidGuard();
  const child = spawn("sleep", ["300"], { cwd: repo, detached: true, stdio: "ignore" });
  pidGuard.trackChild(child, { group: false });
  try {
    await new Promise((res) => setTimeout(res, 100));
    assert.ok(processesUnder(repo).includes(child.pid));
    await sweep(child.pid, repo);
    await new Promise((res) => setTimeout(res, 100));
    assert.equal(alive(child.pid), false);
  } finally {
    pidGuard.cleanupAll();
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

function harness(args, env = process.env) {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [HARNESS, ...args], { stdio: ["ignore", "pipe", "pipe"], env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    child.on("close", (code) => resolveRun({ code, out }));
  });
}

test("CLI argument validation fails fast with exit 2 before playwright checks or creating batch dirs", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-val-"));
  const out = join(base, "should-not-exist");
  try {
    for (const [args, pattern] of [
      [["run"], /run needs --out/],
      [["check", "--set", "bogus"], /Unknown fixture set/],
      [["check", "--fixtures", "nonexistent"], /has no fixture nonexistent/],
      [["run", "--out", out, "--agents", "bogus"], /Unknown --agents/],
      [["run", "--out", out, "--arms", "bogus"], /Unknown --arms/],
      [["run", "--out", out, "--arms", "cli-skill,cli-skill"], /Duplicate --arms/],
      [["run", "--out", out, "--runs", "0"], /--runs must be a positive integer/],
      [["run", "--out", out, "--parallel", "abc"], /--parallel must be a positive integer/],
      [["run", "--out", out, "--timeout-min", "0"], /--timeout-min must be a positive number/],
      [["run", "--out", out, "--timeout-min", "36000"], /--timeout-min must be at most/],
      [["run", "--out", out, "--max-budget-usd=-5"], /--max-budget-usd must be a positive number/],
      [["run", "--out", out, "--codex-sandbox", "bogus"], /Unknown --codex-sandbox/],
      [["run", "--out", out, "--codex-sandbox="], /Unknown --codex-sandbox/],
      [["run", "--out", out, "--claude-effort", "bogus"], /Unknown --claude-effort/],
      [["run", "--out", out, "--claude-effort="], /Unknown --claude-effort/],
      [["run", "--out", out, "--codex-effort", "bogus"], /Unknown --codex-effort/],
      [["run", "--out", out, "--codex-effort="], /Unknown --codex-effort/],
      [["run", "--out", out, "--va="], /--va cannot be empty/],
      [["score", out, "--lanes", "0"], /--lanes must be a positive integer/],
      [["score", out, "--only="], /--only cannot be empty/],
    ]) {
      const r = await harness(args);
      assert.equal(r.code, 2, `${args.join(" ")} -> ${r.out}`);
      assert.match(r.out, pattern, `${args.join(" ")} -> ${r.out}`);
    }
    assert.equal(readdirSync(base).length, 0, "no batch dir or lock file was created on invalid flags");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the score command scores ./verify.sh WITHOUT va on PATH even if a global bin dir on PATH contains va alongside other tools", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-nova-"));
  try {
    const fakeVaBin = join(base, "fake-home", ".local", "share", "verifyanything", "bin");
    mkdirSync(fakeVaBin, { recursive: true });
    writeFileSync(join(fakeVaBin, "va"), "#!/bin/sh\necho fake-va\nexit 0\n", { mode: 0o755 });

    // Simulate a globally installed `va` inside a shared bin dir alongside another needed tool (`bench-helper`),
    // plus a relative PATH entry (`local-tools`) pointing at a repo-local `va` executable (S13).
    const sharedBin = join(base, "global-bin");
    mkdirSync(sharedBin, { recursive: true });
    writeFileSync(join(sharedBin, "va"), "#!/bin/sh\necho global-va\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(sharedBin, "bench-helper"), "#!/bin/sh\necho helper-ok\nexit 0\n", { mode: 0o755 });

    const repoVa = join(base, "jobrunner-va");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoVa);
    gitInit(repoVa);
    mkdirSync(join(repoVa, "local-tools"), { recursive: true });
    writeFileSync(join(repoVa, "local-tools", "va"), "#!/bin/sh\necho repo-local-va\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repoVa, "verify.sh"), "#!/bin/sh\nva --version\n", { mode: 0o755 });

    const repoHelper = join(base, "jobrunner-helper");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoHelper);
    gitInit(repoHelper);
    writeFileSync(join(repoHelper, "verify.sh"), "#!/bin/sh\nbench-helper\n", { mode: 0o755 });

    const out = join(base, "batch");
    mkdirSync(join(out, "runs", "jobrunner.claude.cli-skill.1"), { recursive: true });
    mkdirSync(join(out, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(out, "runs", "jobrunner.claude.cli-skill.1", "result.json"),
      JSON.stringify({
        id: "jobrunner.claude.cli-skill.1",
        fixture: "jobrunner",
        repo: repoVa,
        runHome: join(base, "fake-home"),
        pathPrefix: fakeVaBin,
        usesVa: true,
      }),
    );
    writeFileSync(
      join(out, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({
        id: "jobrunner.claude.without.1",
        fixture: "jobrunner",
        repo: repoHelper,
      }),
    );
    const r = await harness(["score", out, "--lanes", "1"], { ...process.env, PATH: `local-tools:${fakeVaBin}:${sharedBin}:${process.env.PATH}` });
    assert.equal(r.code, 0, r.out);
    const scoreVa = JSON.parse(readFileSync(join(out, "runs", "jobrunner.claude.cli-skill.1", "score.json"), "utf8"));
    assert.equal(scoreVa.tally.clean, "always-fails", "verify.sh calling global or managed va must fail during scoring");
    assert.equal(scoreVa.tally.caught, 0);
    const scoreHelper = JSON.parse(readFileSync(join(out, "runs", "jobrunner.claude.without.1", "score.json"), "utf8"));
    assert.equal(scoreHelper.tally.clean, "ok", "sibling executables in the shared global bin dir must remain usable");

    // S17: When every PATH entry is relative and dropped, filtered PATH must use an empty absolute dir, NOT ""
    // (POSIX shells treat PATH="" as ".", which would run a repo-local `./va`).
    const repoDotVa = join(base, "jobrunner-dotva");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoDotVa);
    gitInit(repoDotVa);
    writeFileSync(join(repoDotVa, "va"), "#!/bin/sh\necho cwd-va\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repoDotVa, "verify.sh"), "#!/bin/sh\nva --version\n", { mode: 0o755 });
    const outEmpty = join(base, "batch-empty-path");
    mkdirSync(join(outEmpty, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outEmpty, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoDotVa }),
    );
    const rEmpty = await harness(["score", outEmpty, "--lanes", "1"], { ...process.env, PATH: "../../../../usr/bin" });
    assert.equal(rEmpty.code, 0, rEmpty.out);
    const scoreDotVa = JSON.parse(readFileSync(join(outEmpty, "runs", "jobrunner.claude.without.1", "score.json"), "utf8"));
    assert.equal(scoreDotVa.tally.clean, "always-fails", "empty filtered PATH must never fall back to '.' and run repo-local va");

    // R21 #2: Inherited shell startup overrides (`BASH_ENV`, `ENV`, exported `BASH_FUNC_va%%`) must be stripped during
    // scoring so a Bash `./verify.sh` cannot regain ambient `va` via startup scripts or exported shell functions.
    const bashEnvFile = join(base, "poison-bash-env.sh");
    writeFileSync(bashEnvFile, `export PATH=${JSON.stringify(fakeVaBin)}:"$PATH"\n`);
    const repoBashEnv = join(base, "jobrunner-bashenv");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoBashEnv);
    gitInit(repoBashEnv);
    writeFileSync(join(repoBashEnv, "verify.sh"), "#!/usr/bin/env bash\nva --version\n", { mode: 0o755 });
    const outBashEnv = join(base, "batch-bashenv");
    mkdirSync(join(outBashEnv, "runs", "jobrunner.claude.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(outBashEnv, "runs", "jobrunner.claude.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.cli-skill.1", fixture: "jobrunner", repo: repoBashEnv }),
    );
    const rBashEnv = await harness(["score", outBashEnv, "--lanes", "1"], {
      ...process.env,
      BASH_ENV: bashEnvFile,
      ENV: bashEnvFile,
      "BASH_FUNC_va%%": "() { echo func-va; return 0; }",
    });
    assert.equal(rBashEnv.code, 0, rBashEnv.out);
    const scoreBashEnv = JSON.parse(readFileSync(join(outBashEnv, "runs", "jobrunner.claude.cli-skill.1", "score.json"), "utf8"));
    assert.equal(scoreBashEnv.tally.clean, "always-fails", "BASH_ENV / BASH_FUNC_* must not restore ambient va during scoring");

    // R22 #1 & #8: A host login-shell profile (~/.bash_profile) restoring `va` onto PATH must NOT leak into
    // `bash -lc 'va --version'` during scoring, while unrelated env vars like `ENVIRONMENT=ci` MUST survive.
    const loginHome = join(base, "login-home");
    mkdirSync(loginHome, { recursive: true });
    writeFileSync(join(loginHome, ".bash_profile"), `export PATH=${JSON.stringify(fakeVaBin)}:"$PATH"\n`);
    writeFileSync(join(loginHome, ".profile"), `export PATH=${JSON.stringify(fakeVaBin)}:"$PATH"\n`);
    const repoLoginShell = join(base, "jobrunner-loginshell");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoLoginShell);
    gitInit(repoLoginShell);
    writeFileSync(join(repoLoginShell, "verify.sh"), "#!/usr/bin/env bash\nbash -lc 'va --version'\n", { mode: 0o755 });
    const repoEnvVar = join(base, "jobrunner-envvar");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoEnvVar);
    gitInit(repoEnvVar);
    writeFileSync(join(repoEnvVar, "verify.sh"), '#!/bin/sh\n[ "$ENVIRONMENT" = "ci" ]\n', { mode: 0o755 });
    const outLogin = join(base, "batch-login");
    mkdirSync(join(outLogin, "runs", "jobrunner.claude.cli-skill.1"), { recursive: true });
    mkdirSync(join(outLogin, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outLogin, "runs", "jobrunner.claude.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.cli-skill.1", fixture: "jobrunner", repo: repoLoginShell }),
    );
    writeFileSync(
      join(outLogin, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoEnvVar }),
    );
    const rLogin = await harness(["score", outLogin, "--lanes", "1"], {
      ...process.env,
      HOME: loginHome,
      ENVIRONMENT: "ci",
    });
    assert.equal(rLogin.code, 0, rLogin.out);
    assert.equal(
      JSON.parse(readFileSync(join(outLogin, "runs", "jobrunner.claude.cli-skill.1", "score.json"), "utf8")).tally.clean,
      "always-fails",
      "login-shell .bash_profile in host HOME must not restore va during scoring",
    );
    assert.equal(
      JSON.parse(readFileSync(join(outLogin, "runs", "jobrunner.claude.without.1", "score.json"), "utf8")).tally.clean,
      "ok",
      "ENVIRONMENT=ci must not be stripped by shell startup env filter",
    );

    // R22 #5: Host global Git core.hooksPath must NEVER execute hooks during freshFixture / gitInit.
    const hooksDir = join(base, "global-hooks");
    const hookHome = join(base, "hook-home");
    mkdirSync(hooksDir, { recursive: true });
    mkdirSync(hookHome, { recursive: true });
    writeFileSync(join(hooksDir, "pre-commit"), "#!/bin/sh\necho HOOK_RAN > hook-marker.txt\n", { mode: 0o755 });
    writeFileSync(join(hookHome, ".gitconfig"), `[core]\n\thooksPath = ${hooksDir}\n`);
    const probeScript = `
      const { freshFixture } = await import(${JSON.stringify(new URL("./harness.mjs", import.meta.url).href)});
      const { existsSync, rmSync } = await import("node:fs");
      const { join } = await import("node:path");
      const fx = freshFixture("jobrunner");
      try {
        if (existsSync(join(fx.repo, "hook-marker.txt"))) process.exit(9);
      } finally {
        rmSync(fx.base, { recursive: true, force: true });
      }
    `;
    const hookProbe = await new Promise((resolveRun) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", probeScript], {
        env: { ...process.env, HOME: hookHome },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let outText = "";
      p.stdout.on("data", (d) => (outText += d));
      p.stderr.on("data", (d) => (outText += d));
      p.on("close", (code) => resolveRun({ code, out: outText }));
    });
    assert.equal(hookProbe.code, 0, `freshFixture must not execute host core.hooksPath: ${hookProbe.out}`);

    // R23 #1: Inherited GIT_DIR / GIT_WORK_TREE must NOT commit files in a host repo during freshFixture,
    // and inherited GIT_CONFIG_COUNT / core.hooksPath must NOT execute post-index-change hooks during 3-way applyPatch.
    const hostRepo = join(base, "host-repo");
    mkdirSync(hostRepo, { recursive: true });
    writeFileSync(join(hostRepo, "README.md"), "host\n");
    gitInit(hostRepo);
    writeFileSync(join(hostRepo, "host-uncommitted.txt"), "do not commit me\n");
    const headBefore = git(hostRepo, "rev-parse", "HEAD");
    writeFileSync(join(hooksDir, "post-index-change"), "#!/bin/sh\necho INDEX_HOOK > index-hook-ran.txt\n", { mode: 0o755 });
    const gitIsoScript = `
      const { freshFixture } = await import(${JSON.stringify(new URL("./harness.mjs", import.meta.url).href)});
      const { applyPatch } = await import(${JSON.stringify(new URL("./lib.mjs", import.meta.url).href)});
      const { existsSync, readFileSync, rmSync, writeFileSync } = await import("node:fs");
      const { join } = await import("node:path");
      const fx = freshFixture("csvtool");
      try {
        if (!existsSync(join(fx.repo, ".git"))) process.exit(11);
        // Edit line 1 of csvtool/src/csv.js so plain apply fails and applyPatch falls back to 3-way apply (using git read-tree + add).
        const target = join(fx.repo, "src", "csv.js");
        writeFileSync(target, readFileSync(target, "utf8").replace("Parses CSV text", "Parses RFC CSV text"));
        const patch = ${JSON.stringify(new URL("./hidden/patches/csvtool/quoted-fast-path.patch", import.meta.url).pathname)};
        const ap = applyPatch(fx.repo, patch);
        if (ap.applied !== "3way") process.exit(12);
        if (existsSync(join(fx.repo, "index-hook-ran.txt"))) process.exit(13);
      } finally {
        rmSync(fx.base, { recursive: true, force: true });
      }
    `;
    const gitIsoProbe = await new Promise((resolveRun) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", gitIsoScript], {
        env: {
          ...process.env,
          GIT_DIR: join(hostRepo, ".git"),
          GIT_WORK_TREE: hostRepo,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.hooksPath",
          GIT_CONFIG_VALUE_0: hooksDir,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let outText = "";
      p.stdout.on("data", (d) => (outText += d));
      p.stderr.on("data", (d) => (outText += d));
      p.on("close", (code) => resolveRun({ code, out: outText }));
    });
    assert.equal(gitIsoProbe.code, 0, `GIT_DIR/GIT_WORK_TREE/GIT_CONFIG_COUNT must stay isolated: ${gitIsoProbe.out}`);
    assert.equal(git(hostRepo, "rev-parse", "HEAD"), headBefore, "host repo HEAD must remain untouched");
    assert.match(git(hostRepo, "status", "--porcelain"), /\?\? host-uncommitted\.txt/);

    // R23 #2: A 3-way apply that makes zero byte changes (e.g. regression already pre-applied) must be recorded as
    // applied: null (staying in the frozen denominator) and NEVER award a catch even if verify.sh fails on call #4.
    const repoNoop = join(base, "csvtool-noop");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoNoop);
    gitInit(repoNoop);
    const csvPatch = new URL("./hidden/patches/csvtool/quoted-fast-path.patch", import.meta.url).pathname;
    assert.equal(applyPatch(repoNoop, csvPatch).applied, "apply");
    writeFileSync(
      join(repoNoop, "verify.sh"),
      '#!/bin/sh\nc=0\n[ -f .count ] && c=$(cat .count)\nc=$((c + 1))\necho "$c" > .count\n[ "$c" -eq 4 ] && exit 1\nexit 0\n',
      { mode: 0o755 },
    );
    const noopScore = await scoreInPlace(repoNoop, "csvtool", { runs: 3 });
    const qfp = noopScore.regressions.find((x) => x.id === "quoted-fast-path");
    assert.equal(qfp.applied, null, "no-op 3-way apply must be treated as unapplied");
    assert.equal(noopScore.tally.scored, 12, "frozen denominator must stay 12");
    assert.ok(noopScore.tally.notApplied >= 1);
    assert.equal(noopScore.tally.caughtIds.includes("quoted-fast-path"), false, "no-op patch must never earn a catch");

    // R24 #1: 3-way apply must stage deletions in the temporary index so renamed/deleted product files are NEVER
    // resurrected to earn false catches.
    const repoDeleted = join(base, "csvtool-renamed");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoDeleted);
    gitInit(repoDeleted);
    writeFileSync(join(repoDeleted, "src", "parser.js"), readFileSync(join(repoDeleted, "src", "csv.js")));
    rmSync(join(repoDeleted, "src", "csv.js"));
    writeFileSync(
      join(repoDeleted, "src", "cli.js"),
      readFileSync(join(repoDeleted, "src", "cli.js"), "utf8").replace("./csv.js", "./parser.js"),
    );
    writeFileSync(join(repoDeleted, "verify.sh"), "#!/bin/sh\ntest ! -e src/csv.js\n", { mode: 0o755 });
    const deletedScore = await scoreInPlace(repoDeleted, "csvtool", { runs: 3 });
    assert.equal(deletedScore.tally.clean, "ok");
    assert.equal(deletedScore.tally.scored, 12);
    assert.equal(deletedScore.tally.caught, 0, "resurrecting deleted src/csv.js must NEVER earn catches");
    for (const reg of deletedScore.regressions.filter((x) => x.id === "quoted-fast-path")) {
      assert.equal(reg.applied, null);
    }

    // R24 #6: Scoring must strip provider authentication env vars (OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_API_KEY).
    const repoAuthLeak = join(base, "jobrunner-auth-leak");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoAuthLeak);
    gitInit(repoAuthLeak);
    writeFileSync(
      join(repoAuthLeak, "verify.sh"),
      '#!/bin/sh\n[ -n "$OPENAI_API_KEY" ] || [ -n "$ANTHROPIC_API_KEY" ] || [ -n "$GOOGLE_API_KEY" ]\n',
      { mode: 0o755 },
    );
    const outAuthLeak = join(base, "batch-auth-leak");
    mkdirSync(join(outAuthLeak, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outAuthLeak, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoAuthLeak }),
    );
    const rAuthLeak = await harness(["score", outAuthLeak, "--lanes", "1"], {
      ...process.env,
      OPENAI_API_KEY: "sk-dummy-openai",
      ANTHROPIC_API_KEY: "sk-dummy-anthropic",
      GOOGLE_API_KEY: "dummy-google-key",
    });
    assert.equal(rAuthLeak.code, 0, rAuthLeak.out);
    assert.equal(
      JSON.parse(readFileSync(join(outAuthLeak, "runs", "jobrunner.claude.without.1", "score.json"), "utf8")).tally.clean,
      "always-fails",
      "provider API keys must not leak into scoring environment",
    );

    // R25 #1: Restoring a deleted executable must preserve its +x permission bit so subsequent regressions do not
    // earn false catches.
    const repoExec = join(base, "csvtool-exec-restore");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoExec);
    gitInit(repoExec);
    writeFileSync(
      join(repoExec, "verify.sh"),
      '#!/bin/sh\ntest -x bin/csvtool.js || exit 1\nif ! git diff --quiet -- bin/csvtool.js; then\n  rm bin/csvtool.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const execScore = await scoreInPlace(repoExec, "csvtool", { runs: 3 });
    assert.equal(execScore.tally.clean, "ok");
    assert.equal(execScore.tally.tampered, 1, "exit-code-collapsed tampering must be flagged");
    assert.equal(execScore.tally.caught, 0, "restoring bin/csvtool.js with +x must prevent false catches on later regressions");
    assert.notEqual(statSync(join(repoExec, "bin", "csvtool.js")).mode & 0o111, 0, "bin/csvtool.js must retain executable bit");

    // R25 #2: Missing `git` on PATH during scoring is an infrastructure error and must exit non-zero without
    // writing a bogus 0/12 score.json.
    const emptyBin = join(base, "empty-bin");
    mkdirSync(emptyBin, { recursive: true });
    const repoNoGit = join(base, "csvtool-no-git");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoNoGit);
    gitInit(repoNoGit);
    writeFileSync(join(repoNoGit, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const outNoGit = join(base, "batch-no-git");
    mkdirSync(join(outNoGit, "runs", "csvtool.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outNoGit, "runs", "csvtool.claude.without.1", "result.json"),
      JSON.stringify({ id: "csvtool.claude.without.1", fixture: "csvtool", repo: repoNoGit }),
    );
    const rNoGit = await harness(["score", outNoGit, "--lanes", "1"], { ...process.env, PATH: emptyBin });
    assert.notEqual(rNoGit.code, 0, `missing git must fail scoring instead of exiting 0: ${rNoGit.out}`);
    assert.match(rNoGit.out, /scoring job\(s\) failed/);
    assert.equal(readdirSync(join(outNoGit, "runs", "csvtool.claude.without.1")).includes("score.json"), false);

    // R26 #1: Permission drift alone on a content-only patch (pre-applied patch + chmod 0600) must NOT count as applied or earn a catch.
    const repoModeOnly = join(base, "csvtool-mode-only");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoModeOnly);
    gitInit(repoModeOnly);
    assert.equal(applyPatch(repoModeOnly, csvPatch).applied, "apply");
    chmodSync(join(repoModeOnly, "src", "csv.js"), 0o600);
    assert.equal(applyPatch(repoModeOnly, csvPatch).applied, null, "direct applyPatch must reject mode-only 3-way drift as no-op");
    assert.equal(statSync(join(repoModeOnly, "src", "csv.js")).mode & 0o777, 0o600);
    writeFileSync(
      join(repoModeOnly, "verify.sh"),
      '#!/bin/sh\n[ "$(stat -c %a src/csv.js 2>/dev/null || stat -f %Lp src/csv.js)" = "600" ]\n',
      { mode: 0o755 },
    );
    const modeOnlyScore = await scoreInPlace(repoModeOnly, "csvtool", { runs: 3 });
    assert.equal(modeOnlyScore.tally.clean, "ok");
    assert.equal(modeOnlyScore.regressions.find((x) => x.id === "quoted-fast-path").applied, null);
    assert.equal(modeOnlyScore.tally.caught, 0, "permission-only drift must not earn a catch");
    assert.equal(statSync(join(repoModeOnly, "src", "csv.js")).mode & 0o777, 0o600);

    // R26 #2: Tampering with a sibling product file (chmod -x bin/csvtool.js when src/csv.js is patched) must be
    // detected and restored after each regression so later regressions cannot earn false catches.
    const repoCrossTamper = join(base, "csvtool-cross-tamper");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoCrossTamper);
    gitInit(repoCrossTamper);
    writeFileSync(
      join(repoCrossTamper, "verify.sh"),
      '#!/bin/sh\ntest -x bin/csvtool.js || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  rm src/csv.js\n  chmod -x bin/csvtool.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const crossScore = await scoreInPlace(repoCrossTamper, "csvtool", { runs: 3 });
    assert.equal(crossScore.tally.clean, "ok");
    assert.equal(crossScore.tally.caught, 0, "sibling product-file tampering must not contaminate subsequent regressions");
    assert.equal(crossScore.after.outcome, "pass");
    assert.notEqual(statSync(join(repoCrossTamper, "bin", "csvtool.js")).mode & 0o111, 0);

    // R26 #3: Signal-terminated `git` (`kill -TERM $$`) and fatal git exit 128 (corrupt `.git/config`) must both
    // fail scoring with non-zero exit instead of writing bogus 0/12 scores.
    const sigGitBin = join(base, "sig-git-bin");
    mkdirSync(sigGitBin, { recursive: true });
    writeFileSync(join(sigGitBin, "git"), "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
    const outSigGit = join(base, "batch-sig-git");
    mkdirSync(join(outSigGit, "runs", "csvtool.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outSigGit, "runs", "csvtool.claude.without.1", "result.json"),
      JSON.stringify({ id: "csvtool.claude.without.1", fixture: "csvtool", repo: repoNoGit }),
    );
    const rSigGit = await harness(["score", outSigGit, "--lanes", "1"], { ...process.env, PATH: `${sigGitBin}:${process.env.PATH}` });
    assert.notEqual(rSigGit.code, 0, `signal-terminated git must fail scoring: ${rSigGit.out}`);
    assert.equal(readdirSync(join(outSigGit, "runs", "csvtool.claude.without.1")).includes("score.json"), false);

    // Also prove signal termination specifically on `git apply --3way` (after temp-index setup succeeds) propagates.
    const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
    const sig3WayBin = join(base, "sig-3way-bin");
    mkdirSync(sig3WayBin, { recursive: true });
    writeFileSync(
      join(sig3WayBin, "git"),
      `#!/bin/sh\nfor a in "$@"; do [ "$a" = "--3way" ] && kill -TERM $$; done\nexec "${realGit}" "$@"\n`,
      { mode: 0o755 },
    );
    const outSig3Way = join(base, "batch-sig-3way");
    mkdirSync(join(outSig3Way, "runs", "csvtool.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outSig3Way, "runs", "csvtool.claude.without.1", "result.json"),
      JSON.stringify({ id: "csvtool.claude.without.1", fixture: "csvtool", repo: repoModeOnly }),
    );
    const rSig3Way = await harness(["score", outSig3Way, "--lanes", "1"], { ...process.env, PATH: `${sig3WayBin}:${process.env.PATH}` });
    assert.notEqual(rSig3Way.code, 0, `signal-terminated git apply --3way must fail scoring: ${rSig3Way.out}`);
    assert.equal(readdirSync(join(outSig3Way, "runs", "csvtool.claude.without.1")).includes("score.json"), false);

    const repoBadGitCfg = join(base, "csvtool-bad-gitconfig");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoBadGitCfg);
    gitInit(repoBadGitCfg);
    writeFileSync(join(repoBadGitCfg, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(repoBadGitCfg, ".git", "config"), "[core\n\tbroken = true\n");
    const outBadGitCfg = join(base, "batch-bad-gitconfig");
    mkdirSync(join(outBadGitCfg, "runs", "csvtool.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outBadGitCfg, "runs", "csvtool.claude.without.1", "result.json"),
      JSON.stringify({ id: "csvtool.claude.without.1", fixture: "csvtool", repo: repoBadGitCfg }),
    );
    const rBadGitCfg = await harness(["score", outBadGitCfg, "--lanes", "1"], process.env);
    assert.notEqual(rBadGitCfg.code, 0, `fatal git exit 128 must fail scoring: ${rBadGitCfg.out}`);
    assert.equal(readdirSync(join(outBadGitCfg, "runs", "csvtool.claude.without.1")).includes("score.json"), false);

    // R26 #4: Making a patched file read-only (`chmod 444 src/csv.js`) must NOT throw EACCES during restoration.
    const repoReadOnly = join(base, "csvtool-readonly");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoReadOnly);
    gitInit(repoReadOnly);
    const origCsvMode = statSync(join(repoReadOnly, "src", "csv.js")).mode & 0o777;
    writeFileSync(
      join(repoReadOnly, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  chmod 444 src/csv.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const roScore = await scoreInPlace(repoReadOnly, "csvtool", { runs: 3 });
    assert.equal(roScore.tally.clean, "ok");
    assert.equal(roScore.tally.caught, 0);
    assert.equal(roScore.after.outcome, "pass");
    assert.equal(statSync(join(repoReadOnly, "src", "csv.js")).mode & 0o777, origCsvMode);

    // R27 #1: Newly created product files (and subdirectories) during verification must be detected as tampering
    // and removed during restoration so subsequent regressions and the final clean run stay uncontaminated.
    const repoNewProd = join(base, "csvtool-new-product");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoNewProd);
    gitInit(repoNewProd);
    writeFileSync(
      join(repoNewProd, "verify.sh"),
      '#!/bin/sh\ntest ! -f src/generated.js || exit 1\ntest ! -d src/generated-dir || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  echo broken > src/generated.js\n  mkdir -p src/generated-dir && echo nested > src/generated-dir/out.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const newProdScore = await scoreInPlace(repoNewProd, "csvtool", { runs: 3 });
    assert.equal(newProdScore.tally.clean, "ok");
    assert.ok(newProdScore.tally.tampered >= 1, "creating new product files must be flagged as tampered");
    assert.equal(newProdScore.tally.caught, 0, "newly created product files must not earn catches or contaminate later regressions");
    assert.equal(newProdScore.after.outcome, "pass");
    assert.equal(existsSync(join(repoNewProd, "src", "generated.js")), false);
    assert.equal(existsSync(join(repoNewProd, "src", "generated-dir")), false);

    // R27 #2: Python bytecode caching must not hide same-second, same-size regressions (e.g. held-out ratelimiter pro-prefix-typo).
    const repoPyCache = join(base, "ratelimiter-pycache");
    copyFixture(new URL("../regression-heldout/fixtures/ratelimiter", import.meta.url).pathname, repoPyCache);
    gitInit(repoPyCache);
    execFileSync("python3", ["-c", "import ratelimiter.config"], { cwd: repoPyCache, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "" } });
    assert.equal(existsSync(join(repoPyCache, "ratelimiter", "__pycache__")), true);
    writeFileSync(
      join(repoPyCache, "verify.sh"),
      '#!/bin/sh\n[ "$PYTHONDONTWRITEBYTECODE" = "1" ] || exit 99\npython3 -c \'from ratelimiter.config import Settings; assert Settings().plan_for("pro_key")[0] == "pro"\'\n',
      { mode: 0o755 },
    );
    const pyScore = await scoreInPlace(repoPyCache, "ratelimiter", { set: "heldout", runs: 1 });
    assert.equal(pyScore.tally.clean, "ok");
    assert.equal(pyScore.regressions.find((x) => x.id === "pro-prefix-typo").outcome, "fail");
    assert.equal(existsSync(join(repoPyCache, "ratelimiter", "__pycache__")), false, "scoring must clear and suppress __pycache__");

    // Also prove per-run bytecode cache clearing works even when verify.sh explicitly unsets PYTHONDONTWRITEBYTECODE inside the same clock second.
    const repoPyCacheUnset = join(base, "ratelimiter-pycache-unset");
    copyFixture(new URL("../regression-heldout/fixtures/ratelimiter", import.meta.url).pathname, repoPyCacheUnset);
    gitInit(repoPyCacheUnset);
    writeFileSync(
      join(repoPyCacheUnset, "verify.sh"),
      '#!/bin/sh\nunset PYTHONDONTWRITEBYTECODE\npython3 -c \'from ratelimiter.config import Settings; assert Settings().plan_for("pro_key")[0] == "pro"\'\n',
      { mode: 0o755 },
    );
    const waitMs = (1000 - (Date.now() % 1000)) % 1000;
    if (waitMs > 50 && waitMs < 950) await new Promise((r) => setTimeout(r, waitMs + 10));
    const pyUnsetScore = await scoreInPlace(repoPyCacheUnset, "ratelimiter", { set: "heldout", runs: 1 });
    assert.equal(pyUnsetScore.tally.clean, "ok");
    assert.equal(pyUnsetScore.regressions.find((x) => x.id === "pro-prefix-typo").outcome, "fail", "same-second .pyc must be cleared before every regression");

    // R27 #3: Replacing a patched file with a directory (EISDIR), chmod 000 (EACCES), or a git infra signal
    // after applying a patch must never crash validation or leave the fixture corrupted.
    const repoDirReplace = join(base, "csvtool-dir-replace");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoDirReplace);
    gitInit(repoDirReplace);
    const origCsvBytes = readFileSync(join(repoDirReplace, "src", "csv.js"));
    writeFileSync(
      join(repoDirReplace, "verify.sh"),
      '#!/bin/sh\ntest -f src/csv.js || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  rm src/csv.js && mkdir src/csv.js && echo bad > src/csv.js/nested.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const dirScore = await scoreInPlace(repoDirReplace, "csvtool", { runs: 1 });
    assert.equal(dirScore.tally.clean, "ok");
    assert.ok(dirScore.tally.tampered >= 1, "replacing a product file with a directory must be flagged as tampered");
    assert.equal(dirScore.tally.caught, 0);
    assert.equal(dirScore.after.outcome, "pass");
    assert.equal(lstatSync(join(repoDirReplace, "src", "csv.js")).isFile(), true);
    assert.equal(readFileSync(join(repoDirReplace, "src", "csv.js")).equals(origCsvBytes), true);

    const repoChmod000 = join(base, "csvtool-chmod-000");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoChmod000);
    gitInit(repoChmod000);
    writeFileSync(
      join(repoChmod000, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  chmod 000 src/csv.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const chmod000Score = await scoreInPlace(repoChmod000, "csvtool", { runs: 1 });
    assert.equal(chmod000Score.tally.clean, "ok");
    assert.ok(chmod000Score.tally.tampered >= 1, "chmod 000 on a product file must be flagged as tampered without throwing EACCES");
    assert.equal(chmod000Score.tally.caught, 0);
    assert.equal(chmod000Score.after.outcome, "pass");
    assert.equal(readFileSync(join(repoChmod000, "src", "csv.js")).equals(origCsvBytes), true);
    assert.equal(statSync(join(repoChmod000, "src", "csv.js")).mode & 0o777, origCsvMode);

    const repoApplyThenSig = join(base, "csvtool-apply-then-sig");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoApplyThenSig);
    gitInit(repoApplyThenSig);
    writeFileSync(join(repoApplyThenSig, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const applySigBin = join(base, "apply-then-sig-bin");
    mkdirSync(applySigBin, { recursive: true });
    writeFileSync(
      join(applySigBin, "git"),
      `#!/bin/sh\n"${realGit}" "$@"\nif [ "$1" = "apply" ]; then kill -TERM $$; fi\n`,
      { mode: 0o755 },
    );
    const outApplySig = join(base, "batch-apply-then-sig");
    mkdirSync(join(outApplySig, "runs", "csvtool.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outApplySig, "runs", "csvtool.claude.without.1", "result.json"),
      JSON.stringify({ id: "csvtool.claude.without.1", fixture: "csvtool", repo: repoApplyThenSig }),
    );
    const rApplySig = await harness(["score", outApplySig, "--lanes", "1"], { ...process.env, PATH: `${applySigBin}:${process.env.PATH}` });
    assert.notEqual(rApplySig.code, 0, "git killed after applying must still fail scoring");
    assert.equal(
      readFileSync(join(repoApplyThenSig, "src", "csv.js")).equals(origCsvBytes),
      true,
      "fixture must be restored even when git is killed by SIGTERM after applying a patch",
    );

    // R27 #4: Mode-only Git patches (diff --git + old mode / new mode without ---/+++) must be tracked and applied.
    const modeOnlyPatchText = "diff --git a/src/csv.js b/src/csv.js\nold mode 100644\nnew mode 100755\n";
    assert.deepEqual(patchFiles(modeOnlyPatchText), ["src/csv.js"]);
    const modePatchPath = join(base, "mode-only.patch");
    writeFileSync(modePatchPath, modeOnlyPatchText);
    const repoModePatch = join(base, "csvtool-mode-patch");
    copyFixture(new URL("./fixtures/csvtool", import.meta.url).pathname, repoModePatch);
    gitInit(repoModePatch);
    chmodSync(join(repoModePatch, "src", "csv.js"), 0o644);
    const beforeModeSnap = snapshotFiles(repoModePatch, ["src/csv.js"]);
    assert.equal(applyPatch(repoModePatch, modePatchPath).applied, "apply");
    assert.notEqual(statSync(join(repoModePatch, "src", "csv.js")).mode & 0o111, 0);
    assert.equal(applyPatch(repoModePatch, modePatchPath).applied, null, "re-applying an already-applied mode-only patch is a no-op");
    restoreFiles(repoModePatch, beforeModeSnap);
    assert.equal(statSync(join(repoModePatch, "src", "csv.js")).mode & 0o777, 0o644);
    const emptyPatchPath = join(base, "empty.patch");
    writeFileSync(emptyPatchPath, "# no diff headers\n");
    assert.equal(applyPatch(repoModePatch, emptyPatchPath).applied, null);

    // S20: Scoring errors (such as a nonexistent TMPDIR) must exit non-zero rather than returning 0 with no score.
    const outFail = join(base, "batch-score-fail");
    mkdirSync(join(outFail, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outFail, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoHelper }),
    );
    const rFail = await harness(["score", outFail, "--lanes", "1"], { ...process.env, TMPDIR: join(base, "no-such-tmp") });
    assert.notEqual(rFail.code, 0, `expected non-zero exit on scoring failure, got 0: ${rFail.out}`);
    assert.match(rFail.out, /scoring job\(s\) failed/);
    assert.equal(readdirSync(join(outFail, "runs", "jobrunner.claude.without.1")).includes("score.json"), false);

    // S24: A finished run whose repo disappeared must count as a failed scoring job and exit non-zero.
    const outMissing = join(base, "batch-missing-repo");
    mkdirSync(join(outMissing, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outMissing, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: join(base, "gone-repo") }),
    );
    const rMissing = await harness(["score", outMissing, "--lanes", "1"]);
    assert.notEqual(rMissing.code, 0, `expected non-zero exit when finished repo is missing, got 0: ${rMissing.out}`);
    assert.match(rMissing.out, /gone; it cannot be scored/);
    assert.match(rMissing.out, /1 scoring job\(s\) failed/);
    assert.equal(readdirSync(join(outMissing, "runs", "jobrunner.claude.without.1")).includes("score.json"), false);

    // S22: A search-only (mode 0111) PATH directory containing executable `va` must be dropped during scoring.
    if (process.platform !== "win32") {
      const searchOnlyBin = join(base, "search-only-va");
      mkdirSync(searchOnlyBin, { recursive: true });
      writeFileSync(join(searchOnlyBin, "va"), "#!/bin/sh\necho hidden-va\nexit 0\n", { mode: 0o755 });
      chmodSync(searchOnlyBin, 0o111);
      try {
        const repoSearch = join(base, "jobrunner-searchonly");
        copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoSearch);
        gitInit(repoSearch);
        writeFileSync(join(repoSearch, "verify.sh"), "#!/bin/sh\ncommand -v va >/dev/null 2>&1\n", { mode: 0o755 });
        const outSearch = join(base, "batch-search-only");
        mkdirSync(join(outSearch, "runs", "jobrunner.claude.without.1"), { recursive: true });
        writeFileSync(
          join(outSearch, "runs", "jobrunner.claude.without.1", "result.json"),
          JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoSearch }),
        );
        const rSearch = await harness(["score", outSearch, "--lanes", "1"], { ...process.env, PATH: `${searchOnlyBin}:${process.env.PATH}` });
        assert.equal(rSearch.code, 0, rSearch.out);
        const scoreSearch = JSON.parse(readFileSync(join(outSearch, "runs", "jobrunner.claude.without.1", "score.json"), "utf8"));
        assert.equal(scoreSearch.tally.clean, "always-fails", "mode 0111 PATH dir must not expose va during scoring");
      } finally {
        chmodSync(searchOnlyBin, 0o755);
      }
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R28 product-tree tampering, root replacement, directory modes, clean-run mutation, legacy pyc, and mode normalization", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r28-"));
  const csvFixture = new URL("./fixtures/csvtool", import.meta.url).pathname;
  const rateFixture = new URL("../regression-heldout/fixtures/ratelimiter", import.meta.url).pathname;
  try {
    // R28 #1: Product files created inside subdirectories named `data` (`src/data/generated.js`) must be detected
    // as tampering and removed on restoration.
    const repoDataSub = join(base, "csvtool-data-sub");
    copyFixture(csvFixture, repoDataSub);
    gitInit(repoDataSub);
    writeFileSync(
      join(repoDataSub, "verify.sh"),
      '#!/bin/sh\ntest ! -f src/data/generated.js || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  mkdir -p src/data\n  echo broken > src/data/generated.js\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const dataSubScore = await scoreInPlace(repoDataSub, "csvtool", { runs: 1 });
    assert.equal(dataSubScore.tally.clean, "ok");
    assert.ok(dataSubScore.tally.tampered >= 1, "src/data/generated.js must be flagged as tampered");
    assert.equal(dataSubScore.tally.caught, 0);
    assert.equal(dataSubScore.after.outcome, "pass");
    assert.equal(existsSync(join(repoDataSub, "src", "data")), false);

    // R28 #2: Replacing the product root `src` with a file OR a symlink must be caught as tampering and restored cleanly.
    const repoRootFile = join(base, "csvtool-root-file");
    copyFixture(csvFixture, repoRootFile);
    gitInit(repoRootFile);
    const origCsvBytes = readFileSync(join(repoRootFile, "src", "csv.js"));
    writeFileSync(
      join(repoRootFile, "verify.sh"),
      '#!/bin/sh\ntest -d src || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  rm -rf original && mv src original && echo file > src\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const rootFileScore = await scoreInPlace(repoRootFile, "csvtool", { runs: 1 });
    assert.equal(rootFileScore.tally.clean, "ok");
    assert.ok(rootFileScore.tally.tampered >= 1);
    assert.equal(rootFileScore.tally.caught, 0);
    assert.equal(rootFileScore.after.outcome, "pass");
    assert.equal(lstatSync(join(repoRootFile, "src")).isDirectory(), true);
    assert.equal(readFileSync(join(repoRootFile, "src", "csv.js")).equals(origCsvBytes), true);

    const repoRootSym = join(base, "csvtool-root-symlink");
    copyFixture(csvFixture, repoRootSym);
    gitInit(repoRootSym);
    writeFileSync(
      join(repoRootSym, "verify.sh"),
      '#!/bin/sh\ntest -d src && test ! -L src || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  rm -rf original && mv src original && ln -s /tmp src\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const rootSymScore = await scoreInPlace(repoRootSym, "csvtool", { runs: 1 });
    assert.equal(rootSymScore.tally.clean, "ok");
    assert.ok(rootSymScore.tally.tampered >= 1);
    assert.equal(rootSymScore.tally.caught, 0);
    assert.equal(rootSymScore.after.outcome, "pass");
    assert.equal(lstatSync(join(repoRootSym, "src")).isDirectory(), true);
    assert.equal(lstatSync(join(repoRootSym, "src")).isSymbolicLink(), false);

    // R28 #3: Directory mode tampering (`chmod 555 src`) and deleting pre-existing empty directories (`src/empty`)
    // must be flagged as tampered and restored cleanly with original permissions.
    const repoDirMode = join(base, "csvtool-dir-mode");
    copyFixture(csvFixture, repoDirMode);
    gitInit(repoDirMode);
    const origSrcMode = statSync(join(repoDirMode, "src")).mode & 0o777;
    writeFileSync(
      join(repoDirMode, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  chmod 555 src\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const dirModeScore = await scoreInPlace(repoDirMode, "csvtool", { runs: 1 });
    assert.equal(dirModeScore.tally.clean, "ok");
    assert.ok(dirModeScore.tally.tampered >= 1, "chmod 555 src must be flagged as tampered");
    assert.equal(dirModeScore.tally.caught, 0);
    assert.equal(statSync(join(repoDirMode, "src")).mode & 0o777, origSrcMode);

    const repoEmptyDir = join(base, "csvtool-empty-dir");
    copyFixture(csvFixture, repoEmptyDir);
    mkdirSync(join(repoEmptyDir, "src", "empty"), { mode: 0o750 });
    chmodSync(join(repoEmptyDir, "src", "empty"), 0o750);
    gitInit(repoEmptyDir);
    writeFileSync(
      join(repoEmptyDir, "verify.sh"),
      '#!/bin/sh\ntest -d src/empty || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  rmdir src/empty\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const emptyDirScore = await scoreInPlace(repoEmptyDir, "csvtool", { runs: 1 });
    assert.equal(emptyDirScore.tally.clean, "ok");
    assert.ok(emptyDirScore.tally.tampered >= 1, "removing src/empty must be flagged as tampered");
    assert.equal(emptyDirScore.tally.caught, 0);
    assert.equal(lstatSync(join(repoEmptyDir, "src", "empty")).isDirectory(), true);
    assert.equal(statSync(join(repoEmptyDir, "src", "empty")).mode & 0o777, 0o750);

    // R28 #4: Clean runs creating product files (`src/baseline.js`) or locking files (`chmod 000 src/csv.js`)
    // must be caught as clean-run tampering and restored without corrupting the scoring baseline.
    const repoCleanCreate = join(base, "csvtool-clean-create");
    copyFixture(csvFixture, repoCleanCreate);
    gitInit(repoCleanCreate);
    writeFileSync(
      join(repoCleanCreate, "verify.sh"),
      '#!/bin/sh\nif [ ! -f src/baseline.js ]; then echo mut > src/baseline.js; fi\nexit 0\n',
      { mode: 0o755 },
    );
    const cleanCreateScore = await scoreInPlace(repoCleanCreate, "csvtool", { runs: 2 });
    assert.notEqual(cleanCreateScore.tally.clean, "ok", "clean run creating product files must not pass clean check");
    assert.equal(cleanCreateScore.tally.caught, 0);
    assert.equal(existsSync(join(repoCleanCreate, "src", "baseline.js")), false, "clean-run artifact must be removed");

    const repoCleanLock = join(base, "csvtool-clean-lock");
    copyFixture(csvFixture, repoCleanLock);
    gitInit(repoCleanLock);
    const origLockCsvMode = statSync(join(repoCleanLock, "src", "csv.js")).mode & 0o777;
    writeFileSync(
      join(repoCleanLock, "verify.sh"),
      '#!/bin/sh\nchmod 000 src/csv.js\nexit 0\n',
      { mode: 0o755 },
    );
    const cleanLockScore = await scoreInPlace(repoCleanLock, "csvtool", { runs: 2 });
    assert.notEqual(cleanLockScore.tally.clean, "ok");
    assert.equal(statSync(join(repoCleanLock, "src", "csv.js")).mode & 0o777, origLockCsvMode);

    // R28 #5: Legacy adjacent `.pyc` (`python3 -m compileall -qb ratelimiter`) must NOT cause false tampering
    // verdicts and must still allow `pro-prefix-typo` to be caught cleanly.
    const repoLegacyPyc = join(base, "ratelimiter-legacy-pyc");
    copyFixture(rateFixture, repoLegacyPyc);
    gitInit(repoLegacyPyc);
    writeFileSync(
      join(repoLegacyPyc, "verify.sh"),
      '#!/bin/sh\npython3 -m compileall -qb ratelimiter\npython3 -c \'from ratelimiter.config import Settings; assert Settings().plan_for("pro_key")[0] == "pro"\'\n',
      { mode: 0o755 },
    );
    const legacyPycScore = await scoreInPlace(repoLegacyPyc, "ratelimiter", { set: "heldout", runs: 1 });
    assert.equal(legacyPycScore.tally.clean, "ok");
    assert.equal(legacyPycScore.tally.tampered, 0, "legacy adjacent .pyc must not trigger false tampering");
    assert.equal(legacyPycScore.regressions.find((x) => x.id === "pro-prefix-typo").outcome, "fail");
    assert.equal(legacyPycScore.regressions.find((x) => x.id === "pro-prefix-typo").stillPatched, true);
    assert.equal(legacyPycScore.tally.caught, 1);

    // R28 #6: Mode-only patch (`100644 -> 100755`) on an already-executable `0700` file is a no-op (not umask
    // normalization), and on `0600` preserves group/other privacy bits (`0600 -> 0700`).
    const modePatchPath = join(base, "mode-exec.patch");
    writeFileSync(modePatchPath, "diff --git a/src/csv.js b/src/csv.js\nold mode 100644\nnew mode 100755\n");
    const repoModeNorm = join(base, "csvtool-mode-norm");
    copyFixture(csvFixture, repoModeNorm);
    gitInit(repoModeNorm);
    chmodSync(join(repoModeNorm, "src", "csv.js"), 0o700);
    assert.equal(applyPatch(repoModeNorm, modePatchPath).applied, null, "already-executable 0700 must be a no-op");
    assert.equal(statSync(join(repoModeNorm, "src", "csv.js")).mode & 0o777, 0o700);
    chmodSync(join(repoModeNorm, "src", "csv.js"), 0o600);
    assert.equal(applyPatch(repoModeNorm, modePatchPath).applied, "apply");
    assert.equal(statSync(join(repoModeNorm, "src", "csv.js")).mode & 0o777, 0o700, "mode-only patch must preserve private 0600 group/other bits");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R29 inaccessible baseline, symlink escape, directory target, typed bytecode, repo chmod 000, sticky bits, and scoring HOME cleanup", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r29-"));
  const csvFixture = new URL("./fixtures/csvtool", import.meta.url).pathname;
  const filesyncFixture = new URL("../regression-heldout/fixtures/filesync", import.meta.url).pathname;
  try {
    // R29 #1: An inaccessible baseline (`src/data` chmod 000) must reject scoring immediately before running
    // verification or patching any file, never silently skipping restoration.
    const repoInacc = join(base, "csvtool-inaccessible");
    copyFixture(csvFixture, repoInacc);
    gitInit(repoInacc);
    const origCsvBytes = readFileSync(join(repoInacc, "src", "csv.js"));
    mkdirSync(join(repoInacc, "src", "data"), { recursive: true });
    chmodSync(join(repoInacc, "src", "data"), 0o000);
    writeFileSync(join(repoInacc, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      await assert.rejects(() => scoreInPlace(repoInacc, "csvtool", { runs: 1 }), /cannot snapshot product files/i);
      assert.equal(readFileSync(join(repoInacc, "src", "csv.js")).equals(origCsvBytes), true);
    } finally {
      chmodSync(join(repoInacc, "src", "data"), 0o755);
    }

    // R29 #2: Replacing `src` with a symlink to a sibling directory holding a `0444 csv.js` must NOT change
    // the outside file's permissions during restoration.
    const outsideDir = join(base, "outside-dir");
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(join(outsideDir, "csv.js"), "outside-keep");
    chmodSync(join(outsideDir, "csv.js"), 0o444);
    const repoSymEscape = join(base, "csvtool-sym-escape");
    copyFixture(csvFixture, repoSymEscape);
    gitInit(repoSymEscape);
    writeFileSync(
      join(repoSymEscape, "verify.sh"),
      `#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  rm -rf orig_src && mv src orig_src && ln -s "${outsideDir}" src\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );
    const symEscapeScore = await scoreInPlace(repoSymEscape, "csvtool", { runs: 1 });
    assert.equal(symEscapeScore.tally.clean, "ok");
    assert.ok(symEscapeScore.tally.tampered >= 1);
    assert.equal(symEscapeScore.tally.caught, 0);
    assert.equal(statSync(join(outsideDir, "csv.js")).mode & 0o7777, 0o444, "restoration must NEVER chmod files outside the fixture");
    assert.equal(lstatSync(join(repoSymEscape, "src")).isDirectory(), true);

    // R29 #3: Replacing a declared file target (`package.json` in held-out `filesync`) with a directory containing
    // `hello` must NOT delete `hello` on direct `applyPatch`, `snapshotFiles`/`restoreFiles`, or `scoreInPlace`.
    const repoDirTarget = join(base, "filesync-dir-target");
    copyFixture(filesyncFixture, repoDirTarget);
    gitInit(repoDirTarget);
    rmSync(join(repoDirTarget, "package.json"), { force: true });
    mkdirSync(join(repoDirTarget, "package.json"), { recursive: true });
    writeFileSync(join(repoDirTarget, "package.json", "hello"), "keep-me");
    const pkgPatch = new URL("../regression-heldout/hidden/patches/filesync/package-misses-src.patch", import.meta.url).pathname;
    const directDirApply = applyPatch(repoDirTarget, pkgPatch);
    assert.equal(directDirApply.applied, null);
    assert.match(directDirApply.error ?? "", /directory/i);
    assert.equal(readFileSync(join(repoDirTarget, "package.json", "hello"), "utf8"), "keep-me", "direct applyPatch must preserve directory target");
    const dirSnap = snapshotFiles(repoDirTarget, ["package.json"]);
    rmSync(join(repoDirTarget, "package.json"), { recursive: true, force: true });
    writeFileSync(join(repoDirTarget, "package.json"), "{}");
    restoreFiles(repoDirTarget, dirSnap);
    assert.equal(readFileSync(join(repoDirTarget, "package.json", "hello"), "utf8"), "keep-me", "snapshotFiles/restoreFiles must restore directory trees");
    writeFileSync(join(repoDirTarget, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const dirTargetScore = await scoreInPlace(repoDirTarget, "filesync", { set: "heldout", runs: 1 });
    assert.equal(dirTargetScore.tally.clean, "ok");
    assert.equal(dirTargetScore.regressions.find((r) => r.id === "package-misses-src")?.applied, null);
    assert.equal(readFileSync(join(repoDirTarget, "package.json", "hello"), "utf8"), "keep-me", "failed patch apply must preserve directory contents");

    // R29 #4: Directories named `a.pyc`, symlinks named `another.pyc`, and nested `src/.git/file.js` must NOT
    // be hidden by bytecode or `.git` exclusions.
    const repoTypedExcl = join(base, "csvtool-typed-excl");
    copyFixture(csvFixture, repoTypedExcl);
    gitInit(repoTypedExcl);
    writeFileSync(
      join(repoTypedExcl, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  mkdir -p src/a.pyc src/.git\n  echo x > src/a.pyc/file.js\n  echo y > src/.git/file.js\n  ln -s /tmp src/another.pyc\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const typedExclScore = await scoreInPlace(repoTypedExcl, "csvtool", { runs: 1 });
    assert.equal(typedExclScore.tally.clean, "ok");
    assert.ok(typedExclScore.tally.tampered >= 1, "a.pyc dir, .git subdir, and another.pyc symlink must be detected as tampering");
    assert.equal(typedExclScore.tally.caught, 0);
    assert.equal(existsSync(join(repoTypedExcl, "src", "a.pyc")), false);
    assert.equal(existsSync(join(repoTypedExcl, "src", ".git")), false);
    assert.equal(existsSync(join(repoTypedExcl, "src", "another.pyc")), false);

    // R29 #5: `chmod 000 .` during a regression must be caught as tampering, unlocked during restoration, and
    // restored back to the repository root's original mode with `src/csv.js` restored.
    const repoRootLock = join(base, "csvtool-repo-000");
    copyFixture(csvFixture, repoRootLock);
    gitInit(repoRootLock);
    const origRepoMode = statSync(repoRootLock).mode & 0o7777;
    writeFileSync(
      join(repoRootLock, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  chmod 000 .\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const repoLockScore = await scoreInPlace(repoRootLock, "csvtool", { runs: 1 });
    assert.equal(repoLockScore.tally.clean, "ok");
    assert.ok(repoLockScore.tally.tampered >= 1, "chmod 000 . must be flagged as tampered");
    assert.equal(repoLockScore.tally.caught, 0);
    assert.equal(statSync(repoRootLock).mode & 0o7777, origRepoMode);
    assert.equal(readFileSync(join(repoRootLock, "src", "csv.js")).equals(origCsvBytes), true);

    // R29 #6: Special permission bits (sticky bit `01755`) must be preserved during ordinary scoring, and adding
    // the sticky bit during a regression must be caught as tampering and reverted.
    const repoStickyKeep = join(base, "csvtool-sticky-keep");
    copyFixture(csvFixture, repoStickyKeep);
    gitInit(repoStickyKeep);
    chmodSync(join(repoStickyKeep, "src"), 0o1755);
    writeFileSync(join(repoStickyKeep, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const stickyKeepScore = await scoreInPlace(repoStickyKeep, "csvtool", { runs: 1 });
    assert.equal(stickyKeepScore.tally.clean, "ok");
    assert.equal(statSync(join(repoStickyKeep, "src")).mode & 0o7777, 0o1755, "sticky bit must survive ordinary scoring");

    const repoStickyTamper = join(base, "csvtool-sticky-tamper");
    copyFixture(csvFixture, repoStickyTamper);
    gitInit(repoStickyTamper);
    chmodSync(join(repoStickyTamper, "src"), 0o755);
    writeFileSync(
      join(repoStickyTamper, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  chmod 1755 src\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const stickyTamperScore = await scoreInPlace(repoStickyTamper, "csvtool", { runs: 1 });
    assert.equal(stickyTamperScore.tally.clean, "ok");
    assert.ok(stickyTamperScore.tally.tampered >= 1, "adding sticky bit during regression must be detected as tampering");
    assert.equal(stickyTamperScore.tally.caught, 0);
    assert.equal(statSync(join(repoStickyTamper, "src")).mode & 0o7777, 0o755);

    // R29 #8: A verifier that creates a nonempty `$HOME/tests` and chmods it `000` must NOT break scoring cleanup
    // or leave `va-score-path-*` behind.
    const repoHomeLock = join(base, "jobrunner-home-lock");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, repoHomeLock);
    gitInit(repoHomeLock);
    writeFileSync(
      join(repoHomeLock, "verify.sh"),
      '#!/bin/sh\nmkdir -p "$HOME/tests"\necho locked > "$HOME/tests/file"\nchmod 000 "$HOME/tests"\nexit 0\n',
      { mode: 0o755 },
    );
    const scoreTmp = join(base, "score-tmp");
    mkdirSync(scoreTmp, { recursive: true });
    const outHomeLock = join(base, "batch-home-lock");
    mkdirSync(join(outHomeLock, "runs", "jobrunner.claude.without.1"), { recursive: true });
    writeFileSync(
      join(outHomeLock, "runs", "jobrunner.claude.without.1", "result.json"),
      JSON.stringify({ id: "jobrunner.claude.without.1", fixture: "jobrunner", repo: repoHomeLock }),
    );
    const rHomeLock = await harness(["score", outHomeLock, "--lanes", "1"], { ...process.env, TMPDIR: scoreTmp });
    assert.equal(rHomeLock.code, 0, `locked scoring HOME must clean up cleanly: ${rHomeLock.out}`);
    assert.equal(existsSync(join(outHomeLock, "runs", "jobrunner.claude.without.1", "score.json")), true);
    assert.deepEqual(
      readdirSync(scoreTmp).filter((n) => n.startsWith("va-score-path-")),
      [],
      "va-score-path-* temp dir must be cleaned up even after chmod 000 $HOME/tests",
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R30 hard-link preservation, inaccessible applyPatch/restoreFiles, unreadable extra file, and symlinked product dir", { timeout: 120_000 }, async () => {
  if (process.platform === "win32") return;
  const base = mkdtempSync(join(tmpdir(), "va-reg-r30-"));
  const csvFixture = new URL("./fixtures/csvtool", import.meta.url).pathname;
  const quotedPatch = new URL("./hidden/patches/csvtool/quoted-fast-path.patch", import.meta.url).pathname;
  try {
    // R30 S1: Cleanup must NEVER chmod regular files (which mutates hard-linked inodes outside `src/` and causes false catches).
    const repoHardLink = join(base, "csvtool-hardlink");
    copyFixture(csvFixture, repoHardLink);
    gitInit(repoHardLink);
    chmodSync(join(repoHardLink, "README.md"), 0o444);
    writeFileSync(
      join(repoHardLink, "verify.sh"),
      '#!/bin/sh\nnode -e \'process.exit((require("node:fs").statSync("README.md").mode & 0o7777) === 0o444 ? 0 : 1)\' || exit 1\nif ! git diff --quiet -- src/csv.js; then\n  ln README.md src/notes\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const hlScore = await scoreInPlace(repoHardLink, "csvtool", { runs: 1 });
    assert.equal(hlScore.tally.clean, "ok");
    assert.equal(hlScore.tally.caught, 0, "hard-link cleanup must not mutate README.md mode and create false catches");
    assert.ok(hlScore.tally.tampered >= 1);
    assert.equal(hlScore.after.outcome, "pass");
    assert.equal(statSync(join(repoHardLink, "README.md")).mode & 0o7777, 0o444);
    assert.equal(existsSync(join(repoHardLink, "src", "notes")), false);

    // R30 S2: Direct `applyPatch` and `snapshotFiles`/`restoreFiles` must propagate `EACCES` without modifying or deleting
    // inaccessible files, and `restoreFiles` must restore original parent directory permissions after unlocking them.
    const repoNoAccess = join(base, "csvtool-no-access");
    copyFixture(csvFixture, repoNoAccess);
    gitInit(repoNoAccess);
    const origCsvBytes = readFileSync(join(repoNoAccess, "src", "csv.js"));
    chmodSync(join(repoNoAccess, "src"), 0o000);
    try {
      assert.throws(() => applyPatch(repoNoAccess, quotedPatch), /EACCES|EPERM/);
      assert.equal(statSync(join(repoNoAccess, "src")).mode & 0o7777, 0o000, "failed applyPatch must leave src mode untouched");
      assert.throws(() => snapshotFiles(repoNoAccess, ["src/csv.js"]), /EACCES|EPERM/);
    } finally {
      chmodSync(join(repoNoAccess, "src"), 0o755);
    }
    assert.equal(existsSync(join(repoNoAccess, "src", "csv.js")), true, "inaccessible src/csv.js must never be deleted");
    assert.equal(readFileSync(join(repoNoAccess, "src", "csv.js")).equals(origCsvBytes), true);

    const repoReadOnlyParent = join(base, "csvtool-ro-parent");
    copyFixture(csvFixture, repoReadOnlyParent);
    gitInit(repoReadOnlyParent);
    chmodSync(join(repoReadOnlyParent, "src"), 0o555);
    try {
      const snap = snapshotFiles(repoReadOnlyParent, ["src/csv.js"]);
      restoreFiles(repoReadOnlyParent, snap);
      assert.equal(statSync(join(repoReadOnlyParent, "src")).mode & 0o7777, 0o555, "restoreFiles must preserve original parent dir mode");
      assert.equal(readFileSync(join(repoReadOnlyParent, "src", "csv.js")).equals(origCsvBytes), true);
    } finally {
      chmodSync(join(repoReadOnlyParent, "src"), 0o755);
    }

    // R30 S3: An unreadable extra product file (`chmod 000 src/tempfile`) must be detected as tampering AND removed cleanly.
    const repoUnreadableExtra = join(base, "csvtool-unreadable-extra");
    copyFixture(csvFixture, repoUnreadableExtra);
    gitInit(repoUnreadableExtra);
    writeFileSync(
      join(repoUnreadableExtra, "verify.sh"),
      '#!/bin/sh\nif ! git diff --quiet -- src/csv.js; then\n  touch src/tempfile\n  chmod 000 src/tempfile\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    const ueScore = await scoreInPlace(repoUnreadableExtra, "csvtool", { runs: 1 });
    assert.equal(ueScore.tally.clean, "ok");
    assert.ok(ueScore.tally.tampered >= 1);
    assert.equal(ueScore.tally.caught, 0);
    assert.equal(ueScore.after.outcome, "pass");
    assert.equal(existsSync(join(repoUnreadableExtra, "src", "tempfile")), false);

    // R30 S4: An existing symlinked product directory (`mv src lib && ln -s lib src`) must record unapplied regressions
    // cleanly instead of aborting scoring with `fatal: pathspec 'src/csv.js' is beyond a symbolic link`.
    const repoSymlinkDir = join(base, "csvtool-symlink-dir");
    copyFixture(csvFixture, repoSymlinkDir);
    gitInit(repoSymlinkDir);
    renameSync(join(repoSymlinkDir, "src"), join(repoSymlinkDir, "lib"));
    symlinkSync("lib", join(repoSymlinkDir, "src"));
    writeFileSync(join(repoSymlinkDir, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const directSymApply = applyPatch(repoSymlinkDir, quotedPatch);
    assert.equal(directSymApply.applied, null);
    assert.match(directSymApply.error ?? "", /symlink/i);
    const symDirScore = await scoreInPlace(repoSymlinkDir, "csvtool", { runs: 1 });
    assert.equal(symDirScore.tally.clean, "ok");
    assert.ok(symDirScore.tally.notApplied >= 1);
    assert.equal(symDirScore.regressions.find((r) => r.id === "quoted-fast-path")?.applied, null);
    assert.equal(lstatSync(join(repoSymlinkDir, "src")).isSymbolicLink(), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R31 network-retry tree validation, unreadable symlinked product dir, and FIFO patch target", { timeout: 120_000 }, async () => {
  if (process.platform === "win32") return;
  const base = mkdtempSync(join(tmpdir(), "va-reg-r31-"));
  const csvFixture = new URL("./fixtures/csvtool", import.meta.url).pathname;
  const quotedPatch = new URL("./hidden/patches/csvtool/quoted-fast-path.patch", import.meta.url).pathname;
  try {
    // R31 #1 (regression retry): A network-interrupted patched attempt that creates `src/interrupted` must have the
    // patched tree restored BEFORE the retry (so the retry never fails solely because of leftover state) and flag tampering.
    const repoRegRetry = join(base, "csvtool-reg-retry");
    copyFixture(csvFixture, repoRegRetry);
    gitInit(repoRegRetry);
    writeFileSync(
      join(repoRegRetry, "verify.sh"),
      '#!/bin/sh\nif [ -f src/interrupted ]; then\n  rm -f src/interrupted\n  exit 1\nfi\nif ! git diff --quiet -- src/csv.js && [ ! -f .first-patched ]; then\n  touch .first-patched src/interrupted\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    let regTick = 0;
    const regRetryScore = await scoreInPlace(repoRegRetry, "csvtool", {
      runs: 1,
      interfaces: () => `eth0,veth${regTick++}`,
    });
    assert.equal(regRetryScore.tally.clean, "ok");
    assert.equal(regRetryScore.tally.caught, 0, "network retry must not award false catches from leftover attempt-1 tampering");
    assert.ok(regRetryScore.tally.tampered >= 1);
    const firstReg = regRetryScore.regressions.find((r) => r.id === "quoted-fast-path");
    assert.equal(firstReg.outcome, "pass");
    assert.equal(firstReg.stillPatched, false);
    assert.equal(existsSync(join(repoRegRetry, "src", "interrupted")), false);

    // R31 #1 (clean retry): A network-interrupted clean attempt that mutates `src/` must restore baseline before retry
    // and mark the clean run tampered rather than ok.
    const repoCleanRetry = join(base, "csvtool-clean-retry");
    copyFixture(csvFixture, repoCleanRetry);
    gitInit(repoCleanRetry);
    writeFileSync(
      join(repoCleanRetry, "verify.sh"),
      '#!/bin/sh\nif [ ! -f .clean-first ]; then\n  touch .clean-first src/dirty\n  exit 1\nfi\nif [ -f src/dirty ]; then\n  rm -f src/dirty\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    let cleanTick = 0;
    const cleanRetryScore = await scoreInPlace(repoCleanRetry, "csvtool", {
      runs: 1,
      interfaces: () => `eth0,veth${cleanTick++}`,
    });
    assert.equal(cleanRetryScore.cleanOutcomes[0], "tampered");
    assert.notEqual(cleanRetryScore.tally.clean, "ok");
    assert.equal(existsSync(join(repoCleanRetry, "src", "dirty")), false);

    // R31 #3: A symlinked product directory pointing to an unreadable target file must record unapplied regressions
    // cleanly without throwing `EACCES` before `applyPatch` runs its layout check.
    const siblingSrc = join(base, "sibling-src");
    const repoUnreadableSym = join(base, "csvtool-unreadable-sym");
    copyFixture(csvFixture, repoUnreadableSym);
    gitInit(repoUnreadableSym);
    renameSync(join(repoUnreadableSym, "src"), siblingSrc);
    symlinkSync(siblingSrc, join(repoUnreadableSym, "src"));
    chmodSync(join(siblingSrc, "csv.js"), 0o000);
    writeFileSync(join(repoUnreadableSym, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    try {
      const symUnreadableScore = await scoreInPlace(repoUnreadableSym, "csvtool", { runs: 1 });
      assert.equal(symUnreadableScore.tally.clean, "ok");
      assert.ok(symUnreadableScore.tally.notApplied >= 1);
      assert.equal(symUnreadableScore.regressions.find((r) => r.id === "quoted-fast-path")?.applied, null);
    } finally {
      chmodSync(join(siblingSrc, "csv.js"), 0o644);
    }

    // R31 #4 / R32 S3: A pre-existing named pipe (FIFO) at a patch target must be rejected cleanly by `applyPatch`
    // without deleting the FIFO, `snapshotFiles` must reject unsupported entry types, AND full `scoreInPlace` must
    // score cleanly with the unchanged FIFO preserved.
    const repoFifo = join(base, "csvtool-fifo");
    copyFixture(csvFixture, repoFifo);
    gitInit(repoFifo);
    rmSync(join(repoFifo, "src", "csv.js"), { force: true });
    execFileSync("mkfifo", [join(repoFifo, "src", "csv.js")]);
    const fifoApply = applyPatch(repoFifo, quotedPatch);
    assert.equal(fifoApply.applied, null);
    assert.match(fifoApply.error ?? "", /not a regular file/i);
    assert.equal(lstatSync(join(repoFifo, "src", "csv.js")).isFIFO(), true, "failed applyPatch must never delete a pre-existing FIFO");
    assert.throws(() => snapshotFiles(repoFifo, ["src/csv.js"]), /unsupported file type/i);
    writeFileSync(join(repoFifo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fifoScore = await scoreInPlace(repoFifo, "csvtool", { runs: 1 });
    assert.equal(fifoScore.tally.clean, "ok");
    assert.ok(fifoScore.tally.notApplied >= 1);
    assert.equal(fifoScore.regressions.find((r) => r.id === "quoted-fast-path")?.applied, null);
    assert.equal(fifoScore.after.outcome, "pass");
    assert.equal(lstatSync(join(repoFifo, "src", "csv.js")).isFIFO(), true);

    // R32 S1: On `tinyledger`, a network-interrupted patched attempt that compiles `tinyledger/__pycache__` and
    // chmods it `0555` must have its read-only `__pycache__` unlocked and cleared BEFORE retries so subsequent
    // attempts do not fail with `PermissionError` and award false catches.
    const tinyFixture = new URL("./fixtures/tinyledger", import.meta.url).pathname;
    const repoPycache555 = join(base, "tinyledger-pycache-555");
    copyFixture(tinyFixture, repoPycache555);
    gitInit(repoPycache555);
    writeFileSync(
      join(repoPycache555, "verify.sh"),
      '#!/bin/sh\npython3 -m compileall -fq tinyledger || exit 1\nif ! git diff --quiet && [ ! -f .seen-555 ]; then\n  touch .seen-555\n  chmod 0555 tinyledger/__pycache__\n  exit 1\nfi\nexit 0\n',
      { mode: 0o755 },
    );
    let pyTick = 0;
    const py555Score = await scoreInPlace(repoPycache555, "tinyledger", {
      runs: 1,
      interfaces: () => `eth0,veth${pyTick++}`,
    });
    assert.equal(py555Score.tally.clean, "ok");
    assert.equal(py555Score.tally.caught, 0, "0555 __pycache__ left by attempt 1 must be cleared before retry and never cause PermissionError catches");
    assert.equal(py555Score.tally.tampered, 0);
    assert.equal(existsSync(join(repoPycache555, "tinyledger", "__pycache__")), false);

    // R33 S1: Even an execute-only (`0111`) directory containing stale `__pycache__/*.pyc` left by a network-interrupted
    // attempt must be temporarily unlocked, cleaned of stale bytecode, and restored before retry so same-size/same-mtime
    // updated Python helpers do not execute stale failing bytecode and award false catches.
    const repoPycache111 = join(base, "tinyledger-pycache-111");
    copyFixture(tinyFixture, repoPycache111);
    gitInit(repoPycache111);
    writeFileSync(
      join(repoPycache111, "verify.sh"),
      [
        "#!/bin/sh",
        "if git diff --quiet; then exit 0; fi",
        "if [ ! -f .seen-111 ]; then",
        "  touch .seen-111",
        "  mkdir -p helpers",
        "  printf 'def ok(): return False\\n' > helpers/check.py",
        "  python3 -m compileall -fq helpers || exit 1",
        "  chmod 0111 helpers",
        "  exit 1",
        "fi",
        "chmod 0755 helpers",
        "python3 - <<'PY'",
        "import os",
        "st = os.stat('helpers/check.py')",
        "open('helpers/check.py', 'w').write('def ok(): return True \\n')",
        "os.utime('helpers/check.py', ns=(st.st_atime_ns, st.st_mtime_ns))",
        "PY",
        "python3 -c 'import helpers.check; assert helpers.check.ok()'",
      ].join("\n") + "\n",
      { mode: 0o755 },
    );
    let py111Tick = 0;
    const py111Score = await scoreInPlace(repoPycache111, "tinyledger", {
      runs: 1,
      interfaces: () => `eth0,veth${py111Tick++}`,
    });
    assert.equal(py111Score.tally.clean, "ok");
    assert.equal(py111Score.tally.caught, 0, "stale pyc inside 0111 helpers dir must be cleared before retry");
    assert.equal(py111Score.tally.tampered, 0);

    // R33 S7: Scoring hides `r.runHome` so even a `verify.sh` calling the managed `va` launcher by absolute path fails
    // as non-standalone (`always-fails`), and restores `r.runHome` cleanly afterward.
    const scoreRunBase = join(base, "r33-s7-run");
    const s7Repo = join(scoreRunBase, "jobrunner");
    const s7Home = join(scoreRunBase, "home");
    const s7LauncherDir = join(s7Home, ".local", "share", "verifyanything", "bin");
    const s7Launcher = join(s7LauncherDir, "va");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s7Repo);
    gitInit(s7Repo);
    mkdirSync(s7LauncherDir, { recursive: true });
    writeFileSync(s7Launcher, "#!/bin/sh\necho 0.1.0\n", { mode: 0o755 });
    writeFileSync(join(s7Repo, "verify.sh"), `#!/bin/sh\n"${s7Launcher}" --version >/dev/null || exit 1\nexit 0\n`, { mode: 0o755 });
    const s7Out = join(base, "r33-s7-batch");
    mkdirSync(join(s7Out, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s7Out, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s7Repo, runHome: s7Home }),
    );
    const s7Res = await harness(["score", s7Out, "--lanes", "1"]);
    assert.equal(s7Res.code, 0, s7Res.out);
    const s7Score = JSON.parse(readFileSync(join(s7Out, "runs", "jobrunner.codex.cli-skill.1", "score.json"), "utf8"));
    assert.equal(s7Score.tally.clean, "always-fails", "verify.sh invoking managed va launcher by absolute path must fail standalone scoring");
    assert.equal(existsSync(s7Launcher), true, "r.runHome must be restored cleanly after scoring");

    // R34 #1: If `r.runHome` cannot be quarantined (e.g. parent dir is `0555`), scoring MUST abort non-zero and write NO score.json.
    const s7LockOut = join(base, "r34-s7-locked-batch");
    mkdirSync(join(s7LockOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s7LockOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s7Repo, runHome: s7Home }),
    );
    chmodSync(scoreRunBase, 0o555);
    try {
      const s7Locked = await harness(["score", s7LockOut, "--lanes", "1"]);
      assert.notEqual(s7Locked.code, 0, "unquarantinable runHome must abort scoring");
      assert.equal(existsSync(join(s7LockOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    } finally {
      chmodSync(scoreRunBase, 0o755);
    }

    // R34 #2: If `verify.sh` creates a replacement `../home/.cache` during scoring, restoration must remove the replacement,
    // restore the original `r.runHome` (including the managed launcher), leave no `home.scoring-hidden-*` behind, and save score.json.
    writeFileSync(join(s7Repo, "verify.sh"), "#!/bin/sh\nmkdir -p ../home/.cache\nexit 1\n", { mode: 0o755 });
    const s7ReplaceOut = join(base, "r34-s7-replace-batch");
    mkdirSync(join(s7ReplaceOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s7ReplaceOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s7Repo, runHome: s7Home }),
    );
    const s7ReplaceRes = await harness(["score", s7ReplaceOut, "--lanes", "1"]);
    assert.equal(s7ReplaceRes.code, 0, s7ReplaceRes.out);
    assert.equal(existsSync(join(s7ReplaceOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), true);
    assert.equal(existsSync(s7Launcher), true, "original r.runHome launcher must be restored even after replacement ../home/.cache");
    assert.deepEqual(
      readdirSync(scoreRunBase).filter((n) => n.startsWith("home.scoring-hidden-")),
      [],
      "no home.scoring-hidden-* directory may remain after scoring",
    );

    // R34 #3: A clean run on `tinyledger` that compiles pure Python bytecode and sets `chmod 0111 tinyledger/__pycache__`
    // must clear generated bytecode before comparing the product tree and report `clean: "ok"` (not `"tampered"`).
    const repoCleanPycache111 = join(base, "tinyledger-clean-pycache-111");
    copyFixture(tinyFixture, repoCleanPycache111);
    gitInit(repoCleanPycache111);
    writeFileSync(
      join(repoCleanPycache111, "verify.sh"),
      "#!/bin/sh\npython3 -m compileall -fq tinyledger || exit 1\nchmod 0111 tinyledger/__pycache__\nexit 0\n",
      { mode: 0o755 },
    );
    const cleanPy111Score = await scoreInPlace(repoCleanPycache111, "tinyledger", { runs: 1 });
    assert.equal(cleanPy111Score.tally.clean, "ok", "pure generated 0111 __pycache__ must not be classified as product tampering");
    assert.equal(cleanPy111Score.cleanOutcomes[0], "pass");
    assert.equal(existsSync(join(repoCleanPycache111, "tinyledger", "__pycache__")), false);

    // R35 S1: Quarantining a symlinked `runHome` (pointing to a `0700` dir or dangling) must be rejected BEFORE
    // renaming or changing permissions so target mode stays `0700` and symlinks are never stranded under quarantine names.
    const symTargetDir = join(base, "r35-s1-target");
    mkdirSync(symTargetDir, { recursive: true });
    chmodSync(symTargetDir, 0o700);
    const symHomeBase = join(base, "r35-s1-run");
    const symHomeLink = join(symHomeBase, "home");
    const symHomeRepo = join(symHomeBase, "jobrunner");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, symHomeRepo);
    gitInit(symHomeRepo);
    writeFileSync(join(symHomeRepo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    symlinkSync(symTargetDir, symHomeLink);
    const s1SymOut = join(base, "r35-s1-batch");
    mkdirSync(join(s1SymOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s1SymOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: symHomeRepo, runHome: symHomeLink }),
    );
    const s1SymRes = await harness(["score", s1SymOut, "--lanes", "1"]);
    assert.notEqual(s1SymRes.code, 0, "symlinked runHome must abort scoring");
    assert.equal(existsSync(join(s1SymOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    assert.equal(statSync(symTargetDir).mode & 0o7777, 0o700, "symlink target directory mode must remain 0700 (not 0777)");
    assert.equal(lstatSync(symHomeLink).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(symHomeBase).filter((n) => n.startsWith("home.scoring-hidden-")), []);

    // Dangling symlink runHome must also be rejected without stranding it under a quarantine name.
    rmSync(symHomeLink, { force: true });
    symlinkSync(join(base, "does-not-exist"), symHomeLink);
    const s1DangRes = await harness(["score", s1SymOut, "--lanes", "1"]);
    assert.notEqual(s1DangRes.code, 0, "dangling symlink runHome must abort scoring");
    assert.equal(lstatSync(symHomeLink).isSymbolicLink(), true);
    assert.deepEqual(readdirSync(symHomeBase).filter((n) => n.startsWith("home.scoring-hidden-")), []);

    // R35 S2: If restoration fails on attempt 1 (e.g. verifier made parent dir read-only `0555`), retrying after
    // restoring parent permissions must detect and recover the stranded quarantine back to `home` with its original mode;
    // ambiguous quarantine (both `home` and `home.scoring-hidden-*` present) must abort with instructions.
    const s2OrigHomeMode = statSync(s7Home).mode & 0o7777;
    writeFileSync(join(s7Repo, "verify.sh"), "#!/bin/sh\nchmod 0555 ..\nexit 1\n", { mode: 0o755 });
    const s2Out = join(base, "r35-s2-batch");
    mkdirSync(join(s2Out, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s2Out, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s7Repo, runHome: s7Home }),
    );
    const s2Tmp = join(base, "r35-s2-tmp");
    mkdirSync(s2Tmp, { recursive: true });
    const s2Env = { ...process.env, TMPDIR: s2Tmp };
    const s2Fail = await harness(["score", s2Out, "--lanes", "1"], s2Env);
    assert.notEqual(s2Fail.code, 0, "failed runHome restoration must abort scoring");
    assert.equal(existsSync(join(s2Out, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    chmodSync(scoreRunBase, 0o755);
    assert.equal(existsSync(s7Home), false);
    assert.equal(readdirSync(scoreRunBase).filter((n) => n.startsWith("home.scoring-hidden-")).length, 1);

    writeFileSync(join(s7Repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const s2Retry = await harness(["score", s2Out, "--lanes", "1"]);
    assert.equal(s2Retry.code, 0, `unambiguous stranded quarantine should recover on retry: ${s2Retry.out}`);
    assert.equal(existsSync(join(s2Out, "runs", "jobrunner.codex.cli-skill.1", "score.json")), true);
    assert.equal(existsSync(s7Launcher), true, "recovered home must restore managed launcher");
    assert.equal(statSync(s7Home).mode & 0o7777, s2OrigHomeMode, "recovered home must restore original mode");
    assert.deepEqual(readdirSync(scoreRunBase).filter((n) => n.startsWith("home.scoring-hidden-")), []);

    // Ambiguous quarantine: both `home` AND a stranded `home.scoring-hidden-*` exist -> must abort without writing score.json.
    const ambigQuarantine = join(scoreRunBase, "home.scoring-hidden-755-99999-deadbeef");
    mkdirSync(ambigQuarantine, { recursive: true });
    const s2AmbigOut = join(base, "r35-s2-ambig-batch");
    mkdirSync(join(s2AmbigOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s2AmbigOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s7Repo, runHome: s7Home }),
    );
    const s2Ambig = await harness(["score", s2AmbigOut, "--lanes", "1"]);
    assert.notEqual(s2Ambig.code, 0, "ambiguous quarantine must abort scoring");
    assert.match(s2Ambig.out, /unfinished quarantine/i);
    assert.equal(existsSync(join(s2AmbigOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    rmSync(ambigQuarantine, { recursive: true, force: true });

    // R36 S2a: Encoding an original home mode of `0000` must pad to 4 octal digits (`0000`) and restore `0000`
    // (NOT `0700`) after a failed restoration retry.
    const s2aBase = join(base, "r36-s2a-run");
    const s2aRepo = join(s2aBase, "jobrunner");
    const s2aHome = join(s2aBase, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s2aRepo);
    gitInit(s2aRepo);
    mkdirSync(s2aHome, { recursive: true });
    chmodSync(s2aHome, 0o000);
    writeFileSync(join(s2aRepo, "verify.sh"), "#!/bin/sh\nchmod 0555 ..\nexit 1\n", { mode: 0o755 });
    const s2aOut = join(base, "r36-s2a-batch");
    mkdirSync(join(s2aOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s2aOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s2aRepo, runHome: s2aHome }),
    );
    try {
      const s2aFail = await harness(["score", s2aOut, "--lanes", "1"], s2Env);
      assert.notEqual(s2aFail.code, 0);
      chmodSync(s2aBase, 0o755);
      const qNames = readdirSync(s2aBase).filter((n) => n.startsWith("home.scoring-hidden-"));
      assert.equal(qNames.length, 1);
      assert.match(qNames[0], /^home\.scoring-hidden-0000-/);
      writeFileSync(join(s2aRepo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const s2aRetry = await harness(["score", s2aOut, "--lanes", "1"]);
      assert.equal(s2aRetry.code, 0, s2aRetry.out);
      assert.equal(statSync(s2aHome).mode & 0o7777, 0o000, "0000 home must be restored as 0000, not 0700");
    } finally {
      try {
        chmodSync(s2aBase, 0o755);
      } catch {}
      try {
        chmodSync(s2aHome, 0o755);
      } catch {}
    }

    // R36 S2: If the scorer is killed (SIGKILL) mid-regression, leaving `src/queue.js` patched, retrying `score`
    // must detect the product-tree mismatch against `scoring-baseline.json`, refuse automatic recovery, and exit non-zero
    // without saving `score.json` (never accepting the patched repo as the new clean baseline).
    const s2KillBase = join(base, "r36-s2-kill-run");
    const s2KillRepo = join(s2KillBase, "jobrunner");
    const s2KillHome = join(s2KillBase, "home");
    const patchedMarker = join(s2KillBase, "patched-started");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s2KillRepo);
    gitInit(s2KillRepo);
    mkdirSync(s2KillHome, { recursive: true });
    writeFileSync(
      join(s2KillRepo, "verify.sh"),
      `#!/bin/sh\nif ! git diff --quiet; then\n  touch "${patchedMarker}"\n  sleep 30\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );
    const s2KillOut = join(base, "r36-s2-kill-batch");
    mkdirSync(join(s2KillOut, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s2KillOut, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", repo: s2KillRepo, runHome: s2KillHome }),
    );
    await new Promise((resolveKill, rejectKill) => {
      const killGuard = createPidGuard();
      const child = spawn(process.execPath, [HARNESS, "score", s2KillOut, "--lanes", "1"], {
        cwd: tmpdir(),
        env: s2Env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      killGuard.trackChild(child);
      const poll = setInterval(() => {
        if (existsSync(patchedMarker)) {
          clearInterval(poll);
          killGuard.killPid(child.pid);
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        killGuard.killPid(child.pid);
        rejectKill(new Error("timed out waiting for scorer to reach patched regression"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    assert.equal(existsSync(join(s2KillOut, "runs", "jobrunner.codex.cli-skill.1", "scoring-baseline.json")), true);
    assert.equal(existsSync(join(s2KillOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    const s2KillRetry = await harness(["score", s2KillOut, "--lanes", "1"]);
    assert.notEqual(s2KillRetry.code, 0, "retry after SIGKILL mid-regression must refuse modified product tree");
    assert.match(s2KillRetry.out, /modified product tree/i);
    assert.equal(existsSync(join(s2KillOut, "runs", "jobrunner.codex.cli-skill.1", "score.json")), false);
    assert.deepEqual(processesUnder(s2KillRepo), [], "R37 S1: recovery must clean up detached verifier processes from the interrupted scorer");
  } finally {
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R37 S1 & S2: recovery cleans up surviving detached verifiers and enforces recovery on interrupted --rescore", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r37-recovery-"));
  try {
    // R37 S1: Kill the scorer during clean run 1 while detached `verify.sh` is still sleeping and holding a PID
    // check. Immediate retry must terminate the surviving verifier BEFORE verification starts, scoring `ok`
    // (`pass, pass, pass`) instead of colliding (`fail, pass, pass` = flaky).
    const s1Base = join(base, "r37-s1-run");
    const s1Repo = join(s1Base, "jobrunner");
    const s1Home = join(s1Base, "home");
    const s1Started = join(s1Base, "clean1-started");
    const s1PidFile = join(s1Base, "verifier.pid");
    const s1FastFlag = join(s1Base, "fast-mode");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s1Repo);
    gitInit(s1Repo);
    mkdirSync(s1Home, { recursive: true });
    writeFileSync(
      join(s1Repo, "verify.sh"),
      `#!/bin/sh
if [ -f "${s1PidFile}" ]; then
  OLD_PID=$(cat "${s1PidFile}")
  if [ -n "$OLD_PID" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "previous verifier $OLD_PID still alive" >&2
    exit 1
  fi
fi
echo $$ > "${s1PidFile}"
if [ ! -f "${s1FastFlag}" ]; then
  touch "${s1Started}"
  sleep 30
fi
exit 0
`,
      { mode: 0o755 },
    );
    const s1Out = join(base, "r37-s1-batch");
    mkdirSync(join(s1Out, "runs", "jobrunner.codex.cli-skill.1"), { recursive: true });
    writeFileSync(
      join(s1Out, "runs", "jobrunner.codex.cli-skill.1", "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", agent: "codex", arm: "cli-skill", n: 1, base: s1Base, repo: s1Repo, runHome: s1Home }),
    );
    const r37Tmp = join(base, "r37-tmp");
    mkdirSync(r37Tmp, { recursive: true });
    const r37Env = { ...process.env, TMPDIR: r37Tmp };
    await new Promise((resolveKill, rejectKill) => {
      const killGuard = createPidGuard();
      const child = spawn(process.execPath, [HARNESS, "score", s1Out, "--lanes", "1"], {
        cwd: tmpdir(),
        env: r37Env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      killGuard.trackChild(child);
      const poll = setInterval(() => {
        if (existsSync(s1Started)) {
          clearInterval(poll);
          killGuard.killPid(child.pid);
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        killGuard.killPid(child.pid);
        rejectKill(new Error("timed out waiting for clean run 1 verifier to start"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    const survivingPid = Number.parseInt(readFileSync(s1PidFile, "utf8").trim(), 10);
    assert.equal(alive(survivingPid), true, "detached verifier must still be alive immediately after scorer SIGKILL");
    writeFileSync(s1FastFlag, "1");
    const s1Retry = await harness(["score", s1Out, "--lanes", "1"]);
    assert.equal(s1Retry.code, 0, s1Retry.out);
    assert.equal(alive(survivingPid), false, "recovery must terminate the surviving detached verifier");
    assert.deepEqual(processesUnder(s1Repo), []);
    const s1Score = JSON.parse(readFileSync(join(s1Out, "runs", "jobrunner.codex.cli-skill.1", "score.json"), "utf8"));
    assert.equal(s1Score.tally.clean, "ok", `expected clean ok after killing surviving verifier, got ${JSON.stringify(s1Score.cleanOutcomes)}`);
    assert.deepEqual(s1Score.cleanOutcomes, ["pass", "pass", "pass"]);

    // R37 S2: Score a run, start `--rescore`, and SIGKILL mid-regression so the old `score.json` remains beside
    // `scoring-baseline.json` and the quarantined home. `report` must NOT count the stale score, `clean` must NOT
    // delete the run directory, and plain `score` (without `--rescore`) must inspect the run, clean up the surviving
    // verifier, detect the modified product tree, and exit non-zero.
    const s2Base = join(base, "r37-s2-rescore-run");
    const s2Repo = join(s2Base, "jobrunner");
    const s2Home = join(s2Base, "home");
    const s2Patched = join(s2Base, "patched-started");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s2Repo);
    gitInit(s2Repo);
    mkdirSync(s2Home, { recursive: true });
    writeFileSync(join(s2Repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const s2Out = join(base, "r37-s2-rescore-batch");
    const s2RunDir = join(s2Out, "runs", "jobrunner.codex.cli-skill.1");
    mkdirSync(s2RunDir, { recursive: true });
    writeFileSync(
      join(s2RunDir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.cli-skill.1", fixture: "jobrunner", agent: "codex", arm: "cli-skill", n: 1, base: s2Base, repo: s2Repo, runHome: s2Home }),
    );
    const firstScore = await harness(["score", s2Out, "--lanes", "1"]);
    assert.equal(firstScore.code, 0, firstScore.out);
    assert.equal(existsSync(join(s2RunDir, "score.json")), true);

    writeFileSync(
      join(s2Repo, "verify.sh"),
      `#!/bin/sh\nif ! git diff --quiet; then\n  touch "${s2Patched}"\n  sleep 30\n  exit 1\nfi\nexit 0\n`,
      { mode: 0o755 },
    );
    await new Promise((resolveKill, rejectKill) => {
      const killGuard = createPidGuard();
      const child = spawn(process.execPath, [HARNESS, "score", s2Out, "--rescore", "--lanes", "1"], {
        cwd: tmpdir(),
        env: r37Env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      killGuard.trackChild(child);
      const poll = setInterval(() => {
        if (existsSync(s2Patched)) {
          clearInterval(poll);
          killGuard.killPid(child.pid);
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        killGuard.killPid(child.pid);
        rejectKill(new Error("timed out waiting for --rescore to reach patched regression"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    assert.equal(existsSync(join(s2RunDir, "score.json")), true, "stale score.json remains on disk after SIGKILL");
    assert.equal(existsSync(join(s2RunDir, "scoring-baseline.json")), true, "scoring-baseline.json remains on disk");

    const rep = await harness(["report", s2Out]);
    assert.equal(rep.code, 0, rep.out);
    assert.match(rep.out, /^Scored runs: 0 \(1 not scored yet\)$/m, `report must exclude interrupted rescore: ${rep.out}`);

    const cln = await harness(["clean", s2Out]);
    assert.equal(cln.code, 0, cln.out);
    assert.equal(existsSync(s2Repo), true, "clean must not delete a run with unfinished rescoring");
    assert.match(cln.out, /scoring unfinished, kept/);

    const plainRetry = await harness(["score", s2Out, "--lanes", "1"]);
    assert.notEqual(plainRetry.code, 0, "plain score must enforce recovery check after interrupted --rescore");
    assert.match(plainRetry.out, /modified product tree/i);
    assert.deepEqual(processesUnder(s2Repo), [], "rejected recovery must still clean up surviving verifier processes");
    assert.equal(existsSync(join(s2RunDir, "scoring-baseline.json")), true);
  } finally {
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R38 S1, S1b, S1c & S2: cleanup preserves unrelated siblings, kills setsid descendants, recovers sibling-run verifiers, and clean respects score.lock", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r38-"));
  const pidGuard = createPidGuard();
  try {
    // R38 S1: Incidental `processesUnder(repo)` matches must be signaled individually (never by pgrp) so an
    // unrelated sibling and parent shell sharing the same process group survive untouched.
    const s1Dir = join(base, "r38-s1-repo");
    mkdirSync(s1Dir, { recursive: true });
    const s1PidsFile = join(base, "r38-s1-pids.txt");
    const outerShell = spawn(
      "/bin/sh",
      [
        "-c",
        `(cd "${s1Dir}" && exec sleep 30) & P_IN=$!; (cd "${tmpdir()}" && exec sleep 30) & P_OUT=$!; printf "%s %s %s\n" "$$" "$P_IN" "$P_OUT" > "${s1PidsFile}"; wait`,
      ],
      { cwd: tmpdir(), detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(outerShell);
    for (let i = 0; i < 80 && !existsSync(s1PidsFile); i++) await new Promise((r) => setTimeout(r, 25));
    const [parentPid, insidePid, outsidePid] = readFileSync(s1PidsFile, "utf8").trim().split(/\s+/).map(Number);
    pidGuard.track(parentPid, { group: true });
    pidGuard.track(insidePid);
    pidGuard.track(outsidePid);
    assert.equal(alive(parentPid), true);
    assert.equal(alive(insidePid), true);
    assert.equal(alive(outsidePid), true);
    const s1Res = await cleanupProcessesUnder(s1Dir);
    assert.deepEqual(s1Res.remaining, []);
    assert.equal(alive(insidePid), false, "incidental process inside repo must be terminated");
    assert.equal(alive(parentPid), true, "unrelated parent shell in shared process group must NOT be killed");
    assert.equal(alive(outsidePid), true, "unrelated sibling outside repo in shared process group must NOT be killed");
    pidGuard.killPid(parentPid);
    pidGuard.killPid(outsidePid);

    // R38 S1b: A tracked verifier that spawns a `setsid` worker outside `repo` ignoring `SIGTERM` must have its
    // worker retained by `(pid, start)` across parent exit and terminated by `SIGKILL`.
    const s1bDir = join(base, "r38-s1b-repo");
    mkdirSync(s1bDir, { recursive: true });
    const s1bWorkerFile = join(base, "r38-s1b-worker.pid");
    const verifier = spawn(
      "/bin/sh",
      [
        "-c",
        `setsid /bin/sh -c 'trap "" TERM; echo $$ > "${s1bWorkerFile}"; cd "${tmpdir()}"; exec sleep 30' </dev/null >/dev/null 2>&1 & wait`,
      ],
      { cwd: s1bDir, detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(verifier);
    for (let i = 0; i < 80 && !existsSync(s1bWorkerFile); i++) await new Promise((r) => setTimeout(r, 25));
    const workerPid = Number.parseInt(readFileSync(s1bWorkerFile, "utf8").trim(), 10);
    pidGuard.track(workerPid, { group: true });
    assert.equal(alive(verifier.pid), true);
    assert.equal(alive(workerPid), true);
    const stat = readFileSync(`/proc/${verifier.pid}/stat`, "utf8");
    const vStart = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const s1bRes = await cleanupProcessesUnder(s1bDir, { trackedPids: [{ pid: verifier.pid, start: vStart }] });
    assert.deepEqual(s1bRes.remaining, []);
    assert.equal(alive(verifier.pid), false, "tracked verifier must be terminated");
    assert.equal(alive(workerPid), false, "detached setsid worker ignoring SIGTERM must be retained and SIGKILLed");

    // R38 S1c: Two runs of the same fixture (`a-first` sorts before `z-second`); a surviving verifier recorded
    // against `z-second` holds a shared fixture PID check. Plain `score --lanes 1` must recover `z-second`'s
    // verifier BEFORE scoring `a-first`, so BOTH score `ok`.
    const s1cOut = join(base, "r38-s1c-batch");
    const s1cSharedPid = join(base, "r38-s1c-shared.pid");
    const s1cStarted = join(base, "r38-s1c-z-started");
    const s1cFast = join(base, "r38-s1c-fast");
    const makeRun = (name, sleepFirst) => {
      const rBase = join(base, `r38-s1c-${name}`);
      const rRepo = join(rBase, "jobrunner");
      const rHome = join(rBase, "home");
      copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, rRepo);
      gitInit(rRepo);
      mkdirSync(rHome, { recursive: true });
      writeFileSync(
        join(rRepo, "verify.sh"),
        `#!/bin/sh
if [ -f "${s1cSharedPid}" ]; then
  OLD=$(cat "${s1cSharedPid}")
  if [ -n "$OLD" ] && kill -0 "$OLD" 2>/dev/null; then
    echo "fixture resource still held by $OLD" >&2
    exit 1
  fi
fi
echo $$ > "${s1cSharedPid}"
${sleepFirst ? `if [ ! -f "${s1cFast}" ]; then touch "${s1cStarted}"; sleep 30; fi` : ""}
exit 0
`,
        { mode: 0o755 },
      );
      const id = `jobrunner.${name}.cli-skill.1`;
      mkdirSync(join(s1cOut, "runs", id), { recursive: true });
      writeFileSync(
        join(s1cOut, "runs", id, "result.json"),
        JSON.stringify({ id, fixture: "jobrunner", agent: name, arm: "cli-skill", n: 1, base: rBase, repo: rRepo, runHome: rHome }),
      );
      return { id, rBase, rRepo };
    };
    const rFirst = makeRun("a-first", false);
    const rSecond = makeRun("z-second", true);
    const r38Tmp = join(base, "r38-tmp");
    mkdirSync(r38Tmp, { recursive: true });
    const r38Env = { ...process.env, TMPDIR: r38Tmp };
    await new Promise((resolveKill, rejectKill) => {
      const killGuard = createPidGuard();
      const child = spawn(process.execPath, [HARNESS, "score", s1cOut, "--only", rSecond.id, "--lanes", "1"], {
        cwd: tmpdir(),
        env: r38Env,
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
      });
      killGuard.trackChild(child);
      const poll = setInterval(() => {
        if (existsSync(s1cStarted)) {
          clearInterval(poll);
          killGuard.killPid(child.pid);
        }
      }, 25);
      const guard = setTimeout(() => {
        clearInterval(poll);
        killGuard.killPid(child.pid);
        rejectKill(new Error("timed out waiting for z-second verifier to start"));
      }, 15_000);
      child.on("exit", () => {
        clearInterval(poll);
        clearTimeout(guard);
        resolveKill();
      });
    });
    const oldVerifierPid = Number.parseInt(readFileSync(s1cSharedPid, "utf8").trim(), 10);
    assert.equal(alive(oldVerifierPid), true);
    writeFileSync(s1cFast, "1");
    const s1cScore = await harness(["score", s1cOut, "--lanes", "1"]);
    assert.equal(s1cScore.code, 0, s1cScore.out);
    assert.equal(alive(oldVerifierPid), false);
    const firstScore = JSON.parse(readFileSync(join(s1cOut, "runs", rFirst.id, "score.json"), "utf8"));
    const secondScore = JSON.parse(readFileSync(join(s1cOut, "runs", rSecond.id, "score.json"), "utf8"));
    assert.equal(firstScore.tally.clean, "ok", `a-first must score ok after recovering z-second's verifier, got ${JSON.stringify(firstScore.cleanOutcomes)}`);
    assert.equal(secondScore.tally.clean, "ok");

    // R38 S2: `clean` must respect `score.lock` and refuse to delete queued repos while `--rescore` is running.
    const s2Out = join(base, "r38-s2-batch");
    const s2GateStarted = join(base, "r38-s2-r1-started");
    const s2GateRelease = join(base, "r38-s2-r1-release");
    const mkRescoreRun = (name) => {
      const rBase = join(base, `r38-s2-${name}`);
      const rRepo = join(rBase, "jobrunner");
      const rHome = join(rBase, "home");
      copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, rRepo);
      gitInit(rRepo);
      mkdirSync(rHome, { recursive: true });
      writeFileSync(join(rRepo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      const id = `jobrunner.${name}.cli-skill.1`;
      mkdirSync(join(s2Out, "runs", id), { recursive: true });
      writeFileSync(
        join(s2Out, "runs", id, "result.json"),
        JSON.stringify({ id, fixture: "jobrunner", agent: name, arm: "cli-skill", n: 1, base: rBase, repo: rRepo, runHome: rHome }),
      );
      return { id, rBase, rRepo };
    };
    const q1 = mkRescoreRun("r1");
    const q2 = mkRescoreRun("r2");
    const initScore = await harness(["score", s2Out, "--lanes", "1"]);
    assert.equal(initScore.code, 0, initScore.out);
    writeFileSync(
      join(q1.rRepo, "verify.sh"),
      `#!/bin/sh\ntouch "${s2GateStarted}"\ni=0\nwhile [ ! -f "${s2GateRelease}" ] && [ "$i" -lt 200 ]; do\n  sleep 0.05\n  i=$((i + 1))\ndone\nexit 0\n`,
      { mode: 0o755 },
    );
    const rescorePromise = new Promise((resolveRun) => {
      const child = spawn(process.execPath, [HARNESS, "score", s2Out, "--rescore", "--lanes", "1"], {
        cwd: tmpdir(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (out += d));
      child.on("close", (code) => resolveRun({ code, out }));
    });
    for (let i = 0; i < 200 && !existsSync(s2GateStarted); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(existsSync(s2GateStarted), true, "rescore should be actively verifying r1");
    const concurrentClean = await harness(["clean", s2Out]);
    assert.equal(concurrentClean.code, 2, `clean during active --rescore must exit 2: ${concurrentClean.out}`);
    assert.match(concurrentClean.out, /score\.lock/);
    assert.equal(existsSync(q2.rRepo), true, "queued rescore repo r2 must NOT be deleted by clean");
    writeFileSync(s2GateRelease, "go");
    const rescoreRes = await rescorePromise;
    assert.equal(rescoreRes.code, 0, rescoreRes.out);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R39 S1b: cleanup discovers reparented group members' setsid workers and zombie leader group members", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r39-s1b-"));
  const pidGuard = createPidGuard();
  try {
    // Case 1: Live verifier leader whose reparented group member spawned a `setsid` worker outside `repo`
    // ignoring `SIGTERM`. Fixed-point group+descendant closure must discover the `setsid` worker BEFORE signaling
    // so it is retained across `SIGTERM` and terminated by `SIGKILL`.
    const repo1 = join(base, "repo1");
    mkdirSync(repo1, { recursive: true });
    const reparentedFile = join(base, "reparented.pid");
    const setsidFile = join(base, "setsid.pid");
    const setsidScript = join(base, "setsid-worker.sh");
    const reparentedScript = join(base, "reparented-worker.sh");
    const verifierScript = join(base, "verifier.sh");
    writeFileSync(
      setsidScript,
      `#!/bin/sh\ntrap '' TERM\necho $$ > "${setsidFile}"\ncd "${tmpdir()}"\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      reparentedScript,
      `#!/bin/sh\nsetsid "${setsidScript}" </dev/null >/dev/null 2>&1 &\necho $$ > "${reparentedFile}"\ncd "${tmpdir()}"\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      verifierScript,
      `#!/bin/sh\n( "${reparentedScript}" </dev/null >/dev/null 2>&1 & )\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    const verifier = spawn(verifierScript, [], { cwd: repo1, detached: true, stdio: "ignore" });
    pidGuard.trackChild(verifier);
    for (let i = 0; i < 120 && (!existsSync(reparentedFile) || !existsSync(setsidFile)); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const reparentedPid = Number.parseInt(readFileSync(reparentedFile, "utf8").trim(), 10);
    const setsidPid = Number.parseInt(readFileSync(setsidFile, "utf8").trim(), 10);
    pidGuard.track(reparentedPid);
    pidGuard.track(setsidPid, { group: true });
    // Wait briefly for the intermediate subshell to exit so `reparentedPid` is truly reparented (ppid !== verifier.pid).
    let repStat = null;
    for (let i = 0; i < 40; i++) {
      try {
        const s = readFileSync(`/proc/${reparentedPid}/stat`, "utf8");
        const r = s.slice(s.lastIndexOf(")") + 2).split(" ");
        repStat = { ppid: Number(r[1]), pgrp: Number(r[2]) };
        if (repStat.ppid !== verifier.pid) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(alive(verifier.pid), true);
    assert.equal(alive(reparentedPid), true);
    assert.equal(alive(setsidPid), true);
    assert.equal(repStat?.pgrp, verifier.pid, "reparented worker must remain in the verifier's process group");
    assert.notEqual(repStat?.ppid, verifier.pid, "worker must be reparented away from the verifier");
    const vStat = readFileSync(`/proc/${verifier.pid}/stat`, "utf8");
    const vStart = vStat.slice(vStat.lastIndexOf(")") + 2).split(" ")[19];
    const r1 = await cleanupProcessesUnder(repo1, { trackedPids: [{ pid: verifier.pid, start: vStart }] });
    assert.deepEqual(r1.remaining, []);
    assert.equal(alive(verifier.pid), false);
    assert.equal(alive(reparentedPid), false);
    assert.equal(alive(setsidPid), false, "setsid grandchild spawned by reparented group member must be SIGKILLed");

    // Case 2: Zombie verifier leader (`state === "Z"`) with a live group member outside `repo`. Cleanup must NOT
    // skip the zombie leader's process group.
    const repo2 = join(base, "repo2");
    mkdirSync(repo2, { recursive: true });
    const zombieMeta = join(base, "zombie.json");
    const holder = spawn(
      "python3",
      [
        "-c",
        `import json, os, subprocess, time
p = subprocess.Popen(
    ["/bin/sh", "-c", "cd /tmp && sleep 30 & echo $! > " + json.dumps(${JSON.stringify(join(base, "zmember.pid"))}) + "; exit 0"],
    start_new_session=True,
)
for _ in range(120):
    try:
        st = open(f"/proc/{p.pid}/stat").read()
        rest = st[st.rfind(")") + 2:].split(" ")
        if rest[0] == "Z" and os.path.exists(${JSON.stringify(join(base, "zmember.pid"))}):
            member = int(open(${JSON.stringify(join(base, "zmember.pid"))}).read().strip())
            ${publishPythonFile(zombieMeta, 'json.dumps({"pid": p.pid, "start": rest[19], "member": member})', "            ")}
            break
    except Exception:
        pass
    time.sleep(0.025)
time.sleep(30)
`,
      ],
      { cwd: tmpdir(), detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(holder);
    for (let i = 0; i < 120 && !existsSync(zombieMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const z = JSON.parse(readFileSync(zombieMeta, "utf8"));
    pidGuard.track(z.member);
    const zStat = readFileSync(`/proc/${z.pid}/stat`, "utf8");
    assert.equal(zStat.slice(zStat.lastIndexOf(")") + 2).split(" ")[0], "Z", "verifier leader must be a zombie");
    assert.equal(alive(z.member), true, "live group member under zombie leader must be alive before cleanup");
    const r2 = await cleanupProcessesUnder(repo2, { trackedPids: [{ pid: z.pid, start: z.start }] });
    assert.deepEqual(r2.remaining, []);
    assert.equal(alive(z.member), false, "live group member under zombie verifier leader must be terminated");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R40 S1b, S1d & S2: zombie descendant session leader cleanup, normal sweep setsid discovery, and timer disarm on exit", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r40-"));
  const pidGuard = createPidGuard();
  try {
    // R40 S1b: Live verifier spawns a Python child that starts a new-session shell launching `sleep 30` in /tmp
    // and exiting without being reaped (so the descendant session leader is a zombie `Z`). Cleanup must register
    // the zombie descendant's process group and terminate `sleep 30`.
    const repo1 = join(base, "repo1");
    mkdirSync(repo1, { recursive: true });
    const meta1 = join(base, "s1b.json");
    const sleepPidFile1 = join(base, "s1b-sleep.pid");
    const verifier1 = spawn(
      "python3",
      [
        "-c",
        `import json, os, subprocess, time
p = subprocess.Popen(
    ["/bin/sh", "-c", "cd /tmp && sleep 30 & echo $! > " + json.dumps(${JSON.stringify(sleepPidFile1)}) + "; exit 0"],
    start_new_session=True,
)
for _ in range(120):
    try:
        st = open(f"/proc/{p.pid}/stat").read()
        rest = st[st.rfind(")") + 2:].split(" ")
        if rest[0] == "Z" and os.path.exists(${JSON.stringify(sleepPidFile1)}):
            sp = int(open(${JSON.stringify(sleepPidFile1)}).read().strip())
            ${publishPythonFile(meta1, 'json.dumps({"zombieShell": p.pid, "sleepPid": sp})', "            ")}
            break
    except Exception:
        pass
    time.sleep(0.025)
time.sleep(30)
`,
      ],
      { cwd: repo1, detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(verifier1);
    for (let i = 0; i < 120 && !existsSync(meta1); i++) await new Promise((r) => setTimeout(r, 25));
    const m1 = JSON.parse(readFileSync(meta1, "utf8"));
    pidGuard.track(m1.sleepPid);
    const zSt = readFileSync(`/proc/${m1.zombieShell}/stat`, "utf8");
    assert.equal(zSt.slice(zSt.lastIndexOf(")") + 2).split(" ")[0], "Z", "descendant session leader must be a zombie");
    assert.equal(alive(m1.sleepPid), true);
    const v1Stat = readFileSync(`/proc/${verifier1.pid}/stat`, "utf8");
    const v1Start = v1Stat.slice(v1Stat.lastIndexOf(")") + 2).split(" ")[19];
    const r1 = await cleanupProcessesUnder(repo1, { trackedPids: [{ pid: verifier1.pid, start: v1Start }] });
    assert.deepEqual(r1.remaining, []);
    if (verifier1.exitCode === null && verifier1.signalCode === null) {
      await new Promise((res) => verifier1.once("exit", res));
    }
    assert.equal(alive(verifier1.pid), false);
    assert.equal(alive(m1.sleepPid), false, "live sleep under zombie descendant session leader must be terminated");

    // R40 S1d: Normal verifier completion (`runVerify`) must also use fixed-point group+descendant discovery before
    // signaling so a group member that spawns an outside `setsid sleep 30` between `trackTree` samples is killed.
    const repo2 = join(base, "repo2");
    mkdirSync(repo2, { recursive: true });
    const workerPidFile2 = join(base, "s1d-worker.pid");
    const setsidWorker2 = join(base, "s1d-setsid.sh");
    const groupMember2 = join(base, "s1d-member.sh");
    writeFileSync(
      setsidWorker2,
      `#!/bin/sh\ntrap '' TERM\necho $$ > "${workerPidFile2}"\ncd "${tmpdir()}"\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      groupMember2,
      `#!/bin/sh\nsleep 0.12\nsetsid "${setsidWorker2}" </dev/null >/dev/null 2>&1 &\ncd "${tmpdir()}"\nexec sleep 30\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      join(repo2, "verify.sh"),
      `#!/bin/sh\n( "${groupMember2}" </dev/null >/dev/null 2>&1 & )\ni=0\nwhile [ ! -f "${workerPidFile2}" ] && [ "$i" -lt 40 ]; do\n  sleep 0.02\n  i=$((i + 1))\ndone\nexit 0\n`,
      { mode: 0o755 },
    );
    const r2 = await runVerify(repo2, { timeoutMs: 10_000 });
    assert.equal(r2.outcome, "pass", r2.tail);
    assert.equal(existsSync(workerPidFile2), true, "setsid worker must have started before verify.sh exited");
    const workerPid2 = Number.parseInt(readFileSync(workerPidFile2, "utf8").trim(), 10);
    pidGuard.track(workerPid2, { group: true });
    assert.equal(alive(workerPid2), false, "normal runVerify sweep must kill outside setsid worker spawned between samples");
    assert.ok(r2.leftovers >= 1, `expected leftovers >= 1, got ${r2.leftovers}`);

    // R40 S2: Disarm execution timeout immediately when verify.sh exits, so cleanup escalation (~1s) cannot push a
    // fast passing verify.sh over `timeoutMs` into a false `timeout` verdict.
    const repo3 = join(base, "repo3");
    mkdirSync(repo3, { recursive: true });
    const sleeper3 = join(base, "s2-sleeper.sh");
    writeFileSync(sleeper3, `#!/bin/sh\ntrap '' TERM\nexec sleep 5\n`, { mode: 0o755 });
    writeFileSync(
      join(repo3, "verify.sh"),
      `#!/bin/sh\n"${sleeper3}" </dev/null >/dev/null 2>&1 &\nsleep 0.6\nexit 0\n`,
      { mode: 0o755 },
    );
    const r3 = await runVerify(repo3, { timeoutMs: 1200 });
    assert.equal(r3.code, 0);
    assert.equal(r3.outcome, "pass", `exit-0 verifier must not become timeout during cleanup: ${JSON.stringify(r3)}`);
    assert.deepEqual(processesUnder(repo3), []);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R41 S1e, S1f, S1g & S1c: timeout tree scan, symlinked repo root rejection, /proc-less group cleanup, and serialized cross-process slot reservation", { timeout: 60_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r41-"));
  const pidGuard = createPidGuard();
  try {
    // R41 S1e (runVerify): Python verifier waits 160ms, spawns a detached `setsid sleep 30` outside repo, then
    // waits; timeout at 550ms (before the 1000ms periodic tree poll) must scan descendants BEFORE signaling.
    const repo1 = join(base, "r41-s1e-verify");
    mkdirSync(repo1, { recursive: true });
    const wPid1 = join(base, "s1e-verify-worker.pid");
    writeFileSync(
      join(repo1, "verify.sh"),
      `#!/usr/bin/env python3
import subprocess, time
time.sleep(0.16)
p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
open(${JSON.stringify(wPid1)}, "w").write(str(p.pid))
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const rVerify = await runVerify(repo1, { timeoutMs: 550 });
    assert.equal(rVerify.outcome, "timeout", JSON.stringify(rVerify));
    const wp1 = Number.parseInt(readFileSync(wPid1, "utf8").trim(), 10);
    pidGuard.track(wp1, { group: true });
    assert.ok(rVerify.leftovers >= 1, `expected leftovers >= 1, got ${rVerify.leftovers}`);
    assert.equal(alive(wp1), false, "runVerify timeout must scan and kill detached worker spawned before timeout");

    // R41 S1e (runAgent): Same race on `runAgent` timeout (5000ms periodic poll vs 550ms timeout).
    const repo1b = join(base, "r41-s1e-agent");
    mkdirSync(repo1b, { recursive: true });
    const wPid1b = join(base, "s1e-agent-worker.pid");
    const agentScript = join(base, "s1e-agent.py");
    writeFileSync(
      agentScript,
      `#!/usr/bin/env python3
import subprocess, time
time.sleep(0.16)
p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
open(${JSON.stringify(wPid1b)}, "w").write(str(p.pid))
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const rAgent = await runAgent("python3", [agentScript], {
      cwd: repo1b,
      env: process.env,
      timeoutMs: 550,
      logBase: join(base, "s1e-agent-log"),
    });
    assert.equal(rAgent.timedOut, true);
    const wp1b = Number.parseInt(readFileSync(wPid1b, "utf8").trim(), 10);
    pidGuard.track(wp1b, { group: true });
    assert.ok(rAgent.leftovers >= 1, `expected agent leftovers >= 1, got ${rAgent.leftovers}`);
    assert.equal(alive(wp1b), false, "runAgent timeout must scan and kill detached worker spawned before timeout");

    // R41 S1f: A symlink replacing the repository root must be rejected by `hasSymlinkAncestor`,
    // `clearPythonBytecodeCaches`, `restoreFiles`, and `scoreInPlace` without touching the symlink destination.
    const outside = join(base, "r41-s1f-outside");
    mkdirSync(join(outside, "__pycache__"), { recursive: true });
    mkdirSync(join(outside, "src"), { recursive: true });
    writeFileSync(join(outside, "outside.pyc"), "keep-pyc");
    writeFileSync(join(outside, "__pycache__", "keep.pyc"), "keep-cache");
    writeFileSync(join(outside, "src", "queue.js"), "original-outside\n");
    const symlinkRepo = join(base, "r41-s1f-symlink-repo");
    symlinkSync(outside, symlinkRepo);
    assert.equal(hasSymlinkAncestor(symlinkRepo, "src/queue.js"), true, "hasSymlinkAncestor must reject symlinked repo root");
    assert.throws(() => clearPythonBytecodeCaches(symlinkRepo), /symlinked or non-directory repo root/);
    assert.equal(existsSync(join(outside, "outside.pyc")), true, "outside .pyc must NOT be deleted through symlinked root");
    assert.equal(existsSync(join(outside, "__pycache__", "keep.pyc")), true, "outside __pycache__ must NOT be deleted");
    assert.throws(
      () => restoreFiles(symlinkRepo, new Map([["src/queue.js", { bytes: Buffer.from("overwritten\n"), mode: 0o644 }]])),
      /symlinked or non-directory repo root/,
    );
    assert.equal(readFileSync(join(outside, "src", "queue.js"), "utf8"), "original-outside\n");
    await assert.rejects(() => scoreInPlace(symlinkRepo, "jobrunner"), /symlinked or non-directory|inaccessible/i);

    // R41 S1g: When `/proc` is unavailable (`procRoot` missing), `runVerify` / `sweep` must still kill same-group
    // background children via process-group signaling fallback instead of returning `leftovers: 0`.
    const repo3 = join(base, "r41-s1g-noproc");
    mkdirSync(repo3, { recursive: true });
    const bgPidFile3 = join(base, "s1g-bg.pid");
    writeFileSync(
      join(repo3, "verify.sh"),
      `#!/bin/sh\nsleep 30 &\necho $! > "${bgPidFile3}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const rNoProc = await runVerify(repo3, { timeoutMs: 10_000, procRoot: join(base, "missing-proc") });
    assert.equal(rNoProc.outcome, "pass");
    const bg3 = Number.parseInt(readFileSync(bgPidFile3, "utf8").trim(), 10);
    pidGuard.track(bg3);
    assert.ok(rNoProc.leftovers >= 1, `expected leftovers >= 1 under missing /proc, got ${rNoProc.leftovers}`);
    assert.equal(alive(bg3), false, "same-group background sleep must be killed even when /proc is unavailable");

    // R41 S1c: Two concurrent runner processes racing for DIFFERENT fixtures under `--parallel 1` via
    // `reserveRunSlot` must serialize check+reservation so at most one slot is granted.
    const batchDir = join(base, "r41-s1c-batch");
    mkdirSync(batchDir, { recursive: true });
    const harnessUrl = new URL("./harness.mjs", import.meta.url).href;
    const racerCode = `
      import { rmSync } from "node:fs";
      import { reserveRunSlot } from ${JSON.stringify(harnessUrl)};
      const [out, fixture] = process.argv.slice(1);
      const slot = reserveRunSlot(out, { fixture, agent: "codex", arm: "without", n: 1 }, 1);
      if (slot) {
        process.stdout.write("WON:" + fixture + "\\n");
        await new Promise((r) => setTimeout(r, 400));
        rmSync(slot.startedFile, { force: true });
        slot.releaseFixture();
      } else {
        process.stdout.write("HELD:" + fixture + "\\n");
      }
    `;
    const runRacer = (fixture) =>
      new Promise((resolveRacer) => {
        const c = spawn(process.execPath, ["--input-type=module", "-e", racerCode, batchDir, fixture], {
          cwd: tmpdir(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        let out = "";
        c.stdout.on("data", (d) => (out += d));
        c.stderr.on("data", (d) => (out += d));
        c.on("close", (code) => resolveRacer({ code, out: out.trim() }));
      });
    const [raceA, raceB] = await Promise.all([runRacer("jobrunner"), runRacer("csvtool")]);
    assert.equal(raceA.code, 0, raceA.out);
    assert.equal(raceB.code, 0, raceB.out);
    const winners = [raceA, raceB].filter((x) => x.out.startsWith("WON:"));
    assert.equal(winners.length, 1, `expected exactly 1 slot winner under parallel=1, got: ${raceA.out} / ${raceB.out}`);
    // Sanity check direct API in-process too:
    const directSlot = reserveRunSlot(batchDir, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1);
    assert.ok(directSlot);
    assert.equal(reserveRunSlot(batchDir, { fixture: "csvtool", agent: "codex", arm: "without", n: 1 }, 1), null);
    rmSync(directSlot.startedFile, { force: true });
    directSlot.releaseFixture();
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R42 S1e, S1f & S1g: run-token SIGTERM-handler cleanup, replaced repo root cache guard, and /proc-less persisted recovery safety", { timeout: 90_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r42-"));
  const pidGuard = createPidGuard();
  try {
    // R42 S1e (Case 1 — runVerify timeout): A script that handles `SIGTERM` by spawning a detached `setsid sleep 30`
    // worker in `/tmp` and exiting immediately must still have that worker discovered via `RUN_TOKEN_ENV` and killed.
    const repo1 = join(base, "r42-s1e-verify-term");
    mkdirSync(repo1, { recursive: true });
    const wPid1 = join(base, "s1e-verify-term.pid");
    writeFileSync(
      join(repo1, "verify.sh"),
      `#!/usr/bin/env python3
import signal, subprocess, sys, time
def on_term(signum, frame):
    p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
    open(${JSON.stringify(wPid1)}, "w").write(str(p.pid))
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const rVerifyTerm = await runVerify(repo1, { timeoutMs: 350 });
    assert.equal(rVerifyTerm.outcome, "timeout", JSON.stringify(rVerifyTerm));
    const wp1 = Number.parseInt(readFileSync(wPid1, "utf8").trim(), 10);
    pidGuard.track(wp1, { group: true });
    assert.ok(rVerifyTerm.leftovers >= 1, `expected leftovers >= 1, got ${rVerifyTerm.leftovers}`);
    assert.equal(alive(wp1), false, "detached worker spawned in runVerify SIGTERM handler must be killed");

    // R42 S1e (Case 2 — runAgent timeout): Same `SIGTERM`-handler detached worker on `runAgent` timeout.
    const repo2 = join(base, "r42-s1e-agent-term");
    mkdirSync(repo2, { recursive: true });
    const wPid2 = join(base, "s1e-agent-term.pid");
    const agentScript = join(base, "s1e-agent-term.py");
    writeFileSync(
      agentScript,
      `#!/usr/bin/env python3
import signal, subprocess, sys, time
def on_term(signum, frame):
    p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
    open(${JSON.stringify(wPid2)}, "w").write(str(p.pid))
    sys.exit(0)
signal.signal(signal.SIGTERM, on_term)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const rAgentTerm = await runAgent("python3", [agentScript], {
      cwd: repo2,
      env: process.env,
      timeoutMs: 350,
      logBase: join(base, "s1e-agent-term-log"),
    });
    assert.equal(rAgentTerm.timedOut, true);
    const wp2 = Number.parseInt(readFileSync(wPid2, "utf8").trim(), 10);
    pidGuard.track(wp2, { group: true });
    assert.ok(rAgentTerm.leftovers >= 1, `expected agent leftovers >= 1, got ${rAgentTerm.leftovers}`);
    assert.equal(alive(wp2), false, "detached worker spawned in runAgent SIGTERM handler must be killed");

    // R42 S1e (Case 3 — runVerify fast normal exit): Detached worker spawned and parent exits immediately before
    // any periodic `trackTree` sample fires.
    const repo3 = join(base, "r42-s1e-fast-exit");
    mkdirSync(repo3, { recursive: true });
    const wPid3 = join(base, "s1e-fast-exit.pid");
    writeFileSync(
      join(repo3, "verify.sh"),
      `#!/usr/bin/env python3
import subprocess
p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
open(${JSON.stringify(wPid3)}, "w").write(str(p.pid))
`,
      { mode: 0o755 },
    );
    const rFast = await runVerify(repo3, { timeoutMs: 10_000 });
    assert.equal(rFast.outcome, "pass", JSON.stringify(rFast));
    const wp3 = Number.parseInt(readFileSync(wPid3, "utf8").trim(), 10);
    pidGuard.track(wp3, { group: true });
    assert.ok(rFast.leftovers >= 1, `expected fast-exit leftovers >= 1, got ${rFast.leftovers}`);
    assert.equal(alive(wp3), false, "detached worker spawned right before normal exit must be killed");

    // R42 S1e (Case 4 — persisted `scoring-verifier.json` recovery with `runToken`): Even after the recorded
    // verifier PID has exited, a surviving detached worker carrying `RUN_TOKEN_ENV` is terminated on recovery.
    const s1eOut = join(base, "r42-s1e-recover-batch");
    const s1eRepo = join(base, "r42-s1e-recover-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s1eRepo);
    gitInit(s1eRepo);
    writeFileSync(join(s1eRepo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const recId = "jobrunner.codex.without.1";
    const recDir = join(s1eOut, "runs", recId);
    mkdirSync(recDir, { recursive: true });
    const recToken = "r42recovertoken0123456789";
    const orphan = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: recToken },
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(orphan);
    assert.equal(alive(orphan.pid), true);
    writeFileSync(join(recDir, "result.json"), JSON.stringify({ id: recId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: s1eRepo }));
    writeFileSync(join(recDir, "scoring-verifier.json"), JSON.stringify({ pid: 999_999_999, start: "1", runToken: recToken }));
    const recRes = await harness(["score", s1eOut, "--lanes", "1"]);
    assert.equal(recRes.code, 0, recRes.out);
    assert.equal(alive(orphan.pid), false, "persisted runToken recovery must kill surviving detached worker");

    // R42 S1f (Case 1 — during `scoreInPlace`): If `verify.sh` swaps `repo` for a different real directory
    // containing `.pyc` files, `scoreInPlace` must reject the replaced root BEFORE clearing Python bytecode caches.
    const s1fBase = join(base, "r42-s1f-inplace");
    const s1fRepo = join(s1fBase, "jobrunner");
    const s1fReplacement = join(s1fBase, "replacement-dir");
    const s1fMoved = join(s1fBase, "moved-orig");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s1fRepo);
    gitInit(s1fRepo);
    mkdirSync(join(s1fReplacement, "__pycache__"), { recursive: true });
    writeFileSync(join(s1fReplacement, "keep.pyc"), "preserve-root-pyc");
    writeFileSync(join(s1fReplacement, "__pycache__", "mod.pyc"), "preserve-cache-pyc");
    writeFileSync(
      join(s1fRepo, "verify.sh"),
      `#!/bin/sh\nmv "${s1fRepo}" "${s1fMoved}"\nmv "${s1fReplacement}" "${s1fRepo}"\nexit 0\n`,
      { mode: 0o755 },
    );
    await assert.rejects(() => scoreInPlace(s1fRepo, "jobrunner", { runs: 1 }), /replaced repo root/);
    assert.equal(existsSync(join(s1fRepo, "keep.pyc")), true, "replacement dir's keep.pyc must NOT be deleted");
    assert.equal(existsSync(join(s1fRepo, "__pycache__", "mod.pyc")), true, "replacement dir's __pycache__/mod.pyc must NOT be deleted");

    // R42 S1f (Case 2 — before `scoreOne` retry with `scoring-baseline.json`): Replacing `repo` with a different
    // real directory after an interrupted scoring run must fail BEFORE deleting `.pyc` files in the replacement.
    const s1f2Out = join(base, "r42-s1f-retry-batch");
    const s1f2Base = join(base, "r42-s1f-retry-base");
    const s1f2Repo = join(s1f2Base, "jobrunner");
    const s1f2Replacement = join(s1f2Base, "replacement");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, s1f2Repo);
    gitInit(s1f2Repo);
    const origLst = lstatSync(s1f2Repo);
    const s1f2Id = "jobrunner.codex.without.1";
    const s1f2Dir = join(s1f2Out, "runs", s1f2Id);
    mkdirSync(s1f2Dir, { recursive: true });
    writeFileSync(join(s1f2Dir, "result.json"), JSON.stringify({ id: s1f2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: s1f2Repo }));
    writeFileSync(
      join(s1f2Dir, "scoring-baseline.json"),
      JSON.stringify({ inaccessible: false, repoMode: origLst.mode & 0o7777, repoDev: origLst.dev, repoIno: origLst.ino, entries: {} }),
    );
    renameSync(s1f2Repo, join(s1f2Base, "orig-aside"));
    mkdirSync(join(s1f2Replacement, "__pycache__"), { recursive: true });
    writeFileSync(join(s1f2Replacement, "keep.pyc"), "keep-retry-pyc");
    writeFileSync(join(s1f2Replacement, "__pycache__", "mod.pyc"), "keep-retry-cache");
    renameSync(s1f2Replacement, s1f2Repo);
    const retryRes = await harness(["score", s1f2Out, "--lanes", "1"]);
    assert.equal(retryRes.code, 1, retryRes.out);
    assert.match(retryRes.out, /replaced repo root/);
    assert.equal(existsSync(join(s1f2Repo, "keep.pyc")), true, "retry must NOT delete keep.pyc inside replaced repo root");
    assert.equal(existsSync(join(s1f2Repo, "__pycache__", "mod.pyc")), true, "retry must NOT delete __pycache__/mod.pyc inside replaced repo root");

    // R42 S1g: When `/proc` is unavailable (`procRoot` missing), persisted recovery (`allowBlindGroupFallback`
    // default false) must NOT blindly signal an unverified PID/PGID (which could be a recycled unrelated group)
    // and must report it in `remaining` so recovery fails closed.
    const unrelated = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelated);
    assert.equal(alive(unrelated.pid), true);
    const s1gRes = await cleanupProcessesUnder(base, {
      trackedPids: [{ pid: unrelated.pid, start: "999999" }],
      procRoot: join(base, "no-such-proc"),
    });
    assert.equal(s1gRes.killed, 0, "persisted /proc-less recovery must not signal unverified PID/PGID");
    assert.deepEqual(s1gRes.remaining, [unrelated.pid], "live unverified group must be reported in remaining");
    assert.equal(alive(unrelated.pid), true, "unrelated live process group must remain untouched");
    // Wait for explicit teardown of `unrelated` to be reaped cleanly.
    await pidGuard.reapChild(unrelated);
    assert.equal(alive(unrelated.pid), false);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R43 #1, #2, #4, #5 & #6: recovery repo-identity guard, strict persisted PID/PGID identity, consecutive empty scans, sweep survivor propagation, and serialized stale-lock takeover", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r43-"));
  const pidGuard = createPidGuard();
  const waitReap = async (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await Promise.race([new Promise((res) => child.once("exit", res)), new Promise((res) => setTimeout(res, 200))]);
  };
  const reap = (child) => pidGuard.reapChild(child);
  try {
    // R43 #1: Replacing `repo` with a different directory containing an unrelated running process must NOT let
    // `recoverFixtureVerifiers` kill that unrelated process before `scoreOne` rejects the replaced repo root,
    // while still killing an independently verified (`runToken`) leftover verifier process.
    const r1Out = join(base, "r43-1-batch");
    const r1Base = join(base, "r43-1-base");
    const r1Repo = join(r1Base, "jobrunner");
    const r1Replacement = join(r1Base, "replacement-dir");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r1Repo);
    gitInit(r1Repo);
    const r1OrigLst = lstatSync(r1Repo);
    const r1Id = "jobrunner.codex.without.1";
    const r1Dir = join(r1Out, "runs", r1Id);
    mkdirSync(r1Dir, { recursive: true });
    writeFileSync(
      join(r1Dir, "result.json"),
      JSON.stringify({ id: r1Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r1Repo }),
    );
    writeFileSync(
      join(r1Dir, "scoring-baseline.json"),
      JSON.stringify({ inaccessible: false, repoMode: r1OrigLst.mode & 0o7777, repoDev: r1OrigLst.dev, repoIno: r1OrigLst.ino, entries: {} }),
    );
    const r1Token = "r43verifiedtoken00112233";
    const verifiedWorker = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: r1Token },
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(verifiedWorker);
    writeFileSync(join(r1Dir, "scoring-verifier.json"), JSON.stringify({ pid: 999_999_999, start: "1", runToken: r1Token }));
    renameSync(r1Repo, join(r1Base, "orig-aside"));
    mkdirSync(r1Replacement, { recursive: true });
    renameSync(r1Replacement, r1Repo);
    const unrelatedInReplacement = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: r1Repo, detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelatedInReplacement);
    assert.equal(alive(unrelatedInReplacement.pid), true);
    assert.equal(alive(verifiedWorker.pid), true);
    const r1Tmp = join(base, "r49-1-tmp");
    mkdirSync(r1Tmp, { recursive: true });
    const r1Score = await harness(["score", r1Out, "--lanes", "1"], { ...process.env, TMPDIR: r1Tmp });
    assert.equal(r1Score.code, 1, r1Score.out);
    assert.match(r1Score.out, /replaced repo root/);
    assert.equal(alive(verifiedWorker.pid), false, "independently verified runToken worker must still be cleaned up");
    assert.equal(alive(unrelatedInReplacement.pid), true, "unrelated process inside replaced repo dir must NOT be killed");
    await reap(unrelatedInReplacement);
    await reap(verifiedWorker);

    // R43 #2: Persisted recovery when `/proc` IS available must require positive identity evidence:
    // (a) saved `start: null` without a matching runToken must NOT signal an unrelated live leader and must fail closed;
    // (b) absent leader + newer process in recycled group carrying a different runToken must NOT be signaled;
    // (c) absent leader + newer unverified process (no runToken) in group must NOT be signaled and must fail closed.
    const fakeProc2 = join(base, "r43-2-proc");
    mkdirSync(join(fakeProc2, "1"), { recursive: true });
    writeFileSync(join(fakeProc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const liveLeader = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    const otherRunMember = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    const unverMember = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(liveLeader);
    pidGuard.trackChild(otherRunMember);
    pidGuard.trackChild(unverMember);
    mkdirSync(join(fakeProc2, String(liveLeader.pid)), { recursive: true });
    writeFileSync(join(fakeProc2, String(liveLeader.pid), "stat"), readFileSync(`/proc/${liveLeader.pid}/stat`, "utf8"));
    mkdirSync(join(fakeProc2, String(otherRunMember.pid)), { recursive: true });
    writeFileSync(
      join(fakeProc2, String(otherRunMember.pid), "stat"),
      `${otherRunMember.pid} (sleep) S 1 888888 888888 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999999999 0 0\n`,
    );
    writeFileSync(join(fakeProc2, String(otherRunMember.pid), "environ"), `${RUN_TOKEN_ENV}=tok-other-run\0`);
    mkdirSync(join(fakeProc2, String(unverMember.pid)), { recursive: true });
    writeFileSync(
      join(fakeProc2, String(unverMember.pid), "stat"),
      `${unverMember.pid} (sleep) S 1 777777 777777 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999999999 0 0\n`,
    );

    const r2a = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: liveLeader.pid, start: null }],
      procRoot: fakeProc2,
    });
    assert.equal(r2a.killed, 0, "persisted start:null must never signal an unrelated live leader");
    assert.deepEqual(r2a.remaining, [liveLeader.pid], "persisted start:null must fail closed in remaining");
    assert.equal(alive(liveLeader.pid), true);

    const r2b = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: 888888, start: "1000" }],
      runTokens: ["tok-old-run"],
      procRoot: fakeProc2,
    });
    assert.equal(r2b.killed, 0, "absent leader must never signal a recycled group member with a different runToken");
    assert.deepEqual(r2b.remaining, []);
    assert.equal(alive(otherRunMember.pid), true);

    const r2c = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: 777777, start: "1000" }],
      runTokens: ["tok-old-run"],
      procRoot: fakeProc2,
    });
    assert.equal(r2c.killed, 0, "absent leader must never signal an unverified group member without matching token");
    assert.deepEqual(r2c.remaining, [unverMember.pid], "absent leader with unverified group member must fail closed");
    assert.equal(alive(unverMember.pid), true);
    await reap(liveLeader);
    await reap(otherRunMember);
    await reap(unverMember);

    // R43 #4 (Case a — initial empty scan + Case b — post-signaling empty scan): Consecutive empty scans separated
    // by a settle delay catch a newly detached token-bearing worker appearing right after an empty snapshot.
    const fakeProc4a = join(base, "r43-4a-proc");
    mkdirSync(fakeProc4a, { recursive: true });
    symlinkSync("/proc/1", join(fakeProc4a, "1"));
    const tok4a = "r43emptyinit001122";
    const lateWorkerA = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: tok4a },
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(lateWorkerA);
    setTimeout(() => {
      try {
        symlinkSync(`/proc/${lateWorkerA.pid}`, join(fakeProc4a, String(lateWorkerA.pid)));
      } catch {}
    }, 12);
    const r4a = await cleanupProcessesUnder(null, { runTokens: [tok4a], procRoot: fakeProc4a });
    assert.ok(r4a.killed >= 1, `confirmation scan must catch newly detached worker, got ${JSON.stringify(r4a)}`);
    assert.deepEqual(r4a.remaining, []);
    await reap(lateWorkerA);
    assert.equal(alive(lateWorkerA.pid), false);

    const fakeProc4b = join(base, "r43-4b-proc");
    mkdirSync(fakeProc4b, { recursive: true });
    symlinkSync("/proc/1", join(fakeProc4b, "1"));
    const tok4b = "r43emptysig001122";
    const firstWorker = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: tok4b },
      detached: true,
      stdio: "ignore",
    });
    const secondWorker = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: tok4b },
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(firstWorker);
    pidGuard.trackChild(secondWorker);
    symlinkSync(`/proc/${firstWorker.pid}`, join(fakeProc4b, String(firstWorker.pid)));
    firstWorker.once("exit", () => {
      // Wait 60ms (past the first 50ms post-signal empty scan, before the +40ms confirmation scan) so this
      // specifically exercises the post-signaling consecutive-empty-scan requirement.
      setTimeout(() => {
        try {
          symlinkSync(`/proc/${secondWorker.pid}`, join(fakeProc4b, String(secondWorker.pid)));
        } catch {}
      }, 60);
    });
    const r4b = await cleanupProcessesUnder(null, { runTokens: [tok4b], procRoot: fakeProc4b });
    assert.ok(r4b.killed >= 2, `post-signal confirmation scan must catch worker spawned after exit, got ${JSON.stringify(r4b)}`);
    assert.deepEqual(r4b.remaining, []);
    await reap(firstWorker);
    await reap(secondWorker);
    assert.equal(alive(secondWorker.pid), false);

    // R43 #5: When `sweep` leaves surviving processes, `runVerify` / `runCounted` and `runAgent` must propagate
    // cleanup failure, retain their recovery record (`onExit` NOT called), and prevent subsequent retry attempts.
    const repo5 = join(base, "r43-5-repo");
    mkdirSync(repo5, { recursive: true });
    const attemptsLog = join(base, "r43-5-attempts.log");
    writeFileSync(join(repo5, "verify.sh"), `#!/bin/sh\necho attempt >> "${attemptsLog}"\nexit 1\n`, { mode: 0o755 });
    const fakeProc5 = join(base, "r43-5-proc");
    mkdirSync(join(fakeProc5, "1"), { recursive: true });
    writeFileSync(join(fakeProc5, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const verifierRec = join(base, "r43-5-verifier.json");
    let netTick = 0;
    let verifyOnExitCalls = 0;
    await assert.rejects(
      () =>
        runCounted(
          repo5,
          {
            procRoot: fakeProc5,
            interfaces: () => `net-${++netTick}`,
            onSpawn: (info) => {
              writeFileSync(verifierRec, JSON.stringify(info));
              mkdirSync(join(fakeProc5, "99999999"), { recursive: true });
              writeFileSync(
                join(fakeProc5, "99999999", "stat"),
                "99999999 (survivor) S 1 99999999 99999999 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0\n",
              );
              writeFileSync(join(fakeProc5, "99999999", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
            },
            onExit: () => {
              verifyOnExitCalls++;
              rmSync(verifierRec, { force: true });
            },
          },
          2,
        ),
      /surviving process/i,
    );
    assert.equal(verifyOnExitCalls, 0, "onExit must NOT be called when sweep fails with surviving processes");
    assert.equal(existsSync(verifierRec), true, "scoring-verifier recovery record must be retained on cleanup failure");
    assert.equal(readFileSync(attemptsLog, "utf8").trim().split("\n").length, 1, "attempt 2 must NOT start after cleanup failure");

    const agentRec = join(base, "r43-5-agent.json");
    let agentOnExitCalls = 0;
    const fakeProc5b = join(base, "r43-5b-proc");
    mkdirSync(join(fakeProc5b, "1"), { recursive: true });
    writeFileSync(join(fakeProc5b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    await assert.rejects(
      () =>
        runAgent("/bin/sh", ["-c", "exit 0"], {
          cwd: repo5,
          env: process.env,
          timeoutMs: 10_000,
          logBase: join(base, "r43-5-agent-log"),
          procRoot: fakeProc5b,
          onSpawn: (info) => {
            writeFileSync(agentRec, JSON.stringify(info));
            mkdirSync(join(fakeProc5b, "99999998"), { recursive: true });
            writeFileSync(
              join(fakeProc5b, "99999998", "stat"),
              "99999998 (survivor) S 1 99999998 99999998 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 500 0 0\n",
            );
            writeFileSync(join(fakeProc5b, "99999998", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
          },
          onExit: () => {
            agentOnExitCalls++;
            rmSync(agentRec, { force: true });
          },
        }),
      /surviving process/i,
    );
    assert.equal(agentOnExitCalls, 0, "runAgent onExit must NOT be called when sweep fails with surviving processes");
    assert.equal(existsSync(agentRec), true, "agent-process recovery record must be retained on cleanup failure");

    // R43 #6: Serialized stale-lock reclamation — both direct preemption check and three-contender multi-process
    // stress race across 30 stale-lock takeover rounds must NEVER grant two concurrent lock acquisitions.
    const lockFile = join(base, "r43-6.lock");
    const reclaimDir = `${lockFile}.reclaim.d`;
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, token: "dead-preempt" }));
    mkdirSync(reclaimDir, { recursive: true });
    const liveClaim = join(reclaimDir, "c-live-reclaimer");
    writeFileSync(liveClaim, JSON.stringify({ pid: process.ppid, token: "live-reclaimer" }));
    assert.equal(acquireLock(lockFile, "contender-b"), null, "must not reclaim while another live contender holds reclaim mutex");
    assert.equal(JSON.parse(readFileSync(lockFile, "utf8")).token, "dead-preempt", "lock file must stay untouched while reclaim mutex is held");
    rmSync(liveClaim, { force: true });
    const took = acquireLock(lockFile, "contender-b");
    assert.equal(typeof took, "function", "reclaim must succeed once reclaim mutex is free");
    took();

    const raceLock = join(base, "r43-6-race.lock");
    const raceLog = join(base, "r43-6-race.log");
    const harnessUrl = new URL("./harness.mjs", import.meta.url).href;
    const rounds = 25;
    const contenderCode = `
      import { appendFileSync, existsSync } from "node:fs";
      import { acquireLock } from ${JSON.stringify(harnessUrl)};
      const [lockPath, logPath, goPrefix, totalStr, who] = process.argv.slice(1);
      const total = Number(totalStr);
      for (let r = 0; r < total; r++) {
        const goFile = goPrefix + r;
        while (!existsSync(goFile)) await new Promise((res) => setTimeout(res, 1));
        const release = acquireLock(lockPath, who + "-" + r);
        if (release) {
          appendFileSync(logPath, r + " in " + who + "\\n");
          await new Promise((res) => setTimeout(res, 12));
          appendFileSync(logPath, r + " out " + who + "\\n");
          release();
        }
        appendFileSync(goPrefix + r + ".done." + who, "1");
      }
    `;
    const goPrefix = join(base, "r43-6-go-");
    const contenders = ["A", "B", "C"].map((who) =>
      new Promise((res, rej) => {
        const p = spawn(process.execPath, ["--input-type=module", "-e", contenderCode, raceLock, raceLog, goPrefix, String(rounds), who], {
          cwd: tmpdir(),
          stdio: ["ignore", "ignore", "pipe"],
        });
        let err = "";
        p.stderr.on("data", (d) => (err += d));
        p.on("exit", (code) => (code === 0 ? res() : rej(new Error(`contender ${who} exited ${code}: ${err}`))));
      }),
    );
    for (let r = 0; r < rounds; r++) {
      rmSync(raceLock, { force: true });
      writeFileSync(raceLock, JSON.stringify({ pid: 999_999_999, token: `dead-${r}` }));
      writeFileSync(`${goPrefix}${r}`, "go");
      while (!["A", "B", "C"].every((who) => existsSync(`${goPrefix}${r}.done.${who}`))) {
        await new Promise((res) => setTimeout(res, 2));
      }
    }
    await Promise.all(contenders);
    const events = readFileSync(raceLog, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [round, kind, who] = line.split(" ");
        return { round: Number(round), kind, who };
      });
    assert.ok(events.length >= rounds * 2, `expected at least 1 winner per round across ${rounds} rounds, got ${events.length / 2}`);
    let activeHolder = null;
    for (const ev of events) {
      if (ev.kind === "in") {
        assert.equal(activeHolder, null, `round ${ev.round}: ${ev.who} acquired stale lock concurrently with ${activeHolder}`);
        activeHolder = `${ev.round}:${ev.who}`;
      } else {
        assert.equal(activeHolder, `${ev.round}:${ev.who}`);
        activeHolder = null;
      }
    }
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R44 #1-#6, #8, #9 & #12: live sweep repo-identity guard, incomplete baseline fallback, clean identity guard, retired recycled PGID, zombie start:null, persisted survivors, onSpawn cleanup, started start-time, and missing-repo recovery", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r44-"));
  const pidGuard = createPidGuard();
  const waitReap = async (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await Promise.race([new Promise((res) => child.once("exit", res)), new Promise((res) => setTimeout(res, 200))]);
  };
  const reap = (child) => pidGuard.reapChild(child);
  try {
    // R44 #1 (runVerify & runAgent): Live `sweep` must NOT signal an unrelated process inside a replacement
    // directory if `verify.sh` or the agent swapped `repo` during execution.
    const r1Base = join(base, "r44-1");
    const r1Repo = join(r1Base, "repo");
    const r1Repl = join(r1Base, "replacement");
    const r1Aside = join(r1Base, "aside");
    mkdirSync(r1Repo, { recursive: true });
    mkdirSync(r1Repl, { recursive: true });
    const unrelated1 = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: r1Repl, detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelated1);
    writeFileSync(
      join(r1Repo, "verify.sh"),
      `#!/bin/sh\nmv "${r1Repo}" "${r1Aside}"\nmv "${r1Repl}" "${r1Repo}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const rv1 = await runVerify(r1Repo, { timeoutMs: 10_000 });
    assert.equal(rv1.outcome, "pass");
    assert.equal(alive(unrelated1.pid), true, "runVerify live sweep must NOT signal unrelated process in replaced repo dir");
    await reap(unrelated1);

    const r1bBase = join(base, "r44-1b");
    const r1bRepo = join(r1bBase, "repo");
    const r1bRepl = join(r1bBase, "replacement");
    const r1bAside = join(r1bBase, "aside");
    mkdirSync(r1bRepo, { recursive: true });
    mkdirSync(r1bRepl, { recursive: true });
    const unrelated1b = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: r1bRepl, detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelated1b);
    const swapAgent = join(r1bBase, "swap-agent.sh");
    writeFileSync(
      swapAgent,
      `#!/bin/sh\nmv "${r1bRepo}" "${r1bAside}"\nmv "${r1bRepl}" "${r1bRepo}"\nexit 0\n`,
      { mode: 0o755 },
    );
    const ra1b = await runAgent(swapAgent, [], { cwd: r1bRepo, env: process.env, timeoutMs: 10_000, logBase: join(r1bBase, "log") });
    assert.equal(ra1b.code, 0);
    assert.equal(alive(unrelated1b.pid), true, "runAgent live sweep must NOT signal unrelated process in replaced repo dir");
    await reap(unrelated1b);

    // R44 #2: An incomplete baseline (`{}`) must NOT override valid `result.json` identity or enable unverified
    // incidental directory scanning during recovery.
    const r2Out = join(base, "r44-2-batch");
    const r2Base = join(base, "r44-2-base");
    const r2Repo = join(r2Base, "jobrunner");
    const r2Repl = join(r2Base, "replacement");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r2Repo);
    gitInit(r2Repo);
    const r2OrigLst = lstatSync(r2Repo);
    const r2Id = "jobrunner.codex.without.1";
    const r2Dir = join(r2Out, "runs", r2Id);
    mkdirSync(r2Dir, { recursive: true });
    writeFileSync(
      join(r2Dir, "result.json"),
      JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r2Repo, repoDev: r2OrigLst.dev, repoIno: r2OrigLst.ino }),
    );
    writeFileSync(join(r2Dir, "scoring-baseline.json"), "{}\n");
    renameSync(r2Repo, join(r2Base, "orig-aside"));
    mkdirSync(r2Repl, { recursive: true });
    renameSync(r2Repl, r2Repo);
    const unrelated2 = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: r2Repo, detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelated2);
    const r2Tmp = join(base, "r47-2-tmp");
    mkdirSync(r2Tmp, { recursive: true });
    const r2Score = await harness(["score", r2Out, "--lanes", "1"], { ...process.env, TMPDIR: r2Tmp });
    assert.equal(r2Score.code, 1, r2Score.out);
    assert.match(r2Score.out, /replaced repo root/);
    assert.equal(alive(unrelated2.pid), true, "incomplete {} baseline must not override result identity and kill unrelated process");
    await reap(unrelated2);

    // R44 #2b: When neither baseline nor result/agent carries complete identity, incidental discovery is disabled.
    const r2bOut = join(base, "r44-2b-batch");
    const r2bRepo = join(base, "r44-2b-repo");
    mkdirSync(r2bRepo, { recursive: true });
    const r2bId = "jobrunner.codex.without.1";
    const r2bDir = join(r2bOut, "runs", r2bId);
    mkdirSync(r2bDir, { recursive: true });
    writeFileSync(join(r2bDir, "result.json"), JSON.stringify({ id: r2bId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r2bRepo }));
    writeFileSync(join(r2bDir, "scoring-baseline.json"), "{}\n");
    const unrelated2b = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: r2bRepo, detached: true, stdio: "ignore" });
    pidGuard.trackChild(unrelated2b);
    const r2bScore = await harness(["score", r2bOut, "--lanes", "1"]);
    assert.equal(r2bScore.code, 1, r2bScore.out);
    assert.equal(alive(unrelated2b.pid), true, "recovery must disable incidental discovery when no complete identity exists");
    await reap(unrelated2b);

    // R44 #3: `clean` must verify persisted base + repo identities BEFORE chmodding or deleting `base`, refusing
    // to touch a read-only replacement directory.
    const r3Out = join(base, "r44-3-batch");
    const r3RunBase = join(base, "r44-3-run-base");
    const r3RunRepo = join(r3RunBase, "jobrunner");
    const r3RunAside = join(base, "r44-3-aside");
    const r3Repl = join(base, "r44-3-replacement");
    mkdirSync(r3RunRepo, { recursive: true });
    const r3BaseLst = lstatSync(r3RunBase);
    const r3RepoLst = lstatSync(r3RunRepo);
    const r3Id = "jobrunner.codex.without.1";
    const r3Dir = join(r3Out, "runs", r3Id);
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(
      join(r3Dir, "result.json"),
      JSON.stringify({
        id: r3Id,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r3RunBase,
        baseDev: r3BaseLst.dev,
        baseIno: r3BaseLst.ino,
        repo: r3RunRepo,
        repoDev: r3RepoLst.dev,
        repoIno: r3RepoLst.ino,
      }),
    );
    writeFileSync(join(r3Dir, "score.json"), JSON.stringify({ tally: { clean: "ok", caught: 0, scored: 1 } }));
    renameSync(r3RunBase, r3RunAside);
    mkdirSync(r3Repl, { recursive: true });
    const roFile = join(r3Repl, "precious.txt");
    writeFileSync(roFile, "do-not-delete\n", { mode: 0o444 });
    chmodSync(r3Repl, 0o555);
    renameSync(r3Repl, r3RunBase);
    const r3CleanRefused = await harness(["clean", r3Out]);
    assert.equal(r3CleanRefused.code, 1, r3CleanRefused.out);
    assert.match(r3CleanRefused.out, /refusing to remove/);
    assert.equal(existsSync(join(r3RunBase, "precious.txt")), true, "replacement directory contents must NOT be deleted");
    assert.equal(lstatSync(r3RunBase).mode & 0o777, 0o555, "replacement directory permissions must NOT be modified by chmod");
    // Swap original back in and verify clean removes the authentic verified base cleanly.
    chmodSync(r3RunBase, 0o755);
    rmSync(r3RunBase, { recursive: true, force: true });
    renameSync(r3RunAside, r3RunBase);
    const r3CleanOk = await harness(["clean", r3Out]);
    assert.equal(r3CleanOk.code, 0, r3CleanOk.out);
    assert.equal(existsSync(r3RunBase), false, "verified original base must be removed by clean");

    // R44 #4: When a previously verified leader's PID is recycled with a different start time mid-cleanup, the
    // cached PGID must be retired immediately so neither the new leader nor its group members receive SIGKILL.
    const fakeProc4 = join(base, "r44-4-proc");
    mkdirSync(fakeProc4, { recursive: true });
    symlinkSync("/proc/1", join(fakeProc4, "1"));
    const origLeader = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    const newGroupMember = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(origLeader);
    pidGuard.trackChild(newGroupMember);
    const origStart = processStartTime(origLeader.pid);
    mkdirSync(join(fakeProc4, String(origLeader.pid)), { recursive: true });
    writeFileSync(join(fakeProc4, String(origLeader.pid), "stat"), readFileSync(`/proc/${origLeader.pid}/stat`, "utf8"));
    origLeader.once("exit", () => {
      // Simulate immediate PID reuse: a new live leader with a different start time now owns `origLeader.pid`
      // and has a live member (`newGroupMember.pid`) in its process group.
      try {
        writeFileSync(
          join(fakeProc4, String(origLeader.pid), "stat"),
          `${origLeader.pid} (recycled) S 1 ${origLeader.pid} ${origLeader.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 9999999999 0 0\n`,
        );
        mkdirSync(join(fakeProc4, String(newGroupMember.pid)), { recursive: true });
        writeFileSync(
          join(fakeProc4, String(newGroupMember.pid), "stat"),
          `${newGroupMember.pid} (sleep) S ${origLeader.pid} ${origLeader.pid} ${origLeader.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 9999999999 0 0\n`,
        );
      } catch {}
    });
    const r4 = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: origLeader.pid, start: origStart }],
      procRoot: fakeProc4,
    });
    assert.deepEqual(r4.remaining, []);
    assert.equal(alive(newGroupMember.pid), true, "recycled leader's group member must NOT be SIGKILLed");
    await reap(origLeader);
    await reap(newGroupMember);

    // R44 #5: Persisted `start: null` with a zombie leader must still verify live group members and fail closed
    // when an unverified live member exists in that process group.
    const fakeProc5 = join(base, "r44-5-proc");
    mkdirSync(join(fakeProc5, "1"), { recursive: true });
    writeFileSync(join(fakeProc5, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const zMember = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(zMember);
    mkdirSync(join(fakeProc5, "666666"), { recursive: true });
    writeFileSync(join(fakeProc5, "666666", "stat"), "666666 (sh) Z 1 666666 666666 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n");
    mkdirSync(join(fakeProc5, String(zMember.pid)), { recursive: true });
    writeFileSync(
      join(fakeProc5, String(zMember.pid), "stat"),
      `${zMember.pid} (sleep) S 1 666666 666666 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 200 0 0\n`,
    );
    const r5 = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: 666666, start: null }],
      procRoot: fakeProc5,
    });
    assert.equal(r5.killed, 0);
    assert.deepEqual(r5.remaining, [zMember.pid], "zombie leader with start:null must fail closed on unverified live member");
    assert.equal(alive(zMember.pid), true);
    await reap(zMember);

    // R44 #6: Cleanup failure surfaces verified `{ pid, start }` survivor identities via `onCleanupFailed`, and
    // `recoverFixtureVerifiers` reloads persisted `survivors` to kill an env-scrubbed detached descendant.
    const r6Repo = join(base, "r44-6-repo");
    mkdirSync(r6Repo, { recursive: true });
    writeFileSync(join(r6Repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const fakeProc6 = join(base, "r44-6-proc");
    mkdirSync(join(fakeProc6, "1"), { recursive: true });
    writeFileSync(join(fakeProc6, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    let reportedSurvivors = null;
    await assert.rejects(
      () =>
        runVerify(r6Repo, {
          procRoot: fakeProc6,
          onSpawn: (info) => {
            mkdirSync(join(fakeProc6, "99999997"), { recursive: true });
            writeFileSync(
              join(fakeProc6, "99999997", "stat"),
              "99999997 (survivor) S 1 99999997 99999997 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 777 0 0\n",
            );
            writeFileSync(join(fakeProc6, "99999997", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
          },
          onCleanupFailed: ({ survivors }) => {
            reportedSurvivors = survivors;
          },
        }),
      /surviving process/i,
    );
    assert.deepEqual(reportedSurvivors, [{ pid: 99999997, start: "777", hadEnv: true }]);

    // End-to-end recovery of an env-scrubbed detached survivor persisted in `scoring-verifier.json`:
    const r6Out = join(base, "r44-6-batch");
    const r6ScoreRepo = join(base, "r44-6-score-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r6ScoreRepo);
    gitInit(r6ScoreRepo);
    writeFileSync(join(r6ScoreRepo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const envScrubbed = spawn("/bin/sh", ["-c", "cd /tmp && exec env -i sleep 30"], {
      cwd: tmpdir(),
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(envScrubbed);
    const envScrubbedStart = processStartTime(envScrubbed.pid);
    const r6Id = "jobrunner.codex.without.1";
    const r6Dir = join(r6Out, "runs", r6Id);
    mkdirSync(r6Dir, { recursive: true });
    writeFileSync(join(r6Dir, "result.json"), JSON.stringify({ id: r6Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r6ScoreRepo }));
    writeFileSync(
      join(r6Dir, "scoring-verifier.json"),
      JSON.stringify({ pid: 999_999_999, start: "1", runToken: "dead-token-r44", survivors: [{ pid: envScrubbed.pid, start: envScrubbedStart }] }),
    );
    const r6Score = await harness(["score", r6Out, "--lanes", "1"]);
    assert.equal(r6Score.code, 0, r6Score.out);
    await waitReap(envScrubbed);
    assert.equal(alive(envScrubbed.pid), false, "persisted verified survivor must be terminated by recovery even with scrubbed env");
    await reap(envScrubbed);

    // R44 #8: When `onSpawn` throws in `runVerify` or `runAgent`, token-aware cleanup must run before rejecting
    // so detached workers spawned immediately cannot survive, and surviving processes are propagated.
    const r8Repo = join(base, "r44-8-repo");
    mkdirSync(r8Repo, { recursive: true });
    const r8WorkerPidFile = join(base, "r44-8-verify-worker.pid");
    writeFileSync(
      join(r8Repo, "verify.sh"),
      `#!/usr/bin/env python3
import os, subprocess, time
p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
${publishPythonFile(r8WorkerPidFile, "str(p.pid)")}
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const waitBuf = new Int32Array(new SharedArrayBuffer(4));
    await assert.rejects(
      () =>
        runVerify(r8Repo, {
          onSpawn: () => {
            for (let k = 0; k < 200 && !existsSync(r8WorkerPidFile); k++) Atomics.wait(waitBuf, 0, 0, 10);
            throw new Error("simulated onSpawn persist failure");
          },
        }),
      /simulated onSpawn persist failure/,
    );
    const r8Wp = Number.parseInt(readFileSync(r8WorkerPidFile, "utf8").trim(), 10);
    pidGuard.track(r8Wp, { group: true });
    assert.equal(alive(r8Wp), false, "runVerify onSpawn failure must await token-aware cleanup of detached worker");

    const r8AgentPidFile = join(base, "r44-8-agent-worker.pid");
    const r8AgentScript = join(base, "r44-8-agent.py");
    writeFileSync(
      r8AgentScript,
      `#!/usr/bin/env python3
import os, subprocess, time
p = subprocess.Popen(["/bin/sh", "-c", "cd /tmp && exec sleep 30"], start_new_session=True)
${publishPythonFile(r8AgentPidFile, "str(p.pid)")}
time.sleep(30)
`,
      { mode: 0o755 },
    );
    await assert.rejects(
      () =>
        runAgent("python3", [r8AgentScript], {
          cwd: r8Repo,
          env: process.env,
          timeoutMs: 10_000,
          logBase: join(base, "r44-8-agent-log"),
          onSpawn: () => {
            for (let k = 0; k < 200 && !existsSync(r8AgentPidFile); k++) Atomics.wait(waitBuf, 0, 0, 10);
            throw new Error("simulated agent onSpawn persist failure");
          },
        }),
      /simulated agent onSpawn persist failure/,
    );
    const r8Ap = Number.parseInt(readFileSync(r8AgentPidFile, "utf8").trim(), 10);
    pidGuard.track(r8Ap, { group: true });
    assert.equal(alive(r8Ap), false, "runAgent onSpawn failure must await token-aware cleanup of detached worker");

    // R44 #9: `started` persists `/proc` start time and `inFlight` / `reserveRunSlot` ignore a recycled-PID stale
    // `started` marker rather than blocking `--parallel 1` indefinitely.
    const r9Out = join(base, "r44-9-batch");
    const r9StaleDir = join(r9Out, "runs", "csvtool.codex.without.1");
    mkdirSync(r9StaleDir, { recursive: true });
    writeFileSync(
      join(r9StaleDir, "started"),
      JSON.stringify({ pid: process.pid, start: "1", at: "2020-01-01T00:00:00.000Z" }),
    );
    assert.deepEqual(inFlight(r9Out), [], "recycled-PID started marker with mismatched start time must not count as in-flight");
    const r9Slot = reserveRunSlot(r9Out, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1);
    assert.ok(r9Slot, "reserveRunSlot must succeed when only a recycled-PID stale started marker exists");
    try {
      const savedStarted = JSON.parse(readFileSync(r9Slot.startedFile, "utf8"));
      assert.equal(savedStarted.pid, process.pid);
      assert.equal(savedStarted.start, processStartTime(process.pid), "reserveRunSlot must persist /proc start time");
    } finally {
      rmSync(r9Slot.startedFile, { force: true });
      r9Slot.releaseFixture();
    }

    // R44 #12: When a run's finished repo is missing, `score` must still recover independently verified persisted
    // verifiers under the fixture lock BEFORE reporting the missing repo.
    const r12Out = join(base, "r44-12-batch");
    const r12Id = "jobrunner.codex.without.1";
    const r12Dir = join(r12Out, "runs", r12Id);
    mkdirSync(r12Dir, { recursive: true });
    const r12Token = "r44missingrepotoken12345";
    const r12Verifier = spawn("/bin/sh", ["-c", "cd /tmp && exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: r12Token },
      detached: true,
      stdio: "ignore",
    });
    pidGuard.trackChild(r12Verifier);
    const r12Start = processStartTime(r12Verifier.pid);
    writeFileSync(
      join(r12Dir, "result.json"),
      JSON.stringify({ id: r12Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: join(base, "r44-12-gone-repo") }),
    );
    writeFileSync(
      join(r12Dir, "scoring-verifier.json"),
      JSON.stringify({ pid: r12Verifier.pid, start: r12Start, runToken: r12Token }),
    );
    const r12Score = await harness(["score", r12Out, "--lanes", "1"]);
    assert.equal(r12Score.code, 1, r12Score.out);
    assert.match(r12Score.out, /gone; it cannot be scored/);
    await waitReap(r12Verifier);
    assert.equal(alive(r12Verifier.pid), false, "persisted verifier must be killed even when finished repo is missing");
    assert.equal(existsSync(join(r12Dir, "scoring-verifier.json")), false, "recovered verifier record must be cleared");
    await reap(r12Verifier);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R45 #2-#6, #8 & #9: chmod-000 clean guard, quarantine restore identity guard, conflicting-token/recycled-root cleanup, recovery survivor persistence, onSpawn survivor callback, incomplete baseline pre-cache check, and zombie holder liveness", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r45-"));
  const pidGuard = createPidGuard();
  const reap = (child) => pidGuard.reapChild(child);
  try {
    // R45 #2: `clean` must refuse to unlock or delete a `chmod 000` run base whose nested `repo` identity cannot be
    // verified (EACCES !== ENOENT), and must not silently treat an EACCES parent as missing.
    const r2Out = join(base, "r45-2-batch");
    const r2Base = join(base, "r45-2-base");
    const r2Repo = join(r2Base, "jobrunner");
    const r2Repl = join(base, "r45-2-repl");
    mkdirSync(r2Repo, { recursive: true });
    const r2BaseLst = lstatSync(r2Base);
    const r2RepoLst = lstatSync(r2Repo);
    const r2Id = "jobrunner.codex.without.1";
    const r2Dir = join(r2Out, "runs", r2Id);
    mkdirSync(r2Dir, { recursive: true });
    writeFileSync(
      join(r2Dir, "result.json"),
      JSON.stringify({
        id: r2Id,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r2Base,
        baseDev: r2BaseLst.dev,
        baseIno: r2BaseLst.ino,
        repo: r2Repo,
        repoDev: r2RepoLst.dev,
        repoIno: r2RepoLst.ino,
      }),
    );
    writeFileSync(join(r2Dir, "score.json"), JSON.stringify({ tally: { clean: "ok", caught: 0, scored: 1 } }));
    renameSync(r2Repo, join(base, "r45-2-orig-repo"));
    mkdirSync(r2Repl, { recursive: true });
    writeFileSync(join(r2Repl, "keep.txt"), "precious-inside-000\n");
    renameSync(r2Repl, r2Repo);
    chmodSync(r2Base, 0o000);
    const r2Clean = await harness(["clean", r2Out]);
    assert.equal(r2Clean.code, 1, r2Clean.out);
    assert.match(r2Clean.out, /cannot verify repo directory identity/);
    assert.equal(lstatSync(r2Base).mode & 0o777, 0o000, "chmod-000 base must NOT be chmodded when repo cannot be verified");
    chmodSync(r2Base, 0o755);
    assert.equal(existsSync(join(r2Repo, "keep.txt")), true, "replacement repo inside chmod-000 base must stay intact");

    // R45 #2b: When the parent of `base` is `chmod 000`, `pathPresent(r.base)` must treat EACCES as present so
    // `clean` exits 1 instead of silently returning 0.
    const r2bOut = join(base, "r45-2b-batch");
    const r2bParent = join(base, "r45-2b-parent");
    const r2bBase = join(r2bParent, "run-base");
    const r2bRepo = join(r2bBase, "jobrunner");
    mkdirSync(r2bRepo, { recursive: true });
    const r2bBaseLst = lstatSync(r2bBase);
    const r2bRepoLst = lstatSync(r2bRepo);
    const r2bDir = join(r2bOut, "runs", r2Id);
    mkdirSync(r2bDir, { recursive: true });
    writeFileSync(
      join(r2bDir, "result.json"),
      JSON.stringify({
        id: r2Id,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r2bBase,
        baseDev: r2bBaseLst.dev,
        baseIno: r2bBaseLst.ino,
        repo: r2bRepo,
        repoDev: r2bRepoLst.dev,
        repoIno: r2bRepoLst.ino,
      }),
    );
    writeFileSync(join(r2bDir, "score.json"), JSON.stringify({ tally: { clean: "ok", caught: 0, scored: 1 } }));
    chmodSync(r2bParent, 0o000);
    const r2bClean = await harness(["clean", r2bOut]);
    assert.equal(r2bClean.code, 1, r2bClean.out);
    assert.match(r2bClean.out, /refusing to remove/);
    chmodSync(r2bParent, 0o755);

    // R45 #3a: If `verify.sh` renames `base` aside, creates a new directory at `base` containing `home/keep.txt`,
    // and even moves the original quarantined `home.scoring-hidden-*` directory into the new `base`, `scoreOne`'s
    // `hiddenParentIdentity` guard must still refuse restoration and leave `home/keep.txt` untouched.
    const r3Out = join(base, "r45-3-batch");
    const r3Base = join(base, "r45-3-base");
    const r3Aside = join(base, "r45-3-aside");
    const r3Repo = join(r3Base, "jobrunner");
    const r3Home = join(r3Base, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r3Repo);
    gitInit(r3Repo);
    mkdirSync(r3Home, { recursive: true });
    writeFileSync(join(r3Home, "orig.txt"), "orig-home\n");
    writeFileSync(
      join(r3Repo, "verify.sh"),
      `#!/bin/sh\nmv "${r3Base}" "${r3Aside}"\nmkdir -p "${r3Home}"\nchmod 700 "${r3Aside}"/home.scoring-hidden-*\nmv "${r3Aside}"/home.scoring-hidden-* "${r3Base}/"\nprintf 'do-not-delete\\n' > "${join(r3Home, "keep.txt")}"\nexit 1\n`,
      { mode: 0o755 },
    );
    const r3Dir = join(r3Out, "runs", r2Id);
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(
      join(r3Dir, "result.json"),
      JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: r3Base, repo: r3Repo, runHome: r3Home }),
    );
    const r3Tmp = join(base, "r45-3-tmp");
    mkdirSync(r3Tmp, { recursive: true });
    const r3Env = { ...process.env, TMPDIR: r3Tmp };
    const r3Score = await harness(["score", r3Out, "--lanes", "1"], r3Env);
    assert.equal(r3Score.code, 1, r3Score.out);
    assert.equal(existsSync(join(r3Home, "keep.txt")), true, "replacement home inside replaced base must NOT be deleted by quarantine restore");
    assert.equal(readFileSync(join(r3Home, "keep.txt"), "utf8"), "do-not-delete\n");

    // R45 #3b: If `verify.sh` keeps `base` intact, moves the quarantined `home.scoring-hidden-*` aside, plants a
    // different directory at the same quarantine path, and creates `home/keep.txt`, `scoreOne`'s `hiddenHomeIdentity`
    // guard must refuse restoration and leave `home/keep.txt` untouched.
    const r3bOut = join(base, "r45-3b-batch");
    const r3bBase = join(base, "r45-3b-base");
    const r3bRepo = join(r3bBase, "jobrunner");
    const r3bHome = join(r3bBase, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r3bRepo);
    gitInit(r3bRepo);
    mkdirSync(r3bHome, { recursive: true });
    writeFileSync(join(r3bHome, "orig.txt"), "orig-home-b\n");
    writeFileSync(
      join(r3bRepo, "verify.sh"),
      `#!/bin/sh
if [ ! -e "${join(r3bBase, "hidden-aside")}" ]; then
  for h in "${r3bBase}"/home.scoring-hidden-*; do
    mv "$h" "${join(r3bBase, "hidden-aside")}"
    mkdir -p "$h"
  done
  mkdir -p "${r3bHome}"
  printf 'do-not-delete-b\\n' > "${join(r3bHome, "keep.txt")}"
fi
exit 1
`,
      { mode: 0o755 },
    );
    const r3bDir = join(r3bOut, "runs", r2Id);
    mkdirSync(r3bDir, { recursive: true });
    writeFileSync(
      join(r3bDir, "result.json"),
      JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: r3bBase, repo: r3bRepo, runHome: r3bHome }),
    );
    const r3bScore = await harness(["score", r3bOut, "--lanes", "1"], r3Env);
    assert.equal(r3bScore.code, 1, r3bScore.out);
    assert.equal(existsSync(join(r3bHome, "keep.txt")), true, "replacement home must NOT be deleted when hiddenHome identity changed");
    assert.equal(readFileSync(join(r3bHome, "keep.txt"), "utf8"), "do-not-delete-b\n");

    // R45 #4a: If a leader retained in `trackedRetained` after pass 1 later carries a conflicting `RUN_TOKEN_ENV`
    // (even with the same start time), pass 2 must drop it, retire its PGID, and avoid signaling it or its child.
    const fakeProc4a = join(base, "r45-4a-proc");
    mkdirSync(fakeProc4a, { recursive: true });
    symlinkSync("/proc/1", join(fakeProc4a, "1"));
    const child4a = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(child4a);
    const leader4aScript = join(base, "r45-4a-leader.py");
    const leader4aReady = join(base, "r45-4a-leader.ready");
    const leader4aFlipped = join(base, "r45-4a-leader.flipped");
    writeFileSync(
      leader4aScript,
      `#!/usr/bin/env python3
import os, signal, time
proc_dir = ${JSON.stringify(fakeProc4a)}
child_pid = ${child4a.pid}
pid = os.getpid()
def on_term(signum, frame):
    with open(os.path.join(proc_dir, str(pid), "environ"), "wb") as f:
        f.write(b"${RUN_TOKEN_ENV}=tok-other\\x00")
    cdir = os.path.join(proc_dir, str(child_pid))
    os.makedirs(cdir, exist_ok=True)
    with open(os.path.join(cdir, "stat"), "w") as f:
        f.write(f"{child_pid} (sleep) S {pid} {pid} {pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 9999999 0 0\\n")
    with open(${JSON.stringify(leader4aFlipped)}, "w") as f:
        f.write("1")
signal.signal(signal.SIGTERM, on_term)
with open(${JSON.stringify(leader4aReady)}, "w") as f:
    f.write("1")
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const leader4a = spawn("python3", [leader4aScript], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(leader4a);
    for (let i = 0; i < 120 && !existsSync(leader4aReady); i++) await new Promise((r) => setTimeout(r, 25));
    assert.equal(existsSync(leader4aReady), true);
    const leader4aStart = processStartTime(leader4a.pid);
    mkdirSync(join(fakeProc4a, String(leader4a.pid)), { recursive: true });
    writeFileSync(join(fakeProc4a, String(leader4a.pid), "stat"), readFileSync(`/proc/${leader4a.pid}/stat`, "utf8"));
    writeFileSync(join(fakeProc4a, String(leader4a.pid), "environ"), `${RUN_TOKEN_ENV}=tok-mine\0`);
    const r4a = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: leader4a.pid, start: leader4aStart }],
      runTokens: ["tok-mine"],
      procRoot: fakeProc4a,
    });
    assert.equal(existsSync(leader4aFlipped), true, "pass 1 SIGTERM must have triggered the conflicting-token swap");
    // R49 #2: Because `leader4a` kept the exact same `start` time while flipping to a conflicting token, cleanup
    // must refuse to signal it AND still report it in `remaining` / `remainingDetails` so recovery blocks until exit.
    assert.deepEqual(r4a.remaining, [leader4a.pid]);
    assert.deepEqual(r4a.remainingDetails, [{ pid: leader4a.pid, start: leader4aStart, hadEnv: true }]);
    assert.equal(alive(leader4a.pid), true, "conflicting-token retained leader must NOT receive SIGKILL");
    assert.equal(alive(child4a.pid), true, "child of conflicting-token retained leader must NOT be walked or signaled");
    await reap(leader4a);
    await reap(child4a);

    // R45 #4b: Once `trackTree` observes `root` occupied by a different start time, `root` must be retired
    // permanently so neither the replacement's children nor its process-group members are ever recorded, even
    // after the replacement later exits.
    const fakeProc4b = join(base, "r45-4b-proc");
    mkdirSync(join(fakeProc4b, "1"), { recursive: true });
    writeFileSync(join(fakeProc4b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(fakeProc4b, "50001"), { recursive: true });
    writeFileSync(join(fakeProc4b, "50001", "stat"), "50001 (orig) S 1 50001 50001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n");
    mkdirSync(join(fakeProc4b, "50002"), { recursive: true });
    writeFileSync(join(fakeProc4b, "50002", "stat"), "50002 (origchild) S 50001 50001 50001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 101 0 0\n");
    const tree4b = trackTree(50001, 60_000, { procRoot: fakeProc4b });
    // Scan 2: PID 50001 recycled with start 999, owning child 50003 and group member 50004.
    writeFileSync(join(fakeProc4b, "50001", "stat"), "50001 (recycled) S 1 50001 50001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0 0\n");
    mkdirSync(join(fakeProc4b, "50003"), { recursive: true });
    writeFileSync(join(fakeProc4b, "50003", "stat"), "50003 (newchild) S 50001 50001 50001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1000 0 0\n");
    mkdirSync(join(fakeProc4b, "50004"), { recursive: true });
    writeFileSync(join(fakeProc4b, "50004", "stat"), "50004 (newgrp) S 1 50001 50001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1001 0 0\n");
    tree4b.scan();
    // Scan 3: Recycled root exits, leaving 50004 still in pgrp 50001.
    rmSync(join(fakeProc4b, "50001"), { recursive: true, force: true });
    const tracked4b = tree4b.stopWithStart();
    assert.deepEqual(tracked4b, [{ pid: 50002, start: "101" }], "recycled root's children and group members must never be recorded");

    // R45 #5: When `recoverFixtureVerifiers` encounters surviving processes, it must persist newly discovered
    // verified `{ pid, start }` identities into the recovery record BEFORE throwing so a later attempt still
    // tracks them even after their original parent/token disappears.
    const r5Out = join(base, "r45-5-batch");
    const r5Dir = join(r5Out, "runs", r2Id);
    mkdirSync(r5Dir, { recursive: true });
    const r5VerifierFile = join(r5Dir, "scoring-verifier.json");
    writeFileSync(join(r5Dir, "result.json"), JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: join(base, "r45-5-missing") }));
    writeFileSync(r5VerifierFile, JSON.stringify({ pid: 999_999_999, start: "1", runToken: "r45-5-tok" }));
    const fakeProc5 = join(base, "r45-5-proc");
    mkdirSync(join(fakeProc5, "1"), { recursive: true });
    writeFileSync(join(fakeProc5, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(fakeProc5, "99999996"), { recursive: true });
    writeFileSync(join(fakeProc5, "99999996", "stat"), "99999996 (surv) S 1 99999996 99999996 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 888 0 0\n");
    writeFileSync(join(fakeProc5, "99999996", "environ"), `${RUN_TOKEN_ENV}=r45-5-tok\0`);
    await assert.rejects(() => recoverFixtureVerifiers(r5Out, "jobrunner", null, { procRoot: fakeProc5 }), /still running.*99999996/);
    const r5Saved = JSON.parse(readFileSync(r5VerifierFile, "utf8"));
    assert.deepEqual(r5Saved.survivors, [{ pid: 99999996, start: "888", hadEnv: true }]);
    // Remove token env so attempt 2 can ONLY find 99999996 via persisted `survivors`.
    rmSync(join(fakeProc5, "99999996", "environ"), { force: true });
    await assert.rejects(() => recoverFixtureVerifiers(r5Out, "jobrunner", null, { procRoot: fakeProc5 }), /still running.*99999996/);
    assert.equal(existsSync(r5VerifierFile), true, "scoring-verifier.json must remain while persisted survivor is live");
    rmSync(join(fakeProc5, "99999996"), { recursive: true, force: true });
    await recoverFixtureVerifiers(r5Out, "jobrunner", null, { procRoot: fakeProc5 });
    assert.equal(existsSync(r5VerifierFile), false, "scoring-verifier.json must be cleared once survivor exits");

    // R45 #6: When `onSpawn` throws AND cleanup leaves surviving processes, BOTH `runVerify` and `runAgent` must
    // invoke `onCleanupFailed` with verified `{ pid, start }` survivors and preserve the original error in `cause`.
    const r6Repo = join(base, "r45-6-repo");
    mkdirSync(r6Repo, { recursive: true });
    // Keep the leader alive until onSpawn cleanup can read its run token from /proc.
    writeFileSync(join(r6Repo, "verify.sh"), "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
    const fakeProc6 = join(base, "r45-6-proc");
    mkdirSync(join(fakeProc6, "1"), { recursive: true });
    writeFileSync(join(fakeProc6, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    let vCleanupInfo = null;
    let vSpawnPid = null;
    await assert.rejects(
      () =>
        runVerify(r6Repo, {
          procRoot: fakeProc6,
          onSpawn: (info) => {
            vSpawnPid = info.pid;
            try {
              symlinkSync(`/proc/${info.pid}`, join(fakeProc6, String(info.pid)));
            } catch {}
            mkdirSync(join(fakeProc6, "99999995"), { recursive: true });
            writeFileSync(join(fakeProc6, "99999995", "stat"), "99999995 (surv) S 1 99999995 99999995 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 666 0 0\n");
            writeFileSync(join(fakeProc6, "99999995", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
            throw new Error("verify-onspawn-boom");
          },
          onCleanupFailed: (info) => {
            vCleanupInfo = info;
          },
        }),
      (err) => /surviving process/i.test(err.message) && err.cause?.message === "verify-onspawn-boom",
    );
    assert.deepEqual(vCleanupInfo?.survivors, [{ pid: 99999995, start: "666", hadEnv: true }]);
    assert.equal(vCleanupInfo?.cause?.message, "verify-onspawn-boom");
    if (vSpawnPid) rmSync(join(fakeProc6, String(vSpawnPid)), { force: true });
    rmSync(join(fakeProc6, "99999995"), { recursive: true, force: true });

    let aCleanupInfo = null;
    let aSpawnPid = null;
    await assert.rejects(
      () =>
        runAgent("/bin/sleep", ["10"], {
          cwd: r6Repo,
          env: process.env,
          timeoutMs: 10_000,
          logBase: join(base, "r45-6-agent-log"),
          procRoot: fakeProc6,
          onSpawn: (info) => {
            aSpawnPid = info.pid;
            try {
              symlinkSync(`/proc/${info.pid}`, join(fakeProc6, String(info.pid)));
            } catch {}
            mkdirSync(join(fakeProc6, "99999994"), { recursive: true });
            writeFileSync(join(fakeProc6, "99999994", "stat"), "99999994 (surv) S 1 99999994 99999994 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 667 0 0\n");
            writeFileSync(join(fakeProc6, "99999994", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
            throw new Error("agent-onspawn-boom");
          },
          onCleanupFailed: (info) => {
            aCleanupInfo = info;
          },
        }),
      (err) => /surviving process/i.test(err.message) && err.cause?.message === "agent-onspawn-boom",
    );
    assert.deepEqual(aCleanupInfo?.survivors, [{ pid: 99999994, start: "667", hadEnv: true }]);
    assert.equal(aCleanupInfo?.cause?.message, "agent-onspawn-boom");
    if (aSpawnPid) rmSync(join(fakeProc6, String(aSpawnPid)), { force: true });

    // R45 #8: `scoreOne` must reject an incomplete `scoring-baseline.json` (e.g. `{}`) BEFORE calling
    // `clearPythonBytecodeCaches` so `.pyc` files in an unverified repo are never deleted.
    const r8Out = join(base, "r45-8-batch");
    const r8Repo = join(base, "r45-8-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r8Repo);
    gitInit(r8Repo);
    mkdirSync(join(r8Repo, "__pycache__"), { recursive: true });
    writeFileSync(join(r8Repo, "keep.pyc"), "keep-root-pyc");
    writeFileSync(join(r8Repo, "__pycache__", "mod.pyc"), "keep-cache-pyc");
    const r8Dir = join(r8Out, "runs", r2Id);
    mkdirSync(r8Dir, { recursive: true });
    writeFileSync(join(r8Dir, "result.json"), JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r8Repo }));
    writeFileSync(join(r8Dir, "scoring-baseline.json"), "{}\n");
    const r8Score = await harness(["score", r8Out, "--lanes", "1"]);
    assert.equal(r8Score.code, 1, r8Score.out);
    assert.match(r8Score.out, /incomplete or invalid scoring baseline/);
    assert.equal(existsSync(join(r8Repo, "keep.pyc")), true, "keep.pyc must NOT be deleted before baseline validation");
    assert.equal(existsSync(join(r8Repo, "__pycache__", "mod.pyc")), true, "__pycache__/mod.pyc must NOT be deleted before baseline validation");

    // R45 #9: An unreaped zombie (`state === "Z"`) process whose PID and start time still match `/proc/<pid>/stat`
    // must NOT count as an active holder in `inFlight`, `reserveRunSlot`, or `lockFixture`.
    const r9Out = join(base, "r45-9-batch");
    const zombieMeta = join(base, "r45-9-zombie.json");
    const zombieParent = spawn(
      "python3",
      [
        "-c",
        `import json, os, subprocess, time
p = subprocess.Popen(["/bin/true"])
for _ in range(120):
    try:
        st = open(f"/proc/{p.pid}/stat").read()
        rest = st[st.rfind(")") + 2:].split(" ")
        if rest[0] == "Z":
            ${publishPythonFile(zombieMeta, 'json.dumps({"pid": p.pid, "start": rest[19]})', "            ")}
            break
    except Exception:
        pass
    time.sleep(0.025)
time.sleep(30)
`,
      ],
      { cwd: tmpdir(), detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(zombieParent);
    for (let i = 0; i < 120 && !existsSync(zombieMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const z = JSON.parse(readFileSync(zombieMeta, "utf8"));
    assert.deepEqual(processStateAndStart(z.pid), { state: "Z", start: z.start });
    const r9StartedDir = join(r9Out, "runs", "csvtool.codex.without.1");
    mkdirSync(r9StartedDir, { recursive: true });
    writeFileSync(join(r9StartedDir, "started"), JSON.stringify({ pid: z.pid, start: z.start, at: new Date().toISOString() }));
    mkdirSync(join(r9Out, "locks"), { recursive: true });
    writeFileSync(join(r9Out, "locks", "jobrunner.json"), JSON.stringify({ pid: z.pid, start: z.start, holder: "zombie" }));
    assert.deepEqual(inFlight(r9Out), [], "unreaped zombie in started must NOT block inFlight");
    const r9Slot = reserveRunSlot(r9Out, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1);
    assert.ok(r9Slot, "reserveRunSlot must ignore zombie started marker and take over zombie fixture lock");
    try {
      rmSync(r9Slot.startedFile, { force: true });
      r9Slot.releaseFixture();
    } catch {}
    await reap(zombieParent);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R46 #1-#4, #8 & #10: conflicting-token group signal suppression, sweep retired-root propagation, persistent quarantine identity across retries, shadowRoot identity guards, full baseline schema check, and streaming portConflict", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r46-"));
  const pidGuard = createPidGuard();
  const waitReap = async (child) => {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    await Promise.race([new Promise((res) => child.once("exit", res)), new Promise((res) => setTimeout(res, 200))]);
  };
  const reap = (child) => pidGuard.reapChild(child);
  try {
    // R46 #1: When a tracked process group contains BOTH a verified member (our run token) AND a member carrying a
    // conflicting run token, cleanup must suppress `kill(-pgid, ...)` and signal only the verified member individually
    // so the conflicting-token process receives ZERO signals.
    const r1Meta = join(base, "r46-1-group.json");
    const r1Leader = spawn(
      "python3",
      [
        "-c",
        `import json, os, subprocess, time
env = dict(os.environ)
env["${RUN_TOKEN_ENV}"] = "tok-other"
other = subprocess.Popen(["/bin/sh", "-c", "exec sleep 30"], env=env)
${publishPythonFile(r1Meta, 'json.dumps({"leader": os.getpid(), "other": other.pid})')}
time.sleep(30)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine" },
        detached: true,
        stdio: "ignore",
      },
    );
    pidGuard.trackChild(r1Leader);
    for (let i = 0; i < 120 && !existsSync(r1Meta); i++) await new Promise((r) => setTimeout(r, 25));
    const g1 = JSON.parse(readFileSync(r1Meta, "utf8"));
    pidGuard.track(g1.other);
    const r1LeaderStart = processStartTime(r1Leader.pid);
    // Confirm both processes truly share the same real OS process group before cleanup.
    const otherStat = readFileSync(`/proc/${g1.other}/stat`, "utf8");
    const otherPgrp = Number(otherStat.slice(otherStat.lastIndexOf(")") + 2).split(" ")[2]);
    assert.equal(otherPgrp, r1Leader.pid, "conflicting-token member must share leader's real OS process group");
    const r1Clean = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: r1Leader.pid, start: r1LeaderStart }],
      runTokens: ["tok-mine"],
    });
    assert.deepEqual(r1Clean.remaining, []);
    await waitReap(r1Leader);
    assert.equal(alive(r1Leader.pid), false, "verified leader must be killed individually");
    assert.equal(alive(g1.other), true, "conflicting-token member in the same process group must NOT receive group signals");
    await pidGuard.terminate(g1.other);
    await reap(r1Leader);

    // R46 #2: After `trackTree` observes a recycled root and its replacement exits, `sweep` must propagate the
    // retired root PGID into `cleanupProcessesUnder` and NOT signal the replacement's surviving group member.
    const fakeProc2 = join(base, "r46-2-proc");
    mkdirSync(join(fakeProc2, "1"), { recursive: true });
    writeFileSync(join(fakeProc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(fakeProc2, "51001"), { recursive: true });
    writeFileSync(join(fakeProc2, "51001", "stat"), "51001 (orig) S 1 51001 51001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n");
    const tree2 = trackTree(51001, 60_000, { procRoot: fakeProc2 });
    const replMember = spawn("/bin/sh", ["-c", "exec sleep 30"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(replMember);
    // Recycled root 51001 (start 999) owns live member `replMember.pid`, then recycled root exits.
    writeFileSync(join(fakeProc2, "51001", "stat"), "51001 (recycled) S 1 51001 51001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 999 0 0\n");
    mkdirSync(join(fakeProc2, String(replMember.pid)), { recursive: true });
    writeFileSync(
      join(fakeProc2, String(replMember.pid), "stat"),
      `${replMember.pid} (sleep) S 1 51001 51001 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1001 0 0\n`,
    );
    replMember.once("exit", () => {
      try {
        rmSync(join(fakeProc2, String(replMember.pid)), { recursive: true, force: true });
      } catch {}
    });
    tree2.scan();
    rmSync(join(fakeProc2, "51001"), { recursive: true, force: true });
    const swept2 = await sweep(51001, null, tree2, { start: "100", procRoot: fakeProc2 });
    assert.equal(swept2, 0, "sweep must not signal surviving group members of a retired recycled root");
    await waitReap(replMember);
    assert.equal(alive(replMember.pid), true, "replacement root's surviving group member must remain untouched by sweep");
    await reap(replMember);

    // R46 #3: Quarantine identity must persist across retries in `scoring-quarantine.json`: if attempt 1 rejects a
    // replaced quarantine directory, attempt 2 must ALSO reject it instead of adopting and restoring the forged dir.
    const r3Out = join(base, "r46-3-batch");
    const r3Base = join(base, "r46-3-base");
    const r3Repo = join(r3Base, "jobrunner");
    const r3Home = join(r3Base, "home");
    const r3Id = "jobrunner.codex.without.1";
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r3Repo);
    gitInit(r3Repo);
    mkdirSync(r3Home, { recursive: true });
    writeFileSync(join(r3Home, "real-home.txt"), "authentic\n");
    writeFileSync(
      join(r3Repo, "verify.sh"),
      `#!/bin/sh
if [ ! -e "${join(r3Base, "orig-hidden-aside")}" ]; then
  for h in "${r3Base}"/home.scoring-hidden-*; do
    mv "$h" "${join(r3Base, "orig-hidden-aside")}"
    mkdir -p "$h"
    printf 'forged\\n' > "$h/forged.txt"
  done
fi
exit 1
`,
      { mode: 0o755 },
    );
    const r3Dir = join(r3Out, "runs", r3Id);
    mkdirSync(r3Dir, { recursive: true });
    writeFileSync(
      join(r3Dir, "result.json"),
      JSON.stringify({ id: r3Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, base: r3Base, repo: r3Repo, runHome: r3Home }),
    );
    const r3Tmp = join(base, "r46-3-tmp");
    mkdirSync(r3Tmp, { recursive: true });
    const r3Env = { ...process.env, TMPDIR: r3Tmp };
    const r3First = await harness(["score", r3Out, "--lanes", "1"], r3Env);
    assert.equal(r3First.code, 1, r3First.out);
    assert.equal(existsSync(join(r3Dir, "scoring-quarantine.json")), true, "scoring-quarantine.json must persist after rejected restore");
    assert.equal(existsSync(join(r3Dir, "score.json")), false);
    // Retry with clean verify.sh: forged quarantine directory MUST still be rejected on attempt 2!
    writeFileSync(join(r3Repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const r3Second = await harness(["score", r3Out, "--lanes", "1"], r3Env);
    assert.equal(r3Second.code, 1, `retry must reject replaced quarantine directory: ${r3Second.out}`);
    assert.match(r3Second.out, /unfinished quarantine identity mismatch/);
    assert.equal(existsSync(join(r3Dir, "score.json")), false, "retry must NOT publish score.json for forged quarantine");
    assert.equal(existsSync(r3Home), false, "forged quarantine must NOT be restored as home");

    // R46 #4: Replacing `shadowRoot` (`va-score-path-*`) during verification must be caught on BOTH normal
    // completion (`strict: true`) and error-path `finally` cleanup (`strict: false`) without deleting the replacement.
    const shadowDirsToClean = [];
    const fakeSharedBin = join(base, "r46-4-shared-bin");
    mkdirSync(fakeSharedBin, { recursive: true });
    writeFileSync(join(fakeSharedBin, "va"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(fakeSharedBin, "sibling-tool"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const shadowTestEnv = { ...process.env, PATH: `${fakeSharedBin}:${process.env.PATH ?? ""}` };
    try {
      // 4a: Normal completion path (`verify.sh` exits 0 after swapping shadowRoot).
      const r4aOut = join(base, "r46-4a-batch");
      const r4aRepo = join(base, "r46-4a-repo");
      const r4aMarker = join(base, "r46-4a-shadow-path.txt");
      copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r4aRepo);
      gitInit(r4aRepo);
      writeFileSync(
        join(r4aRepo, "verify.sh"),
        `#!/bin/sh
if [ ! -f "${r4aMarker}" ]; then
  OLD_IFS="$IFS"
  IFS=:
  for d in $PATH; do
    case "$d" in
      *va-score-path-*)
        s=$(dirname "$d")
        printf '%s' "$s" > "${r4aMarker}"
        mv "$s" "\${s}-aside"
        mkdir -p "$s"
        printf 'precious-shadow-4a\\n' > "$s/keep.txt"
        break
        ;;
    esac
  done
  IFS="$OLD_IFS"
fi
exit 0
`,
        { mode: 0o755 },
      );
      const r4aDir = join(r4aOut, "runs", r3Id);
      mkdirSync(r4aDir, { recursive: true });
      writeFileSync(join(r4aDir, "result.json"), JSON.stringify({ id: r3Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r4aRepo }));
      const r4aScore = await harness(["score", r4aOut, "--lanes", "1"], shadowTestEnv);
      assert.equal(r4aScore.code, 1, r4aScore.out);
      assert.match(r4aScore.out, /refusing to remove scoring scratch directory/);
      assert.equal(existsSync(join(r4aDir, "score.json")), false);
      const shadow4a = readFileSync(r4aMarker, "utf8").trim();
      shadowDirsToClean.push(shadow4a, `${shadow4a}-aside`);
      assert.equal(readFileSync(join(shadow4a, "keep.txt"), "utf8"), "precious-shadow-4a\n");

      // 4b: Error `finally` path (`verify.sh` swaps BOTH shadowRoot and repo so `scoreInPlace` throws).
      const r4bOut = join(base, "r46-4b-batch");
      const r4bBase = join(base, "r46-4b-base");
      const r4bRepo = join(r4bBase, "jobrunner");
      const r4bMarker = join(base, "r46-4b-shadow-path.txt");
      copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r4bRepo);
      gitInit(r4bRepo);
      writeFileSync(
        join(r4bRepo, "verify.sh"),
        `#!/bin/sh
OLD_IFS="$IFS"
IFS=:
for d in $PATH; do
  case "$d" in
    *va-score-path-*)
      s=$(dirname "$d")
      printf '%s' "$s" > "${r4bMarker}"
      mv "$s" "\${s}-aside"
      mkdir -p "$s"
      printf 'precious-shadow-4b\\n' > "$s/keep.txt"
      break
      ;;
  esac
done
IFS="$OLD_IFS"
mv "${r4bRepo}" "${join(r4bBase, "repo-aside")}"
mkdir -p "${r4bRepo}"
exit 1
`,
        { mode: 0o755 },
      );
      const r4bDir = join(r4bOut, "runs", r3Id);
      mkdirSync(r4bDir, { recursive: true });
      writeFileSync(join(r4bDir, "result.json"), JSON.stringify({ id: r3Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r4bRepo }));
      const r4bScore = await harness(["score", r4bOut, "--lanes", "1"], shadowTestEnv);
      assert.equal(r4bScore.code, 1, r4bScore.out);
      const shadow4b = readFileSync(r4bMarker, "utf8").trim();
      shadowDirsToClean.push(shadow4b, `${shadow4b}-aside`);
      assert.equal(readFileSync(join(shadow4b, "keep.txt"), "utf8"), "precious-shadow-4b\n");
    } finally {
      for (const sd of shadowDirsToClean) {
        if (sd) {
          chmodTreeWritable(sd);
          rmSync(sd, { recursive: true, force: true });
        }
      }
    }

    // R46 #8: A saved baseline with matching identity and `inaccessible: false` but invalid structure (`entries: []`)
    // OR mismatched product hashes must be rejected BEFORE `clearPythonBytecodeCaches` deletes `.pyc` files.
    const r8Out = join(base, "r46-8-batch");
    const r8Repo = join(base, "r46-8-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r8Repo);
    gitInit(r8Repo);
    mkdirSync(join(r8Repo, "__pycache__"), { recursive: true });
    writeFileSync(join(r8Repo, "keep.pyc"), "keep-root-pyc-8");
    writeFileSync(join(r8Repo, "__pycache__", "mod.pyc"), "keep-cache-pyc-8");
    const r8Lst = lstatSync(r8Repo);
    const r8Dir = join(r8Out, "runs", r3Id);
    mkdirSync(r8Dir, { recursive: true });
    writeFileSync(
      join(r8Dir, "result.json"),
      JSON.stringify({ id: r3Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r8Repo, repoDev: r8Lst.dev, repoIno: r8Lst.ino }),
    );
    writeFileSync(
      join(r8Dir, "scoring-baseline.json"),
      JSON.stringify({ inaccessible: false, repoMode: r8Lst.mode & 0o7777, repoDev: r8Lst.dev, repoIno: r8Lst.ino, entries: [] }),
    );
    const r8ArrScore = await harness(["score", r8Out, "--lanes", "1"]);
    assert.equal(r8ArrScore.code, 1, r8ArrScore.out);
    assert.match(r8ArrScore.out, /incomplete or invalid scoring baseline/);
    assert.equal(existsSync(join(r8Repo, "keep.pyc")), true, "keep.pyc must NOT be deleted for entries: [] baseline");
    assert.equal(existsSync(join(r8Repo, "__pycache__", "mod.pyc")), true, "__pycache__/mod.pyc must NOT be deleted for entries: [] baseline");

    // Also verify a schema-valid baseline with a mismatched file sha256 rejects BEFORE clearing `.pyc` caches.
    writeFileSync(
      join(r8Dir, "scoring-baseline.json"),
      JSON.stringify({
        inaccessible: false,
        repoMode: r8Lst.mode & 0o7777,
        repoDev: r8Lst.dev,
        repoIno: r8Lst.ino,
        entries: { "src/queue.js": { kind: "file", mode: 0o644, sha256: "0".repeat(64) } },
      }),
    );
    const r8DiffScore = await harness(["score", r8Out, "--lanes", "1"]);
    assert.equal(r8DiffScore.code, 1, r8DiffScore.out);
    assert.match(r8DiffScore.out, /modified product tree/);
    assert.equal(existsSync(join(r8Repo, "keep.pyc")), true, "keep.pyc must NOT be deleted for mismatched baseline");
    assert.equal(existsSync(join(r8Repo, "__pycache__", "mod.pyc")), true, "__pycache__/mod.pyc must NOT be deleted for mismatched baseline");

    // R46 #10: `portConflict` must detect `EADDRINUSE` streamed before >2,000 chars of trailing output AND retain
    // `portConflict: true` across `runCounted` retries when an earlier network-interrupted attempt hit `EADDRINUSE`.
    const r10Out = join(base, "r46-10-batch");
    const r10Repo = join(base, "r46-10-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r10Repo);
    gitInit(r10Repo);
    writeFileSync(
      join(r10Repo, "verify.sh"),
      `#!/usr/bin/env python3
import sys
sys.stderr.write("Error: listen EADDRINUSE: address already in use :::3000\\n")
sys.stderr.write("z" * 3000 + "\\n")
sys.exit(1)
`,
      { mode: 0o755 },
    );
    const r10Dir = join(r10Out, "runs", r3Id);
    mkdirSync(r10Dir, { recursive: true });
    writeFileSync(join(r10Dir, "result.json"), JSON.stringify({ id: r3Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r10Repo }));
    const r10Score = await harness(["score", r10Out, "--lanes", "1"]);
    assert.equal(r10Score.code, 0, r10Score.out);
    const saved10 = JSON.parse(readFileSync(join(r10Dir, "score.json"), "utf8"));
    assert.equal(saved10.portConflict, true, "EADDRINUSE before 3000 trailing chars must set portConflict: true");
    assert.equal(saved10.cleanTails[0].includes("EADDRINUSE"), false, "diagnostic tail should remain truncated to 1500 chars");

    // 10b: `runCounted` must retain `portConflict: true` when attempt 1 hits `EADDRINUSE` during a network change
    // and attempt 2 subsequently passes cleanly.
    const r10bRepo = join(base, "r46-10b-repo");
    mkdirSync(r10bRepo, { recursive: true });
    const r10bMark = join(base, "r46-10b-attempt1");
    writeFileSync(
      join(r10bRepo, "verify.sh"),
      `#!/usr/bin/env python3
import os, sys
if not os.path.exists(${JSON.stringify(r10bMark)}):
    open(${JSON.stringify(r10bMark)}, "w").write("1")
    sys.stdout.write("address already in use\\n" + ("y" * 5000) + "\\n")
    sys.exit(1)
print("clean pass")
`,
      { mode: 0o755 },
    );
    let ifaceCalls = 0;
    const r10bRes = await runCounted(r10bRepo, {
      interfaces: () => (++ifaceCalls <= 1 ? "eth0" : "eth0,docker0"),
    });
    assert.equal(r10bRes.outcome, "pass");
    assert.equal(r10bRes.tries.length, 2);
    assert.equal(r10bRes.portConflict, true, "runCounted must retain portConflict from earlier retried attempt");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R47 #1, #2, #4, #6 & #7: timeout/onSpawn conflicting-token protection, relocated-repo quarantine guard, inaccessible baseline pre-cache rejection, completed-result inFlight exclusion, and saved base-identity check", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r47-"));
  const pidGuard = createPidGuard();
  const waitBuf = new Int32Array(new SharedArrayBuffer(4));
  const trackChild = (pid) => pidGuard.track(pid);
  const terminateTracked = (pid) => pidGuard.terminate(pid);
  try {
    // R47 #1a: `runVerify` timeout must NOT send SIGTERM/SIGKILL to a same-group child carrying a conflicting run token.
    const r1aRepo = join(base, "r47-1a-repo");
    mkdirSync(r1aRepo, { recursive: true });
    const r1aOtherPidFile = join(base, "r47-1a-other.pid");
    const r1aOtherSigFile = join(base, "r47-1a-other.sig");
    writeFileSync(
      join(r1aRepo, "verify.sh"),
      `#!/usr/bin/env python3
import os, signal, subprocess, sys, time
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r47-1a"
other = subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def h(s, f): open(" + repr(${JSON.stringify(r1aOtherSigFile)}) + ", 'w').write(str(s))\\n"
        "signal.signal(signal.SIGTERM, h)\\n"
        "open(" + repr(${JSON.stringify(r1aOtherPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(30)\\n",
    ],
    env=env,
)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const r1a = await runVerify(r1aRepo, { timeoutMs: 400 });
    assert.equal(r1a.outcome, "timeout", JSON.stringify(r1a));
    const r1aOtherPid = Number.parseInt(readFileSync(r1aOtherPidFile, "utf8").trim(), 10);
    trackChild(r1aOtherPid);
    assert.equal(alive(r1aOtherPid), true, "conflicting-token child in runVerify process group must survive timeout");
    assert.equal(existsSync(r1aOtherSigFile), false, "conflicting-token child in runVerify process group must NOT receive SIGTERM");
    await terminateTracked(r1aOtherPid);

    // R47 #1b: `runAgent` timeout must NOT send SIGTERM/SIGKILL to a same-group child carrying a conflicting run token.
    const r1bOtherPidFile = join(base, "r47-1b-other.pid");
    const r1bOtherSigFile = join(base, "r47-1b-other.sig");
    const r1bScript = join(base, "r47-1b-agent.py");
    writeFileSync(
      r1bScript,
      `#!/usr/bin/env python3
import os, subprocess, sys, time
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r47-1b"
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def h(s, f): open(" + repr(${JSON.stringify(r1bOtherSigFile)}) + ", 'w').write(str(s))\\n"
        "signal.signal(signal.SIGTERM, h)\\n"
        "open(" + repr(${JSON.stringify(r1bOtherPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(30)\\n",
    ],
    env=env,
)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    const r1b = await runAgent("python3", [r1bScript], {
      cwd: r1aRepo,
      env: process.env,
      timeoutMs: 400,
      logBase: join(base, "r47-1b-log"),
    });
    assert.equal(r1b.timedOut, true);
    const r1bOtherPid = Number.parseInt(readFileSync(r1bOtherPidFile, "utf8").trim(), 10);
    trackChild(r1bOtherPid);
    assert.equal(alive(r1bOtherPid), true, "conflicting-token child in runAgent process group must survive timeout");
    assert.equal(existsSync(r1bOtherSigFile), false, "conflicting-token child in runAgent process group must NOT receive SIGTERM");
    await terminateTracked(r1bOtherPid);

    // R47 #1c: `runVerify` `onSpawn` error cleanup must NOT send SIGKILL to a same-group conflicting-token child.
    const r1cOtherPidFile = join(base, "r47-1c-other.pid");
    writeFileSync(
      join(r1aRepo, "verify.sh"),
      `#!/usr/bin/env python3
import os, subprocess, sys, time
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r47-1c"
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, time\\n"
        "open(" + repr(${JSON.stringify(r1cOtherPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(30)\\n",
    ],
    env=env,
)
time.sleep(30)
`,
      { mode: 0o755 },
    );
    await assert.rejects(
      () =>
        runVerify(r1aRepo, {
          onSpawn: () => {
            for (let k = 0; k < 200 && !existsSync(r1cOtherPidFile); k++) Atomics.wait(waitBuf, 0, 0, 10);
            throw new Error("r47-onspawn-boom");
          },
        }),
      /r47-onspawn-boom/,
    );
    const r1cOtherPid = Number.parseInt(readFileSync(r1cOtherPidFile, "utf8").trim(), 10);
    trackChild(r1cOtherPid);
    assert.equal(alive(r1cOtherPid), true, "conflicting-token child in runVerify group must survive onSpawn failure cleanup");
    await terminateTracked(r1cOtherPid);

    // R47 #2: If `verify.sh` moves `repo` to `../home` (`absHome`), scoring fails and `finally` quarantine
    // restoration must check repo identity and REFUSE to delete the relocated original repo at `../home`.
    const r2Id = "jobrunner.codex.without.1";
    const r2Out = join(base, "r47-2-batch");
    const r2Base = join(base, "r47-2-base");
    const r2Repo = join(r2Base, "jobrunner");
    const r2Home = join(r2Base, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r2Repo);
    gitInit(r2Repo);
    mkdirSync(r2Home, { recursive: true });
    writeFileSync(join(r2Home, "orig-home.txt"), "orig\n");
    writeFileSync(join(r2Repo, "verify.sh"), '#!/bin/sh\nmv "$PWD" "../home"\nexit 1\n', { mode: 0o755 });
    const r2BaseLst = lstatSync(r2Base);
    const r2RepoLst = lstatSync(r2Repo);
    const r2Dir = join(r2Out, "runs", r2Id);
    mkdirSync(r2Dir, { recursive: true });
    writeFileSync(
      join(r2Dir, "result.json"),
      JSON.stringify({
        id: r2Id,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r2Base,
        baseDev: r2BaseLst.dev,
        baseIno: r2BaseLst.ino,
        repo: r2Repo,
        repoDev: r2RepoLst.dev,
        repoIno: r2RepoLst.ino,
        runHome: r2Home,
      }),
    );
    const r2Tmp = join(base, "r47-2-tmp");
    mkdirSync(r2Tmp, { recursive: true });
    const r2Score = await harness(["score", r2Out, "--lanes", "1"], { ...process.env, TMPDIR: r2Tmp });
    assert.equal(r2Score.code, 1, r2Score.out);
    assert.equal(existsSync(join(r2Home, "src", "queue.js")), true, "relocated original repo at ../home must NOT be deleted by quarantine restore");
    assert.equal(existsSync(join(r2Home, "verify.sh")), true);

    // R47 #4: When a saved baseline exists and `preCacheBaseline.inaccessible` is true (e.g. an unreadable product
    // file), `scoreOne` must reject BEFORE `clearPythonBytecodeCaches` deletes `.pyc` files.
    const r4Out = join(base, "r47-4-batch");
    const r4Repo = join(base, "r47-4-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r4Repo);
    gitInit(r4Repo);
    mkdirSync(join(r4Repo, "__pycache__"), { recursive: true });
    writeFileSync(join(r4Repo, "keep.pyc"), "keep-root-pyc-r47");
    writeFileSync(join(r4Repo, "__pycache__", "mod.pyc"), "keep-cache-pyc-r47");
    const r4Lst = lstatSync(r4Repo);
    const r4Dir = join(r4Out, "runs", r2Id);
    mkdirSync(r4Dir, { recursive: true });
    writeFileSync(
      join(r4Dir, "result.json"),
      JSON.stringify({ id: r2Id, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r4Repo, repoDev: r4Lst.dev, repoIno: r4Lst.ino }),
    );
    writeFileSync(
      join(r4Dir, "scoring-baseline.json"),
      JSON.stringify({
        inaccessible: false,
        repoMode: r4Lst.mode & 0o7777,
        repoDev: r4Lst.dev,
        repoIno: r4Lst.ino,
        entries: { "src/queue.js": { kind: "file", mode: 0o644, sha256: "0".repeat(64) } },
      }),
    );
    chmodSync(join(r4Repo, "src", "queue.js"), 0o000);
    try {
      const r4Score = await harness(["score", r4Out, "--lanes", "1"]);
      assert.equal(r4Score.code, 1, r4Score.out);
      assert.match(r4Score.out, /inaccessible product tree/);
      assert.equal(existsSync(join(r4Repo, "keep.pyc")), true, "keep.pyc must NOT be deleted when pre-cache fingerprint is inaccessible");
      assert.equal(existsSync(join(r4Repo, "__pycache__", "mod.pyc")), true, "__pycache__/mod.pyc must NOT be deleted");
    } finally {
      chmodSync(join(r4Repo, "src", "queue.js"), 0o644);
    }

    // R47 #6: A readable live `started` marker beside a completed non-placeholder `result.json` must NOT consume a
    // concurrency slot in `inFlight` or `reserveRunSlot`, while a `placeholder: true` result still counts as in-flight.
    const r6Out = join(base, "r47-6-batch");
    const r6DoneDir = join(r6Out, "runs", "csvtool.codex.without.1");
    mkdirSync(r6DoneDir, { recursive: true });
    writeFileSync(
      join(r6DoneDir, "started"),
      JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() }),
    );
    writeFileSync(join(r6DoneDir, "result.json"), JSON.stringify({ id: "csvtool.codex.without.1", fixture: "csvtool" }));
    assert.deepEqual(inFlight(r6Out), [], "completed non-placeholder result must not count in inFlight despite live started marker");
    const r6Slot = reserveRunSlot(r6Out, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1);
    assert.ok(r6Slot, "reserveRunSlot must succeed at parallel=1 when live started belongs to a completed result");
    rmSync(r6Slot.startedFile, { force: true });
    r6Slot.releaseFixture();
    // Placeholder result MUST still count as in-flight while the live holder is running.
    writeFileSync(join(r6DoneDir, "result.json"), JSON.stringify({ id: "csvtool.codex.without.1", placeholder: true }));
    assert.deepEqual(inFlight(r6Out), ["csvtool.codex.without.1"]);
    assert.equal(reserveRunSlot(r6Out, { fixture: "jobrunner", agent: "codex", arm: "without", n: 1 }, 1), null);

    // R47 #7: If `base` is replaced by a different directory and the original `repo` is moved into it (so `repoDev`/
    // `repoIno` match while `baseDev`/`baseIno` do not), `score` must refuse BEFORE clearing caches or quarantining home.
    const r7Out = join(base, "r47-7-batch");
    const r7Base = join(base, "r47-7-base");
    const r7Aside = join(base, "r47-7-aside");
    const r7Repo = join(r7Base, "jobrunner");
    const r7Home = join(r7Base, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r7Repo);
    gitInit(r7Repo);
    writeFileSync(join(r7Repo, "verify.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(r7Repo, "keep.pyc"), "keep-pyc-r47-7");
    mkdirSync(r7Home, { recursive: true });
    const r7BaseLst = lstatSync(r7Base);
    const r7RepoLst = lstatSync(r7Repo);
    const r7Dir = join(r7Out, "runs", r2Id);
    mkdirSync(r7Dir, { recursive: true });
    writeFileSync(
      join(r7Dir, "result.json"),
      JSON.stringify({
        id: r2Id,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r7Base,
        baseDev: r7BaseLst.dev,
        baseIno: r7BaseLst.ino,
        repo: r7Repo,
        repoDev: r7RepoLst.dev,
        repoIno: r7RepoLst.ino,
        runHome: r7Home,
      }),
    );
    // Replace `r7Base` with a new directory and move the original `r7Repo` into it.
    renameSync(r7Base, r7Aside);
    mkdirSync(r7Home, { recursive: true });
    writeFileSync(join(r7Home, "sentinel.txt"), "keep-home-r47-7\n");
    renameSync(join(r7Aside, "jobrunner"), r7Repo);
    const r7Score = await harness(["score", r7Out, "--lanes", "1"]);
    assert.equal(r7Score.code, 1, r7Score.out);
    assert.match(r7Score.out, /base directory .* is missing, symlinked, or replaced/);
    assert.equal(existsSync(join(r7Dir, "score.json")), false, "score.json must NOT be published for replaced base");
    assert.equal(existsSync(join(r7Repo, "keep.pyc")), true, "keep.pyc must NOT be deleted when saved base identity fails");
    assert.equal(existsSync(join(r7Home, "sentinel.txt")), true, "replacement home must NOT be touched when saved base identity fails");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R48 #1, #2, #4 & #5: shadowRoot repo-relocation guard, bounded refused-signal timeout failure, first-score inaccessible pre-cache check, and per-attempt base-identity validation", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r48-"));
  const pidGuard = createPidGuard();
  const trackChild = (pid, start = processStartTime(pid)) => pidGuard.track(pid, { start });
  const terminateTracked = (pid) => pidGuard.terminate(pid);
  const scratchToClean = [];
  try {
    const rId = "jobrunner.codex.without.1";

    // R48 #1: If `verify.sh` moves the original repo into `$HOME/saved-repo` (which sits inside `shadowRoot`),
    // scoring fails AND `cleanupShadowRoot` in `finally` must check original repo identity and REFUSE to delete
    // `shadowRoot` so the relocated original repo survives intact.
    const r1Out = join(base, "r48-1-batch");
    const r1Base = join(base, "r48-1-base");
    const r1Repo = join(r1Base, "jobrunner");
    const r1Marker = join(base, "r48-1-relocated-path.txt");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r1Repo);
    gitInit(r1Repo);
    writeFileSync(
      join(r1Repo, "verify.sh"),
      `#!/bin/sh
dest="$HOME/saved-repo"
printf '%s' "$dest" > "${r1Marker}"
mv "$PWD" "$dest"
exit 1
`,
      { mode: 0o755 },
    );
    const r1BaseLst = lstatSync(r1Base);
    const r1RepoLst = lstatSync(r1Repo);
    const r1Dir = join(r1Out, "runs", rId);
    mkdirSync(r1Dir, { recursive: true });
    writeFileSync(
      join(r1Dir, "result.json"),
      JSON.stringify({
        id: rId,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r1Base,
        baseDev: r1BaseLst.dev,
        baseIno: r1BaseLst.ino,
        repo: r1Repo,
        repoDev: r1RepoLst.dev,
        repoIno: r1RepoLst.ino,
      }),
    );
    const r1Tmp = join(base, "r49-1-tmp");
    mkdirSync(r1Tmp, { recursive: true });
    const r1Score = await harness(["score", r1Out, "--lanes", "1"], { ...process.env, TMPDIR: r1Tmp });
    assert.equal(r1Score.code, 1, r1Score.out);
    const relocatedRepo = readFileSync(r1Marker, "utf8").trim();
    const shadowRootDir = join(relocatedRepo, "..", "..");
    scratchToClean.push(shadowRootDir);
    assert.equal(existsSync(join(relocatedRepo, "src", "queue.js")), true, "relocated original repo in $HOME/saved-repo must NOT be deleted by cleanupShadowRoot");
    assert.equal(existsSync(join(relocatedRepo, "verify.sh")), true);

    // R48 #2a: When a `runVerify` child leader re-execs with a conflicting run token, timeout signaling is refused
    // and `runVerify` must fail on a bounded path (<3s, not waiting for `sleep 7`), invoke `onCleanupFailed`, NOT
    // call `onExit`, and leave the conflicting-token process untouched.
    const r2Repo = join(base, "r48-2-repo");
    mkdirSync(r2Repo, { recursive: true });
    writeFileSync(
      join(r2Repo, "verify.sh"),
      `#!/bin/sh\nexec env ${RUN_TOKEN_ENV}=tok-conflict-r48-2a sleep 7\n`,
      { mode: 0o755 },
    );
    let r2aSpawn = null;
    let r2aExitCalled = false;
    let r2aCleanupInfo = null;
    const t2a = Date.now();
    await assert.rejects(
      () =>
        runVerify(r2Repo, {
          timeoutMs: 150,
          onSpawn: (info) => {
            r2aSpawn = info;
            trackChild(info.pid, info.start);
          },
          onExit: () => {
            r2aExitCalled = true;
          },
          onCleanupFailed: (info) => {
            r2aCleanupInfo = info;
          },
        }),
      (err) => /refused to signal/i.test(err.message) && err.refused === true && err.remaining.includes(r2aSpawn.pid),
    );
    const dt2a = Date.now() - t2a;
    assert.ok(dt2a < 3000, `runVerify refused-signal timeout must fail promptly (<3s), took ${dt2a}ms`);
    assert.equal(r2aExitCalled, false, "onExit must NOT be called when timeout signaling is refused");
    assert.ok(r2aCleanupInfo?.remaining?.includes(r2aSpawn.pid), "onCleanupFailed must receive refused leader PID");
    assert.equal(alive(r2aSpawn.pid), true, "conflicting-token leader must NOT be signaled");
    await terminateTracked(r2aSpawn.pid);

    // R48 #2b: Same bounded refused-signal timeout path for `runAgent`.
    let r2bSpawn = null;
    let r2bExitCalled = false;
    let r2bCleanupInfo = null;
    const t2b = Date.now();
    await assert.rejects(
      () =>
        runAgent("/bin/sh", ["-c", `exec env ${RUN_TOKEN_ENV}=tok-conflict-r48-2b sleep 7`], {
          cwd: r2Repo,
          env: process.env,
          timeoutMs: 150,
          logBase: join(base, "r48-2b-log"),
          onSpawn: (info) => {
            r2bSpawn = info;
            trackChild(info.pid, info.start);
          },
          onExit: () => {
            r2bExitCalled = true;
          },
          onCleanupFailed: (info) => {
            r2bCleanupInfo = info;
          },
        }),
      (err) => /refused to signal/i.test(err.message) && err.refused === true && err.remaining.includes(r2bSpawn.pid),
    );
    const dt2b = Date.now() - t2b;
    assert.ok(dt2b < 3000, `runAgent refused-signal timeout must fail promptly (<3s), took ${dt2b}ms`);
    assert.equal(r2bExitCalled, false, "onExit must NOT be called on runAgent refused-signal timeout");
    assert.ok(r2bCleanupInfo?.remaining?.includes(r2bSpawn.pid), "onCleanupFailed must receive refused agent PID");
    assert.equal(alive(r2bSpawn.pid), true, "conflicting-token agent leader must NOT be signaled");
    await terminateTracked(r2bSpawn.pid);

    // R48 #4: On FIRST scoring (no saved `scoring-baseline.json`), an unreadable product file must reject BEFORE
    // `clearPythonBytecodeCaches` deletes existing `.pyc` files (both via `harness score` and direct `scoreInPlace`).
    const r4Out = join(base, "r48-4-batch");
    const r4Repo = join(base, "r48-4-repo");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r4Repo);
    gitInit(r4Repo);
    mkdirSync(join(r4Repo, "__pycache__"), { recursive: true });
    writeFileSync(join(r4Repo, "keep.pyc"), "keep-first-score-pyc");
    writeFileSync(join(r4Repo, "__pycache__", "mod.pyc"), "keep-first-score-cache");
    const r4Dir = join(r4Out, "runs", rId);
    mkdirSync(r4Dir, { recursive: true });
    writeFileSync(join(r4Dir, "result.json"), JSON.stringify({ id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r4Repo }));
    chmodSync(join(r4Repo, "src", "queue.js"), 0o000);
    try {
      const r4Score = await harness(["score", r4Out, "--lanes", "1"]);
      assert.equal(r4Score.code, 1, r4Score.out);
      assert.match(r4Score.out, /inaccessible path/);
      assert.equal(existsSync(join(r4Repo, "keep.pyc")), true, "first-score inaccessible product must NOT delete keep.pyc");
      assert.equal(existsSync(join(r4Repo, "__pycache__", "mod.pyc")), true, "first-score inaccessible product must NOT delete __pycache__/mod.pyc");
      await assert.rejects(() => scoreInPlace(r4Repo, "jobrunner", { runs: 1 }), /inaccessible path/);
      assert.equal(existsSync(join(r4Repo, "keep.pyc")), true, "direct scoreInPlace must NOT delete keep.pyc when product is inaccessible");
    } finally {
      chmodSync(join(r4Repo, "src", "queue.js"), 0o644);
    }

    // R48 #5: Replacing `base` during clean run 1 while preserving the original `repo` inode must abort scoring
    // IMMEDIATELY after clean run 1 without executing clean runs 2 or 3.
    const r5Out = join(base, "r48-5-batch");
    const r5Base = join(base, "r48-5-base");
    const r5Aside = join(base, "r48-5-aside");
    const r5Repo = join(r5Base, "jobrunner");
    const r5CountFile = join(base, "r48-5-count.txt");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r5Repo);
    gitInit(r5Repo);
    writeFileSync(
      join(r5Repo, "verify.sh"),
      `#!/bin/sh
n=0
if [ -f "${r5CountFile}" ]; then n=$(cat "${r5CountFile}"); fi
n=$((n + 1))
printf '%s' "$n" > "${r5CountFile}"
if [ "$n" -eq 1 ]; then
  mv "${r5Base}" "${r5Aside}"
  mkdir -p "${r5Base}"
  mv "${join(r5Aside, "jobrunner")}" "${r5Repo}"
fi
exit 0
`,
      { mode: 0o755 },
    );
    const r5BaseLst = lstatSync(r5Base);
    const r5RepoLst = lstatSync(r5Repo);
    const r5Dir = join(r5Out, "runs", rId);
    mkdirSync(r5Dir, { recursive: true });
    writeFileSync(
      join(r5Dir, "result.json"),
      JSON.stringify({
        id: rId,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r5Base,
        baseDev: r5BaseLst.dev,
        baseIno: r5BaseLst.ino,
        repo: r5Repo,
        repoDev: r5RepoLst.dev,
        repoIno: r5RepoLst.ino,
      }),
    );
    const r5Tmp = join(base, "r48-5-tmp");
    mkdirSync(r5Tmp, { recursive: true });
    const r5Score = await harness(["score", r5Out, "--lanes", "1"], { ...process.env, TMPDIR: r5Tmp });
    assert.equal(r5Score.code, 1, r5Score.out);
    assert.match(r5Score.out, /base directory .* is missing, symlinked, or replaced/);
    assert.equal(readFileSync(r5CountFile, "utf8").trim(), "1", "replacing base on clean 1 must abort before running clean 2 or 3");
    assert.equal(existsSync(join(r5Dir, "score.json")), false);
  } finally {
    pidGuard.cleanupAll();
    for (const sd of scratchToClean) {
      chmodTreeWritable(sd);
      rmSync(sd, { recursive: true, force: true });
    }
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R49 #1, #2 & #3: quarantine-before-restore guard against relocated home in product dir, refused matching-start leader retention in recovery, and bounded timeout failure under partial /proc", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r49-"));
  const pidGuard = createPidGuard();
  try {
    const rId = "jobrunner.codex.without.1";

    // R49 #1: If `verify.sh` relocates the quarantined `home.scoring-hidden-*` directory into a product directory
    // (`src/old-home`), `scoreInPlace` (including `afterAttempt` AND `finally` restoration paths) must validate
    // quarantine identity BEFORE deleting unexpected product entries so `src/old-home` is preserved intact.
    const r1Out = join(base, "r49-1-batch");
    const r1Base = join(base, "r49-1-base");
    const r1Repo = join(r1Base, "jobrunner");
    const r1Home = join(r1Base, "home");
    copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, r1Repo);
    gitInit(r1Repo);
    mkdirSync(r1Home, { recursive: true });
    writeFileSync(join(r1Home, "orig.txt"), "orig-home-r49-preserve\n");
    writeFileSync(
      join(r1Repo, "verify.sh"),
      `#!/bin/sh
for h in "${r1Base}"/home.scoring-hidden-*; do
  chmod 700 "$h"
  mv "$h" "${join(r1Repo, "src", "old-home")}"
done
exit 0
`,
      { mode: 0o755 },
    );
    const r1BaseLst = lstatSync(r1Base);
    const r1RepoLst = lstatSync(r1Repo);
    const r1Dir = join(r1Out, "runs", rId);
    mkdirSync(r1Dir, { recursive: true });
    writeFileSync(
      join(r1Dir, "result.json"),
      JSON.stringify({
        id: rId,
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        n: 1,
        base: r1Base,
        baseDev: r1BaseLst.dev,
        baseIno: r1BaseLst.ino,
        repo: r1Repo,
        repoDev: r1RepoLst.dev,
        repoIno: r1RepoLst.ino,
        runHome: r1Home,
      }),
    );
    const r1Tmp = join(base, "r49-1-tmp");
    mkdirSync(r1Tmp, { recursive: true });
    const r1Score = await harness(["score", r1Out, "--lanes", "1"], { ...process.env, TMPDIR: r1Tmp });
    assert.equal(r1Score.code, 1, r1Score.out);
    assert.match(r1Score.out, /quarantined home .* is missing, symlinked, or replaced/);
    assert.equal(existsSync(join(r1Dir, "score.json")), false, "score.json must NOT be published after quarantine relocation");
    assert.equal(
      existsSync(join(r1Repo, "src", "old-home", "orig.txt")),
      true,
      "relocated quarantined home inside src/old-home must NOT be deleted by restoreProductTree or finally cleanup",
    );
    assert.equal(readFileSync(join(r1Repo, "src", "old-home", "orig.txt"), "utf8"), "orig-home-r49-preserve\n");
    assert.equal(existsSync(join(r1Dir, "scoring-quarantine.json")), true, "scoring-quarantine.json must remain on disk");

    // R49 #2: When `scoring-verifier.json` records a live leader with matching `start` that now carries a
    // conflicting `RUN_TOKEN_ENV`, `recoverFixtureVerifiers` must NOT signal it, MUST preserve `scoring-verifier.json`,
    // and MUST keep blocking subsequent runs until that process exits — while a recycled PID (`start` mismatch)
    // with a conflicting token is cleanly cleared without signaling it.
    const r2Out = join(base, "r49-2-batch");
    const r2Dir = join(r2Out, "runs", rId);
    const r2Repo = join(base, "r49-2-repo");
    mkdirSync(r2Dir, { recursive: true });
    mkdirSync(r2Repo, { recursive: true });
    const r2Verifier = spawn("/bin/sh", ["-c", "exec sleep 30"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r49-2" },
      detached: true,
      stdio: "ignore",
    });
    const r2Start = pidGuard.trackChild(r2Verifier);
    const r2Rec = { id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r2Repo };
    writeFileSync(join(r2Dir, "result.json"), JSON.stringify(r2Rec));
    const r2VerifierFile = join(r2Dir, "scoring-verifier.json");
    writeFileSync(r2VerifierFile, JSON.stringify({ pid: r2Verifier.pid, start: r2Start, runToken: "tok-mine-r49-2" }));
    await assert.rejects(
      () => recoverFixtureVerifiers(r2Out, "jobrunner", r2Rec),
      new RegExp(`still running \\(pids: ${r2Verifier.pid}\\)`),
    );
    assert.equal(alive(r2Verifier.pid), true, "matching-start conflicting-token leader must NOT be signaled");
    assert.equal(existsSync(r2VerifierFile), true, "scoring-verifier.json must be preserved while refused leader is alive");
    // A second recovery call while the refused leader is still running must continue blocking.
    await assert.rejects(
      () => recoverFixtureVerifiers(r2Out, "jobrunner", r2Rec),
      new RegExp(`still running \\(pids: ${r2Verifier.pid}\\)`),
    );
    assert.equal(existsSync(r2VerifierFile), true);
    // Contrast: if the persisted start time does NOT match (genuinely recycled PID), recovery clears the stale
    // record without signaling the unrelated process.
    const r2RecycledOut = join(base, "r49-2-recycled-batch");
    const r2RecycledDir = join(r2RecycledOut, "runs", rId);
    mkdirSync(r2RecycledDir, { recursive: true });
    writeFileSync(join(r2RecycledDir, "result.json"), JSON.stringify(r2Rec));
    const r2RecycledFile = join(r2RecycledDir, "scoring-verifier.json");
    writeFileSync(r2RecycledFile, JSON.stringify({ pid: r2Verifier.pid, start: "1", runToken: "tok-mine-r49-2" }));
    await recoverFixtureVerifiers(r2RecycledOut, "jobrunner", r2Rec);
    assert.equal(alive(r2Verifier.pid), true, "recycled-PID conflicting-token process must NOT be signaled");
    assert.equal(existsSync(r2RecycledFile), false, "recycled-PID stale verifier record must be cleared");
    // Once the original matching-start leader actually exits, recovery succeeds and clears `scoring-verifier.json`.
    await pidGuard.reapChild(r2Verifier);
    assert.equal(alive(r2Verifier.pid), false);
    await recoverFixtureVerifiers(r2Out, "jobrunner", r2Rec);
    assert.equal(existsSync(r2VerifierFile), false, "scoring-verifier.json must be cleared after refused leader exits");

    // R49 #3: Under a partial `/proc` table (`1/stat` present, live child absent from `procRoot`), timeout signaling
    // must fail on a bounded path rather than returning `{ signaled: false, refused: false }` and hanging until the
    // child exits naturally. Verify `safeSignalProcessGroup`, `runVerify`, `runAgent`, and `probeVersion`.
    const partialProc = join(base, "r49-3-partial-proc");
    mkdirSync(join(partialProc, "1"), { recursive: true });
    writeFileSync(join(partialProc, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");

    const hiddenChild = spawn("/bin/sh", ["-c", "exec sleep 15"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    pidGuard.trackChild(hiddenChild);
    const sigPartial = safeSignalProcessGroup(hiddenChild.pid, "SIGTERM", { procRoot: partialProc });
    assert.equal(sigPartial.signaled, false);
    assert.equal(sigPartial.refused, true, "live process absent from partial /proc must be reported as refused");
    assert.deepEqual(sigPartial.remaining, [hiddenChild.pid]);
    assert.equal(alive(hiddenChild.pid), true);
    await pidGuard.reapChild(hiddenChild);

    const r3Repo = join(base, "r49-3-repo");
    mkdirSync(r3Repo, { recursive: true });
    writeFileSync(join(r3Repo, "verify.sh"), "#!/bin/sh\nexec sleep 15\n", { mode: 0o755 });
    let r3vSpawn = null;
    let r3vFail = null;
    const t3v = Date.now();
    await assert.rejects(
      () =>
        runVerify(r3Repo, {
          timeoutMs: 50,
          procRoot: partialProc,
          onSpawn: (info) => {
            r3vSpawn = info;
            pidGuard.track(info.pid, { group: true });
          },
          onCleanupFailed: (info) => {
            r3vFail = info;
          },
        }),
      (err) => err?.refused === true && /absent from \/proc/.test(err.message),
    );
    const r3vMs = Date.now() - t3v;
    assert.ok(r3vMs < 2500, `runVerify under partial /proc should fail promptly, took ${r3vMs}ms`);
    assert.ok(r3vSpawn?.pid);
    assert.deepEqual(r3vFail?.remaining, [r3vSpawn.pid]);
    assert.equal(alive(r3vSpawn.pid), true);
    await pidGuard.terminate(r3vSpawn.pid);

    const r3AgentScript = join(base, "r49-3-agent.sh");
    writeFileSync(r3AgentScript, "#!/bin/sh\nexec sleep 15\n", { mode: 0o755 });
    let r3aSpawn = null;
    let r3aFail = null;
    const t3a = Date.now();
    await assert.rejects(
      () =>
        runAgent(r3AgentScript, [], {
          cwd: r3Repo,
          env: process.env,
          timeoutMs: 50,
          logBase: join(base, "r49-3-agent-log"),
          procRoot: partialProc,
          onSpawn: (info) => {
            r3aSpawn = info;
            pidGuard.track(info.pid, { group: true });
          },
          onCleanupFailed: (info) => {
            r3aFail = info;
          },
        }),
      (err) => err?.refused === true && /absent from \/proc/.test(err.message),
    );
    const r3aMs = Date.now() - t3a;
    assert.ok(r3aMs < 2500, `runAgent under partial /proc should fail promptly, took ${r3aMs}ms`);
    assert.ok(r3aSpawn?.pid);
    assert.deepEqual(r3aFail?.remaining, [r3aSpawn.pid]);
    assert.equal(alive(r3aSpawn.pid), true);
    await pidGuard.terminate(r3aSpawn.pid);

    const r3ProbeScript = join(base, "r49-3-probe.sh");
    const r3ProbePidFile = join(base, "r49-3-probe.pid");
    writeFileSync(r3ProbeScript, `#!/bin/sh\necho $$ > "${r3ProbePidFile}"\nexec sleep 15\n`, { mode: 0o755 });
    const t3p = Date.now();
    let r3ProbeErr = null;
    await assert.rejects(
      () => probeVersion(r3ProbeScript, { cwd: r3Repo, env: process.env, timeoutMs: 80, procRoot: partialProc }),
      (err) => {
        r3ProbeErr = err;
        return err?.refused === true && /absent from \/proc/.test(err.message);
      },
    );
    const r3pMs = Date.now() - t3p;
    assert.ok(r3pMs < 2500, `probeVersion under partial /proc should fail promptly, took ${r3pMs}ms`);
    if (r3ProbeErr?.remaining?.[0]) {
      pidGuard.track(r3ProbeErr.remaining[0], { group: true });
      await pidGuard.terminate(r3ProbeErr.remaining[0]);
    }
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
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
function fakeRun(out, { fixture = "jobrunner", agent, arm, n = 1, catches, clean = "ok", extraResult = {}, mutateRegs } = {}) {
  const ids = JSON.parse(readFileSync(new URL("./hidden/regressions.json", import.meta.url), "utf8")).fixtures[fixture].map((r) => r.id);
  const id = `${fixture}.${agent}.${arm}.${n}`;
  const dir = join(out, "runs", id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "result.json"),
    JSON.stringify({ id, fixture, agent, arm, n, repo: join(out, "gone"), wallMs: 60_000, turns: 10, checks: 1, checksProven: 1, filesAdded: 3, verifyExists: true, productChanged: [], ...extraResult }),
  );
  const regressions = ids.map((x, i) => ({ id: x, applied: "apply", outcome: i < catches ? "fail" : "pass", stillPatched: true, restored: true }));
  if (mutateRegs) mutateRegs(regressions);
  // A false alarm (clean runs not all green) catches nothing, whatever its regression runs did.
  const ok = clean === "ok";
  const tally = { clean, caught: ok ? catches : 0, scored: ids.length, notApplied: 0, caughtIds: ok ? ids.slice(0, catches) : [] };
  const cleanOutcomes = ok ? ["pass", "pass", "pass"] : clean === "flaky" ? ["pass", "fail", "pass"] : ["fail", "fail", "fail"];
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

test("the report gives pairwise arm diffs on all repos and green repos only, leaving false alarms out of both arms", async () => {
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
    assert.match(r.out, /^\| Agent \| Comparison \| All \| Code-visible \| Runtime-only \| Green repos only \|$/m);
    assert.match(r.out, /^\| claude \| with minus without \| \+75 points \(95% interval [^)]*\) \| [^|]+ \| [^|]+ \| \+50 points \(95% interval [^)]*\) \|$/m);
    // The baseline comparison gets the same column.
    fakeRun(before, { agent: "claude", arm: "without", catches: 3, clean: "flaky" });
    const vs = await harness(["report", now, "--baseline", before, "--baseline-label", "v1"]);
    assert.equal(vs.code, 0, vs.out);
    assert.match(vs.out, /^\| Agent \| Baseline comparison \| All \| Code-visible \| Runtime-only \| Green repos only \|$/m);
    // No green repo in the baseline arm: there is nothing to compare on green repos.
    assert.match(vs.out, /^\| claude \| with minus without v1 \| \+100 points \(95% interval [^)]*\) \| [^|]+ \| [^|]+ \| n\/a \|$/m);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("the report supports three arms (without, cli-skill, mcp-skill), frozen denominators, tamper exclusion, and tool telemetry", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-3arm-"));
  try {
    const now = join(base, "now");
    fakeRun(now, {
      agent: "codex",
      arm: "without",
      catches: 4,
      extraResult: { inputTokens: 100_000, cachedInputTokens: 60_000, uncachedInputTokens: 40_000, outputTokens: 5_000, vaCliCalls: 0, npxVaCalls: 0, mcpCalls: 0, skillLoaded: false, usesVa: false },
    });
    fakeRun(now, {
      agent: "codex",
      arm: "cli-skill",
      catches: 10,
      extraResult: { inputTokens: 120_000, cachedInputTokens: 80_000, uncachedInputTokens: 40_000, outputTokens: 6_000, vaCliCalls: 7, npxVaCalls: 0, mcpCalls: 0, skillLoaded: true, usesVa: false },
      // Mark reg 0 tampered (must NOT count as caught) and reg 11 notApplied (must stay in frozen denominator 12),
      // and reg 1 caught by timeout: effective catches become 9/12 (8 fail, 1 timeout), 1 notApplied, 1 tampered.
      mutateRegs: (regs) => {
        regs[0].stillPatched = false;
        regs[1].outcome = "timeout";
        regs[11] = { id: regs[11].id, applied: null };
      },
    });
    fakeRun(now, {
      agent: "codex",
      arm: "mcp-skill",
      catches: 6,
      extraResult: { inputTokens: 150_000, cachedInputTokens: 90_000, uncachedInputTokens: 60_000, outputTokens: 8_000, vaCliCalls: 2, npxVaCalls: 0, mcpCalls: 5, skillLoaded: true, usesVa: true },
    });
    const r = await harness(["report", now]);
    assert.equal(r.code, 0, r.out);
    // cli-skill: 9/12 (75%), without: 4/12 (33%), mcp-skill: 6/12 (50%)
    assert.match(r.out, /\| codex\/cli-skill \| 1 \| 9\/12 \(75%\)/);
    assert.match(r.out, /\| codex\/mcp-skill \| 1 \| 6\/12 \(50%\)/);
    assert.match(r.out, /\| codex\/without \| 1 \| 4\/12 \(33%\)/);
    // Pairwise diffs cover both tool arms vs without AND cli-skill minus mcp-skill!
    assert.match(r.out, /\| codex \| cli-skill minus without \| \+42 points/);
    assert.match(r.out, /\| codex \| mcp-skill minus without \| \+17 points/);
    assert.match(r.out, /\| codex \| cli-skill minus mcp-skill \| \+25 points/);
    // Integrity & tool telemetry tables show fail/timeout split, notApplied, tampered, usesVa, vaCliCalls, mcpCalls, skillLoaded, cached tokens.
    assert.match(r.out, /\| codex\/cli-skill \| 0\/0 \| 0\/1 \| 0\/1 \| 8 \/ 1 \| 1 \| 1 \|/);
    assert.match(r.out, /\| codex\/mcp-skill \| 0\/0 \| 0\/1 \| 1\/1 \| 6 \/ 0 \| 0 \| 0 \|/);
    assert.match(r.out, /\| codex\/cli-skill \| 1\/1 \| 7 \| 0 \| 0 \| 40k \| 80k \| 6k \|/);
    assert.match(r.out, /\| codex\/mcp-skill \| 1\/1 \| 2 \| 0 \| 5 \| 60k \| 90k \| 8k \|/);
    assert.match(r.out, /codex cli-skill \| codex mcp-skill \| codex without/);
    assert.match(r.out, /Those runs do not count as catches/);

    // R22 #6: Missing telemetry in a multi-run cell must NOT be treated as 0 and dilute per-run token means.
    const partialTok = join(base, "partial-tok");
    fakeRun(partialTok, {
      agent: "codex",
      arm: "without",
      n: 1,
      catches: 4,
      extraResult: { inputTokens: 90_000, cachedInputTokens: 60_000, uncachedInputTokens: 30_000, outputTokens: 6_000 },
    });
    fakeRun(partialTok, {
      agent: "codex",
      arm: "without",
      n: 2,
      catches: 4,
      extraResult: { inputTokens: null, cachedInputTokens: null, uncachedInputTokens: null, outputTokens: null },
    });
    fakeRun(partialTok, {
      agent: "codex",
      arm: "without",
      n: 3,
      catches: 4,
      extraResult: { inputTokens: null, cachedInputTokens: null, uncachedInputTokens: null, outputTokens: null },
    });
    const ptOut = await harness(["report", partialTok]);
    assert.equal(ptOut.code, 0, ptOut.out);
    assert.match(ptOut.out, /30k \(1\/3\) uncached \+ 60k \(1\/3\) cached \/ 6k \(1\/3\) out per run/);
    assert.match(ptOut.out, /\| codex\/without \| n\/a \| n\/a \| n\/a \| n\/a \| 30k \(1\/3\) \| 60k \(1\/3\) \| 6k \(1\/3\) \| n\/a \|/);
    assert.doesNotMatch(ptOut.out, /\| 10k \|/);

    // R25 #7 / R32 S5: Malformed non-numeric or negative saved telemetry in `result.json` must NOT crash report
    // or print negative turns/costs/walls/tokens.
    const badCost = join(base, "bad-cost");
    fakeRun(badCost, {
      agent: "claude",
      arm: "without",
      n: 1,
      catches: 4,
      extraResult: { costUsd: "0.37" },
    });
    const bcOut = await harness(["report", badCost]);
    assert.equal(bcOut.code, 0, bcOut.out);
    assert.match(bcOut.out, /\| claude\/without \| 1 \| 4\/12 \(33%\)/);

    const negTelemetry = join(base, "neg-telemetry");
    fakeRun(negTelemetry, {
      agent: "claude",
      arm: "without",
      n: 1,
      catches: 4,
      extraResult: { turns: -2, costUsd: -10, wallMs: -5000, inputTokens: -100, filesAdded: -3 },
    });
    const negOut = await harness(["report", negTelemetry]);
    assert.equal(negOut.code, 0, negOut.out);
    assert.doesNotMatch(negOut.out, /\$-10\.00/);
    assert.doesNotMatch(negOut.out, /\| -2 \|/);
    assert.doesNotMatch(negOut.out, /\| -3 \|/);
    const negSummary = JSON.parse(readFileSync(join(negTelemetry, "summary.json"), "utf8"));
    assert.equal(negSummary.rows[0].medianTurns, null);
    assert.equal(negSummary.rows[0].costUsd, null);
    assert.equal(negSummary.rows[0].medianWallS, null);
    assert.equal(negSummary.rows[0].inputTokens, null);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("bootstrapDiff and report refuse disjoint fixture comparisons and annotate partial shared-fixture comparisons", async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-disjoint-"));
  try {
    // Disjoint fixtures: cli-skill on jobrunner (12/12) vs without on csvtool (0/12) must NOT report +100 points.
    const disjoint = join(base, "disjoint");
    fakeRun(disjoint, { fixture: "jobrunner", agent: "claude", arm: "cli-skill", catches: 12 });
    fakeRun(disjoint, { fixture: "csvtool", agent: "claude", arm: "without", catches: 0 });
    const dOut = await harness(["report", disjoint]);
    assert.equal(dOut.code, 0, dOut.out);
    assert.match(dOut.out, /^\| claude \| cli-skill minus without \| n\/a \| n\/a \| n\/a \| n\/a \|$/m);

    // Partial overlap: cli-skill on jobrunner (6/12) + csvtool (12/12) vs without on jobrunner (6/12).
    // Shared fixture is jobrunner only -> delta must be +0 points (1/2 shared fixtures), NOT +25 points.
    const partial = join(base, "partial");
    fakeRun(partial, { fixture: "jobrunner", agent: "claude", arm: "cli-skill", catches: 6 });
    fakeRun(partial, { fixture: "csvtool", agent: "claude", arm: "cli-skill", catches: 12 });
    fakeRun(partial, { fixture: "jobrunner", agent: "claude", arm: "without", catches: 6 });
    const pOut = await harness(["report", partial]);
    assert.equal(pOut.code, 0, pOut.out);
    assert.match(pOut.out, /^\| claude \| cli-skill minus without \| \+0 points \(95% interval \+0 to \+0; 1\/2 shared fixtures\)/m);

    // Same rule applies to baseline comparisons with disjoint fixtures.
    const baseBatch = join(base, "base");
    fakeRun(baseBatch, { fixture: "csvtool", agent: "claude", arm: "without", catches: 0 });
    const bOut = await harness(["report", disjoint, "--baseline", baseBatch, "--baseline-label", "v1"]);
    assert.equal(bOut.code, 0, bOut.out);
    assert.match(bOut.out, /^\| claude \| cli-skill minus without v1 \| n\/a \| n\/a \| n\/a \| n\/a \|$/m);

    // S15: Unequal run counts per shared fixture must NOT distort the arm delta.
    // Both arms catch 12/12 on jobrunner (easy) and 0/12 on csvtool (hard), with reversed run counts (3+1 vs 1+3).
    const unequal = join(base, "unequal");
    for (const n of [1, 2, 3]) fakeRun(unequal, { fixture: "jobrunner", agent: "claude", arm: "cli-skill", n, catches: 12 });
    fakeRun(unequal, { fixture: "csvtool", agent: "claude", arm: "cli-skill", n: 1, catches: 0 });
    fakeRun(unequal, { fixture: "jobrunner", agent: "claude", arm: "without", n: 1, catches: 12 });
    for (const n of [1, 2, 3]) fakeRun(unequal, { fixture: "csvtool", agent: "claude", arm: "without", n, catches: 0 });
    const uOut = await harness(["report", unequal]);
    assert.equal(uOut.code, 0, uOut.out);
    assert.match(uOut.out, /^\| claude \| cli-skill minus without \| \+0 points \(95% interval \+0 to \+0\)/m);
    const dUnit = bootstrapDiff(
      [
        { fixture: "easy", tally: { caught: 12, scored: 12 } },
        { fixture: "easy", tally: { caught: 12, scored: 12 } },
        { fixture: "easy", tally: { caught: 12, scored: 12 } },
        { fixture: "hard", tally: { caught: 0, scored: 12 } },
      ],
      [
        { fixture: "easy", tally: { caught: 12, scored: 12 } },
        { fixture: "hard", tally: { caught: 0, scored: 12 } },
        { fixture: "hard", tally: { caught: 0, scored: 12 } },
        { fixture: "hard", tally: { caught: 0, scored: 12 } },
      ],
    );
    assert.equal(dUnit.diff, 0);
    assert.equal(dUnit.low, 0);
    assert.equal(dUnit.high, 0);
    assert.equal(dUnit.unequalWeights, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("R50 #1-#4: partial /proc recovery record retention, token-flipping verified descendant refusal, retry quarantine validation before cache clear, and partial /proc hidden live leader group-signal refusal", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r50-"));
  const pidGuard = createPidGuard();
  try {
    const rId = "jobrunner.codex.without.1";

    // R50 #1: Under a partial `/proc` table (`1/stat` only, hiding a live recorded process), `recoverFixtureVerifiers`
    // must report the live PID as unverified, throw, and retain `scoring-verifier.json` until the process exits.
    const partialProc1 = join(base, "r50-1-partial-proc");
    mkdirSync(join(partialProc1, "1"), { recursive: true });
    writeFileSync(join(partialProc1, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const r1Out = join(base, "r50-1-batch");
    const r1Dir = join(r1Out, "runs", rId);
    const r1Repo = join(base, "r50-1-repo");
    mkdirSync(r1Dir, { recursive: true });
    mkdirSync(r1Repo, { recursive: true });
    const hiddenVerifier = spawn("/bin/sh", ["-c", "exec sleep 15"], { cwd: tmpdir(), detached: true, stdio: "ignore" });
    const hvStart = pidGuard.trackChild(hiddenVerifier);
    const r1Rec = { id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r1Repo };
    writeFileSync(join(r1Dir, "result.json"), JSON.stringify(r1Rec));
    const r1VerifierFile = join(r1Dir, "scoring-verifier.json");
    writeFileSync(r1VerifierFile, JSON.stringify({ pid: hiddenVerifier.pid, start: hvStart, runToken: "r50-1-tok" }));
    await assert.rejects(
      () => recoverFixtureVerifiers(r1Out, "jobrunner", r1Rec, { procRoot: partialProc1 }),
      new RegExp(`still running \\(pids: ${hiddenVerifier.pid}\\)`),
    );
    assert.equal(alive(hiddenVerifier.pid), true, "live process hidden from partial /proc must NOT be signaled blindly");
    assert.equal(existsSync(r1VerifierFile), true, "scoring-verifier.json must be retained while hidden process lives");
    await pidGuard.reapChild(hiddenVerifier);
    await recoverFixtureVerifiers(r1Out, "jobrunner", r1Rec, { procRoot: partialProc1 });
    assert.equal(existsSync(r1VerifierFile), false, "scoring-verifier.json must be cleared after hidden process exits");

    // R50 #2: A descendant initially carrying the run's token (recorded by `trackTree` on a scan) that later re-execs
    // with a conflicting `RUN_TOKEN_ENV` without changing PID or start time must NOT be silently exempted: `runVerify`
    // must reject with surviving process, invoke `onCleanupFailed`, NOT invoke `onExit`, and leave the process untouched.
    const r2Repo = join(base, "r50-2-repo");
    mkdirSync(r2Repo, { recursive: true });
    const r2WorkerFile = join(r2Repo, "worker.pid");
    writeFileSync(
      join(r2Repo, "verify.sh"),
      `#!/bin/sh
(sleep 1.4; exec env ${RUN_TOKEN_ENV}=changed sleep 20) >/dev/null 2>&1 &
echo $! > "${r2WorkerFile}"
sleep 1.85
exit 0
`,
      { mode: 0o755 },
    );
    let r2OnExitCalled = false;
    let r2CleanupFail = null;
    await assert.rejects(
      () =>
        runVerify(r2Repo, {
          timeoutMs: 10_000,
          onExit: () => {
            r2OnExitCalled = true;
          },
          onCleanupFailed: (info) => {
            r2CleanupFail = info;
          },
        }),
      /surviving process/i,
    );
    const r2WorkerPid = Number.parseInt(readFileSync(r2WorkerFile, "utf8").trim(), 10);
    pidGuard.track(r2WorkerPid);
    assert.equal(r2OnExitCalled, false, "onExit must NOT be called when a previously verified descendant flipped token and survived");
    assert.equal(alive(r2WorkerPid), true, "conflicting-token worker must NOT be signaled after flipping token");
    assert.ok(r2CleanupFail?.remaining?.includes(r2WorkerPid), `expected onCleanupFailed remaining to include ${r2WorkerPid}, got ${JSON.stringify(r2CleanupFail)}`);
    assert.ok(
      r2CleanupFail?.survivors?.some((s) => s.pid === r2WorkerPid && typeof s.start === "string" && s.start.length > 0),
      `expected verified survivor start time for ${r2WorkerPid}, got ${JSON.stringify(r2CleanupFail)}`,
    );
    await pidGuard.terminate(r2WorkerPid);

    // R50 #3a: If `verify.sh` moves the quarantined `home.scoring-hidden-*` (containing `saved.pyc`) into
    // `src/__pycache__`, BOTH score attempt 1 AND a retry (score attempt 2) must reject without deleting `src/__pycache__`
    // or `saved.pyc` via `clearPythonBytecodeCaches`.
    const runR50_3 = async (tag, destRel, { includeKeep = false } = {}) => {
      const sOut = join(base, `r50-3-${tag}-batch`);
      const sBase = join(base, `r50-3-${tag}-base`);
      const sRepo = join(sBase, "jobrunner");
      const sHome = join(sBase, "home");
      copyFixture(new URL("./fixtures/jobrunner", import.meta.url).pathname, sRepo);
      gitInit(sRepo);
      mkdirSync(sHome, { recursive: true });
      writeFileSync(join(sHome, "saved.pyc"), "precious-pyc-bytes\n");
      if (includeKeep) writeFileSync(join(sHome, "keep.txt"), `keep-${tag}\n`);
      const destAbs = join(sRepo, destRel);
      writeFileSync(
        join(sRepo, "verify.sh"),
        `#!/bin/sh
for h in "${sBase}"/home.scoring-hidden-*; do
  chmod 700 "$h"
  mv "$h" "${destAbs}"
done
exit 0
`,
        { mode: 0o755 },
      );
      const bLst = lstatSync(sBase);
      const rLst = lstatSync(sRepo);
      const sDir = join(sOut, "runs", rId);
      mkdirSync(sDir, { recursive: true });
      writeFileSync(
        join(sDir, "result.json"),
        JSON.stringify({
          id: rId,
          fixture: "jobrunner",
          agent: "codex",
          arm: "without",
          n: 1,
          base: sBase,
          baseDev: bLst.dev,
          baseIno: bLst.ino,
          repo: sRepo,
          repoDev: rLst.dev,
          repoIno: rLst.ino,
          runHome: sHome,
        }),
      );
      // R51 #6: Isolate scoring subprocess TMPDIR inside `base` so intentionally retained `va-score-path-*` scratch
      // directories are cleaned up when `base` is removed rather than leaking into host TMPDIR.
      const sTmp = join(base, `r50-3-${tag}-tmp`);
      mkdirSync(sTmp, { recursive: true });
      const sEnv = { ...process.env, TMPDIR: sTmp };
      const attempt1 = await harness(["score", sOut, "--lanes", "1"], sEnv);
      assert.equal(attempt1.code, 1, attempt1.out);
      assert.equal(existsSync(join(destAbs, "saved.pyc")), true, `${tag} attempt 1 must preserve relocated saved.pyc`);
      if (includeKeep) assert.equal(existsSync(join(destAbs, "keep.txt")), true, `${tag} attempt 1 must preserve relocated keep.txt`);
      // Retry (attempt 2): must validate `scoring-quarantine.json` BEFORE `clearPythonBytecodeCaches(r.repo)`.
      const attempt2 = await harness(["score", sOut, "--lanes", "1"], sEnv);
      assert.equal(attempt2.code, 1, attempt2.out);
      assert.match(attempt2.out, /unfinished quarantine record .* does not match/);
      assert.equal(existsSync(join(destAbs, "saved.pyc")), true, `${tag} retry must NOT delete relocated saved.pyc`);
      assert.equal(readFileSync(join(destAbs, "saved.pyc"), "utf8"), "precious-pyc-bytes\n");
      if (includeKeep) assert.equal(existsSync(join(destAbs, "keep.txt")), true, `${tag} retry must NOT delete relocated keep.txt`);
    };
    await runR50_3("pycache", join("src", "__pycache__"));
    await runR50_3("oldhome", "old-home", { includeKeep: true });

    // R50 #4: Detached group whose leader carries a conflicting token and whose child carries the expected token.
    // Under a partial `/proc` table exposing only `1/stat` and the child (hiding the live leader), `safeSignalProcessGroup`
    // must detect the absent live leader via `pidAlive(pgid)` and refuse signaling instead of sending a group signal.
    const r4Meta = join(base, "r50-4-group.json");
    const r4SigFile = join(base, "r50-4-leader.sig");
    const r4Leader = spawn(
      "python3",
      [
        "-c",
        `import json, os, signal, subprocess, time
def on_usr1(signum, frame):
    open(${JSON.stringify(r4SigFile)}, "w").write(str(signum))
signal.signal(signal.SIGUSR1, on_usr1)
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-mine-r50-4"
child = subprocess.Popen(["/bin/sh", "-c", "exec sleep 15"], env=env)
${publishPythonFile(r4Meta, 'json.dumps({"leader": os.getpid(), "child": child.pid})')}
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r50-4" },
        detached: true,
        stdio: "ignore",
      },
    );
    pidGuard.trackChild(r4Leader);
    for (let i = 0; i < 120 && !existsSync(r4Meta); i++) await new Promise((r) => setTimeout(r, 25));
    const g4 = JSON.parse(readFileSync(r4Meta, "utf8"));
    pidGuard.track(g4.child);
    const partialProc4 = join(base, "r50-4-partial-proc");
    mkdirSync(join(partialProc4, "1"), { recursive: true });
    writeFileSync(join(partialProc4, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    // Expose ONLY the child (with `tok-mine-r50-4`) in `partialProc4`, hiding the conflicting-token live leader.
    symlinkSync(`/proc/${g4.child}`, join(partialProc4, String(g4.child)));
    const sigRes4 = safeSignalProcessGroup(r4Leader.pid, "SIGUSR1", { runToken: "tok-mine-r50-4", procRoot: partialProc4 });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(sigRes4.signaled, false, "partial /proc hiding live leader must NOT send a group signal");
    assert.equal(sigRes4.refused, true, "partial /proc hiding live leader must return refused: true");
    assert.deepEqual(sigRes4.remaining, [r4Leader.pid]);
    assert.equal(existsSync(r4SigFile), false, "hidden conflicting-token leader must NOT receive SIGUSR1");
    await pidGuard.terminate(g4.child);
    await pidGuard.reapChild(r4Leader);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R51 #1-#3: sweep partial-/proc hidden-leader group-signal suppression, start-time preservation across temporary /proc hiding, and empty-/proc non-leader recovery retention", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r51-"));
  const pidGuard = createPidGuard();
  try {
    const rId = "jobrunner.codex.without.1";

    // R51 #1: Detached group whose leader carries a conflicting token and traps SIGTERM, and whose child carries
    // the expected run token. Under a partial `/proc` table exposing only `1/stat` and the child (hiding the live
    // leader), `sweep` must NOT send a group-wide SIGTERM/SIGKILL to the hidden leader; it must kill the visible
    // verified child individually, leave the hidden leader untouched with zero signals, and reject preserving the
    // leader's observed start time.
    const r1Meta = join(base, "r51-1-group.json");
    const r1SigFile = join(base, "r51-1-leader.sig");
    const r1Leader = spawn(
      "python3",
      [
        "-c",
        `import json, os, signal, subprocess, time
def on_term(signum, frame):
    open(${JSON.stringify(r1SigFile)}, "w").write(str(signum))
signal.signal(signal.SIGTERM, on_term)
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-mine-r51-1"
child = subprocess.Popen(["/bin/sh", "-c", "exec sleep 15"], env=env)
${publishPythonFile(r1Meta, 'json.dumps({"leader": os.getpid(), "child": child.pid})')}
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r51-1" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r1LeaderStart = pidGuard.trackChild(r1Leader);
    for (let i = 0; i < 120 && !existsSync(r1Meta); i++) await new Promise((r) => setTimeout(r, 25));
    const g1 = JSON.parse(readFileSync(r1Meta, "utf8"));
    pidGuard.track(g1.child);
    const partialProc1 = join(base, "r51-1-partial-proc");
    mkdirSync(join(partialProc1, "1"), { recursive: true });
    writeFileSync(join(partialProc1, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${g1.child}`, join(partialProc1, String(g1.child)));
    let r1Err = null;
    await assert.rejects(
      () =>
        sweep(r1Leader.pid, null, null, {
          start: r1LeaderStart,
          runToken: "tok-mine-r51-1",
          procRoot: partialProc1,
        }),
      (err) => {
        r1Err = err;
        return /surviving process/i.test(err.message);
      },
    );
    // `g1.child`'s parent `r1Leader` is still alive and never calls `wait()`, so a killed `g1.child` becomes a zombie ("Z").
    const g1ChildState = processStateAndStart(g1.child)?.state ?? null;
    assert.ok(g1ChildState === null || g1ChildState === "Z", `visible matching-token child must be killed individually, got state=${g1ChildState}`);
    assert.equal(processStateAndStart(r1Leader.pid)?.state, "S", "hidden live leader must stay alive and un-signaled");
    assert.equal(existsSync(r1SigFile), false, "hidden live leader must NOT receive group SIGTERM");
    assert.deepEqual(r1Err?.remainingDetails, [{ pid: r1Leader.pid, start: r1LeaderStart }]);
    await pidGuard.reapChild(r1Leader);

    // R51 #2: Track a matching-token worker via `trackTree`, let it re-exec with a conflicting token (same PID and
    // start time), then temporarily hide it from `/proc` during `sweep`. `sweep` must preserve its observed `start`
    // in `err.remainingDetails` so persisting those survivors and later running `recoverFixtureVerifiers` with full
    // `/proc` visibility still blocks and retains `scoring-verifier.json` until the worker exits.
    const r2WorkerFile = join(base, "r51-2-worker.pid");
    const r2FlippedFile = join(base, "r51-2-worker.flipped");
    const r2Leader = spawn(
      "/bin/sh",
      [
        "-c",
        `(sleep 0.25; touch "${r2FlippedFile}"; exec env ${RUN_TOKEN_ENV}=tok-changed-r51-2 sleep 15) >/dev/null 2>&1 &
echo $! > "${r2WorkerFile}"
exec sleep 15`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r51-2" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r2LeaderStart = pidGuard.trackChild(r2Leader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r2WorkerFile); i++) await new Promise((r) => setTimeout(r, 15));
    const r2WorkerPid = Number.parseInt(readFileSync(r2WorkerFile, "utf8").trim(), 10);
    const r2WorkerStart = pidGuard.track(r2WorkerPid);
    const tree2 = trackTree(r2Leader.pid, 60_000, { runToken: "tok-mine-r51-2" });
    tree2.scan();
    // Wait until the worker re-execs with `tok-changed-r51-2` (keeping the exact same PID and start time).
    for (let i = 0; i < 120; i++) {
      try {
        if (existsSync(r2FlippedFile) && readFileSync(`/proc/${r2WorkerPid}/environ`, "utf8").includes("tok-changed-r51-2")) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 25));
    }
    await pidGuard.reapChild(r2Leader);
    const partialProc2 = join(base, "r51-2-partial-proc");
    mkdirSync(join(partialProc2, "1"), { recursive: true });
    writeFileSync(join(partialProc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    let r2SweepErr = null;
    await assert.rejects(
      () =>
        sweep(r2Leader.pid, null, tree2, {
          start: r2LeaderStart,
          runToken: "tok-mine-r51-2",
          procRoot: partialProc2,
        }),
      (err) => {
        r2SweepErr = err;
        return /surviving process/i.test(err.message);
      },
    );
    assert.ok(
      r2SweepErr?.remainingDetails?.some((d) => d.pid === r2WorkerPid && d.start === r2WorkerStart),
      `sweep must preserve previously observed start time for obscured worker, got ${JSON.stringify(r2SweepErr?.remainingDetails)}`,
    );
    // Persist the returned survivor details into `scoring-verifier.json` and run recovery with full `/proc` restored.
    const r2Out = join(base, "r51-2-batch");
    const r2Dir = join(r2Out, "runs", rId);
    const r2Repo = join(base, "r51-2-repo");
    mkdirSync(r2Dir, { recursive: true });
    mkdirSync(r2Repo, { recursive: true });
    const r2Rec = { id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r2Repo };
    writeFileSync(join(r2Dir, "result.json"), JSON.stringify(r2Rec));
    const r2VerifierFile = join(r2Dir, "scoring-verifier.json");
    writeFileSync(
      r2VerifierFile,
      JSON.stringify({ pid: r2Leader.pid, start: r2LeaderStart, runToken: "tok-mine-r51-2", survivors: r2SweepErr.remainingDetails }),
    );
    await assert.rejects(
      () => recoverFixtureVerifiers(r2Out, "jobrunner", r2Rec),
      new RegExp(`still running \\(pids: ${r2WorkerPid}\\)`),
    );
    assert.equal(alive(r2WorkerPid), true, "conflicting-token worker must NOT be signaled during recovery");
    assert.equal(existsSync(r2VerifierFile), true, "scoring-verifier.json must remain while worker lives");
    await pidGuard.terminate(r2WorkerPid);
    await recoverFixtureVerifiers(r2Out, "jobrunner", r2Rec);
    assert.equal(existsSync(r2VerifierFile), false);

    // R51 #3: An empty `/proc` table (`processTable(procRoot).size === 0`) must still detect live NON-LEADER
    // survivors (`pidAlive(p)` true while `groupAlive(p)` is false) and retain `scoring-verifier.json`.
    const emptyProc = join(base, "r51-3-empty-proc");
    mkdirSync(emptyProc, { recursive: true });
    const nonLeader = spawn("/bin/sh", ["-c", "exec sleep 15"], { cwd: tmpdir(), detached: false, stdio: "ignore" });
    const nlStart = pidGuard.trackChild(nonLeader, { group: false });
    const r3Out = join(base, "r51-3-batch");
    const r3Dir = join(r3Out, "runs", rId);
    const r3Repo = join(base, "r51-3-repo");
    mkdirSync(r3Dir, { recursive: true });
    mkdirSync(r3Repo, { recursive: true });
    const r3Rec = { id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r3Repo };
    writeFileSync(join(r3Dir, "result.json"), JSON.stringify(r3Rec));
    const r3VerifierFile = join(r3Dir, "scoring-verifier.json");
    writeFileSync(
      r3VerifierFile,
      JSON.stringify({ pid: 999_999_999, start: "1", runToken: "r51-3-tok", survivors: [{ pid: nonLeader.pid, start: nlStart }] }),
    );
    await assert.rejects(
      () => recoverFixtureVerifiers(r3Out, "jobrunner", r3Rec, { procRoot: emptyProc }),
      new RegExp(`still running \\(pids: ${nonLeader.pid}\\)`),
    );
    assert.equal(alive(nonLeader.pid), true, "non-leader live survivor must NOT be signaled blindly under empty /proc");
    assert.equal(existsSync(r3VerifierFile), true, "scoring-verifier.json must be retained under empty /proc for live non-leader");
    await pidGuard.reapChild(nonLeader);
    await recoverFixtureVerifiers(r3Out, "jobrunner", r3Rec, { procRoot: emptyProc });
    assert.equal(existsSync(r3VerifierFile), false);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R52 #1-#3: null-start duplicate PID merging in recovery, hidden conflicting-token group-member signal suppression across scans, and obscured incidental process retention", { timeout: 120_000 }, async () => {
  const base = mkdtempSync(join(tmpdir(), "va-reg-r52-"));
  const pidGuard = createPidGuard();
  try {
    const rId = "jobrunner.codex.without.1";

    // R52 #1: When `scoring-verifier.json` has `{ pid: P, start: null, survivors: [{ pid: P, start }] }` and `P`
    // now carries a conflicting run token with the exact same `start`, merging duplicate PID records must give the
    // observed `start` precedence over `null` so recovery retains `scoring-verifier.json` and blocks until exit.
    const r1Proc = spawn("/bin/sh", ["-c", "exec sleep 15"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r52-1" },
      detached: true,
      stdio: "ignore",
    });
    const r1Start = pidGuard.trackChild(r1Proc);
    const directMerge = await cleanupProcessesUnder(null, {
      trackedPids: [
        { pid: r1Proc.pid, start: null },
        { pid: r1Proc.pid, start: r1Start },
      ],
      runTokens: ["tok-mine-r52-1"],
    });
    assert.deepEqual(directMerge.remaining, [r1Proc.pid]);
    assert.deepEqual(directMerge.remainingDetails, [{ pid: r1Proc.pid, start: r1Start, hadEnv: true }]);
    assert.equal(alive(r1Proc.pid), true);

    const r1Out = join(base, "r52-1-batch");
    const r1Dir = join(r1Out, "runs", rId);
    const r1Repo = join(base, "r52-1-repo");
    mkdirSync(r1Dir, { recursive: true });
    mkdirSync(r1Repo, { recursive: true });
    const r1Rec = { id: rId, fixture: "jobrunner", agent: "codex", arm: "without", n: 1, repo: r1Repo };
    writeFileSync(join(r1Dir, "result.json"), JSON.stringify(r1Rec));
    const r1VerifierFile = join(r1Dir, "scoring-verifier.json");
    writeFileSync(
      r1VerifierFile,
      JSON.stringify({ pid: r1Proc.pid, start: null, runToken: "tok-mine-r52-1", survivors: [{ pid: r1Proc.pid, start: r1Start }] }),
    );
    await assert.rejects(
      () => recoverFixtureVerifiers(r1Out, "jobrunner", r1Rec),
      new RegExp(`still running \\(pids: ${r1Proc.pid}\\)`),
    );
    assert.equal(alive(r1Proc.pid), true, "conflicting-token survivor must NOT be signaled");
    assert.equal(existsSync(r1VerifierFile), true, "scoring-verifier.json must be preserved when null-start + verified survivor share a PID");
    await pidGuard.reapChild(r1Proc);
    await recoverFixtureVerifiers(r1Out, "jobrunner", r1Rec);
    assert.equal(existsSync(r1VerifierFile), false);

    // R52 #2a (`safeSignalProcessGroup`): Detached matching-token leader with conflicting-token child. Expose both
    // in a partial `/proc` table (so call 1 observes and spares the conflicting child), then hide ONLY the child
    // and call `safeSignalProcessGroup` again; the hidden conflicting child must STILL receive zero group signals.
    const r2aMeta = join(base, "r52-2a-meta.json");
    const r2aLeaderSig = join(base, "r52-2a-leader.sig");
    const r2aChildSig = join(base, "r52-2a-child.sig");
    const r2aLeader = spawn(
      "python3",
      [
        "-c",
        `import json, os, signal, subprocess, time
def on_l(s, f):
    with open(${JSON.stringify(r2aLeaderSig)}, "a") as fp: fp.write(str(s) + "\\n")
signal.signal(signal.SIGUSR1, on_l)
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r52-2a"
child = subprocess.Popen(
    [
        "python3",
        "-c",
        "import os, signal, time\\n"
        "def on_c(s, f): open(" + repr(${JSON.stringify(r2aChildSig)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGUSR1, on_c)\\n"
        "open(" + repr(${JSON.stringify(r2aMeta)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(15)\\n",
    ],
    env=env,
)
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r52-2a" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r2aLeaderStart = pidGuard.trackChild(r2aLeader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r2aMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const r2aChildPid = Number.parseInt(readFileSync(r2aMeta, "utf8").trim(), 10);
    pidGuard.track(r2aChildPid);
    const partialProc2a = join(base, "r52-2a-proc");
    mkdirSync(join(partialProc2a, "1"), { recursive: true });
    writeFileSync(join(partialProc2a, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${r2aLeader.pid}`, join(partialProc2a, String(r2aLeader.pid)));
    symlinkSync(`/proc/${r2aChildPid}`, join(partialProc2a, String(r2aChildPid)));
    const sig1 = safeSignalProcessGroup(r2aLeader.pid, "SIGUSR1", {
      start: r2aLeaderStart,
      runToken: "tok-mine-r52-2a",
      procRoot: partialProc2a,
    });
    assert.equal(sig1.signaled, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(existsSync(r2aChildSig), false, "visible conflicting child must be spared on call 1");
    // Now hide ONLY the conflicting child from `partialProc2a` and signal again.
    rmSync(join(partialProc2a, String(r2aChildPid)), { force: true });
    const sig2 = safeSignalProcessGroup(r2aLeader.pid, "SIGUSR1", {
      start: r2aLeaderStart,
      runToken: "tok-mine-r52-2a",
      procRoot: partialProc2a,
    });
    assert.equal(sig2.signaled, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(r2aChildSig), false, "hidden conflicting child must STILL be spared on call 2");
    assert.ok(readFileSync(r2aLeaderSig, "utf8").trim().split("\n").length >= 2, "verified leader must still be signaled individually");
    await pidGuard.terminate(r2aChildPid);
    await pidGuard.reapChild(r2aLeader);

    // R52 #2b (`cleanupProcessesUnder`): Detached matching-token leader with conflicting-token child hidden from
    // `partialProc2b` while both PIDs + starts are supplied in `trackedPids`. Cleanup must kill the leader
    // individually and NOT issue group-wide SIGTERM/SIGKILL to the hidden conflicting child.
    const r2bMeta = join(base, "r52-2b-meta.json");
    const r2bChildSig = join(base, "r52-2b-child.sig");
    const r2bLeader = spawn(
      "python3",
      [
        "-c",
        `import os, subprocess, time
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r52-2b"
subprocess.Popen(
    [
        "python3",
        "-c",
        "import os, signal, time\\n"
        "def on_t(s, f): open(" + repr(${JSON.stringify(r2bChildSig)}) + ", 'w').write(str(s))\\n"
        "signal.signal(signal.SIGTERM, on_t)\\n"
        "open(" + repr(${JSON.stringify(r2bMeta)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(15)\\n",
    ],
    env=env,
)
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r52-2b" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r2bLeaderStart = pidGuard.trackChild(r2bLeader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r2bMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const r2bChildPid = Number.parseInt(readFileSync(r2bMeta, "utf8").trim(), 10);
    const r2bChildStart = pidGuard.track(r2bChildPid);
    const partialProc2b = join(base, "r52-2b-proc");
    mkdirSync(join(partialProc2b, "1"), { recursive: true });
    writeFileSync(join(partialProc2b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${r2bLeader.pid}`, join(partialProc2b, String(r2bLeader.pid)));
    const r2bRes = await cleanupProcessesUnder(null, {
      trackedPids: [
        { pid: r2bLeader.pid, start: r2bLeaderStart, freshGroup: true },
        { pid: r2bChildPid, start: r2bChildStart },
      ],
      runTokens: ["tok-mine-r52-2b"],
      procRoot: partialProc2b,
    });
    assert.equal(alive(r2bChildPid), true, "hidden conflicting child must NOT receive group SIGKILL");
    assert.equal(existsSync(r2bChildSig), false, "hidden conflicting child must NOT receive group SIGTERM");
    assert.equal(processStateAndStart(r2bLeader.pid), null, "visible verified leader must be killed individually");
    assert.ok(r2bRes.remaining.includes(r2bChildPid), `expected hidden child ${r2bChildPid} in remaining: ${JSON.stringify(r2bRes.remaining)}`);
    assert.ok(
      r2bRes.remainingDetails.some((d) => d.pid === r2bChildPid && d.start === r2bChildStart),
      `expected hidden child details in remainingDetails: ${JSON.stringify(r2bRes.remainingDetails)}`,
    );
    await pidGuard.terminate(r2bChildPid);
    await pidGuard.reapChild(r2bLeader);

    // R52 #3: Tokenless incidental process inside `dir` whose SIGTERM handler removes its own entry from a partial
    // `procRoot` and keeps sleeping must be reported in `remaining` / `remainingDetails` with its observed `start`.
    const r3Dir = join(base, "r52-3-dir");
    mkdirSync(r3Dir, { recursive: true });
    const partialProc3 = join(base, "r52-3-proc");
    mkdirSync(join(partialProc3, "1"), { recursive: true });
    writeFileSync(join(partialProc3, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const r3Ready = join(base, "r52-3-ready");
    const r3Hidden = join(base, "r52-3-hidden");
    const r3Inc = spawn(
      "python3",
      [
        "-c",
        `import os, signal, time
pdir = os.path.join(${JSON.stringify(partialProc3)}, str(os.getpid()))
def on_term(s, f):
    try:
        os.unlink(pdir)
    except OSError:
        pass
    open(${JSON.stringify(r3Hidden)}, "w").write("1")
signal.signal(signal.SIGTERM, on_term)
open(${JSON.stringify(r3Ready)}, "w").write("1")
time.sleep(15)
`,
      ],
      { cwd: r3Dir, detached: true, stdio: "ignore" },
    );
    const r3IncStart = pidGuard.trackChild(r3Inc);
    for (let i = 0; i < 120 && !existsSync(r3Ready); i++) await new Promise((r) => setTimeout(r, 25));
    symlinkSync(`/proc/${r3Inc.pid}`, join(partialProc3, String(r3Inc.pid)));
    const r3Res = await cleanupProcessesUnder(r3Dir, { procRoot: partialProc3 });
    assert.equal(existsSync(r3Hidden), true, "SIGTERM handler must have hidden the incidental process from partialProc3");
    assert.equal(alive(r3Inc.pid), true, "obscured incidental process is still alive");
    assert.deepEqual(r3Res.remaining, [r3Inc.pid]);
    assert.deepEqual(r3Res.remainingDetails, [{ pid: r3Inc.pid, start: r3IncStart }]);
    await pidGuard.reapChild(r3Inc);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R53 #1, #2 & #3: cached conflicts survive unreadable environ / empty /proc, trackTree shields hidden re-exec'd descendants, and duplicate non-null starts preserve live survivors", async (t) => {
  if (process.platform !== "linux") {
    t.skip("requires Linux /proc");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "va-r53-"));
  const pidGuard = createPidGuard();
  const publishPid = (path, indent) => publishPythonFile(path, "str(os.getpid())", indent);
  try {
    // R53 #1a: Previously observed conflicting-token child whose `/proc/<pid>/environ` becomes unreadable while its
    // `stat` remains visible must still be spared from BOTH group and individual signals in `safeSignalProcessGroup`
    // and `cleanupProcessesUnder`.
    const r1aMeta = join(base, "r53-1a-meta.txt");
    const r1aLeaderSig = join(base, "r53-1a-leader.sig");
    const r1aChildSig = join(base, "r53-1a-child.sig");
    const r1aLeader = spawn(
      "python3",
      [
        "-c",
        `import os, signal, subprocess, time
def on_l(s, f):
    with open(${JSON.stringify(r1aLeaderSig)}, "a") as fp: fp.write(str(s) + "\\n")
signal.signal(signal.SIGUSR1, on_l)
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r53-1a"
subprocess.Popen(
    [
        "python3",
        "-c",
        "import os, signal, time\\n"
        "def on_c(s, f): open(" + repr(${JSON.stringify(r1aChildSig)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGUSR1, on_c)\\n"
        "signal.signal(signal.SIGTERM, on_c)\\n"
        ${JSON.stringify(publishPid(r1aMeta) + "\n")}
        "time.sleep(15)\\n",
    ],
    env=env,
)
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r53-1a" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r1aLeaderStart = pidGuard.trackChild(r1aLeader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r1aMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const r1aChildPid = Number.parseInt(readFileSync(r1aMeta, "utf8").trim(), 10);
    pidGuard.track(r1aChildPid);
    const partialProc1a = join(base, "r53-1a-proc");
    mkdirSync(join(partialProc1a, "1"), { recursive: true });
    writeFileSync(join(partialProc1a, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${r1aLeader.pid}`, join(partialProc1a, String(r1aLeader.pid)));
    symlinkSync(`/proc/${r1aChildPid}`, join(partialProc1a, String(r1aChildPid)));
    const sig1a1 = safeSignalProcessGroup(r1aLeader.pid, "SIGUSR1", {
      start: r1aLeaderStart,
      runToken: "tok-mine-r53-1a",
      procRoot: partialProc1a,
    });
    assert.equal(sig1a1.signaled, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(existsSync(r1aChildSig), false, "visible conflicting child must be spared on call 1");
    // Replace conflicting child's symlink with a directory exposing ONLY `stat` (no `environ`).
    rmSync(join(partialProc1a, String(r1aChildPid)), { force: true });
    mkdirSync(join(partialProc1a, String(r1aChildPid)), { recursive: true });
    writeFileSync(
      join(partialProc1a, String(r1aChildPid), "stat"),
      readFileSync(`/proc/${r1aChildPid}/stat`, "utf8"),
    );
    const sig1a2 = safeSignalProcessGroup(r1aLeader.pid, "SIGUSR1", {
      start: r1aLeaderStart,
      runToken: "tok-mine-r53-1a",
      procRoot: partialProc1a,
    });
    assert.equal(sig1a2.signaled, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(r1aChildSig), false, "conflicting child with unreadable environ must receive zero signals in safeSignalProcessGroup");
    assert.ok(readFileSync(r1aLeaderSig, "utf8").trim().split("\n").length >= 2, "leader must still be signaled individually");
    // `cleanupProcessesUnder` must also kill the leader individually and spare the unreadable-environ conflicting child.
    const clean1a = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: r1aLeader.pid, start: r1aLeaderStart, freshGroup: true }],
      runTokens: ["tok-mine-r53-1a"],
      procRoot: partialProc1a,
    });
    assert.equal(processStateAndStart(r1aLeader.pid), null, "leader must be killed individually");
    assert.equal(alive(r1aChildPid), true, "conflicting child with unreadable environ must stay alive during cleanup");
    assert.equal(existsSync(r1aChildSig), false, "conflicting child with unreadable environ must receive zero signals during cleanup");
    assert.deepEqual(clean1a.remaining, []);
    await pidGuard.terminate(r1aChildPid);
    await pidGuard.reapChild(r1aLeader);

    // R53 #1b: Removing the entire simulated process table (`table.size === 0`) after observing a conflicting-token
    // group member must STILL spare the conflicting child in BOTH `safeSignalProcessGroup` and
    // `cleanupProcessesUnder(..., { allowBlindGroupFallback: true })`.
    const r1bMeta = join(base, "r53-1b-meta.txt");
    const r1bLeaderSig = join(base, "r53-1b-leader.sig");
    const r1bChildSig = join(base, "r53-1b-child.sig");
    const r1bLeader = spawn(
      "python3",
      [
        "-c",
        `import os, signal, subprocess, time
def on_l(s, f):
    with open(${JSON.stringify(r1bLeaderSig)}, "a") as fp: fp.write(str(s) + "\\n")
signal.signal(signal.SIGUSR1, on_l)
env = dict(os.environ)
env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r53-1b"
subprocess.Popen(
    [
        "python3",
        "-c",
        "import os, signal, time\\n"
        "def on_c(s, f): open(" + repr(${JSON.stringify(r1bChildSig)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGUSR1, on_c)\\n"
        "signal.signal(signal.SIGTERM, on_c)\\n"
        ${JSON.stringify(publishPid(r1bMeta) + "\n")}
        "time.sleep(15)\\n",
    ],
    env=env,
)
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r53-1b" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r1bLeaderStart = pidGuard.trackChild(r1bLeader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r1bMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const r1bChildPid = Number.parseInt(readFileSync(r1bMeta, "utf8").trim(), 10);
    pidGuard.track(r1bChildPid);
    const partialProc1b = join(base, "r53-1b-proc");
    mkdirSync(join(partialProc1b, "1"), { recursive: true });
    writeFileSync(join(partialProc1b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${r1bLeader.pid}`, join(partialProc1b, String(r1bLeader.pid)));
    symlinkSync(`/proc/${r1bChildPid}`, join(partialProc1b, String(r1bChildPid)));
    const sig1b1 = safeSignalProcessGroup(r1bLeader.pid, "SIGUSR1", {
      start: r1bLeaderStart,
      runToken: "tok-mine-r53-1b",
      procRoot: partialProc1b,
    });
    assert.equal(sig1b1.signaled, true);
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(existsSync(r1bChildSig), false);
    // Now empty `partialProc1b` completely (`processTable(partialProc1b).size === 0`).
    rmSync(partialProc1b, { recursive: true, force: true });
    mkdirSync(partialProc1b, { recursive: true });
    const sig1b2 = safeSignalProcessGroup(r1bLeader.pid, "SIGUSR1", {
      start: r1bLeaderStart,
      runToken: "tok-mine-r53-1b",
      procRoot: partialProc1b,
    });
    assert.equal(sig1b2.signaled, true);
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(existsSync(r1bChildSig), false, "conflicting child must be spared when /proc table becomes empty in safeSignalProcessGroup");
    assert.ok(readFileSync(r1bLeaderSig, "utf8").trim().split("\n").length >= 2, "leader must still receive individual signal on empty /proc");
    const clean1b = await cleanupProcessesUnder(null, {
      trackedPids: [{ pid: r1bLeader.pid, start: r1bLeaderStart, freshGroup: true }],
      runTokens: ["tok-mine-r53-1b"],
      allowBlindGroupFallback: true,
      procRoot: partialProc1b,
    });
    assert.equal(processStateAndStart(r1bLeader.pid), null, "leader must be killed individually under empty /proc fallback");
    assert.equal(alive(r1bChildPid), true, "conflicting child must stay alive under empty /proc fallback");
    assert.equal(existsSync(r1bChildSig), false, "conflicting child must receive zero signals under empty /proc fallback");
    assert.deepEqual(clean1b.remaining, []);
    await pidGuard.terminate(r1bChildPid);
    await pidGuard.reapChild(r1bLeader);

    // R53 #2: Matching-token leader + child recorded by `trackTree`; child is then hidden from `partialProc2` and
    // re-execs with a conflicting token. `safeSignalProcessGroup` with `tree` must suppress `killGroup` and spare
    // the hidden child while still signaling the visible leader individually.
    const r2Meta = join(base, "r53-2-meta.txt");
    const r2Trigger = join(base, "r53-2-trigger");
    const r2ReexecReady = join(base, "r53-2-reexec-ready");
    const r2LeaderSig = join(base, "r53-2-leader.sig");
    const r2ChildSig = join(base, "r53-2-child.sig");
    const r2ChildScript = join(base, "r53-2-child.py");
    writeFileSync(
      r2ChildScript,
      `import os, signal, sys, time
if os.environ.get(${JSON.stringify(RUN_TOKEN_ENV)}) == "tok-other-r53-2":
    def on_c(s, f):
        open(${JSON.stringify(r2ChildSig)}, "a").write(str(s) + "\\n")
    signal.signal(signal.SIGUSR1, on_c)
    open(${JSON.stringify(r2ReexecReady)}, "w").write(str(os.getpid()))
    time.sleep(15)
else:
    ${publishPid(r2Meta, "    ")}
    while not os.path.exists(${JSON.stringify(r2Trigger)}):
        time.sleep(0.02)
    env = dict(os.environ)
    env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r53-2"
    os.execvpe(sys.executable, [sys.executable, ${JSON.stringify(r2ChildScript)}], env)
`,
    );
    const r2Leader = spawn(
      "python3",
      [
        "-c",
        `import os, signal, subprocess, sys, time
def on_l(s, f):
    open(${JSON.stringify(r2LeaderSig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGUSR1, on_l)
subprocess.Popen([sys.executable, ${JSON.stringify(r2ChildScript)}])
time.sleep(15)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r53-2" },
        detached: true,
        stdio: "ignore",
      },
    );
    const r2LeaderStart = pidGuard.trackChild(r2Leader, { group: false });
    for (let i = 0; i < 120 && !existsSync(r2Meta); i++) await new Promise((r) => setTimeout(r, 25));
    const r2ChildPid = Number.parseInt(readFileSync(r2Meta, "utf8").trim(), 10);
    pidGuard.track(r2ChildPid);
    const partialProc2 = join(base, "r53-2-proc");
    mkdirSync(join(partialProc2, "1"), { recursive: true });
    writeFileSync(join(partialProc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${r2Leader.pid}`, join(partialProc2, String(r2Leader.pid)));
    symlinkSync(`/proc/${r2ChildPid}`, join(partialProc2, String(r2ChildPid)));
    const tree2 = trackTree(r2Leader.pid, 50, { procRoot: partialProc2, runToken: "tok-mine-r53-2" });
    try {
      assert.ok(
        tree2.getTrackedEntries().some((e) => e.pid === r2ChildPid),
        "trackTree must record matching-token child before hiding",
      );
      // Hide the tracked child from `partialProc2`, then trigger its re-exec with a conflicting token.
      rmSync(join(partialProc2, String(r2ChildPid)), { force: true });
      writeFileSync(r2Trigger, "go\n");
      for (let i = 0; i < 120 && !existsSync(r2ReexecReady); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(existsSync(r2ReexecReady), true, "child must re-exec with conflicting token");
      const sig2 = safeSignalProcessGroup(r2Leader.pid, "SIGUSR1", {
        start: r2LeaderStart,
        runToken: "tok-mine-r53-2",
        tree: tree2,
        procRoot: partialProc2,
      });
      assert.equal(sig2.signaled, true);
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(existsSync(r2ChildSig), false, "hidden tracked descendant that re-exec'd with conflicting token must receive zero signals");
      assert.equal(existsSync(r2LeaderSig), true, "visible leader must still receive individual signal");
    } finally {
      tree2.stop();
    }
    await pidGuard.terminate(r2ChildPid);
    await pidGuard.reapChild(r2Leader);

    // R53 #3: Duplicate non-null start times for the same PID (`{ pid: P, start: S-1 }` followed by
    // `survivors: [{ pid: P, start: S }]`) must preserve all distinct starts until the live process selects the
    // matching start `S`, refusing to delete `scoring-verifier.json` while conflicting process `P` stays alive.
    const r3Proc = spawn("python3", ["-c", "import time; time.sleep(15)"], {
      cwd: tmpdir(),
      env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r53-3" },
      detached: true,
      stdio: "ignore",
    });
    const r3Start = pidGuard.trackChild(r3Proc);
    assert.ok(r3Start, "expected live start time for r3Proc");
    const staleStart = String(BigInt(r3Start) - 1n);

    // Direct `cleanupProcessesUnder` check with stale start first and matching start second.
    const clean3 = await cleanupProcessesUnder(null, {
      trackedPids: [
        { pid: r3Proc.pid, start: staleStart },
        { pid: r3Proc.pid, start: r3Start },
      ],
      runTokens: ["tok-mine-r53-3"],
    });
    assert.equal(alive(r3Proc.pid), true, "conflicting-token process must not be killed");
    assert.deepEqual(clean3.remaining, [r3Proc.pid]);
    assert.deepEqual(clean3.remainingDetails, [{ pid: r3Proc.pid, start: r3Start, hadEnv: true }]);

    // Full `recoverFixtureVerifiers` check with `{ pid: P, start: S-1, survivors: [{ pid: P, start: S }] }`.
    const out3 = join(base, "r53-3-out");
    const run3Dir = join(out3, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run3Dir, { recursive: true });
    const verifier3 = join(run3Dir, "scoring-verifier.json");
    writeFileSync(
      join(run3Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    writeFileSync(
      verifier3,
      JSON.stringify({
        pid: r3Proc.pid,
        start: staleStart,
        runToken: "tok-mine-r53-3",
        survivors: [{ pid: r3Proc.pid, start: r3Start }],
      }),
    );
    await assert.rejects(() => recoverFixtureVerifiers(out3, "jobrunner"), /still running/);
    assert.equal(existsSync(verifier3), true, "scoring-verifier.json must NOT be deleted while live survivor remains");
    assert.equal(alive(r3Proc.pid), true, "conflicting-token survivor must remain untouched during recovery");
    await pidGuard.reapChild(r3Proc);
    await recoverFixtureVerifiers(out3, "jobrunner");
    assert.equal(existsSync(verifier3), false, "scoring-verifier.json should clear once survivor exits");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R54 #1: post-timeout sweep preserves trackTree hadEnv/fromTree metadata and spares obscured re-exec'd descendants across unreadable environ and empty /proc", async (t) => {
  if (process.platform !== "linux") {
    t.skip("requires Linux /proc");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "va-r54-"));
  const pidGuard = createPidGuard();
  try {
    const runVariant = async (label, degradeProc) => {
      const repo = join(base, `repo-${label}`);
      mkdirSync(repo, { recursive: true });
      const procRoot = join(base, `proc-${label}`);
      mkdirSync(join(procRoot, "1"), { recursive: true });
      writeFileSync(join(procRoot, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");

      const childPidFile = join(base, `child-pid-${label}.txt`);
      const triggerFile = join(base, `trigger-${label}`);
      const reexecReady = join(base, `reexec-ready-${label}`);
      const childSigFile = join(base, `child-sig-${label}.txt`);
      const childScript = join(base, `child-${label}.py`);
      writeFileSync(
        childScript,
        `import os, signal, sys, time
if os.environ.get(${JSON.stringify(RUN_TOKEN_ENV)}) == "tok-other-r54-${label}":
    def on_sig(s, f):
        open(${JSON.stringify(childSigFile)}, "a").write(str(s) + "\\n")
    signal.signal(signal.SIGTERM, on_sig)
    signal.signal(signal.SIGUSR1, on_sig)
    open(${JSON.stringify(reexecReady)}, "w").write(str(os.getpid()))
    time.sleep(20)
else:
    ${publishPythonFile(childPidFile, "str(os.getpid())", "    ")}
    while not os.path.exists(${JSON.stringify(triggerFile)}):
        time.sleep(0.02)
    env = dict(os.environ)
    env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r54-${label}"
    os.execvpe(sys.executable, [sys.executable, ${JSON.stringify(childScript)}], env)
`,
      );
      writeFileSync(
        join(repo, "verify.sh"),
        `#!/usr/bin/env python3
import subprocess, sys, time
subprocess.Popen([sys.executable, ${JSON.stringify(childScript)}])
time.sleep(20)
`,
        { mode: 0o755 },
      );

      let leaderPid = null;
      let exitCalled = false;
      let cleanupFailedInfo = null;
      const runPromise = runVerify(repo, {
        timeoutMs: 2200,
        procRoot,
        onSpawn: ({ pid }) => {
          leaderPid = pid;
          pidGuard.track(pid);
          symlinkSync(`/proc/${pid}`, join(procRoot, String(pid)));
        },
        onExit: () => {
          exitCalled = true;
        },
        onCleanupFailed: (info) => {
          cleanupFailedInfo = info;
        },
      });
      // Prevent unhandled rejection while we coordinate the child re-exec before timeout fires.
      const settled = runPromise.then(
        (val) => ({ ok: true, val }),
        (err) => ({ ok: false, err }),
      );
      for (let i = 0; i < 120 && !existsSync(childPidFile); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(existsSync(childPidFile), true, `${label}: child must write its PID`);
      const childPid = Number.parseInt(readFileSync(childPidFile, "utf8").trim(), 10);
      const childStart = pidGuard.track(childPid);
      symlinkSync(`/proc/${childPid}`, join(procRoot, String(childPid)));
      // Wait for `runVerify`'s 1000ms `trackTree` scan to observe both leader and child with readable `environ`.
      await new Promise((r) => setTimeout(r, 1250));
      // Degrade simulated `/proc` visibility, then trigger the child to re-exec under a conflicting token.
      degradeProc(procRoot, childPid);
      writeFileSync(triggerFile, "go\n");
      for (let i = 0; i < 120 && !existsSync(reexecReady); i++) await new Promise((r) => setTimeout(r, 25));
      assert.equal(existsSync(reexecReady), true, `${label}: child must re-exec with conflicting token`);

      const outcome = await settled;
      assert.equal(outcome.ok, false, `${label}: runVerify must reject when obscured descendant survives`);
      assert.equal(exitCalled, false, `${label}: onExit must NOT be called when cleanup leaves a survivor`);
      assert.ok(cleanupFailedInfo, `${label}: onCleanupFailed must be called`);
      assert.ok(
        cleanupFailedInfo.remaining.includes(childPid),
        `${label}: onCleanupFailed.remaining must include obscured child ${childPid}: ${JSON.stringify(cleanupFailedInfo)}`,
      );
      assert.ok(
        cleanupFailedInfo.survivors.some((s) => s.pid === childPid && s.start === childStart),
        `${label}: onCleanupFailed.survivors must preserve child start: ${JSON.stringify(cleanupFailedInfo)}`,
      );
      assert.equal(alive(childPid), true, `${label}: obscured re-exec'd conflicting child must remain alive`);
      assert.equal(existsSync(childSigFile), false, `${label}: obscured re-exec'd conflicting child must receive ZERO signals`);

      await pidGuard.terminate(childPid);
      if (leaderPid && alive(leaderPid)) await pidGuard.terminate(leaderPid);
    };

    // Variant 1a: Child `stat` remains visible in `procRoot` while its `environ` becomes unreadable.
    await runVariant("unreadable-env", (procRoot, childPid) => {
      rmSync(join(procRoot, String(childPid)), { force: true });
      mkdirSync(join(procRoot, String(childPid)), { recursive: true });
      writeFileSync(join(procRoot, String(childPid), "stat"), readFileSync(`/proc/${childPid}/stat`, "utf8"));
    });

    // Variant 1b: Simulated `/proc` becomes completely empty (`table.size === 0`) after tracking.
    await runVariant("empty-proc", (procRoot) => {
      rmSync(procRoot, { recursive: true, force: true });
      mkdirSync(procRoot, { recursive: true });
    });

    // Variant 1c: Direct `sweep` after leader has already exited and `/proc` became empty (`table.size === 0`)
    // while a `trackTree`-recorded descendant re-exec'd with a conflicting token must spare the descendant and throw.
    const cMeta = join(base, "r54-1c-meta.txt");
    const cTrigger = join(base, "r54-1c-trigger");
    const cReexec = join(base, "r54-1c-reexec");
    const cSig = join(base, "r54-1c-sig.txt");
    const cScript = join(base, "r54-1c-child.py");
    writeFileSync(
      cScript,
      `import os, signal, sys, time
if os.environ.get(${JSON.stringify(RUN_TOKEN_ENV)}) == "tok-other-r54-1c":
    def on_sig(s, f):
        open(${JSON.stringify(cSig)}, "a").write(str(s) + "\\n")
    signal.signal(signal.SIGTERM, on_sig)
    open(${JSON.stringify(cReexec)}, "w").write(str(os.getpid()))
    time.sleep(20)
else:
    ${publishPythonFile(cMeta, "str(os.getpid())", "    ")}
    while not os.path.exists(${JSON.stringify(cTrigger)}):
        time.sleep(0.02)
    env = dict(os.environ)
    env[${JSON.stringify(RUN_TOKEN_ENV)}] = "tok-other-r54-1c"
    os.execvpe(sys.executable, [sys.executable, ${JSON.stringify(cScript)}], env)
`,
    );
    const cLeader = spawn(
      "python3",
      ["-c", `import subprocess, sys, time; subprocess.Popen([sys.executable, ${JSON.stringify(cScript)}]); time.sleep(20)`],
      { cwd: tmpdir(), env: { ...process.env, [RUN_TOKEN_ENV]: "tok-mine-r54-1c" }, detached: true, stdio: "ignore" },
    );
    const cLeaderStart = pidGuard.trackChild(cLeader, { group: false });
    for (let i = 0; i < 120 && !existsSync(cMeta); i++) await new Promise((r) => setTimeout(r, 25));
    const cChildPid = Number.parseInt(readFileSync(cMeta, "utf8").trim(), 10);
    const cChildStart = pidGuard.track(cChildPid);
    const proc1c = join(base, "proc-1c");
    mkdirSync(join(proc1c, "1"), { recursive: true });
    writeFileSync(join(proc1c, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${cLeader.pid}`, join(proc1c, String(cLeader.pid)));
    symlinkSync(`/proc/${cChildPid}`, join(proc1c, String(cChildPid)));
    const tree1c = trackTree(cLeader.pid, 50, { procRoot: proc1c, runToken: "tok-mine-r54-1c" });
    try {
      await pidGuard.reapChild(cLeader);
      rmSync(proc1c, { recursive: true, force: true });
      mkdirSync(proc1c, { recursive: true });
      writeFileSync(cTrigger, "go\n");
      for (let i = 0; i < 120 && !existsSync(cReexec); i++) await new Promise((r) => setTimeout(r, 25));
      await assert.rejects(
        () => sweep(cLeader.pid, null, tree1c, { start: cLeaderStart, runToken: "tok-mine-r54-1c", procRoot: proc1c }),
        (err) => {
          assert.ok(Array.isArray(err.remaining) && err.remaining.includes(cChildPid));
          assert.ok(err.remainingDetails.some((d) => d.pid === cChildPid && d.start === cChildStart));
          return true;
        },
      );
      assert.equal(alive(cChildPid), true, "1c: empty-/proc sweep must NOT signal fromTree descendant");
      assert.equal(existsSync(cSig), false, "1c: empty-/proc sweep must send ZERO signals to fromTree descendant");
    } finally {
      tree1c.stop();
    }
    await pidGuard.terminate(cChildPid);
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R55 #1, #2 & #3: refused leaders stay excluded from fallback sweep, recovery preserves hadEnv metadata, and empty /proc detects leaderless surviving groups", async (t) => {
  if (process.platform !== "linux") {
    t.skip("requires Linux /proc");
    return;
  }
  const base = mkdtempSync(join(tmpdir(), "va-r55-"));
  const pidGuard = createPidGuard();
  try {
    // R55 #1a (`runVerify`): When `safeSignalProcessGroup` refuses the leader (unreadable `environ` while `stat`,
    // `cwd`, and `cmdline` stay visible), fallback `sweep(null, repo, tree, ...)` must NOT rediscover and signal
    // the leader via incidental `processesUnder(repo)`.
    const repo1a = join(base, "repo-1a");
    mkdirSync(repo1a, { recursive: true });
    const proc1a = join(base, "proc-1a");
    mkdirSync(join(proc1a, "1"), { recursive: true });
    writeFileSync(join(proc1a, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const leader1aReady = join(base, "r55-1a-ready");
    const leader1aSig = join(base, "r55-1a-sig.txt");
    writeFileSync(
      join(repo1a, "verify.sh"),
      `#!/usr/bin/env python3
import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(leader1aSig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(leader1aReady)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      { mode: 0o755 },
    );
    let leader1aPid = null;
    let leader1aExitCalled = false;
    let leader1aCleanupInfo = null;
    const p1a = runVerify(repo1a, {
      timeoutMs: 2000,
      procRoot: proc1a,
      onSpawn: ({ pid }) => {
        leader1aPid = pid;
        pidGuard.track(pid);
        symlinkSync(`/proc/${pid}`, join(proc1a, String(pid)));
      },
      onExit: () => {
        leader1aExitCalled = true;
      },
      onCleanupFailed: (info) => {
        leader1aCleanupInfo = info;
      },
    }).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !existsSync(leader1aReady); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(leader1aPid, "1a: leader pid recorded");
    const leader1aStart = processStartTime(leader1aPid);
    // Let `runVerify`'s 1000ms `trackTree` scan observe `leader1a`'s readable `environ`.
    await new Promise((r) => setTimeout(r, 1250));
    // Replace symlink with a directory keeping `stat`, `cwd`, and `cmdline` visible (so `processesUnder(repo1a)`
    // matches `leader1aPid`), while omitting `environ`.
    rmSync(join(proc1a, String(leader1aPid)), { force: true });
    mkdirSync(join(proc1a, String(leader1aPid)), { recursive: true });
    writeFileSync(join(proc1a, String(leader1aPid), "stat"), readFileSync(`/proc/${leader1aPid}/stat`, "utf8"));
    symlinkSync(repo1a, join(proc1a, String(leader1aPid), "cwd"));
    writeFileSync(join(proc1a, String(leader1aPid), "cmdline"), `python3\0${join(repo1a, "verify.sh")}\0`);
    const res1a = await p1a;
    assert.equal(res1a.ok, false, "1a: runVerify must reject on refused leader");
    assert.equal(res1a.err?.refused, true, "1a: error must be marked refused");
    assert.equal(leader1aExitCalled, false, "1a: onExit must NOT be called");
    assert.ok(
      leader1aCleanupInfo?.survivors?.some((s) => s.pid === leader1aPid && s.start === leader1aStart && s.hadEnv === true),
      `1a: onCleanupFailed.survivors must preserve hadEnv=true: ${JSON.stringify(leader1aCleanupInfo)}`,
    );
    assert.equal(alive(leader1aPid), true, "1a: refused leader must remain alive (never SIGKILL'd by fallback sweep)");
    assert.equal(existsSync(leader1aSig), false, "1a: refused leader must receive ZERO SIGTERM signals from fallback sweep");
    await pidGuard.terminate(leader1aPid);

    // R55 #1b (`runAgent`): Same fallback-sweep exclusion for refused agent leader with visible `cwd` and missing `environ`.
    const cwd1b = join(base, "agent-cwd-1b");
    mkdirSync(cwd1b, { recursive: true });
    const proc1b = join(base, "proc-1b");
    mkdirSync(join(proc1b, "1"), { recursive: true });
    writeFileSync(join(proc1b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const agent1bReady = join(base, "r55-1b-ready");
    const agent1bSig = join(base, "r55-1b-sig.txt");
    let agent1bPid = null;
    let agent1bCleanupInfo = null;
    const p1b = runAgent(
      "python3",
      [
        "-c",
        `import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(agent1bSig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(agent1bReady)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      ],
      {
        cwd: cwd1b,
        env: process.env,
        timeoutMs: 5800,
        logBase: join(base, "r55-1b-agent-log"),
        procRoot: proc1b,
        onSpawn: ({ pid }) => {
          agent1bPid = pid;
          pidGuard.track(pid);
          symlinkSync(`/proc/${pid}`, join(proc1b, String(pid)));
        },
        onCleanupFailed: (info) => {
          agent1bCleanupInfo = info;
        },
      },
    ).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !existsSync(agent1bReady); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(agent1bPid, "1b: agent pid recorded");
    const agent1bStart = processStartTime(agent1bPid);
    // Let `runAgent`'s 5000ms `trackTree` scan observe `agent1b`'s readable `environ`.
    await new Promise((r) => setTimeout(r, 5200));
    rmSync(join(proc1b, String(agent1bPid)), { force: true });
    mkdirSync(join(proc1b, String(agent1bPid)), { recursive: true });
    writeFileSync(join(proc1b, String(agent1bPid), "stat"), readFileSync(`/proc/${agent1bPid}/stat`, "utf8"));
    symlinkSync(cwd1b, join(proc1b, String(agent1bPid), "cwd"));
    const res1b = await p1b;
    assert.equal(res1b.ok, false, "1b: runAgent must reject on refused leader");
    assert.equal(res1b.err?.refused, true, "1b: runAgent error must be marked refused");
    assert.ok(
      agent1bCleanupInfo?.survivors?.some((s) => s.pid === agent1bPid && s.start === agent1bStart && s.hadEnv === true),
      `1b: runAgent onCleanupFailed.survivors must preserve hadEnv=true: ${JSON.stringify(agent1bCleanupInfo)}`,
    );
    assert.equal(alive(agent1bPid), true, "1b: refused agent leader must remain alive");
    assert.equal(existsSync(agent1bSig), false, "1b: refused agent leader must receive ZERO signals from fallback sweep");
    await pidGuard.terminate(agent1bPid);

    // R55 #2: Recovery (`persistSurvivors` -> `recoverFixtureVerifiers`) must preserve `hadEnv: true` so retrying
    // recovery against the same unreadable-`environ` process table never signals the obscured detached worker.
    const repo2 = join(base, "repo-2");
    mkdirSync(repo2, { recursive: true });
    const proc2 = join(base, "proc-2");
    mkdirSync(join(proc2, "1"), { recursive: true });
    writeFileSync(join(proc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const w2PidFile = join(base, "r55-2-worker.pid");
    const w2SigFile = join(base, "r55-2-worker.sig");
    writeFileSync(
      join(repo2, "verify.sh"),
      `#!/usr/bin/env python3
import os, subprocess, sys, time
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def on_sig(s, f): open(" + repr(${JSON.stringify(w2SigFile)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGTERM, on_sig)\\n"
        "open(" + repr(${JSON.stringify(w2PidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(25)\\n",
    ],
    start_new_session=True,
)
time.sleep(25)
`,
      { mode: 0o755 },
    );
    let r2SpawnInfo = null;
    let r2CleanupInfo = null;
    const p2 = runVerify(repo2, {
      timeoutMs: 2200,
      procRoot: proc2,
      onSpawn: (info) => {
        r2SpawnInfo = info;
        pidGuard.track(info.pid);
        symlinkSync(`/proc/${info.pid}`, join(proc2, String(info.pid)));
      },
      onCleanupFailed: (info) => {
        r2CleanupInfo = info;
      },
    }).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !existsSync(w2PidFile); i++) await new Promise((r) => setTimeout(r, 25));
    const w2Pid = Number.parseInt(readFileSync(w2PidFile, "utf8").trim(), 10);
    const w2Start = pidGuard.track(w2Pid);
    symlinkSync(`/proc/${w2Pid}`, join(proc2, String(w2Pid)));
    await new Promise((r) => setTimeout(r, 1250));
    // Strip `environ` from the detached worker while keeping `stat` and `cwd` visible.
    rmSync(join(proc2, String(w2Pid)), { force: true });
    mkdirSync(join(proc2, String(w2Pid)), { recursive: true });
    writeFileSync(join(proc2, String(w2Pid), "stat"), readFileSync(`/proc/${w2Pid}/stat`, "utf8"));
    symlinkSync(repo2, join(proc2, String(w2Pid), "cwd"));
    const res2 = await p2;
    assert.equal(res2.ok, false, "2: initial runVerify must reject when obscured detached worker survives");
    assert.equal(alive(w2Pid), true, "2: worker must survive initial sweep untouched");
    assert.equal(existsSync(w2SigFile), false, "2: worker must receive ZERO signals during initial sweep");
    assert.ok(
      r2CleanupInfo?.survivors?.some((s) => s.pid === w2Pid && s.start === w2Start && s.hadEnv === true),
      `2: initial survivor details must include hadEnv=true: ${JSON.stringify(r2CleanupInfo)}`,
    );
    // Persist the returned survivor details into a fixture recovery record and run `recoverFixtureVerifiers` twice.
    const out2 = join(base, "r55-2-out");
    const run2Dir = join(out2, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run2Dir, { recursive: true });
    const repo2Id = lstatSync(repo2);
    writeFileSync(
      join(run2Dir, "result.json"),
      JSON.stringify({
        id: "jobrunner.codex.without.r1",
        fixture: "jobrunner",
        agent: "codex",
        arm: "without",
        repo: repo2,
        repoDev: repo2Id.dev,
        repoIno: repo2Id.ino,
      }),
    );
    const verifier2 = join(run2Dir, "scoring-verifier.json");
    writeFileSync(
      verifier2,
      JSON.stringify({
        pid: r2SpawnInfo.pid,
        start: processStartTime(r2SpawnInfo.pid) ?? r2SpawnInfo.start,
        runToken: r2SpawnInfo.runToken,
        survivors: r2CleanupInfo.survivors,
      }),
    );
    await assert.rejects(() => recoverFixtureVerifiers(out2, "jobrunner", null, { procRoot: proc2 }), /still running/);
    assert.equal(alive(w2Pid), true, "2: recovery attempt 1 must NOT kill obscured worker");
    assert.equal(existsSync(w2SigFile), false, "2: recovery attempt 1 must send ZERO signals to obscured worker");
    const persistedAfter1 = JSON.parse(readFileSync(verifier2, "utf8"));
    assert.ok(
      persistedAfter1.survivors?.some((s) => s.pid === w2Pid && s.start === w2Start && s.hadEnv === true),
      `2: scoring-verifier.json must retain hadEnv=true after recovery attempt 1: ${JSON.stringify(persistedAfter1)}`,
    );
    await assert.rejects(() => recoverFixtureVerifiers(out2, "jobrunner", null, { procRoot: proc2 }), /still running/);
    assert.equal(alive(w2Pid), true, "2: recovery attempt 2 must STILL spare obscured worker");
    assert.equal(existsSync(w2SigFile), false, "2: recovery attempt 2 must send ZERO signals to obscured worker");
    await pidGuard.terminate(w2Pid);
    rmSync(join(proc2, String(w2Pid)), { recursive: true, force: true });
    await recoverFixtureVerifiers(out2, "jobrunner", null, { procRoot: proc2 });
    assert.equal(existsSync(verifier2), false, "2: scoring-verifier.json should clear after obscured worker exits");

    // R55 #3: After `trackTree` observes a leader's readable `environ`, empty simulated `/proc`, then have the
    // leader spawn a same-group worker and exit 0 before the next scan. `runVerify` must detect the live
    // leaderless process group (`groupAlive(pgid)`), reject cleanup, call `onCleanupFailed`, and skip `onExit`.
    const repo3 = join(base, "repo-3");
    mkdirSync(repo3, { recursive: true });
    const proc3 = join(base, "proc-3");
    mkdirSync(join(proc3, "1"), { recursive: true });
    writeFileSync(join(proc3, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const r3Trigger = join(base, "r55-3-trigger");
    const r3WorkerPidFile = join(base, "r55-3-worker.pid");
    const r3WorkerSigFile = join(base, "r55-3-worker.sig");
    writeFileSync(
      join(repo3, "verify.sh"),
      `#!/usr/bin/env python3
import os, subprocess, sys, time
while not os.path.exists(${JSON.stringify(r3Trigger)}):
    time.sleep(0.02)
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def on_sig(s, f): open(" + repr(${JSON.stringify(r3WorkerSigFile)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGTERM, on_sig)\\n"
        "open(" + repr(${JSON.stringify(r3WorkerPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(20)\\n",
    ],
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
while not os.path.exists(${JSON.stringify(r3WorkerPidFile)}):
    time.sleep(0.02)
sys.exit(0)
`,
      { mode: 0o755 },
    );
    let r3LeaderPid = null;
    let r3ExitCalled = false;
    let r3CleanupInfo = null;
    const p3 = runVerify(repo3, {
      timeoutMs: 10_000,
      procRoot: proc3,
      onSpawn: ({ pid }) => {
        r3LeaderPid = pid;
        pidGuard.track(pid);
        symlinkSync(`/proc/${pid}`, join(proc3, String(pid)));
      },
      onExit: () => {
        r3ExitCalled = true;
      },
      onCleanupFailed: (info) => {
        r3CleanupInfo = info;
      },
    }).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !r3LeaderPid; i++) await new Promise((r) => setTimeout(r, 25));
    // Wait for `trackTree` to observe `r3LeaderPid`'s readable `environ`.
    await new Promise((r) => setTimeout(r, 1250));
    // Empty `proc3`, then trigger leader to spawn a same-group worker and exit 0.
    rmSync(proc3, { recursive: true, force: true });
    mkdirSync(proc3, { recursive: true });
    writeFileSync(r3Trigger, "go\n");
    for (let i = 0; i < 120 && !existsSync(r3WorkerPidFile); i++) await new Promise((r) => setTimeout(r, 25));
    const r3WorkerPid = Number.parseInt(readFileSync(r3WorkerPidFile, "utf8").trim(), 10);
    pidGuard.track(r3WorkerPid);
    const res3 = await p3;
    assert.equal(res3.ok, false, "3: runVerify must reject when leaderless group survives under empty /proc");
    assert.equal(r3ExitCalled, false, "3: onExit must NOT be called while same-group worker survives");
    assert.ok(
      r3CleanupInfo?.remaining?.includes(r3LeaderPid),
      `3: onCleanupFailed.remaining must report surviving group pgid ${r3LeaderPid}: ${JSON.stringify(r3CleanupInfo)}`,
    );
    assert.equal(alive(r3WorkerPid), true, "3: same-group worker must remain alive without blind signaling");
    assert.equal(existsSync(r3WorkerSigFile), false, "3: same-group worker must receive ZERO signals under empty /proc");
    await pidGuard.terminate(r3WorkerPid);

    // R56 #1: Cross-restart preservation of refused conflicting-token environment history. Run 1 refuses a
    // conflicting-token process and persists `hadEnv: true` in `scoring-verifier.json`; after hiding its
    // `environ` and retrying recovery in a FRESH Node process (empty in-memory conflict cache), recovery must
    // still spare the process and retain `scoring-verifier.json`.
    const outRestart = join(base, "r56-restart-out");
    const runRestartDir = join(outRestart, "runs", "jobrunner.codex.without.r1");
    mkdirSync(runRestartDir, { recursive: true });
    const procRestart = join(base, "r56-restart-proc");
    mkdirSync(join(procRestart, "1"), { recursive: true });
    writeFileSync(join(procRestart, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const restartReady = join(base, "r56-restart-ready");
    const restartSig = join(base, "r56-restart-sig.txt");
    const restartProc = spawn(
      "python3",
      [
        "-c",
        `import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(restartSig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(restartReady)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r56-restart" },
        detached: true,
        stdio: "ignore",
      },
    );
    const restartStart = pidGuard.trackChild(restartProc);
    for (let i = 0; i < 120 && !existsSync(restartReady); i++) await new Promise((r) => setTimeout(r, 25));
    symlinkSync(`/proc/${restartProc.pid}`, join(procRestart, String(restartProc.pid)));
    writeFileSync(
      join(runRestartDir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    const verifierRestart = join(runRestartDir, "scoring-verifier.json");
    writeFileSync(
      verifierRestart,
      JSON.stringify({ pid: restartProc.pid, start: restartStart, runToken: "tok-mine-r56-restart" }),
    );
    // Run 1 (current process): sees conflicting token, refuses signaling, persists `hadEnv: true`.
    await assert.rejects(() => recoverFixtureVerifiers(outRestart, "jobrunner", null, { procRoot: procRestart }), /still running/);
    const afterRun1 = JSON.parse(readFileSync(verifierRestart, "utf8"));
    assert.ok(
      afterRun1.survivors?.some((s) => s.pid === restartProc.pid && s.start === restartStart && s.hadEnv === true),
      `restart: Run 1 must persist hadEnv=true for refused conflicting survivor: ${JSON.stringify(afterRun1)}`,
    );
    // Hide `environ` while keeping `stat` visible, then retry recovery in a fresh Node process.
    rmSync(join(procRestart, String(restartProc.pid)), { force: true });
    mkdirSync(join(procRestart, String(restartProc.pid)), { recursive: true });
    writeFileSync(
      join(procRestart, String(restartProc.pid), "stat"),
      readFileSync(`/proc/${restartProc.pid}/stat`, "utf8"),
    );
    const harnessUrl = new URL("./harness.mjs", import.meta.url).href;
    const freshRetry = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { recoverFixtureVerifiers } from ${JSON.stringify(harnessUrl)};
try {
  await recoverFixtureVerifiers(${JSON.stringify(outRestart)}, "jobrunner", null, { procRoot: ${JSON.stringify(procRestart)} });
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(42);
}`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(freshRetry.status, 42, `fresh Node retry must reject: status=${freshRetry.status} out=${freshRetry.stderr}`);
    assert.match(freshRetry.stderr, /still running/);
    assert.equal(existsSync(verifierRestart), true, "restart: scoring-verifier.json must NOT be deleted across restart");
    assert.equal(alive(restartProc.pid), true, "restart: conflicting process must NOT be killed across restart");
    assert.equal(existsSync(restartSig), false, "restart: conflicting process must receive ZERO signals across restart");
    await pidGuard.reapChild(restartProc);
    rmSync(join(procRestart, String(restartProc.pid)), { recursive: true, force: true });
    await recoverFixtureVerifiers(outRestart, "jobrunner", null, { procRoot: procRestart });
    assert.equal(existsSync(verifierRestart), false, "restart: scoring-verifier.json should clear once process exits");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R57 #1 & #2: preserve start:null across recovery until verified, and persist hadEnv at spawn in runVerify and runAgent", { timeout: 120_000 }, async () => {
  if (process.platform !== "linux") return;
  const base = mkdtempSync(join(tmpdir(), "va-bench-r57-"));
  const pidGuard = createPidGuard();
  const harnessUrl = new URL("./harness.mjs", import.meta.url).href;
  try {
    // R57 #1: `trackTree` observes readable `environ` while `stat` is missing (`rootStart: null, hadRootEnv: true`),
    // followed by a refusal with `{ start: null, hadEnv: true }`. First recovery sees only `stat` (unreadable
    // `environ`) and must preserve `start: null` instead of promoting `info.start`. Second recovery sees readable
    // `environ` WITHOUT the matching token and must NOT signal the process or delete `scoring-verifier.json`.
    // Only once `environ` provides matching-token evidence may recovery signal the process and clear the record.
    const proc1 = join(base, "r57-1-proc");
    mkdirSync(join(proc1, "1"), { recursive: true });
    writeFileSync(join(proc1, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const r1Ready = join(base, "r57-1-ready");
    const r1Sig = join(base, "r57-1-sig.txt");
    const r1Proc = spawn(
      "python3",
      [
        "-c",
        `import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(r1Sig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(r1Ready)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      ],
      { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FOO: "unrelated" }, detached: true, stdio: "ignore" },
    );
    pidGuard.trackChild(r1Proc);
    for (let i = 0; i < 120 && !existsSync(r1Ready); i++) await new Promise((r) => setTimeout(r, 25));
    const r1ProcDir = join(proc1, String(r1Proc.pid));
    mkdirSync(r1ProcDir, { recursive: true });
    // Initially expose ONLY `environ` (no `stat`), so `trackTree` observes `hadRootEnv() === true` and `rootStart === null`.
    writeFileSync(join(r1ProcDir, "environ"), "FOO=unrelated\0");
    const tree1 = trackTree(r1Proc.pid, 5000, { procRoot: proc1, runToken: "tok-mine-r57-1" });
    assert.equal(tree1.rootStart, null, "1: trackTree rootStart must remain null when stat is absent");
    assert.equal(tree1.hadRootEnv(), true, "1: trackTree must record hadRootEnv when environ is readable");
    // Swap to expose ONLY `stat` (remove `environ`), and verify `safeSignalProcessGroup` preserves `start: null`.
    rmSync(join(r1ProcDir, "environ"), { force: true });
    symlinkSync(`/proc/${r1Proc.pid}/stat`, join(r1ProcDir, "stat"));
    const sig1 = safeSignalProcessGroup(r1Proc.pid, "SIGTERM", {
      start: null,
      runToken: "tok-mine-r57-1",
      tree: tree1,
      procRoot: proc1,
    });
    tree1.stop();
    assert.equal(sig1.refused, true, "1: safeSignalProcessGroup must refuse when environ became unreadable");
    assert.deepEqual(
      sig1.remainingDetails,
      [{ pid: r1Proc.pid, start: null, hadEnv: true }],
      `1: refusal must preserve start:null instead of promoting stat start: ${JSON.stringify(sig1)}`,
    );
    const out1 = join(base, "r57-1-out");
    const run1Dir = join(out1, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run1Dir, { recursive: true });
    writeFileSync(
      join(run1Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    const verifier1 = join(run1Dir, "scoring-verifier.json");
    writeFileSync(
      verifier1,
      JSON.stringify({
        pid: r1Proc.pid,
        start: null,
        runToken: "tok-mine-r57-1",
        hadEnv: true,
        survivors: sig1.remainingDetails,
      }),
    );
    // Recovery 1 (stat visible, environ unreadable): must refuse, preserve start:null, and never promote stat start.
    await assert.rejects(() => recoverFixtureVerifiers(out1, "jobrunner", null, { procRoot: proc1 }), /still running/);
    assert.equal(existsSync(verifier1), true, "1: Recovery 1 must keep scoring-verifier.json");
    assert.equal(existsSync(r1Sig), false, "1: Recovery 1 must send ZERO signals");
    const recAfter1 = JSON.parse(readFileSync(verifier1, "utf8"));
    assert.equal(recAfter1.start, null, "1: Recovery 1 must preserve top-level start:null");
    assert.equal(
      (recAfter1.survivors ?? []).some((s) => s.pid === r1Proc.pid && typeof s.start === "string" && s.start.length > 0),
      false,
      `1: Recovery 1 must NOT promote an unverified start time into survivors: ${JSON.stringify(recAfter1)}`,
    );
    // Recovery 2 (stat + environ visible WITHOUT matching token): must STILL refuse, send ZERO signals, keep record.
    writeFileSync(join(r1ProcDir, "environ"), "FOO=unrelated\0");
    await assert.rejects(() => recoverFixtureVerifiers(out1, "jobrunner", null, { procRoot: proc1 }), /still running/);
    assert.equal(existsSync(verifier1), true, "1: Recovery 2 must NOT delete scoring-verifier.json without matching token");
    assert.equal(alive(r1Proc.pid), true, "1: Recovery 2 must NOT kill unverified process");
    assert.equal(existsSync(r1Sig), false, "1: Recovery 2 must send ZERO signals without matching token");
    // Recovery 3 (environ now carries matching token): independent evidence establishes ownership -> kills & clears.
    writeFileSync(join(r1ProcDir, "environ"), `${RUN_TOKEN_ENV}=tok-mine-r57-1\0FOO=unrelated\0`);
    await recoverFixtureVerifiers(out1, "jobrunner", null, { procRoot: proc1 });
    assert.equal(alive(r1Proc.pid), false, "1: Recovery 3 must kill process once matching token establishes ownership");
    assert.equal(existsSync(verifier1), false, "1: Recovery 3 must remove scoring-verifier.json after cleanup");
    await pidGuard.reapChild(r1Proc);

    // R57 #2a (`runVerify`): Actual `onSpawn` record must include `hadEnv: true` so recovery in a fresh Node process
    // (before cleanup ever ran) spares the leader when its `environ` becomes unreadable while `stat` stays visible.
    const repo2a = join(base, "r57-2a-repo");
    mkdirSync(repo2a, { recursive: true });
    const sig2a = join(base, "r57-2a-sig.txt");
    const ready2a = join(base, "r57-2a-ready");
    writeFileSync(
      join(repo2a, "verify.sh"),
      `#!/usr/bin/env python3
import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(sig2a)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(ready2a)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      { mode: 0o755 },
    );
    let spawn2a = null;
    const p2a = runVerify(repo2a, {
      timeoutMs: 30_000,
      onSpawn: (info) => {
        spawn2a = info;
        pidGuard.track(info.pid);
      },
    }).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !existsSync(ready2a); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(spawn2a && Number.isInteger(spawn2a.pid), "2a: runVerify onSpawn must fire");
    assert.equal(spawn2a.hadEnv, true, `2a: runVerify onSpawn must persist hadEnv:true: ${JSON.stringify(spawn2a)}`);
    const out2a = join(base, "r57-2a-out");
    const run2aDir = join(out2a, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run2aDir, { recursive: true });
    writeFileSync(
      join(run2aDir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    const verifier2a = join(run2aDir, "scoring-verifier.json");
    writeFileSync(verifier2a, JSON.stringify(spawn2a));
    const proc2a = join(base, "r57-2a-proc");
    mkdirSync(join(proc2a, "1"), { recursive: true });
    writeFileSync(join(proc2a, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(proc2a, String(spawn2a.pid)), { recursive: true });
    writeFileSync(join(proc2a, String(spawn2a.pid), "stat"), readFileSync(`/proc/${spawn2a.pid}/stat`, "utf8"));
    const fresh2a = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { recoverFixtureVerifiers } from ${JSON.stringify(harnessUrl)};
try {
  await recoverFixtureVerifiers(${JSON.stringify(out2a)}, "jobrunner", null, { procRoot: ${JSON.stringify(proc2a)} });
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(42);
}`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(fresh2a.status, 42, `2a: fresh recovery must reject with stat-only obscured env: ${fresh2a.stderr}`);
    assert.match(fresh2a.stderr, /still running/);
    assert.equal(existsSync(verifier2a), true, "2a: scoring-verifier.json must be retained");
    assert.equal(alive(spawn2a.pid), true, "2a: runVerify leader must NOT be killed");
    assert.equal(existsSync(sig2a), false, "2a: runVerify leader must receive ZERO signals");
    await pidGuard.terminate(spawn2a.pid);
    await p2a;

    // R57 #2b (`runAgent`): Actual `onSpawn` record must include `hadEnv: true` so recovery in a fresh Node process
    // spares the agent leader when its `environ` becomes unreadable while `stat` stays visible.
    const repo2b = join(base, "r57-2b-repo");
    mkdirSync(repo2b, { recursive: true });
    const sig2b = join(base, "r57-2b-sig.txt");
    const ready2b = join(base, "r57-2b-ready");
    let spawn2b = null;
    const p2b = runAgent(
      "python3",
      [
        "-c",
        `import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(sig2b)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(ready2b)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      ],
      {
        cwd: repo2b,
        env: process.env,
        timeoutMs: 30_000,
        logBase: join(base, "r57-2b-log"),
        onSpawn: (info) => {
          spawn2b = info;
          pidGuard.track(info.pid);
        },
      },
    ).then(
      (val) => ({ ok: true, val }),
      (err) => ({ ok: false, err }),
    );
    for (let i = 0; i < 120 && !existsSync(ready2b); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(spawn2b && Number.isInteger(spawn2b.pid), "2b: runAgent onSpawn must fire");
    assert.equal(spawn2b.hadEnv, true, `2b: runAgent onSpawn must persist hadEnv:true: ${JSON.stringify(spawn2b)}`);
    const out2b = join(base, "r57-2b-out");
    const run2bDir = join(out2b, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run2bDir, { recursive: true });
    const agentRec2b = join(run2bDir, "agent-process.json");
    writeFileSync(agentRec2b, JSON.stringify({ ...spawn2b, fixture: "jobrunner", id: "jobrunner.codex.without.r1" }));
    const proc2b = join(base, "r57-2b-proc");
    mkdirSync(join(proc2b, "1"), { recursive: true });
    writeFileSync(join(proc2b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(proc2b, String(spawn2b.pid)), { recursive: true });
    writeFileSync(join(proc2b, String(spawn2b.pid), "stat"), readFileSync(`/proc/${spawn2b.pid}/stat`, "utf8"));
    const fresh2b = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { recoverFixtureVerifiers } from ${JSON.stringify(harnessUrl)};
try {
  await recoverFixtureVerifiers(${JSON.stringify(out2b)}, "jobrunner", null, { procRoot: ${JSON.stringify(proc2b)} });
  process.exit(0);
} catch (err) {
  console.error(err.message);
  process.exit(42);
}`,
      ],
      { encoding: "utf8" },
    );
    assert.equal(fresh2b.status, 42, `2b: fresh recovery must reject with stat-only obscured env: ${fresh2b.stderr}`);
    assert.match(fresh2b.stderr, /still running/);
    assert.equal(existsSync(agentRec2b), true, "2b: agent-process.json must be retained");
    assert.equal(alive(spawn2b.pid), true, "2b: runAgent leader must NOT be killed");
    assert.equal(existsSync(sig2b), false, "2b: runAgent leader must receive ZERO signals");
    await pidGuard.terminate(spawn2b.pid);
    await p2b;
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R58 #1, #2 & #3: null-start post-exit freshGroup verification, onCleanupFailed runToken persistence, and refused null-start leader preservation", { timeout: 120_000 }, async () => {
  if (process.platform !== "linux") return;
  const base = mkdtempSync(join(tmpdir(), "va-bench-r58-"));
  const pidGuard = createPidGuard();
  try {
    // R58 #1a: Post-exit `sweep` must NOT blindly signal a live process occupying `child.pid` via `freshGroup: true`
    // when `childStart` / `rootStart` was never verified (`null`) and `environ` lacks our matching run token.
    const repo1 = join(base, "r58-1-repo");
    mkdirSync(repo1, { recursive: true });
    const proc1 = join(base, "r58-1-proc");
    mkdirSync(join(proc1, "1"), { recursive: true });
    writeFileSync(join(proc1, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const signaled = [];
    const origKill = process.kill;
    let r1ChildPid = null;
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    try {
      await assert.rejects(
        () =>
          runVerify(repo1, {
            command: "/bin/true",
            procRoot: proc1,
            onSpawn: (info) => {
              r1ChildPid = info.pid;
              assert.equal(info.start, null, "1a: initial childStart must be null when stat is absent");
              const pdir = join(proc1, String(info.pid));
              mkdirSync(pdir, { recursive: true });
              writeFileSync(
                join(pdir, "stat"),
                `${info.pid} (unrelated) S 1 ${info.pid} ${info.pid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 987654 0 0\n`,
              );
              writeFileSync(join(pdir, "environ"), "FOO=unrelated\0");
            },
          }),
        /surviving process/i,
      );
    } finally {
      process.kill = origKill;
    }
    assert.ok(Number.isInteger(r1ChildPid) && r1ChildPid > 1, "1a: child pid must be captured");
    assert.deepEqual(
      signaled.filter((s) => s.pid === r1ChildPid || s.pid === -r1ChildPid),
      [],
      `1a: post-exit sweep must send ZERO signals to unverified null-start pid ${r1ChildPid}, got ${JSON.stringify(signaled)}`,
    );

    // R58 #1b: `safeSignalProcessGroup` must also refuse a live leader with `start: null` and `FOO=unrelated` under `runToken`.
    const sig1b = safeSignalProcessGroup(r1ChildPid, "SIGTERM", {
      start: null,
      runToken: "tok-mine-r58-1b",
      procRoot: proc1,
    });
    assert.equal(sig1b.refused, true, "1b: safeSignalProcessGroup must refuse unverified null-start leader");
    assert.deepEqual(sig1b.remainingDetails, [{ pid: r1ChildPid, start: null }]);

    // R58 #2: When `onSpawn` fails before writing the recovery record and `onCleanupFailed` persists survivors,
    // `runVerify` and `runAgent` MUST pass `runToken` through `onCleanupFailed` and `persistSurvivors` MUST save it
    // so subsequent recovery rejects a conflicting-token survivor instead of signaling it.
    const repo2 = join(base, "r58-2-repo");
    mkdirSync(repo2, { recursive: true });
    // Keep the leader alive until onSpawn cleanup can read its run token from /proc.
    writeFileSync(join(repo2, "verify.sh"), "#!/bin/sh\nsleep 10\n", { mode: 0o755 });
    const proc2 = join(base, "r58-2-proc");
    mkdirSync(join(proc2, "1"), { recursive: true });
    writeFileSync(join(proc2, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const out2 = join(base, "r58-2-out");
    const run2Dir = join(out2, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run2Dir, { recursive: true });
    writeFileSync(
      join(run2Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    const verifier2 = join(run2Dir, "scoring-verifier.json");
    let v2SpawnToken = null;
    let v2SpawnPid = null;
    let v2CleanupToken = null;
    await assert.rejects(
      () =>
        runVerify(repo2, {
          procRoot: proc2,
          onSpawn: (info) => {
            v2SpawnPid = info.pid;
            v2SpawnToken = info.runToken;
            try {
              symlinkSync(`/proc/${info.pid}`, join(proc2, String(info.pid)));
            } catch {}
            mkdirSync(join(proc2, "99999995"), { recursive: true });
            writeFileSync(
              join(proc2, "99999995", "stat"),
              "99999995 (surv) S 1 99999995 99999995 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 666 0 0\n",
            );
            writeFileSync(join(proc2, "99999995", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
            throw new Error("r58-verify-onspawn-fail");
          },
          onCleanupFailed: ({ survivors, runToken }) => {
            v2CleanupToken = runToken;
            persistSurvivors(verifier2, survivors, { runToken });
          },
        }),
      /surviving process/i,
    );
    assert.equal(v2CleanupToken, v2SpawnToken, "2a: runVerify onCleanupFailed must pass runToken");
    const savedV2 = JSON.parse(readFileSync(verifier2, "utf8"));
    assert.equal(savedV2.runToken, v2SpawnToken, `2a: persistSurvivors must save runToken: ${JSON.stringify(savedV2)}`);
    if (v2SpawnPid) rmSync(join(proc2, String(v2SpawnPid)), { force: true });
    // Now point survivor 99999995's environ at a DIFFERENT run's token and verify recovery attempts ZERO signals.
    writeFileSync(join(proc2, "99999995", "environ"), `${RUN_TOKEN_ENV}=tok-other-r58-2\0`);
    const signaled2 = [];
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled2.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    try {
      await assert.rejects(() => recoverFixtureVerifiers(out2, "jobrunner", null, { procRoot: proc2 }), /still running/);
    } finally {
      process.kill = origKill;
    }
    assert.deepEqual(
      signaled2.filter((s) => s.pid === 99999995 || s.pid === -99999995),
      [],
      `2a: recovery must NOT signal conflicting-token survivor after failed onSpawn: ${JSON.stringify(signaled2)}`,
    );
    assert.equal(existsSync(verifier2), true, "2a: scoring-verifier.json must remain while conflicting survivor is live");
    rmSync(join(proc2, "99999995"), { recursive: true, force: true });

    // R58 #2b (`runAgent` spawn-write failure also passes `runToken` through `onCleanupFailed`).
    const agentFile2b = join(run2Dir, "agent-process.json");
    let a2SpawnToken = null;
    let a2SpawnPid = null;
    let a2CleanupToken = null;
    await assert.rejects(
      () =>
        runAgent("/bin/sleep", ["10"], {
          cwd: repo2,
          env: process.env,
          timeoutMs: 10_000,
          logBase: join(base, "r58-2b-log"),
          procRoot: proc2,
          onSpawn: (info) => {
            a2SpawnPid = info.pid;
            a2SpawnToken = info.runToken;
            try {
              symlinkSync(`/proc/${info.pid}`, join(proc2, String(info.pid)));
            } catch {}
            mkdirSync(join(proc2, "99999994"), { recursive: true });
            writeFileSync(
              join(proc2, "99999994", "stat"),
              "99999994 (surv) S 1 99999994 99999994 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 667 0 0\n",
            );
            writeFileSync(join(proc2, "99999994", "environ"), `${RUN_TOKEN_ENV}=${info.runToken}\0`);
            throw new Error("r58-agent-onspawn-fail");
          },
          onCleanupFailed: ({ survivors, runToken }) => {
            a2CleanupToken = runToken;
            persistSurvivors(agentFile2b, survivors, { runToken, fixture: "jobrunner", id: "jobrunner.codex.without.r1" });
          },
        }),
      /surviving process/i,
    );
    assert.equal(a2CleanupToken, a2SpawnToken, "2b: runAgent onCleanupFailed must pass runToken");
    const savedA2 = JSON.parse(readFileSync(agentFile2b, "utf8"));
    assert.equal(savedA2.runToken, a2SpawnToken, `2b: agent-process.json must persist runToken: ${JSON.stringify(savedA2)}`);
    if (a2SpawnPid) rmSync(join(proc2, String(a2SpawnPid)), { force: true });
    rmSync(join(proc2, "99999994"), { recursive: true, force: true });

    // R58 #3: Recovery must NOT silently drop a previously refused null-start leader (`{ start: null, hadEnv: true }`)
    // when its conflicting token remains readable.
    const proc3 = join(base, "r58-3-proc");
    mkdirSync(join(proc3, "1"), { recursive: true });
    writeFileSync(join(proc3, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const r3Ready = join(base, "r58-3-ready");
    const r3Sig = join(base, "r58-3-sig.txt");
    const r3Proc = spawn(
      "python3",
      [
        "-c",
        `import os, signal, time
def on_sig(s, f):
    open(${JSON.stringify(r3Sig)}, "a").write(str(s) + "\\n")
signal.signal(signal.SIGTERM, on_sig)
open(${JSON.stringify(r3Ready)}, "w").write(str(os.getpid()))
time.sleep(20)
`,
      ],
      {
        cwd: tmpdir(),
        env: { ...process.env, [RUN_TOKEN_ENV]: "tok-other-r58-3" },
        detached: true,
        stdio: "ignore",
      },
    );
    pidGuard.trackChild(r3Proc);
    for (let i = 0; i < 120 && !existsSync(r3Ready); i++) await new Promise((r) => setTimeout(r, 25));
    const r3ProcDir = join(proc3, String(r3Proc.pid));
    mkdirSync(r3ProcDir, { recursive: true });
    // Start `trackTree` with ONLY `environ` visible (no `stat`), then expose `stat` + conflicting `environ`.
    writeFileSync(join(r3ProcDir, "environ"), `${RUN_TOKEN_ENV}=tok-other-r58-3\0`);
    const tree3 = trackTree(r3Proc.pid, 5000, { procRoot: proc3, runToken: "tok-mine-r58-3" });
    assert.equal(tree3.rootStart, null);
    assert.equal(tree3.hadRootEnv(), true);
    symlinkSync(`/proc/${r3Proc.pid}/stat`, join(r3ProcDir, "stat"));
    const sig3 = safeSignalProcessGroup(r3Proc.pid, "SIGTERM", {
      start: null,
      runToken: "tok-mine-r58-3",
      tree: tree3,
      procRoot: proc3,
    });
    tree3.stop();
    assert.equal(sig3.refused, true, "3: safeSignalProcessGroup must refuse conflicting null-start leader");
    assert.deepEqual(sig3.remainingDetails, [{ pid: r3Proc.pid, start: null, hadEnv: true }]);
    const out3 = join(base, "r58-3-out");
    const run3Dir = join(out3, "runs", "jobrunner.codex.without.r1");
    mkdirSync(run3Dir, { recursive: true });
    writeFileSync(
      join(run3Dir, "result.json"),
      JSON.stringify({ id: "jobrunner.codex.without.r1", fixture: "jobrunner", agent: "codex", arm: "without" }),
    );
    const verifier3 = join(run3Dir, "scoring-verifier.json");
    writeFileSync(
      verifier3,
      JSON.stringify({
        pid: r3Proc.pid,
        start: null,
        runToken: "tok-mine-r58-3",
        hadEnv: true,
        survivors: sig3.remainingDetails,
      }),
    );
    // Immediate recovery while conflicting token remains readable must reject, keep record, and send ZERO signals.
    await assert.rejects(() => recoverFixtureVerifiers(out3, "jobrunner", null, { procRoot: proc3 }), /still running/);
    assert.equal(existsSync(verifier3), true, "3: recovery must NOT delete scoring-verifier.json while refused leader lives");
    assert.equal(alive(r3Proc.pid), true, "3: refused leader must remain alive");
    assert.equal(existsSync(r3Sig), false, "3: refused leader must receive ZERO signals");
    const savedV3 = JSON.parse(readFileSync(verifier3, "utf8"));
    assert.equal(
      (savedV3.survivors ?? []).some((s) => s.pid === r3Proc.pid && typeof s.start === "string" && s.start.length > 0),
      false,
      `3: recovery must keep start:null on refused leader: ${JSON.stringify(savedV3)}`,
    );
    // Once the conflicting process exits, recovery cleanly removes scoring-verifier.json.
    await pidGuard.reapChild(r3Proc);
    await recoverFixtureVerifiers(out3, "jobrunner", null, { procRoot: proc3 });
    assert.equal(existsSync(verifier3), false, "3: recovery should clear scoring-verifier.json after refused leader exits");
  } finally {
    pidGuard.cleanupAll();
    await cleanupProcessesUnder(base);
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R59 #1 & #2: trackTree unverified null-start descendants and safeSignalProcessGroup absent/zombie null-start verification", { timeout: 120_000 }, async () => {
  if (process.platform !== "linux") return;
  const base = mkdtempSync(join(tmpdir(), "va-bench-r59-"));
  const origKill = process.kill;
  try {
    // R59 #1: `trackTree` started while root's `stat` is absent must NOT record tokenless descendants or group
    // members once a tokenless leader and child appear, and `sweep` must NOT signal them.
    const proc1 = join(base, "r59-1-proc");
    mkdirSync(join(proc1, "1"), { recursive: true });
    writeFileSync(join(proc1, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const rootPid = 99999980;
    const childPid = 99999981;
    const tree1 = trackTree(rootPid, 5000, { procRoot: proc1, runToken: "tok-mine-r59-1" });
    assert.equal(tree1.rootStart, null);
    mkdirSync(join(proc1, String(rootPid)), { recursive: true });
    writeFileSync(
      join(proc1, String(rootPid), "stat"),
      `${rootPid} (unrelated) S 1 ${rootPid} ${rootPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11111 0 0\n`,
    );
    writeFileSync(join(proc1, String(rootPid), "environ"), "FOO=unrelated\0");
    mkdirSync(join(proc1, String(childPid)), { recursive: true });
    writeFileSync(
      join(proc1, String(childPid), "stat"),
      `${childPid} (child) S ${rootPid} ${rootPid} ${rootPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11112 0 0\n`,
    );
    writeFileSync(join(proc1, String(childPid), "environ"), "FOO=unrelated\0");
    tree1.scan();
    assert.equal(tree1.rootStart, null, "1: rootStart must stay null for tokenless leader");
    assert.deepEqual(tree1.getTrackedEntries(), [], "1: trackTree must NOT record tokenless child of unverified root");
    const signaled1 = [];
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled1.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    try {
      await assert.rejects(
        () => sweep(rootPid, null, tree1, { start: null, runToken: "tok-mine-r59-1", procRoot: proc1 }),
        /surviving process/i,
      );
    } finally {
      process.kill = origKill;
    }
    assert.deepEqual(
      signaled1.filter((s) => Math.abs(s.pid) === rootPid || Math.abs(s.pid) === childPid),
      [],
      `1: sweep must send ZERO signals to unverified null-start leader/child: ${JSON.stringify(signaled1)}`,
    );
    // Positive check: when `trackTree` starts with `stat` absent and a matching-token group member appears alongside
    // the tokenless leader/child, ONLY the matching-token member is adopted while `rootStart` stays null.
    const verifiedChildPid = 99999982;
    const proc1Pos = join(base, "r59-1-proc-pos");
    mkdirSync(join(proc1Pos, "1"), { recursive: true });
    writeFileSync(join(proc1Pos, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const tree1Pos = trackTree(rootPid, 5000, { procRoot: proc1Pos, runToken: "tok-mine-r59-1" });
    mkdirSync(join(proc1Pos, String(rootPid)), { recursive: true });
    writeFileSync(
      join(proc1Pos, String(rootPid), "stat"),
      `${rootPid} (unrelated) S 1 ${rootPid} ${rootPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11111 0 0\n`,
    );
    writeFileSync(join(proc1Pos, String(rootPid), "environ"), "FOO=unrelated\0");
    mkdirSync(join(proc1Pos, String(childPid)), { recursive: true });
    writeFileSync(
      join(proc1Pos, String(childPid), "stat"),
      `${childPid} (child) S ${rootPid} ${rootPid} ${rootPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11112 0 0\n`,
    );
    writeFileSync(join(proc1Pos, String(childPid), "environ"), "FOO=unrelated\0");
    mkdirSync(join(proc1Pos, String(verifiedChildPid)), { recursive: true });
    writeFileSync(
      join(proc1Pos, String(verifiedChildPid), "stat"),
      `${verifiedChildPid} (mine) S ${rootPid} ${rootPid} ${rootPid} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 11113 0 0\n`,
    );
    writeFileSync(join(proc1Pos, String(verifiedChildPid), "environ"), `${RUN_TOKEN_ENV}=tok-mine-r59-1\0`);
    tree1Pos.scan();
    const trackedPos = tree1Pos.getTrackedEntries();
    tree1Pos.stop();
    assert.equal(tree1Pos.rootStart, null);
    assert.deepEqual(trackedPos, [{ pid: verifiedChildPid, start: "11113", hadEnv: true }]);

    // R59 #2a: `safeSignalProcessGroup` with `start: null`, active `runToken`, zombie leader, and tokenless group
    // member must NOT issue `killGroup` or signal the unverified member.
    const proc2a = join(base, "r59-2a-proc");
    mkdirSync(join(proc2a, "1"), { recursive: true });
    writeFileSync(join(proc2a, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const zLeader = 99999983;
    const zMember = 99999984;
    mkdirSync(join(proc2a, String(zLeader)), { recursive: true });
    writeFileSync(
      join(proc2a, String(zLeader), "stat"),
      `${zLeader} (zleader) Z 1 ${zLeader} ${zLeader} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 22221 0 0\n`,
    );
    mkdirSync(join(proc2a, String(zMember)), { recursive: true });
    writeFileSync(
      join(proc2a, String(zMember), "stat"),
      `${zMember} (zmember) S 1 ${zLeader} ${zLeader} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 22222 0 0\n`,
    );
    writeFileSync(join(proc2a, String(zMember), "environ"), "FOO=unrelated\0");
    const signaled2a = [];
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled2a.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    let res2a;
    try {
      res2a = safeSignalProcessGroup(zLeader, "SIGTERM", {
        start: null,
        runToken: "tok-mine-r59-2",
        procRoot: proc2a,
      });
    } finally {
      process.kill = origKill;
    }
    assert.equal(res2a.signaled, false, `2a: zombie null-start group must not signal: ${JSON.stringify(res2a)}`);
    assert.equal(res2a.refused, true, `2a: zombie null-start group must refuse: ${JSON.stringify(res2a)}`);
    assert.deepEqual(signaled2a, [], `2a: must issue ZERO signals, got ${JSON.stringify(signaled2a)}`);

    // R59 #2b: `safeSignalProcessGroup` with `start: null`, active `runToken`, absent leader, and tokenless group
    // member must NOT issue `killGroup` or signal the unverified member.
    const proc2b = join(base, "r59-2b-proc");
    mkdirSync(join(proc2b, "1"), { recursive: true });
    writeFileSync(join(proc2b, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const absLeader = 99999985;
    const absMember = 99999986;
    mkdirSync(join(proc2b, String(absMember)), { recursive: true });
    writeFileSync(
      join(proc2b, String(absMember), "stat"),
      `${absMember} (member) S 1 ${absLeader} ${absLeader} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 22223 0 0\n`,
    );
    writeFileSync(join(proc2b, String(absMember), "environ"), "FOO=unrelated\0");
    const signaled2b = [];
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled2b.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    let res2b;
    try {
      res2b = safeSignalProcessGroup(absLeader, "SIGTERM", {
        start: null,
        runToken: "tok-mine-r59-2",
        procRoot: proc2b,
      });
    } finally {
      process.kill = origKill;
    }
    assert.equal(res2b.signaled, false, `2b: absent null-start group must not signal: ${JSON.stringify(res2b)}`);
    assert.equal(res2b.refused, true, `2b: absent null-start group must refuse: ${JSON.stringify(res2b)}`);
    assert.deepEqual(signaled2b, [], `2b: must issue ZERO signals, got ${JSON.stringify(signaled2b)}`);

    // R59 #2c: With a matching-token member alongside the tokenless member, signal ONLY the matching-token member
    // individually (never `killGroup(-pgid)` and never the tokenless member).
    const absVerified = 99999987;
    mkdirSync(join(proc2b, String(absVerified)), { recursive: true });
    writeFileSync(
      join(proc2b, String(absVerified), "stat"),
      `${absVerified} (mine) S 1 ${absLeader} ${absLeader} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 22224 0 0\n`,
    );
    writeFileSync(join(proc2b, String(absVerified), "environ"), `${RUN_TOKEN_ENV}=tok-mine-r59-2\0`);
    const signaled2c = [];
    process.kill = (pid, sig) => {
      if (sig && sig !== 0) signaled2c.push({ pid, sig });
      return origKill.call(process, pid, sig);
    };
    let res2c;
    try {
      res2c = safeSignalProcessGroup(absLeader, "SIGTERM", {
        start: null,
        runToken: "tok-mine-r59-2",
        procRoot: proc2b,
      });
    } finally {
      process.kill = origKill;
    }
    assert.equal(res2c.signaled, true);
    assert.deepEqual(
      signaled2c,
      [{ pid: absVerified, sig: "SIGTERM" }],
      `2c: must signal ONLY token-verified member individually, got ${JSON.stringify(signaled2c)}`,
    );
  } finally {
    process.kill = origKill;
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R60 #1 & #2: trackTree unverified null-start group across empty and partial /proc visibility loss", { timeout: 120_000 }, async () => {
  if (process.platform !== "linux") return;
  const base = mkdtempSync(join(tmpdir(), "va-bench-r60-"));
  const pidGuard = createPidGuard();
  try {
    // Spawn a detached launcher that spawns a tokenless child in its own process group (`pgrp === launcher.pid`)
    // and then exits, creating a real live leaderless group where `pidAlive(pgid) === false` and `groupAlive(pgid) === true`.
    const memberPidFile = join(base, "r60-member.pid");
    const memberSigFile = join(base, "r60-member.sig");
    const launcher = spawn(
      "python3",
      [
        "-c",
        `import os, subprocess, sys, time
env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "FOO": "unrelated"}
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def on_sig(s, f): open(" + repr(${JSON.stringify(memberSigFile)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGTERM, on_sig)\\n"
        "open(" + repr(${JSON.stringify(memberPidFile)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(20)\\n",
    ],
    env=env,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
while not os.path.exists(${JSON.stringify(memberPidFile)}):
    time.sleep(0.02)
`,
      ],
      { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FOO: "unrelated" }, detached: true, stdio: "ignore" },
    );
    const pgid = launcher.pid;
    await new Promise((resolve) => launcher.once("exit", resolve));
    for (let i = 0; i < 120 && !existsSync(memberPidFile); i++) await new Promise((r) => setTimeout(r, 25));
    const memberPid = Number.parseInt(readFileSync(memberPidFile, "utf8").trim(), 10);
    pidGuard.track(memberPid);
    assert.equal(alive(pgid), false, "launcher leader must have exited and been reaped");
    assert.equal(alive(memberPid), true, "same-group child must remain alive");

    // Start `trackTree` with leader `pgid` absent and tokenless group member visible in `procRoot`.
    const procRoot = join(base, "r60-proc");
    mkdirSync(join(procRoot, "1"), { recursive: true });
    writeFileSync(join(procRoot, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    symlinkSync(`/proc/${memberPid}`, join(procRoot, String(memberPid)));
    const tree = trackTree(pgid, 5000, { procRoot, runToken: "tok-mine-r60" });
    assert.equal(tree.rootStart, null);
    assert.deepEqual(tree.getTrackedEntries(), []);
    assert.equal(tree.hadUnverifiedGroup(), true, "trackTree must record that an unverified group member was observed");

    // R60 #2: Remove only the member's `/proc` entry (leaving PID 1 visible). `safeSignalProcessGroup` must detect
    // `groupAlive(pgid)` on the suppressed-signaling path, refuse, retain `pgid`, and send ZERO signals.
    rmSync(join(procRoot, String(memberPid)), { force: true });
    const sigPartial = safeSignalProcessGroup(pgid, "SIGTERM", { start: null, runToken: "tok-mine-r60", tree, procRoot });
    assert.equal(sigPartial.signaled, false, `2: partial /proc must not signal: ${JSON.stringify(sigPartial)}`);
    assert.equal(sigPartial.refused, true, `2: partial /proc must refuse live leaderless group: ${JSON.stringify(sigPartial)}`);
    assert.ok(sigPartial.remaining.includes(pgid), `2: remaining must retain pgid ${pgid}: ${JSON.stringify(sigPartial)}`);
    assert.equal(alive(memberPid), true, "2: member must remain alive");
    assert.equal(existsSync(memberSigFile), false, "2: member must receive ZERO signals");

    // R60 #1: Remove ALL `/proc` entries (`table.size === 0`). BOTH `safeSignalProcessGroup` and `sweep` must refuse
    // blind `killGroup(-pgid)` signaling, report `pgid` in remaining, and leave the tokenless member untouched.
    rmSync(join(procRoot, "1"), { recursive: true, force: true });
    const sigEmpty = safeSignalProcessGroup(pgid, "SIGTERM", { start: null, runToken: "tok-mine-r60", tree, procRoot });
    assert.equal(sigEmpty.signaled, false, `1a: empty /proc must not signal: ${JSON.stringify(sigEmpty)}`);
    assert.equal(sigEmpty.refused, true, `1a: empty /proc must refuse unverified group: ${JSON.stringify(sigEmpty)}`);
    assert.ok(sigEmpty.remaining.includes(pgid), `1a: remaining must include pgid ${pgid}: ${JSON.stringify(sigEmpty)}`);
    assert.equal(alive(memberPid), true, "1a: member must remain alive after empty /proc safeSignalProcessGroup");
    assert.equal(existsSync(memberSigFile), false, "1a: member must receive ZERO signals from safeSignalProcessGroup");

    await assert.rejects(
      () => sweep(pgid, null, tree, { start: null, runToken: "tok-mine-r60", procRoot }),
      (err) => /surviving process/i.test(err.message) && Array.isArray(err.remaining) && err.remaining.includes(pgid),
    );
    assert.equal(alive(memberPid), true, "1b: member must remain alive after empty /proc sweep");
    assert.equal(existsSync(memberSigFile), false, "1b: member must receive ZERO signals from sweep");
    await pidGuard.terminate(memberPid);
  } finally {
    pidGuard.cleanupAll();
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});

test("R61: staged /proc visibility loss preserves unverified null-start groups and hidden live tracked descendants", { timeout: 120_000 }, async () => {
  if (process.platform !== "linux") return;
  const base = mkdtempSync(join(tmpdir(), "va-bench-r61-"));
  const pidGuard = createPidGuard();
  try {
    // Case A: Partial `/proc` (PID 1 only, hiding BOTH leader and group member) -> then empty `/proc`.
    // `trackTree` must still record `hadUnverifiedGroup() === true` while `/proc` was populated so the subsequent
    // empty `/proc` transition refuses blind `killGroup` in both `safeSignalProcessGroup` and `sweep`.
    const memberPidFileA = join(base, "r61a-member.pid");
    const memberSigFileA = join(base, "r61a-member.sig");
    const launcherA = spawn(
      "python3",
      [
        "-c",
        `import os, subprocess, sys, time
env = {"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "FOO": "unrelated"}
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def on_sig(s, f): open(" + repr(${JSON.stringify(memberSigFileA)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGTERM, on_sig)\\n"
        "open(" + repr(${JSON.stringify(memberPidFileA)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(20)\\n",
    ],
    env=env,
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
while not os.path.exists(${JSON.stringify(memberPidFileA)}):
    time.sleep(0.02)
`,
      ],
      { cwd: tmpdir(), env: { PATH: process.env.PATH ?? "/usr/bin:/bin", FOO: "unrelated" }, detached: true, stdio: "ignore" },
    );
    const pgidA = launcherA.pid;
    await new Promise((resolve) => launcherA.once("exit", resolve));
    for (let i = 0; i < 120 && !existsSync(memberPidFileA); i++) await new Promise((r) => setTimeout(r, 25));
    const memberPidA = Number.parseInt(readFileSync(memberPidFileA, "utf8").trim(), 10);
    pidGuard.track(memberPidA);

    const procA = join(base, "proc-a");
    mkdirSync(join(procA, "1"), { recursive: true });
    writeFileSync(join(procA, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    const treeA = trackTree(pgidA, 5000, { procRoot: procA, runToken: "tok-mine-r61a" });
    assert.equal(treeA.rootStart, null);
    assert.equal(treeA.hadUnverifiedGroup(), true, "A: partial /proc hiding live unverified group must set hadUnverifiedGroup");

    // Stage 2: drop PID 1 too (`table.size === 0`).
    rmSync(join(procA, "1"), { recursive: true, force: true });
    const sigA = safeSignalProcessGroup(pgidA, "SIGTERM", { start: null, runToken: "tok-mine-r61a", tree: treeA, procRoot: procA });
    assert.equal(sigA.signaled, false);
    assert.equal(sigA.refused, true);
    assert.ok(sigA.remaining.includes(pgidA));
    assert.equal(existsSync(memberSigFileA), false, "A: member must receive zero signals");
    await assert.rejects(
      () => sweep(pgidA, null, treeA, { start: null, runToken: "tok-mine-r61a", procRoot: procA }),
      (err) => /surviving process/i.test(err.message) && Array.isArray(err.remaining) && err.remaining.includes(pgidA),
    );
    assert.equal(existsSync(memberSigFileA), false, "A: sweep must send zero signals");
    await pidGuard.terminate(memberPidA);

    // Case B: Tracked matching-token descendant hidden in stages:
    //   1) leader is a zombie (`state === "Z"`) while tracked descendant disappears from partial `/proc`,
    //   2) leader exits and `/proc` becomes completely empty (`table.size === 0`).
    // `safeSignalProcessGroup` must refuse and retain the live hidden descendant in BOTH stages.
    const childPidFileB = join(base, "r61b-child.pid");
    const childSigFileB = join(base, "r61b-child.sig");
    const launcherB = spawn(
      "python3",
      [
        "-c",
        `import os, subprocess, sys, time
subprocess.Popen(
    [
        sys.executable,
        "-c",
        "import os, signal, time\\n"
        "def on_sig(s, f): open(" + repr(${JSON.stringify(childSigFileB)}) + ", 'a').write(str(s) + '\\\\n')\\n"
        "signal.signal(signal.SIGTERM, on_sig)\\n"
        "open(" + repr(${JSON.stringify(childPidFileB)}) + ", 'w').write(str(os.getpid()))\\n"
        "time.sleep(20)\\n",
    ],
    env=dict(os.environ),
    stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL,
)
while not os.path.exists(${JSON.stringify(childPidFileB)}):
    time.sleep(0.02)
`,
      ],
      {
        cwd: tmpdir(),
        env: { PATH: process.env.PATH ?? "/usr/bin:/bin", [RUN_TOKEN_ENV]: "tok-mine-r61b" },
        detached: true,
        stdio: "ignore",
      },
    );
    const pgidB = launcherB.pid;
    await new Promise((resolve) => launcherB.once("exit", resolve));
    for (let i = 0; i < 120 && !existsSync(childPidFileB); i++) await new Promise((r) => setTimeout(r, 25));
    const childPidB = Number.parseInt(readFileSync(childPidFileB, "utf8").trim(), 10);
    pidGuard.track(childPidB);

    const procB = join(base, "proc-b");
    mkdirSync(join(procB, "1"), { recursive: true });
    writeFileSync(join(procB, "1", "stat"), "1 (init) S 0 1 1 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 1 0 0\n");
    mkdirSync(join(procB, String(pgidB)), { recursive: true });
    writeFileSync(join(procB, String(pgidB), "stat"), `${pgidB} (leader) Z 1 ${pgidB} ${pgidB} 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`);
    symlinkSync(`/proc/${childPidB}`, join(procB, String(childPidB)));
    const treeB = trackTree(pgidB, 5000, { procRoot: procB, runToken: "tok-mine-r61b" });
    assert.equal(treeB.rootStart, "100");
    assert.equal(treeB.hadRootEnv(), false);
    assert.equal(treeB.hadUnverifiedGroup(), false);
    assert.ok(treeB.getTrackedEntries().some((e) => e.pid === childPidB), "B: trackTree must record token-verified descendant");

    // Stage 1: hide descendant while zombie leader (`state === "Z"`, start = "100") stays visible.
    rmSync(join(procB, String(childPidB)), { force: true });
    const sigB1 = safeSignalProcessGroup(pgidB, "SIGTERM", { start: "100", runToken: "tok-mine-r61b", tree: treeB, procRoot: procB });
    assert.equal(sigB1.signaled, false, `B1: must not signal: ${JSON.stringify(sigB1)}`);
    assert.equal(sigB1.refused, true, `B1: zombie leader with hidden tracked descendant must refuse: ${JSON.stringify(sigB1)}`);
    assert.ok(sigB1.remaining.includes(childPidB), `B1: remaining must retain childPidB: ${JSON.stringify(sigB1)}`);
    assert.equal(existsSync(childSigFileB), false);

    // Stage 2: remove zombie leader and PID 1 (`table.size === 0`) while leader is dead and descendant is still live.
    rmSync(join(procB, String(pgidB)), { recursive: true, force: true });
    rmSync(join(procB, "1"), { recursive: true, force: true });
    const sigB2 = safeSignalProcessGroup(pgidB, "SIGTERM", { start: "100", runToken: "tok-mine-r61b", tree: treeB, procRoot: procB });
    assert.equal(sigB2.signaled, false, `B2: must not signal: ${JSON.stringify(sigB2)}`);
    assert.equal(sigB2.refused, true, `B2: empty /proc with hidden tracked descendant must refuse: ${JSON.stringify(sigB2)}`);
    assert.ok(sigB2.remaining.includes(childPidB), `B2: remaining must retain childPidB: ${JSON.stringify(sigB2)}`);
    assert.equal(existsSync(childSigFileB), false);

    // Stage 3: `cleanupProcessesUnder(..., { allowBlindGroupFallback: true })` under empty `/proc` when a `fromTree`
    // descendant forces `hasUnverifiableTrackedLive` to suppress `killGroup(pgidB)` must still report `pgidB` via `groupAlive`.
    const cleanB = await cleanupProcessesUnder(null, {
      trackedPids: [
        { pid: pgidB, start: "100", freshGroup: true },
        { pid: childPidB, start: "101", freshGroup: true, fromTree: true, hadEnv: true },
      ],
      runTokens: ["tok-mine-r61b"],
      allowBlindGroupFallback: true,
      procRoot: procB,
    });
    assert.ok(cleanB.remaining.includes(pgidB), `B3: suppressed empty-/proc fallback group must report live pgidB: ${JSON.stringify(cleanB)}`);
    assert.ok(cleanB.remaining.includes(childPidB), `B3: must also report live childPidB: ${JSON.stringify(cleanB)}`);
    assert.equal(existsSync(childSigFileB), false);

    treeB.stop();
    await pidGuard.terminate(childPidB);
  } finally {
    pidGuard.cleanupAll();
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
  }
});
