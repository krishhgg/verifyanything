import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, currentRunId, loadRun, readEntries, startRun } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// Writes <dir>/<pass> when it starts, waits while <dir>/<pass>-hold exists, and fails when a.txt holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
const pass = fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, pass), "");
const until = Date.now() + 30000;
while (fs.existsSync(path.join(dir, pass + "-hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? 1 : 0);
`;

function setup(): { repo: string; dir: string; command: string } {
  const repo = makeRepo({ "a.txt": "a original\n" });
  const dir = tempDir("va-gate-");
  writeFileSync(join(dir, "gate.cjs"), GATE);
  return { repo, dir, command: `node "${join(dir, "gate.cjs")}" "${dir}"` };
}

async function reached(file: string): Promise<void> {
  const until = Date.now() + 30_000;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("a run closed while a check runs", () => {
  it("gets no entry after its report; the result goes to the new run, marked", async () => {
    const { repo, dir, command } = setup();
    const first = currentRun(repo).runId;
    writeFileSync(join(dir, "clean-hold"), "");
    const pending = runAndRecord(repo, { command, name: "slow" });
    await reached(join(dir, "clean"));
    const report = buildReport(repo, { close: true });
    rmSync(join(dir, "clean-hold"));
    const entry = await pending;
    const second = currentRunId(repo)!;
    expect(second).not.toBe(first);
    expect(readEntries(loadRun(repo, first)!).map((e) => e.id)).not.toContain(entry.id);
    expect(readFileSync(report.path, "utf8")).toBe(report.markdown);
    expect(readEntries(loadRun(repo, second)!).map((e) => e.id)).toContain(entry.id);
    expect(entry.startedIn).toBe(first);
    expect(existsSync(join(repo, ".verify", "runs", second, entry.result.stdout))).toBe(true);
  });

  // During the clean pass: while the break is on disk a report refuses (below).
  it("sends a can-fail entry and its outputs to the new run too", async () => {
    const { repo, dir, command } = setup();
    const first = currentRun(repo).runId;
    writeFileSync(join(dir, "clean-hold"), "");
    const pending = checkCanFail(repo, { command, edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await reached(join(dir, "clean"));
    buildReport(repo, { close: true });
    rmSync(join(dir, "clean-hold"));
    const { entry, explanation } = await pending;
    const second = currentRunId(repo)!;
    expect(entry.verdict).toBe("can-fail");
    expect(readEntries(loadRun(repo, first)!).map((e) => e.id)).not.toContain(entry.id);
    expect(readEntries(loadRun(repo, second)!).map((e) => e.id)).toContain(entry.id);
    expect(entry.startedIn).toBe(first);
    expect(existsSync(join(repo, ".verify", "runs", second, entry.clean.stdout))).toBe(true);
    expect(existsSync(join(repo, ".verify", "runs", second, entry.broken!.stdout))).toBe(true);
    expect(explanation).toMatch(new RegExp(`Run ${first} was closed while this ran, so this result is in run ${second}\\.`));
  });

  it("refuses a report, a close, and a new run while a can-fail break is on disk, and changes nothing", async () => {
    const { repo, dir, command } = setup();
    const first = currentRun(repo);
    writeFileSync(join(dir, "broken-hold"), "");
    const pending = checkCanFail(repo, { command, edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await reached(join(dir, "broken"));
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    const refusal = /A can-fail run \(pid \d+[^)]*\) has a break on disk in this repo, so a report now would describe the broken files as the code it checked\./;
    expect(() => buildReport(repo)).toThrow(refusal);
    expect(() => buildReport(repo, { close: true, findings: ["a finding"] })).toThrow(refusal);
    expect(() => startRun(repo)).toThrow(refusal);
    expect(currentRunId(repo)).toBe(first.runId);
    expect(loadRun(repo, first.runId)!.closed).toBeUndefined();
    expect(existsSync(join(first.dir, "REPORT.md"))).toBe(false);
    expect(readEntries(first)).toEqual([]);
    rmSync(join(dir, "broken-hold"));
    expect((await pending).entry.verdict).toBe("can-fail");
    expect(buildReport(repo, { close: true }).markdown).toContain("a.txt");
  });

  it("va run of a slow command, then va report --close: the closed run's report stays complete", async () => {
    const { repo, dir } = setup();
    const cli = join(import.meta.dirname, "..", "dist", "cli.js");
    const env = { ...process.env, NO_COLOR: "1" };
    spawnSync(process.execPath, [cli, "new-run"], { cwd: repo, env });
    const first = currentRunId(repo)!;
    const hold = join(dir, "clean-hold");
    writeFileSync(hold, "");
    const run = spawn(process.execPath, [cli, "run", "--", "node", join(dir, "gate.cjs"), dir], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    run.stdout.on("data", (d: Buffer) => (out += d.toString()));
    const exited = new Promise((r) => run.on("close", r));
    try {
      await reached(join(dir, "clean"));
      expect(spawnSync(process.execPath, [cli, "report", "--close"], { cwd: repo, env }).status).toBe(0);
    } finally {
      rmSync(hold, { force: true });
      await exited;
    }
    expect(readEntries(loadRun(repo, first)!)).toEqual([]);
    expect(readEntries(currentRun(repo)).map((e) => e.type)).toEqual(["check"]);
    expect(out).toMatch(new RegExp(`Run ${first} was closed while this ran, so this result is in run ${currentRunId(repo)}\\.`));
  });
});
