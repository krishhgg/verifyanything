// The state lock's timeout judges the holder, not the waiter. A va call that waits behind other live
// calls, each holding the lock briefly, keeps waiting; it gives up, and suggests deleting the lock, only
// when one holder has kept it for the whole timeout.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/**
 * A process that holds the state lock for `ms`, or until it is killed when `ms` is undefined: with `turns`,
 * it hands the lock to a new owner every `turns` ms without ever freeing it, as live calls taking turns do;
 * without, one owner keeps it.
 */
function holder(lock: string, ms: number | undefined, turns?: number): ChildProcess {
  const script = `
    const fs = require("node:fs");
    const write = (n) => { fs.writeFileSync(${JSON.stringify(lock)} + ".tmp", JSON.stringify({ pid: process.pid, host: require("node:os").hostname(), at: new Date().toISOString(), id: "turn" + n })); fs.renameSync(${JSON.stringify(lock)} + ".tmp", ${JSON.stringify(lock)}); };
    let n = 0;
    write(n);
    process.stdout.write("held\\n");
    const t = ${turns ?? 0} ? setInterval(() => write(++n), ${turns ?? 0}) : undefined;
    if (${ms ?? 0}) setTimeout(() => { if (t) clearInterval(t); fs.rmSync(${JSON.stringify(lock)}, { force: true }); process.exit(0); }, ${ms ?? 0});
    else setInterval(() => {}, 60_000);
  `;
  return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
}

const held = (p: ChildProcess): Promise<void> => new Promise((ok) => p.stdout!.once("data", () => ok()));
const exited = (p: ChildProcess): Promise<void> => new Promise((ok) => (p.exitCode !== null ? ok() : p.once("exit", () => ok())));

/** va note, waiting for the state lock with the given timeouts. */
function note(repo: string, env: Record<string, string>): { code: number | null; err: string; ms: number } {
  const started = Date.now();
  const r = spawnSync(process.execPath, [CLI, "note", "--kind", "note", "waited"], { cwd: repo, encoding: "utf8", env: { ...process.env, ...env } });
  return { code: r.status, err: r.stderr, ms: Date.now() - started };
}

describe("waiting for the state lock", () => {
  it("keeps waiting behind live calls that take turns holding it, past the one-holder timeout", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    mkdirSync(join(repo, ".verify", "runs"), { recursive: true });
    const lock = join(repo, ".verify", "runs", "state.lock");
    // A turn every 100 ms against a 1 s timeout: a busy machine would have to stall the holder for most of
    // a second before the waiter could see one holder keep the lock for the whole timeout.
    const p = holder(lock, 3000, 100);
    await held(p);
    const r = note(repo, { VA_LOCK_TIMEOUT_MS: "1000" });
    await exited(p);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.ms).toBeGreaterThan(2000);
    expect(existsSync(lock)).toBe(false);
  });

  it("gives up when one live holder keeps it past the timeout, and names that holder", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    mkdirSync(join(repo, ".verify", "runs"), { recursive: true });
    const lock = join(repo, ".verify", "runs", "state.lock");
    // Held until the test kills it, so a waiter that starts late on a busy machine still finds it held.
    const p = holder(lock, undefined);
    await held(p);
    const r = note(repo, { VA_LOCK_TIMEOUT_MS: "500" });
    p.kill();
    await exited(p);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain(`Another va process (pid ${p.pid}) has held ${lock} for over 1s. If no agent or va command is working in this repo, delete`);
  });

  it("gives up behind calls that keep taking turns past the overall bound, and says nothing is stuck", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    mkdirSync(join(repo, ".verify", "runs"), { recursive: true });
    const lock = join(repo, ".verify", "runs", "state.lock");
    // Turns as in the first test, kept up until the test kills the holder.
    const p = holder(lock, undefined, 100);
    await held(p);
    const r = note(repo, { VA_LOCK_TIMEOUT_MS: "1000", VA_LOCK_WAIT_MS: "2500" });
    p.kill();
    await exited(p);
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("Other va calls kept");
    expect(r.err).toContain("Nothing is stuck: retry once fewer agents or va commands are working in this repo.");
    expect(r.err).not.toContain("delete");
  });
});
