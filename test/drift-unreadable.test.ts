// A file git cannot read, such as a root-owned 0600 file a container wrote into a bind-mounted source
// folder, can sit untracked under a proven check's covers. `git status` lists it without trouble. Drift
// hashes the covered files on disk to tell whether a proof ran on the current code, and one unreadable
// file used to throw out of that, so va drift, va checks, and the record step of va can-fail exited 1.
import { spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, openSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

const locked: string[] = [];
afterAll(() => {
  for (const f of locked) chmodSync(f, 0o600);
  cleanupTemp();
});

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with a proven check on src/**, and an untracked file under src/ that nobody can read. */
function withUnreadable(): string {
  const repo = makeRepo({ "src/a.ts": "ok\n" });
  expect(va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--sync", "--", "grep", "-qx", "ok", "src/a.ts").code).toBe(0);
  expect(va(repo, "can-fail", "--check", "unit", "--edit", "src/a.ts", "--find", "ok", "--replace", "bad").code).toBe(0);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "register unit");
  writeFiles(repo, { "src/cache.db": "data\n" });
  const file = join(repo, "src", "cache.db");
  chmodSync(file, 0);
  locked.push(file);
  return repo;
}

// Root reads any file, and Windows has no mode bits to take away.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable untracked file under a proven check's covers", () => {
  it("leaves va drift and va checks working, and names the file", () => {
    const repo = withUnreadable();
    const item = verificationDrift(repo).checks[0]!;
    expect(item).toMatchObject({ id: "unit", status: "uncommitted", changedFiles: ["src/cache.db"], failFirst: "seen", failFirstOn: "older-code" });
    expect(item.reason).toContain("Git could not read src/cache.db, so drift cannot tell whether its content changed since the proof.");
    for (const cmd of ["drift", "checks"]) {
      const r = va(repo, cmd);
      expect(r.code, r.err).toBe(0);
      expect(r.err).not.toContain("Permission denied");
    }
    expect(va(repo, "drift").out).toContain("src/cache.db");
  });

  it("lets va can-fail record its proof", () => {
    const repo = withUnreadable();
    const before = loadRegistry(repo).checks[0]!.failFirst!;
    const r = va(repo, "can-fail", "--check", "unit", "--edit", "src/a.ts", "--find", "ok", "--replace", "bad");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^can fail unit/);
    const after = loadRegistry(repo).checks[0]!.failFirst!;
    expect(after.at).not.toBe(before.at);
    expect(after.content).toMatch(/^sha256:/);
    // The proof ran with the file there, so it is about the code on disk now.
    expect(verificationDrift(repo).checks[0]!.failFirstOn).toBe("current-code");
  });
});

// A FIFO in place of a tracked covered file. git status lists it at once, but git hash-object opens it and
// waits for a writer, so va drift and va checks hung until killed, and the MCP server with them.
describe.skipIf(process.platform === "win32")("a FIFO in place of a covered file under a proven check", () => {
  it("leaves va drift and va checks finishing, and names the file", () => {
    const repo = makeRepo({ "src/a.ts": "ok\n", "src/b.txt": "y\n" });
    expect(va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--sync", "--", "grep", "-qx", "ok", "src/a.ts").code).toBe(0);
    expect(va(repo, "can-fail", "--check", "unit", "--edit", "src/a.ts", "--find", "ok", "--replace", "bad").code).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register unit");
    const fifo = join(repo, "src", "b.txt");
    rmSync(fifo);
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    try {
      for (const cmd of ["drift", "checks"]) {
        const r = spawnSync(process.execPath, [CLI, cmd], { cwd: repo, encoding: "utf8", timeout: 20_000, env: { ...process.env, NO_COLOR: "1" } });
        expect(r.signal, `va ${cmd} did not finish`).toBeNull();
        expect(r.status, r.stderr).toBe(0);
        if (cmd === "drift") expect(r.stdout).toContain("Git could not read src/b.txt");
      }
    } finally {
      // A writer that opens the FIFO lets a git still waiting on it go.
      try {
        closeSync(openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK));
      } catch {
        // No reader is waiting.
      }
    }
  });
});
