// Two can-fail runs in one repo: two agents, or two check_can_fail calls to one MCP server.
// Model: specs/can-fail (properties OneBreakAtATime, PassesIsolated, NoLostContent, RecoverOnlyDead).
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
// A private build, so this file never reads dist/ while another test file rebuilds it.
const OUT = join(ROOT, "node_modules", ".cache", `va-test-concurrency-${process.pid}`);
const CLI = join(OUT, "cli.js");

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.build.json"), "--outDir", OUT], { cwd: ROOT, stdio: "ignore" });
  writeFileSync(join(OUT, "package.json"), '{ "type": "module" }\n');
});
afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
  cleanupTemp();
});

// A check that pauses so the test can act mid-pass. It writes <tag>-clean or <tag>-broken when a pass starts,
// waits while <tag>-<pass>-hold exists, then fails if the file holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const [dir, file, tag] = process.argv.slice(2);
const read = () => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const pass = read().includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, tag + "-" + pass), "");
const hold = path.join(dir, tag + "-" + pass + "-hold");
const until = Date.now() + 30000;
while (fs.existsSync(hold) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(read().includes("BROKEN") ? 1 : 0);
`;

function gate(): { dir: string; command: (file: string, tag: string) => string; hold: (name: string) => void; release: (name: string) => void; reached: (name: string, orExit?: ChildProcess) => Promise<boolean> } {
  const dir = tempDir("va-gate-");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "gate.cjs"), GATE);
  return {
    dir,
    command: (file, tag) => `node "${join(dir, "gate.cjs")}" "${dir}" ${file} ${tag}`,
    hold: (name) => writeFileSync(join(dir, `${name}-hold`), ""),
    release: (name) => rmSync(join(dir, `${name}-hold`), { force: true }),
    // Resolves true when the marker appears, false if the given process exits first.
    reached: async (name, orExit) => {
      const until = Date.now() + 30_000;
      while (!existsSync(join(dir, name))) {
        if (orExit && orExit.exitCode !== null) return false;
        if (Date.now() > until) throw new Error(`timed out waiting for ${name}`);
        await new Promise((r) => setTimeout(r, 20));
      }
      return true;
    },
  };
}

function startCli(cwd: string, args: string[]): { child: ChildProcess; done: Promise<{ code: number | null; signal: string | null; stderr: string }> } {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = "";
  child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
  child.stdout!.resume();
  const done = new Promise<{ code: number | null; signal: string | null; stderr: string }>((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stderr })));
  return { child, done };
}

describe("two can-fail runs in one repo", () => {
  it("never leaves a break behind when the second of two CLI runs is killed", async () => {
    const repo = makeRepo({ "a.txt": "a original\n", "b.txt": "b original\n" });
    const g = gate();
    g.hold("A-clean");
    g.hold("B-broken");
    const a = startCli(repo, ["can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", g.command("a.txt", "A")]);
    await g.reached("A-clean");
    const b = startCli(repo, ["can-fail", "--edit", "b.txt", "--find", "original", "--replace", "BROKEN", "--", g.command("b.txt", "B")]);
    const bBroke = await g.reached("B-broken", b.child);
    g.release("A-clean");
    await a.done;
    if (bBroke) b.child.kill("SIGKILL");
    g.release("B-broken");
    const bEnd = await b.done;
    if (!bBroke) expect(bEnd.stderr).toMatch(/Another can-fail run \(pid \d+\) is changing files in this repo/);

    const restore = spawnSync(process.execPath, [CLI, "restore"], { cwd: repo, encoding: "utf8" });
    expect(restore.status).toBe(0);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b original\n");
  });

  it("restores a killed run's break before the next run starts, and refuses va restore while a run is live", async () => {
    const repo = makeRepo({ "a.txt": "a original\n", "b.txt": "b original\n" });
    const g = gate();
    g.hold("A-broken");
    const a = startCli(repo, ["can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", g.command("a.txt", "A")]);
    await g.reached("A-broken");
    const busy = spawnSync(process.execPath, [CLI, "restore"], { cwd: repo, encoding: "utf8" });
    expect(busy.status).not.toBe(0);
    expect(busy.stderr).toMatch(/Another can-fail run \(pid \d+\) is changing files in this repo/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");

    a.child.kill("SIGKILL");
    await a.done;
    g.release("A-broken");
    const b = startCli(repo, ["can-fail", "--json", "--edit", "b.txt", "--find", "original", "--replace", "BROKEN", "--", g.command("b.txt", "B")]);
    const bEnd = await b.done;
    expect(bEnd.code).toBe(0);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b original\n");
  });

  it("refuses a second run in the same process instead of undoing the first run's break", async () => {
    // Two check_can_fail calls to one MCP server run in one process, like these two calls.
    const repo = makeRepo({ "a.txt": "a original\n", "b.txt": "b original\n" });
    const g = gate();
    g.hold("A-broken");
    const first = checkCanFail(repo, { command: g.command("a.txt", "A"), edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("A-broken");
    const second = checkCanFail(repo, { command: g.command("b.txt", "B"), edits: [{ file: "b.txt", find: "original", replace: "BROKEN" }] });
    const secondResult = await second.then(
      () => "finished",
      (e: Error) => e.message,
    );
    g.release("A-broken");
    const firstResult = await first;
    expect(secondResult).toMatch(/Another can-fail run \(pid \d+\) is changing files in this repo/);
    expect(firstResult.entry.verdict).toBe("can-fail");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b original\n");
  });
});
