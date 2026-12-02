import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

// A check that writes <dir>/<pass> when it starts and waits while <dir>/<pass>-hold exists. It fails when
// a.txt holds the break.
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

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("running a check while can-fail has a break on disk", () => {
  it("refuses in the same process, as a second MCP call would, and names the can-fail run", async () => {
    const { repo, dir, command } = setup();
    upsertCheck(repo, { id: "a", lane: "unit", command });
    writeFileSync(join(dir, "broken-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await reached(join(dir, "broken"));
    try {
      await expect(runAndRecord(repo, { command: "true" })).rejects.toThrow(new RegExp(`A can-fail run \\(pid ${process.pid}, .*\\) has a break on disk in this repo`));
    } finally {
      rmSync(join(dir, "broken-hold"));
    }
    expect((await proof).entry.verdict).toBe("can-fail");
    expect((await runAndRecord(repo, { command: "true" })).result.passed).toBe(true);
  });

  it("refuses va run and va affected --run from another process while the break is on disk", async () => {
    const { repo, dir, command } = setup();
    upsertCheck(repo, { id: "a", lane: "unit", command });
    writeFileSync(join(dir, "broken-hold"), "");
    const child = spawn(process.execPath, [CLI, "can-fail", "--check", "a", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN"], { cwd: repo, stdio: "ignore" });
    const exited = new Promise((r) => child.on("close", r));
    try {
      await reached(join(dir, "broken"));
      const run = va(repo, "run", "--", "true");
      expect(run.code).toBe(1);
      expect(run.err).toMatch(new RegExp(`A can-fail run \\(pid ${child.pid}, started .*\\) has a break on disk in this repo, so this check would run against it\\. Its lock is \\.verify/can-fail\\.lock/\\d+\\.json\\. Wait for it to finish, then rerun\\.`));
      const affected = va(repo, "affected", "--run");
      expect(affected.code).toBe(1);
      expect(affected.err).toMatch(/has a break on disk/);
    } finally {
      rmSync(join(dir, "broken-hold"));
      await exited;
    }
    expect(va(repo, "run", "--", "true").code).toBe(0);
  });

  it("refuses after a killed run left its break, until va restore", () => {
    const { repo, command } = setup();
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", command], {
      cwd: repo,
      env: { ...process.env, VA_FAULT: "break-file" },
    });
    expect(killed.signal).toBe("SIGKILL");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    const run = va(repo, "run", "--", "true");
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/was interrupted and left its break in a\.txt\. Run va restore, then rerun\./);
    expect(va(repo, "restore").code).toBe(0);
    expect(va(repo, "run", "--", "true").code).toBe(0);
  });
});
