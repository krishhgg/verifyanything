// `va report --close` writes a run's report and starts the next run. Nothing may land in the closed run
// after its report: not a note, an artifact, or a va same result. And --close closes the run it reports,
// never a different one.
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { checkDeterminism } from "../src/core/determinism.js";
import { currentRun, currentRunId, loadRun, readEntries, recordArtifact, recordNote, startRun, withStateLock } from "../src/core/evidence.js";
import { buildReport, closeLine, renderReport } from "../src/core/report.js";
import { runAndRecord } from "../src/core/checks.js";
import { planPublish } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const ROOT = join(import.meta.dirname, "..");

/**
 * Records a note or an artifact from another thread while this one is inside report --close: after the
 * report read the entries, before the next run starts. Returns the closed run, its report, and the next run.
 */
async function recordDuringClose(repo: string, kind: "note" | "artifact"): Promise<{ closed: string; reported: number; next: string }> {
  const flags = new Int32Array(new SharedArrayBuffer(8)); // [0] go, [1] done
  const code = `
    const { workerData } = require("node:worker_threads");
    const flags = new Int32Array(workerData.flags);
    Atomics.wait(flags, 0, 0);
    import(workerData.evidence).then((m) => {
      if (workerData.kind === "note") m.recordNote(workerData.repo, "not-verified", "Safari during close");
      else m.recordArtifact(workerData.repo, { path: "shot.png", label: "Shot during close" });
      Atomics.store(flags, 1, 1);
      Atomics.notify(flags, 1);
    });`;
  const worker = new Worker(code, {
    eval: true,
    workerData: { flags: flags.buffer, evidence: pathToFileURL(join(ROOT, "dist", "core", "evidence.js")).href, repo, kind },
  });
  const exited = new Promise((done, fail) => {
    worker.on("error", fail);
    worker.on("exit", done);
  });
  await new Promise((r) => setTimeout(r, 200)); // let the worker load and wait for the signal
  const closed = currentRun(repo);
  let reported = 0;
  // What buildReport does with close, holding the state lock throughout.
  withStateLock(repo, () => {
    reported = readEntries(closed).length;
    writeFileSync(join(closed.dir, "REPORT.md"), renderReport(closed, readEntries(closed)));
    Atomics.store(flags, 0, 1);
    Atomics.notify(flags, 0);
    // Without the lock the other thread writes now, into the run whose report is written.
    Atomics.wait(flags, 1, 0, 1500);
    startRun(repo);
  });
  await exited;
  return { closed: closed.runId, reported, next: currentRunId(repo)! };
}

describe("a run closed by report --close", () => {
  for (const kind of ["note", "artifact"] as const) {
    it(`gets no ${kind} after its report; the ${kind} goes to the next run`, async () => {
      const repo = makeRepo({ "shot.png": "png" });
      recordNote(repo, "note", "before the close");
      const { closed, reported, next } = await recordDuringClose(repo, kind);
      expect(readEntries(loadRun(repo, closed)!)).toHaveLength(reported);
      expect(readEntries(loadRun(repo, next)!).map((e) => e.type)).toEqual([kind]);
    });
  }

  it("gets no va same result after its report; the result and its outputs go to the next run, marked", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-gate-");
    // The first run waits while the hold file exists.
    writeFileSync(join(dir, "gate.cjs"), `const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
fs.writeFileSync(path.join(dir, "started"), "");
const until = Date.now() + 30000;
while (fs.existsSync(path.join(dir, "hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
console.log("frame 1 hash ab12");`);
    writeFileSync(join(dir, "hold"), "");
    const first = currentRun(repo).runId;
    const pending = checkDeterminism(repo, { commands: [`node "${join(dir, "gate.cjs")}" "${dir}"`], times: 2 });
    const until = Date.now() + 30_000;
    while (!existsSync(join(dir, "started")) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    buildReport(repo, { close: true });
    rmSync(join(dir, "hold"));
    const entry = await pending;
    const second = currentRunId(repo)!;
    expect(second).not.toBe(first);
    expect(readEntries(loadRun(repo, first)!).map((e) => e.id)).not.toContain(entry.id);
    expect(readEntries(loadRun(repo, second)!).map((e) => e.id)).toContain(entry.id);
    expect(entry.startedIn).toBe(first);
    for (const r of entry.runs) expect(existsSync(join(repo, ".verify", "runs", second, r.result.stdout))).toBe(true);
  });
});

describe("va same output", () => {
  it("is saved as each run finishes, not held in memory until the last one", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-gate-");
    // The first run prints and exits. The second waits while the hold file exists.
    writeFileSync(join(dir, "gate.cjs"), `const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2], count = path.join(dir, "count");
const n = fs.existsSync(count) ? Number(fs.readFileSync(count, "utf8")) + 1 : 1;
fs.writeFileSync(count, String(n));
if (n === 2) {
  fs.writeFileSync(path.join(dir, "second"), "");
  const until = Date.now() + 30000;
  while (fs.existsSync(path.join(dir, "hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
console.log("frame 1 hash ab12 run " + n);`);
    writeFileSync(join(dir, "hold"), "");
    const run = currentRun(repo);
    const pending = checkDeterminism(repo, { commands: [`node "${join(dir, "gate.cjs")}" "${dir}"`], times: 2 });
    const until = Date.now() + 30_000;
    while (!existsSync(join(dir, "second")) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const saved = readdirSync(join(run.dir, "output")).filter((f) => f.endsWith(".stdout.txt"));
    expect(saved).toHaveLength(1);
    expect(readFileSync(join(run.dir, "output", saved[0]!), "utf8")).toContain("frame 1 hash ab12 run 1");
    rmSync(join(dir, "hold"));
    const entry = await pending;
    expect(entry.runs[0]!.result.stdout).toBe(`output/${saved[0]}`);
  });
});

describe("report --close", () => {
  it("closes only the run it reports: an older run's report leaves the current run open", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "note", "old run");
    const old = currentRunId(repo)!;
    startRun(repo);
    const current = currentRunId(repo)!;
    recordNote(repo, "not-verified", "checkout flow not driven");

    const r = buildReport(repo, { runId: old, close: true });
    expect(r.next).toBeUndefined();
    expect(currentRunId(repo)).toBe(current);
    expect(buildReport(repo).markdown).toContain("- checkout flow not driven");

    const closing = buildReport(repo, { close: true });
    expect(closing.run.runId).toBe(current);
    expect(closing.next).toBe(currentRunId(repo));
    expect(closing.next).not.toBe(current);
  });

  it("lists a gap or finding once, however many times the same report is asked for", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const opts = { notVerified: ["Safari not tested"], findings: ["Coupon total off by one cent"] };
    buildReport(repo, opts);
    recordArtifact(repo, { path: "a.txt", label: "server log" });
    recordNote(repo, "not-verified", "Safari not tested");
    const md = buildReport(repo, opts).markdown;
    expect(md.match(/Safari not tested/g)).toHaveLength(1);
    expect(md.match(/Coupon total off by one cent/g)).toHaveLength(1);
    expect(readEntries(currentRun(repo)).filter((e) => e.type === "note")).toHaveLength(3);
  });

  it("called again right after a close, adds the gap to the run it just reported and closes nothing, so publish still pushes the results", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    fakeGitHub(repo);
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    const first = buildReport(repo, { close: true });
    const next = currentRunId(repo)!;
    expect(first.next).toBe(next);

    const again = buildReport(repo, { close: true, notVerified: ["Did not test on Windows"] });
    expect(again.run.runId).toBe(first.run.runId);
    expect(again.markdown).toContain("| unit: `node -e 0` | pass |");
    expect(again.markdown).toContain("- Did not test on Windows");
    expect(again.next).toBeUndefined();
    expect(currentRunId(repo)).toBe(next);
    expect(readEntries(loadRun(repo, next)!)).toEqual([]);
    expect(closeLine(again, true)).toBe(`Run ${next} has no evidence yet, so this is the report of run ${first.run.runId}, which the last close closed, and publishing publishes it. New evidence goes to run ${next}.`);
    expect(planPublish(repo).runId).toBe(first.run.runId);

    // Once the new run has evidence, a report is of it again.
    recordNote(repo, "note", "next change");
    expect(buildReport(repo).run.runId).toBe(next);
  });
});
