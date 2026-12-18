import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadRegistry, recordFailFirst, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

// Two agents in one repo run two MCP servers, and a person may run va beside them. These tests start
// real processes at the same moment and check that none of their writes is lost.

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "dist", "cli.js");

afterAll(cleanupTemp);

function va(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): Promise<{ code: number | null; err: string }> {
  return new Promise((done) => {
    const p = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: "1", ...env } });
    let err = "";
    p.stderr.on("data", (d: Buffer) => (err += d.toString()));
    p.on("close", (code) => done({ code, err }));
  });
}

const runsDir = (repo: string): string => join(repo, ".verify", "runs");
const currentRunDir = (repo: string): string => join(runsDir(repo), readFileSync(join(runsDir(repo), "CURRENT"), "utf8").trim());

describe("concurrent writes", () => {
  it("keeps every check when two MCP servers register checks at once", async () => {
    const repo = makeRepo({ "README.md": "x\n" });
    const clients: Client[] = [];
    try {
      for (let i = 0; i < 2; i++) {
        const client = new Client({ name: `agent-${i}`, version: "0" });
        await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
        clients.push(client);
      }
      const ids = Array.from({ length: 60 }, (_, i) => `check-${i}`);
      const results = await Promise.all(ids.map((id, i) => clients[i % 2]!.callTool({ name: "register_check", arguments: { id, lane: "unit", command: "true" } })));
      expect(results.filter((r) => r.isError).map((r) => (r.content as { text: string }[])[0]!.text)).toEqual([]);
      expect(loadRegistry(repo).checks.map((c) => c.id).sort()).toEqual([...ids].sort());
    } finally {
      for (const c of clients) await c.close();
    }
  });

  it("puts notes from parallel va calls into one run", async () => {
    const repo = makeRepo({ "README.md": "x\n" });
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => va(repo, ["note", `note ${i}`])));
    expect(results.filter((r) => r.code !== 0)).toEqual([]);
    expect(readdirSync(runsDir(repo), { withFileTypes: true }).filter((d) => d.isDirectory())).toHaveLength(1);
    expect(readdirSync(join(currentRunDir(repo), "entries"))).toHaveLength(12);
  });

  it("keeps every artifact when parallel calls attach files with the same label", async () => {
    // Worker threads that start together on a barrier hit the gap between counting and copying far
    // more often than processes that start a few milliseconds apart.
    const repo = makeRepo({ "README.md": "x\n" });
    const evidence = pathToFileURL(join(ROOT, "dist", "core", "evidence.js")).href;
    const run = (await import(evidence)).startRun(repo) as { dir: string };
    const workers = 8;
    const barrier = new SharedArrayBuffer(4);
    const code = `
      const { workerData } = require("node:worker_threads");
      import(workerData.evidence).then((m) => {
        const ready = new Int32Array(workerData.barrier);
        if (Atomics.add(ready, 0, 1) + 1 >= workerData.workers) {
          Atomics.notify(ready, 0);
        } else {
          while (true) {
            const v = Atomics.load(ready, 0);
            if (v >= workerData.workers) break;
            Atomics.wait(ready, 0, v);
          }
        }
        for (const path of workerData.files) m.recordArtifact(workerData.repo, { path, label: "screen" });
      });`;
    await Promise.all(
      Array.from({ length: workers }, (_, w) => {
        const files = Array.from({ length: 5 }, (_, i) => {
          const f = join(repo, `shot-${w}-${i}.txt`);
          writeFileSync(f, `bytes of shot-${w}-${i}.txt\n`);
          return f;
        });
        return new Promise((done, fail) => {
          const worker = new Worker(code, { eval: true, workerData: { barrier, workers, evidence, repo, files } });
          worker.on("error", fail);
          worker.on("exit", done);
        });
      }),
    );
    const entries = readdirSync(join(run.dir, "entries")).map((e) => JSON.parse(readFileSync(join(run.dir, "entries", e), "utf8")) as { path: string; source: string });
    expect(entries).toHaveLength(40);
    expect(new Set(entries.map((a) => a.path)).size).toBe(40);
    for (const a of entries) expect(readFileSync(join(run.dir, a.path), "utf8")).toBe(`bytes of ${a.source}\n`);
  }, 120_000);

  it("does not record a fail-first proof on a command that changed while the check ran", () => {
    const repo = makeRepo({ "README.md": "x\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm test" });
    // can-fail read "npm test" and started running it; meanwhile someone changed the command.
    upsertCheck(repo, { id: "unit", lane: "unit", command: "npm run test:all" });
    recordFailFirst(repo, "unit", { at: new Date().toISOString(), break: "the rule is removed" }, { command: "npm test" });
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    recordFailFirst(repo, "unit", { at: new Date().toISOString(), break: "the rule is removed" }, { command: "npm run test:all" });
    expect(loadRegistry(repo).checks[0]!.failFirst?.break).toBe("the rule is removed");
  });
});

describe("the state lock", () => {
  it("takes over a lock left by a process that died", async () => {
    const repo = makeRepo({ "README.md": "x\n" });
    const dead = spawn(process.execPath, ["-e", ""]);
    await new Promise((done) => dead.on("close", done));
    mkdirSync(runsDir(repo), { recursive: true });
    const lock = join(runsDir(repo), "state.lock");
    writeFileSync(lock, JSON.stringify({ pid: dead.pid, host: hostname(), at: new Date().toISOString() }));
    const r = await va(repo, ["checks", "add", "unit", "--lane", "unit", "--", "true"], { VA_LOCK_TIMEOUT_MS: "3000" });
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["unit"]);
  });

  it("waits for a live holder, then stops with an error that says what to do", async () => {
    const repo = makeRepo({ "README.md": "x\n" });
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]);
    try {
      mkdirSync(runsDir(repo), { recursive: true });
      writeFileSync(join(runsDir(repo), "state.lock"), JSON.stringify({ pid: holder.pid, host: hostname(), at: new Date().toISOString() }));
      const r = await va(repo, ["checks", "add", "unit", "--lane", "unit", "--", "true"], { VA_LOCK_TIMEOUT_MS: "500" });
      expect(r.code).not.toBe(0);
      expect(r.err).toMatch(/state\.lock/);
      expect(existsSync(join(repo, ".verify", "checks.json"))).toBe(false);
    } finally {
      holder.kill();
    }
  });
});
