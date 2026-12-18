// A check run (va run, run_check, va affected --run, va same, check_determinism) and a can-fail run in the
// same repo. A check that is running when can-fail starts must not see the break, and a check that starts
// while can-fail is active, or after a killed run left its break, must refuse. specs/can-fail/CanFail.tla
// models this as ChecksIsolated.
import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import { checkDeterminism } from "../src/core/determinism.js";
import { CommandCancelled, withCancel } from "../src/core/exec.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { cleanupTemp, expectKilled, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

// node gate.cjs <dir> <tag>: writes <dir>/<tag>-<pass> when it starts, where pass is clean or broken by what
// a.txt holds then, and waits while <dir>/<tag>-<pass>-hold exists. Then it reads a.txt again, prints it,
// and fails if it holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const [dir, tag] = process.argv.slice(2);
const pass = fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, tag + "-" + pass), "");
const until = Date.now() + 30000;
while (fs.existsSync(path.join(dir, tag + "-" + pass + "-hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
const now = fs.readFileSync("a.txt", "utf8");
process.stdout.write(now);
process.exit(now.includes("BROKEN") ? 1 : 0);
`;

function setup(): { repo: string; dir: string; gate: (tag: string) => string } {
  const repo = makeRepo({ "a.txt": "a original\n" });
  const dir = tempDir("va-overlap-");
  writeFileSync(join(dir, "gate.cjs"), GATE);
  return { repo, dir, gate: (tag) => `node "${join(dir, "gate.cjs")}" "${dir}" ${tag}` };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function reached(file: string): Promise<void> {
  const until = Date.now() + 30_000;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await sleep(20);
  }
}

/** Gives can-fail time to plant its break, if it would: until <dir>/cf-broken appears or `ms` pass. */
async function settle(dir: string, ms = 1500): Promise<void> {
  const until = Date.now() + ms;
  while (Date.now() < until && !existsSync(join(dir, "cf-broken"))) await sleep(20);
}

function hold(dir: string, name: string): void {
  writeFileSync(join(dir, `${name}-hold`), "");
}

function release(dir: string, name: string): void {
  rmSync(join(dir, `${name}-hold`), { force: true });
}

function child(cwd: string, args: string[], env: Record<string, string> = {}): { pid: number; done: Promise<{ code: number | null; out: string; err: string }> } {
  const c = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: "1", ...env } });
  let out = "";
  let err = "";
  c.stdout.on("data", (d: Buffer) => (out += d.toString()));
  c.stderr.on("data", (d: Buffer) => (err += d.toString()));
  return { pid: c.pid!, done: new Promise((r) => c.on("close", (code) => r({ code, out, err }))) };
}

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const BREAK = [{ file: "a.txt", find: "original", replace: "BROKEN" }];

describe("a check that is running when can-fail starts", () => {
  it("is waited for in the same process, as parallel run_check and check_can_fail calls are", async () => {
    const { repo, dir, gate } = setup();
    upsertCheck(repo, { id: "cf", lane: "unit", command: gate("cf") });
    hold(dir, "run-clean");
    hold(dir, "cf-broken");
    const run = runAndRecord(repo, { command: gate("run"), name: "suite" });
    await reached(join(dir, "run-clean"));
    const proof = checkCanFail(repo, { checkId: "cf", edits: BREAK });
    await settle(dir);
    expect(existsSync(join(dir, "cf-broken")), "can-fail planted its break while the check ran").toBe(false);
    release(dir, "run-clean");
    const entry = await run;
    expect(entry.result.passed).toBe(true);
    release(dir, "cf-broken");
    expect((await proof).entry.verdict).toBe("can-fail");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
  });

  it("is waited for when va run and va can-fail are separate processes, and can-fail says it is waiting", async () => {
    const { repo, dir, gate } = setup();
    upsertCheck(repo, { id: "suite", lane: "unit", command: gate("run") });
    upsertCheck(repo, { id: "cf", lane: "unit", command: gate("cf") });
    hold(dir, "run-clean");
    hold(dir, "cf-broken");
    const run = child(repo, ["run", "--check", "suite"]);
    await reached(join(dir, "run-clean"));
    const proof = child(repo, ["can-fail", "--check", "cf", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN"]);
    await settle(dir, 2500);
    expect(existsSync(join(dir, "cf-broken")), "can-fail planted its break while va run ran").toBe(false);
    release(dir, "run-clean");
    const r = await run.done;
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/pass suite/);
    release(dir, "cf-broken");
    const p = await proof.done;
    expect(p.code, p.err).toBe(0);
    expect(p.err).toMatch(new RegExp(`Waiting for a check run to finish before the break: pid ${run.pid}, check suite`));
  });

  it("is waited for through a whole va affected --run, not only the check running at that moment", async () => {
    const { repo, dir, gate } = setup();
    upsertCheck(repo, { id: "one", lane: "unit", command: gate("one") });
    upsertCheck(repo, { id: "two", lane: "unit", command: gate("two") });
    upsertCheck(repo, { id: "cf", lane: "unit", command: gate("cf") });
    hold(dir, "one-clean");
    hold(dir, "two-clean");
    hold(dir, "cf-broken");
    // cf has no covers either, so affected runs it first, on the unbroken code, and it passes.
    const affected = child(repo, ["affected", "--run"]);
    await reached(join(dir, "one-clean"));
    const proof = checkCanFail(repo, { checkId: "cf", edits: BREAK });
    release(dir, "one-clean");
    // Between one and two, can-fail must not get in.
    await reached(join(dir, "two-clean"));
    await settle(dir);
    release(dir, "two-clean");
    release(dir, "cf-broken");
    const a = await affected.done;
    expect(a.code, a.out + a.err).toBe(0);
    expect(a.err).not.toMatch(/can-fail run/);
    expect((await proof).entry.verdict).toBe("can-fail");
  });

  it("is waited for when it is va same", async () => {
    const { repo, dir, gate } = setup();
    upsertCheck(repo, { id: "cf", lane: "unit", command: gate("cf") });
    hold(dir, "same-clean");
    hold(dir, "cf-broken");
    const same = checkDeterminism(repo, { commands: [gate("same")], times: 2 });
    await reached(join(dir, "same-clean"));
    const proof = checkCanFail(repo, { checkId: "cf", edits: BREAK });
    await settle(dir);
    release(dir, "same-clean");
    const e = await same;
    expect(e.verdict, e.reason).toBe("deterministic");
    release(dir, "cf-broken");
    expect((await proof).entry.verdict).toBe("can-fail");
  });

  it("does not hold up can-fail once its process was killed", async () => {
    const { repo, dir, gate } = setup();
    hold(dir, "run-clean");
    const run = child(repo, ["run", "--", gate("run")]);
    await reached(join(dir, "run-clean"));
    process.kill(run.pid, "SIGKILL");
    await run.done;
    // The killed va left its command running in its own process group; let it end.
    release(dir, "run-clean");
    const checks = join(repo, ".verify", "can-fail.lock", "checks");
    expect(readdirSync(checks).filter((f) => f.endsWith(".json"))).toHaveLength(1);
    const res = await checkCanFail(repo, { command: "grep -q original a.txt", edits: BREAK });
    expect(res.entry.verdict).toBe("can-fail");
    expect(readdirSync(checks).filter((f) => f.endsWith(".json"))).toHaveLength(0);
  });
});

describe("parallel MCP tool calls in one server", () => {
  async function connect(repo: string): Promise<Client> {
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    return client;
  }
  const text = (r: unknown): string => (r as { content: { text: string }[] }).content[0]!.text;

  it("check_can_fail waits for a whole run_affected_checks call", async () => {
    const { repo, dir, gate } = setup();
    hold(dir, "one-clean");
    hold(dir, "two-clean");
    hold(dir, "cf-broken");
    const client = await connect(repo);
    try {
      for (const id of ["one", "two"]) await client.callTool({ name: "register_check", arguments: { id, lane: "unit", command: gate(id) } });
      const affected = client.callTool({ name: "run_affected_checks", arguments: {} });
      await reached(join(dir, "one-clean"));
      const proof = client.callTool({ name: "check_can_fail", arguments: { command: gate("cf"), edits: BREAK } });
      release(dir, "one-clean");
      await reached(join(dir, "two-clean"));
      await settle(dir);
      expect(existsSync(join(dir, "cf-broken")), "check_can_fail planted its break during run_affected_checks").toBe(false);
      release(dir, "two-clean");
      const results = JSON.parse(text(await affected)) as { results: { id: string; passed: boolean }[] };
      expect(results.results.map((r) => [r.id, r.passed])).toEqual([["one", true], ["two", true]]);
      release(dir, "cf-broken");
      expect(JSON.parse(text(await proof)).verdict).toBe("can-fail");
    } finally {
      await client.close();
    }
  });

  it("a check_can_fail call cancelled while it waits plants nothing and releases the lock", async () => {
    const { repo, dir, gate } = setup();
    hold(dir, "run-clean");
    const client = await connect(repo);
    const lockFile = join(repo, ".verify", "can-fail.lock", "1.json");
    const lockState = (): string | undefined => {
      try {
        return (JSON.parse(readFileSync(lockFile, "utf8")) as { state?: string }).state;
      } catch {
        return undefined;
      }
    };
    try {
      const run = client.callTool({ name: "run_check", arguments: { command: gate("run"), name: "suite" } });
      await reached(join(dir, "run-clean"));
      const ac = new AbortController();
      const proof = client.callTool({ name: "check_can_fail", arguments: { command: gate("cf"), edits: BREAK } }, undefined, { signal: ac.signal }).catch((e: Error) => e);
      // Wait until check_can_fail actually holds the lock and is waiting on run_check (Windows PowerShell probes can take >500ms).
      const tookAt = Date.now() + 15_000;
      while (lockState() !== "running" && Date.now() < tookAt) await sleep(25);
      expect(lockState(), "check_can_fail must take the lock before cancellation").toBe("running");
      ac.abort("cancelled by the person");
      expect(await proof).toBeInstanceOf(Error);
      // Wait for the server to finish cancelling and release the lock while run_check is still held.
      const freeAt = Date.now() + 15_000;
      while (lockState() !== "done" && Date.now() < freeAt) await sleep(25);
      expect(lockState(), "cancelled check_can_fail must release the lock even while run_check is active").toBe("done");
      release(dir, "run-clean");
      expect(JSON.parse(text(await run)).result.passed).toBe(true);
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
      expect(existsSync(join(dir, "cf-clean"))).toBe(false);
      // The lock is free again: a check run is not refused.
      expect(JSON.parse(text(await client.callTool({ name: "run_check", arguments: { command: "true" } }))).result.passed).toBe(true);
    } finally {
      release(dir, "run-clean");
      await client.close();
    }
  });

  it("aborts immediately without draining, snapshotting, or running when cancelled before waitForCheckRuns finishes", async () => {
    const { repo, dir, gate } = setup();
    const ac = new AbortController();
    ac.abort("already cancelled");
    await expect(withCancel(ac.signal, () => checkCanFail(repo, { command: gate("cf"), edits: BREAK }))).rejects.toBeInstanceOf(CommandCancelled);
    expect(existsSync(join(dir, "cf-clean"))).toBe(false);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    const lock = JSON.parse(readFileSync(join(repo, ".verify", "can-fail.lock", "1.json"), "utf8")) as { id: string; state: string };
    expect(lock.state).toBe("done");
    const runsRoot = join(repo, ".verify", "runs");
    const runId = readFileSync(join(runsRoot, "CURRENT"), "utf8").trim();
    const backupDir = join(runsRoot, runId, `can-fail-${lock.id}`);
    expect(existsSync(join(backupDir, "0.bak"))).toBe(false);
    const traceText = readFileSync(join(backupDir, "trace.ndjson"), "utf8");
    expect(traceText).not.toContain('"step":"drained"');
    expect(traceText).not.toContain('"step":"snapshot"');
  });
});

describe("va same and check_determinism while can-fail has a break on disk", () => {
  it("refuses during a live break in the same process", async () => {
    const { repo, dir, gate } = setup();
    hold(dir, "cf-broken");
    const proof = checkCanFail(repo, { command: gate("cf"), edits: BREAK });
    await reached(join(dir, "cf-broken"));
    try {
      await expect(checkDeterminism(repo, { commands: ["cat a.txt"], times: 2 })).rejects.toThrow(new RegExp(`A can-fail run \\(pid ${process.pid}, .*\\) has a break on disk in this repo`));
    } finally {
      release(dir, "cf-broken");
    }
    expect((await proof).entry.verdict).toBe("can-fail");
    expect((await checkDeterminism(repo, { commands: ["cat a.txt"], times: 2 })).verdict).toBe("deterministic");
  });

  it("refuses va same after a killed run left its break, until va restore", () => {
    const { repo, gate } = setup();
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", gate("cf")], {
      cwd: repo,
      env: { ...process.env, VA_FAULT: "break-file" },
    });
    expectKilled(killed);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    const same = va(repo, "same", "--", "cat", "a.txt");
    expect(same.code).toBe(1);
    expect(same.err).toMatch(/was interrupted and left its break in a\.txt\. Run va restore, then rerun\./);
    expect(existsSync(join(repo, ".verify", "runs"))).toBe(true);
    expect(va(repo, "restore").code).toBe(0);
    expect(va(repo, "same", "--", "cat", "a.txt").code).toBe(0);
  });
});

describe("check registrations", () => {
  it("leave nothing behind after a check passes, fails, or is refused", async () => {
    const { repo, dir, gate } = setup();
    await runAndRecord(repo, { command: "true" });
    await runAndRecord(repo, { command: "false" });
    hold(dir, "cf-broken");
    const proof = checkCanFail(repo, { command: gate("cf"), edits: BREAK });
    await reached(join(dir, "cf-broken"));
    await expect(runAndRecord(repo, { command: "true" })).rejects.toThrow(/has a break on disk/);
    release(dir, "cf-broken");
    await proof;
    const checks = join(repo, ".verify", "can-fail.lock", "checks");
    mkdirSync(checks, { recursive: true });
    expect(readdirSync(checks)).toEqual([]);
  });
});
