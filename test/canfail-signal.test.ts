import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, expectKilled, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

// A check that ignores SIGINT and SIGTERM. On the clean pass it passes. On the broken pass it records its
// pid, then keeps writing the broken bytes back into a.txt, the way a build step regenerates a covered file
// from broken source, until something kills it. Each write is a temp file and a rename, so a.txt always
// holds whole bytes: a check killed mid-write would leave a torn file, which the restore rightly keeps.
const CHECK = `
const fs = require("node:fs"), path = require("node:path");
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
const dir = process.argv[2];
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
fs.writeFileSync(path.join(dir, "broken"), "");
const tmp = path.join(dir, "a.tmp");
for (;;) {
  fs.writeFileSync(tmp, "a BROKEN\\n");
  fs.renameSync(tmp, "a.txt");
}
`;

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Windows has no POSIX SIGINT/SIGTERM/SIGHUP signal delivery to child processes (child.kill calls TerminateProcess).
describe.skipIf(process.platform === "win32")("a can-fail run stopped by a signal during the broken pass", () => {
  // SIGHUP is what a closed terminal or a dropped ssh session sends.
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    it(`stops the check before it restores, so ${signal} leaves the original bytes`, async () => {
      const repo = makeRepo({ "a.txt": "a original\n" });
      const dir = tempDir("va-signal-");
      writeFileSync(join(dir, "check.cjs"), CHECK);
      const va = spawn(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", `node "${join(dir, "check.cjs")}" "${dir}"`], {
        cwd: repo,
        // Hold the run after the signal restore, before it exits, so a check still running has time to write.
        env: { ...process.env, NO_COLOR: "1", VA_PAUSE: `released@${join(dir, "go")}` },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((r) => va.on("close", (code) => r(code)));
      await until(() => existsSync(join(dir, "broken")), "the broken pass");
      const checkPid = Number(readFileSync(join(dir, "pid"), "utf8"));
      va.kill(signal);
      await until(() => existsSync(join(dir, "go.paused")), "the restore");
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, "go"), "");
      expect(await exited).toBe({ SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal]);
      await until(() => !alive(checkPid), "the check to be gone");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
      const lock = join(repo, ".verify", "can-fail.lock");
      for (const g of readdirSync(lock).filter((f) => f.endsWith(".json"))) expect(JSON.parse(readFileSync(join(lock, g), "utf8")).state).toBe("done");
    });
  }
});

// A run stopped during the broken pass puts the files back and exits without running the check again on
// them, so build output the check wrote from the break is still there. It says so, and names what it put back.
describe("the message from a can-fail run stopped during the broken pass", () => {
  // Passes on the original a.txt. On the break it writes <dir>/broken, then waits to be stopped.
  const WAITER = `
const fs = require("node:fs"), path = require("node:path");
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
fs.writeFileSync(path.join(process.argv[2], "broken"), "");
setTimeout(() => process.exit(1), 30000);
`;
  for (const signal of process.platform === "win32" ? ([] as const) : (["SIGINT", "SIGTERM"] as const)) {
    it(`says after ${signal} that the check did not run again on the restored files`, async () => {
      const repo = makeRepo({ "a.txt": "a original\n" });
      const dir = tempDir("va-signal-");
      writeFileSync(join(dir, "waiter.cjs"), WAITER);
      const va = spawn(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", `node "${join(dir, "waiter.cjs")}" "${dir}"`], {
        cwd: repo,
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["ignore", "ignore", "pipe"],
      });
      let err = "";
      va.stderr!.on("data", (d: Buffer) => (err += d.toString()));
      const exited = new Promise<number | null>((r) => va.on("close", (code) => r(code)));
      await until(() => existsSync(join(dir, "broken")), "the broken pass");
      va.kill(signal);
      expect(await exited).toBe({ SIGINT: 130, SIGTERM: 143 }[signal]);
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
      expect(err).toContain(
        `va can-fail stopped on ${signal} during the broken run and put back a.txt. The check did not run again on the restored files, so build output it wrote during the broken run may be out of date. Run the check once before you trust that output.`,
      );
    });
  }

  it("is in va restore's output after a run that was killed outright", () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", 'node -e ""'], { cwd: repo, env: { ...process.env, VA_FAULT: "break-file" } });
    expectKilled(killed);
    const restore = spawnSync(process.execPath, [CLI, "restore"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(restore.status).toBe(0);
    expect(restore.stdout).toBe(
      "Restored a.txt.\nThe check did not run again on the restored files, so build output it wrote during the broken run may be out of date. Run the check once before you trust that output.\n",
    );
  });
});

// One MCP server serves several repos. A signal must put every repo back before the process exits.
describe.skipIf(process.platform === "win32")("an MCP server stopped by a signal while check_can_fail runs in two repos", () => {
  // Passes on the clean pass. On the broken pass it writes <dir>/<tag>-broken and sleeps until killed.
  const SLEEPER = `
const fs = require("node:fs"), path = require("node:path");
const [dir, tag] = process.argv.slice(2);
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
fs.writeFileSync(path.join(dir, tag + "-broken"), "");
setTimeout(() => process.exit(1), 30000);
`;
  for (const signal of ["SIGTERM", "SIGHUP"] as const) {
    it(`restores both repos on ${signal}`, async () => {
      const dir = tempDir("va-signal-");
      writeFileSync(join(dir, "sleeper.cjs"), SLEEPER);
      const repos = ["a", "b"].map(() => makeRepo({ "a.txt": "a original\n" }));
      const server = spawn(process.execPath, [CLI, "mcp"], { cwd: repos[0], stdio: ["pipe", "pipe", "ignore"] });
      const exited = new Promise<number | null>((r) => server.on("close", (code) => r(code)));
      const send = (m: unknown): void => void server.stdin.write(JSON.stringify(m) + "\n");
      send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
      send({ jsonrpc: "2.0", method: "notifications/initialized" });
      repos.forEach((repo, i) =>
        send({
          jsonrpc: "2.0",
          id: i + 2,
          method: "tools/call",
          params: { name: "check_can_fail", arguments: { repo, command: `node "${join(dir, "sleeper.cjs")}" "${dir}" r${i}`, edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] } },
        }),
      );
      await until(() => existsSync(join(dir, "r0-broken")) && existsSync(join(dir, "r1-broken")), "both broken passes");
      server.kill(signal);
      await exited;
      for (const repo of repos) expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    });
  }
});

// The run restores the break before it runs the unbroken side once more. A signal or a kill during that
// rerun must leave a lock that says no break is on disk, so a later edit is the person's own work: checks
// run, va restore has nothing to settle, and va restore --original never writes the old bytes over it.
describe("a can-fail run stopped during its 'unbroken again' run", () => {
  // Counts its runs in <dir>/count. On the third, the rerun after the restore, it records its pid, writes <dir>/rerun, and waits.
  const RERUN = `
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
const count = path.join(dir, "count");
const n = Number(fs.existsSync(count) ? fs.readFileSync(count, "utf8") : 0) + 1;
fs.writeFileSync(count, String(n));
if (n === 3) {
  fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
  fs.writeFileSync(path.join(dir, "rerun"), "");
  const until = Date.now() + 30000;
  while (Date.now() < until && !fs.existsSync(path.join(dir, "stop"))) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (fs.existsSync(path.join(dir, "stop"))) process.exit(0);
}
process.exit(fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? 1 : 0);
`;

  for (const signal of process.platform === "win32" ? (["SIGKILL"] as const) : (["SIGINT", "SIGKILL"] as const)) {
    it(`${signal} leaves no break in the lock, so an edit made afterwards is kept and checks run`, async () => {
      const repo = makeRepo({ "a.txt": "a original\n" });
      const dir = tempDir("va-rerun-");
      writeFileSync(join(dir, "check.cjs"), RERUN);
      const check = `node "${join(dir, "check.cjs")}" "${dir}"`;
      const va = spawn(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", check], { cwd: repo, env: { ...process.env, NO_COLOR: "1" }, stdio: "ignore" });
      const exited = new Promise<void>((r) => va.on("close", () => r()));
      let orphanPid: number | undefined;
      try {
        await until(() => existsSync(join(dir, "rerun")), "the rerun");
        orphanPid = Number(readFileSync(join(dir, "pid"), "utf8"));
        va.kill(signal);
        await exited;
        expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
        const lock = join(repo, ".verify", "can-fail.lock");
        for (const g of readdirSync(lock).filter((f) => f.endsWith(".json"))) expect(JSON.parse(readFileSync(join(lock, g), "utf8")).state).not.toBe("breaking");
        writeFileSync(join(repo, "a.txt"), "a my new edit\n");
        const run = spawnSync(process.execPath, [CLI, "run", "--", "true"], { cwd: repo, encoding: "utf8" });
        expect(run.status, run.stderr).toBe(0);
        const restore = spawnSync(process.execPath, [CLI, "restore", "--original"], { cwd: repo, encoding: "utf8" });
        expect(restore.status, restore.stderr).toBe(0);
        expect(restore.stdout).toMatch(/Nothing to restore/);
        expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a my new edit\n");
      } finally {
        // Stop the orphaned check process (which still holds repo as its cwd after SIGKILL on Windows).
        writeFileSync(join(dir, "stop"), "");
        if (orphanPid && alive(orphanPid)) {
          await until(() => !alive(orphanPid!), "the orphan rerun check to exit");
        }
      }
    });
  }
});
