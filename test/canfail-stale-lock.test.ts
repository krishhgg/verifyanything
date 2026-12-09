// A lock or check-run record whose process va cannot see: a run killed in a container with its own
// hostname, on another machine that shares the folder, or a pid that a new process took. va never restores
// over a run that may be live, so it refuses. Every refusal must name the file, say what va knows about its
// owner, and give a command that clears it once the person knows that process is gone.
import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runAndRecord } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const CHECK = 'node -e "process.exit(require(\'fs\').readFileSync(\'a.txt\', \'utf8\').includes(\'BROKEN\') ? 1 : 0)"';
const BREAK = ["can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", CHECK];

/** A repo whose can-fail run was killed with its break on disk. Returns the lock generation it left. */
function killedRun(): { repo: string; gen: string; rel: string } {
  const repo = makeRepo({ "a.txt": "a original\n" });
  const killed = spawnSync(process.execPath, [CLI, ...BREAK], { cwd: repo, encoding: "utf8", env: { ...process.env, VA_FAULT: "broken-pass" } });
  expect(killed.signal).toBe("SIGKILL");
  expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
  const lock = join(repo, ".verify", "can-fail.lock");
  const name = readdirSync(lock).filter((f) => /^\d+\.json$/.test(f)).sort().at(-1)!;
  return { repo, gen: join(lock, name), rel: `.verify/can-fail.lock/${name}` };
}

/** Rewrites fields of the lock generation, as if another process had written it. */
function owner(gen: string, fields: Record<string, unknown>): void {
  writeFileSync(gen, JSON.stringify({ ...JSON.parse(readFileSync(gen, "utf8")), ...fields }, null, 2));
}

describe("a can-fail lock held by a process va cannot see", () => {
  it("from a container or another host: every refusal names the lock file, its owner, and the command that clears it", () => {
    const { repo, gen, rel } = killedRun();
    owner(gen, { host: "devbox", pid: 1 });
    const clear = `va restore --force-stale ${rel}`;
    for (const args of [["restore"], ["restore", "--original"], ["run", "--", "true"], BREAK]) {
      const r = va(repo, args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err, args.join(" ")).toContain(rel);
      expect(r.err, args.join(" ")).toMatch(/pid 1 on devbox/);
      expect(r.err, args.join(" ")).toContain(clear);
    }
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    const forced = va(repo, ["restore", "--force-stale", rel]);
    expect(forced.code, forced.err).toBe(0);
    expect(forced.out).toMatch(/Restored a\.txt/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    expect(va(repo, ["run", "--", "true"]).code).toBe(0);
  });

  it.skipIf(process.platform !== "linux")("whose pid a new process took on this machine is recovered without --force-stale", () => {
    const { repo, gen } = killedRun();
    // This test's own process is alive, but it started at another time than the run that wrote the lock.
    owner(gen, { pid: process.pid });
    const r = va(repo, ["restore"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Restored a\.txt/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
  });

  it("--force-stale refuses when the backup that would put a file back is missing, and changes nothing", () => {
    const { repo, gen, rel } = killedRun();
    owner(gen, { host: "devbox", pid: 1 });
    const backup = (JSON.parse(readFileSync(gen, "utf8")) as { snapshots: { backup: string }[] }).snapshots[0]!.backup;
    rmSync(join(repo, backup.startsWith("/") ? backup.slice(repo.length + 1) : backup));
    const r = va(repo, ["restore", "--force-stale", rel]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/backup of a\.txt .* is missing/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    expect(JSON.parse(readFileSync(gen, "utf8")).host).toBe("devbox");
  });

  // The lock folder is the only record of a break still on disk. Given as the path, it must lead to the lock
  // file to pass, never to advice to delete it.
  it("--force-stale on the lock folder names the lock file to pass, and changes nothing", () => {
    const { repo, gen, rel } = killedRun();
    owner(gen, { host: "devbox", pid: 1 });
    for (const given of [".verify/can-fail.lock", ".verify/can-fail.lock/", join(repo, ".verify", "can-fail.lock")]) {
      const r = va(repo, ["restore", "--force-stale", given]);
      expect(r.code, given).toBe(1);
      expect(r.err, given).toContain(`va restore --force-stale ${rel}`);
      expect(r.err, given).not.toMatch(/\brm\b|delete/);
    }
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    expect(JSON.parse(readFileSync(gen, "utf8")).abandonedAt).toBeUndefined();
    const forced = va(repo, ["restore", "--force-stale", rel]);
    expect(forced.code, forced.err).toBe(0);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
  });

  it("--force-stale refuses a run that is still running on this machine", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const dir = tempDir("va-live-");
    const go = join(dir, "go");
    const run = spawn(process.execPath, [CLI, ...BREAK], { cwd: repo, env: { ...process.env, VA_PAUSE: `broken-pass@${go}` }, stdio: "ignore" });
    const done = new Promise<void>((r) => run.on("close", () => r()));
    const deadline = Date.now() + 30_000;
    while (!existsSync(`${go}.paused`) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    try {
      const name = readdirSync(join(repo, ".verify", "can-fail.lock")).filter((f) => /^\d+\.json$/.test(f)).sort().at(-1)!;
      const r = va(repo, ["restore", "--force-stale", `.verify/can-fail.lock/${name}`]);
      expect(r.code).toBe(1);
      expect(r.err).toMatch(new RegExp(`pid ${run.pid} is still running on this machine`));
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
    } finally {
      writeFileSync(go, "");
      await done;
    }
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
  });
});

describe("a check-run record from a process va cannot see", () => {
  it("can-fail names the record and the command while it waits, and --force-stale clears it", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const checks = join(repo, ".verify", "can-fail.lock", "checks");
    // `va same --times 1000` killed in a container: its record says to wait about a week.
    const rel = ".verify/can-fail.lock/checks/abc-123.json";
    spawnSync("mkdir", ["-p", checks]);
    writeFileSync(
      join(repo, rel),
      JSON.stringify({ version: 1, id: "abc-123", pid: 1, host: "devbox", startedAt: new Date().toISOString(), until: new Date(Date.now() + 7 * 86400_000).toISOString(), what: "va same sleep 5" }),
    );
    const waiting = spawn(process.execPath, [CLI, ...BREAK], { cwd: repo, env: { ...process.env, NO_COLOR: "1" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    waiting.stdout!.on("data", (d: Buffer) => (out += d.toString()));
    waiting.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    const done = new Promise<number | null>((r) => waiting.on("close", (code) => r(code)));
    const deadline = Date.now() + 30_000;
    while (!/Waiting for a check run/.test(err) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(err).toMatch(/pid 1 on devbox, va same sleep 5/);
    expect(err).toContain(rel);
    expect(err).toContain(`va restore --force-stale ${rel}`);
    // Cleared while that can-fail run still waits and holds the lock: the record goes, and the run goes on.
    const cleared = va(repo, ["restore", "--force-stale", rel]);
    expect(cleared.code, cleared.err).toBe(0);
    expect(cleared.out).toContain(`Cleared ${rel}`);
    expect(existsSync(join(repo, rel))).toBe(false);
    expect(await done, err).toBe(0);
    expect(out).toMatch(/can fail/);
  });
});

// A process killed while its parent does not reap it, as under a container's pid 1 that is not an init, stays in
// the process table as a zombie. It runs no code, and kill -9 cannot remove it, so va must count it as gone.
describe.skipIf(process.platform !== "linux")("a va process killed and left as a zombie", () => {
  const state = (pid: number): string | undefined => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[0];
    } catch {
      return undefined;
    }
  };

  /** Whether a child of `pid` runs `command`. va also starts git, sometimes while it holds that other lock. */
  const runs = (pid: number, command: string): boolean =>
    readdirSync("/proc")
      .filter((p) => /^\d+$/.test(p))
      .some((p) => {
        try {
          const stat = readFileSync(`/proc/${p}/stat`, "utf8");
          if (stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1] !== String(pid)) return false;
          return readFileSync(`/proc/${p}/cmdline`, "utf8").split("\0").join(" ").includes(command);
        } catch {
          return false;
        }
      });

  /** Starts `args` under a parent that never reaps it, and returns its pid once `ready` holds, with the parent to kill afterwards. */
  async function unreaped(cwd: string, args: string[], env: Record<string, string>, ready: (pid: number) => boolean): Promise<{ pid: number; parent: ReturnType<typeof spawn> }> {
    const pidFile = join(tempDir("va-zombie-"), "pid");
    const words = [process.execPath, CLI, ...args].map((w) => `'${w.replace(/'/g, `'\\''`)}'`).join(" ");
    // sh starts va in the background, then becomes sleep, which never waits for it.
    const parent = spawn("sh", ["-c", `${words} >/dev/null 2>&1 & echo $! > '${pidFile}'; exec sleep 120`], { cwd, env: { ...process.env, ...env }, stdio: "ignore" });
    const deadline = Date.now() + 30_000;
    let pid = 0;
    while (Date.now() < deadline) {
      if (!pid && existsSync(pidFile)) pid = Number(readFileSync(pidFile, "utf8").trim()) || 0;
      if (pid && ready(pid)) return { pid, parent };
      await new Promise((r) => setTimeout(r, 20));
    }
    parent.kill("SIGKILL");
    throw new Error("the process never got ready");
  }

  it("va restore puts back the break of a can-fail run left as a zombie", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    // VA_FAULT makes va kill itself with SIGKILL once its break is on disk.
    const { pid, parent } = await unreaped(repo, BREAK, { VA_FAULT: "broken-pass" }, (p) => state(p) === "Z");
    try {
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
      const r = va(repo, ["restore"]);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/Restored a\.txt/);
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
      expect(state(pid)).toBe("Z");
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it("can-fail does not wait for the check-run record of a va run left as a zombie", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const checks = join(repo, ".verify", "can-fail.lock", "checks");
    // Killed once its command runs, not while it writes evidence: evidence.ts keeps a lock of its own. The
    // command outlives va by a few seconds and then exits by itself.
    const { pid, parent } = await unreaped(repo, ["run", "--timeout", "1", "--", "sleep 3"], {}, (p) => existsSync(checks) && readdirSync(checks).some((f) => f.endsWith(".json")) && runs(p, "sleep 3"));
    try {
      process.kill(pid, "SIGKILL");
      const deadline = Date.now() + 10_000;
      while (state(pid) !== "Z" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
      expect(state(pid)).toBe("Z");
      const started = Date.now();
      const r = va(repo, BREAK);
      expect(r.code, r.err).toBe(0);
      expect(r.out).toMatch(/can fail/);
      expect(Date.now() - started).toBeLessThan(30_000);
      expect(readdirSync(checks).filter((f) => f.endsWith(".json"))).toEqual([]);
    } finally {
      parent.kill("SIGKILL");
    }
  }, 120_000);
});

// A repo folder that moves, or a dev container that mounts it at another path, after a run was killed with
// its break on disk. The backups are still inside the repo's .verify/runs, so va restore must use them and
// never tell the person to delete the lock while the break is on disk.
describe("a repo moved after a can-fail run was killed", () => {
  function killedAndMoved(): { repo: string; gen: string } {
    const { repo, gen } = killedRun();
    const moved = `${repo}-moved`;
    renameSync(repo, moved);
    return { repo: moved, gen: join(moved, gen.slice(repo.length + 1)) };
  }

  it("va restore puts the file back from the backup inside the moved repo", () => {
    const { repo } = killedAndMoved();
    const r = va(repo, ["restore"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Restored a\.txt/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    rmSync(repo, { recursive: true, force: true });
  });

  it("a lock that recorded backups by absolute path, as va did before, is read against the repo's new place", () => {
    const { repo, gen } = killedAndMoved();
    const record = JSON.parse(readFileSync(gen, "utf8")) as { backupDir: string; snapshots: { backup?: string }[] };
    const old = "/somewhere/else/proj";
    const abs = (p: string): string => (p.startsWith("/") ? p.replace(/^.*?(\/\.verify\/runs\/)/, `${old}$1`) : `${old}/${p}`);
    writeFileSync(gen, JSON.stringify({ ...record, backupDir: abs(record.backupDir), snapshots: record.snapshots.map((s) => ({ ...s, ...(s.backup ? { backup: abs(s.backup) } : {}) })) }));
    const r = va(repo, ["restore"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/Restored a\.txt/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    rmSync(repo, { recursive: true, force: true });
  });

  it("a backup outside .verify/runs is refused without the advice to delete the lock while the break is on disk", () => {
    const { repo, gen } = killedRun();
    const record = JSON.parse(readFileSync(gen, "utf8")) as { snapshots: { backup?: string }[] };
    const elsewhere = join(tempDir("va-elsewhere-"), "0.bak");
    writeFileSync(elsewhere, "a original\n");
    writeFileSync(gen, JSON.stringify({ ...record, snapshots: record.snapshots.map((s) => ({ ...s, backup: elsewhere })) }));
    const r = va(repo, ["restore"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/outside \.verify\/runs/);
    expect(r.err).toMatch(/a\.txt still holds what that lock records as its break/);
    expect(r.err).toMatch(/Put it back yourself, for example with git checkout -- a\.txt, then delete \.verify\/can-fail\.lock/);
    expect(r.err).not.toMatch(/va did not write it; delete/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a BROKEN\n");
  });

  it("names a few of many files that still hold the break, and keeps the next step in view", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`src/f${String(i).padStart(2, "0")}.txt`] = "original\n";
    const repo = makeRepo(files);
    for (const f of Object.keys(files)) writeFileSync(join(repo, f), "BROKEN\n");
    const patch = join(tempDir("va-patch-"), "break.patch");
    writeFileSync(patch, git(repo, "diff"));
    git(repo, "checkout", "--", ".");
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--patch", patch, "--", "true"], { cwd: repo, env: { ...process.env, VA_FAULT: "broken-pass" } });
    expect(killed.signal).toBe("SIGKILL");
    const lock = join(repo, ".verify", "can-fail.lock");
    const gen = join(lock, readdirSync(lock).filter((f) => /^\d+\.json$/.test(f)).sort().at(-1)!);
    const elsewhere = join(tempDir("va-elsewhere-"), "0.bak");
    writeFileSync(elsewhere, "original\n");
    owner(gen, { snapshots: (JSON.parse(readFileSync(gen, "utf8")) as { snapshots: object[] }).snapshots.map((s) => ({ ...s, backup: elsewhere })) });
    const r = va(repo, ["restore"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/30 files still hold what that lock records as its break: src\/f00\.txt, src\/f01\.txt, src\/f02\.txt, src\/f03\.txt, src\/f04\.txt, and 25 more, all listed in the lock's snapshots\./);
    expect(r.err).toMatch(/Put them back yourself, for example with git checkout -- <file> for each one, then delete \.verify\/can-fail\.lock and rerun\.\n?$/);
    expect(r.err).not.toMatch(/f29/);
  });
});

// Off Linux there is no /proc, so va reads a process's start time with ps. A repo must not be able to put its
// own ps first on PATH and have va run it, as it would for every check run and restore.
describe.skipIf(process.platform === "win32")("the start time on a system without /proc", () => {
  it("is read with a ps from PATH outside the repo, never the repo's own", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const marker = join(tempDir("va-ps-"), "ran");
    mkdirSync(join(repo, "bin"));
    writeFileSync(join(repo, "bin", "ps"), `#!/bin/sh\ntouch "${marker}"\necho "Mon Jan  1 00:00:00 2024"\n`);
    chmodSync(join(repo, "bin", "ps"), 0o755);
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    const path = process.env.PATH;
    Object.defineProperty(process, "platform", { value: "darwin" });
    process.env.PATH = `${join(repo, "bin")}:${path}`;
    try {
      await runAndRecord(repo, { command: "true" });
    } finally {
      Object.defineProperty(process, "platform", platform);
      process.env.PATH = path;
    }
    expect(existsSync(marker)).toBe(false);
  });
});
