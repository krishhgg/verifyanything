// setTimeout holds at most 2^31-1 ms, about 24.8 days. Past that, Node fires the timer after 1 ms, so a
// runCommand timeout set that high would kill the command at once and report it timed out. Every caller
// checks its timeout today; runCommand clamps it too, so a new caller cannot hit this.
import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runCommand } from "../src/core/exec.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

describe("runCommand's timeout", () => {
  it("lets a command finish when the timeout is past what setTimeout can hold", async () => {
    const r = await runCommand(`node -e "setTimeout(() => console.log('done'), 300)"`, { cwd: tempDir(), timeoutMs: 2 ** 31 + 1000 });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("done");
  });

  it("still stops a command at a timeout it can hold", async () => {
    const r = await runCommand(`node -e "setTimeout(() => {}, 30000)"`, { cwd: tempDir(), timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });
});

// A check that starts a server in a process group of its own (as e2e.md says to start a wrapper such as
// npm start) can stop it only if it gets a chance: SIGKILL runs no trap or handler.
describe.skipIf(process.platform === "win32")("a command that times out", () => {
  it("gets SIGTERM first, so its trap can stop what it started", async () => {
    const dir = tempDir();
    const r = await runCommand(`trap 'echo stopped > "${dir}/cleaned"; exit 143' TERM; sleep 30 & wait`, { cwd: dir, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(readFileSync(join(dir, "cleaned"), "utf8")).toBe("stopped\n");
  });

  it("gets the grace period even when the shell that wraps it exits on SIGTERM", async () => {
    const dir = tempDir();
    // Not exec'd: sh -c runs node as a child, and sh itself dies on SIGTERM at once.
    writeFileSync(join(dir, "check.cjs"), `
const fs = require("node:fs");
process.on("SIGTERM", () => {
  fs.writeFileSync("started", "");
  setTimeout(() => { fs.writeFileSync("cleaned", ""); process.exit(143); }, 300);
});
setInterval(() => {}, 1000);
fs.writeFileSync("ready", "");
`);
    const r = await runCommand(`node check.cjs`, { cwd: dir, timeoutMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(existsSync(join(dir, "ready"))).toBe(true);
    expect(existsSync(join(dir, "started"))).toBe(true);
    expect(existsSync(join(dir, "cleaned"))).toBe(true);
  });

  it("gets SIGKILL when it ignores SIGTERM", async () => {
    const dir = tempDir();
    const started = Date.now();
    const r = await runCommand(`trap '' TERM; while :; do sleep 0.1; done`, { cwd: dir, timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(existsSync(join(dir, "cleaned"))).toBe(false);
  }, 20_000);
});
