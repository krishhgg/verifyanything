// Kills the real CLI at every step the model in specs/can-fail names, then recovers and checks every file's
// sha256. VA_FAULT=<step>[#n] makes `va` SIGKILL itself the nth time it reaches <step>; VA_PAUSE=<step>[#n]@<file>
// makes it write <file>.paused and wait there. See step() in src/core/canFail.ts.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

const ROOT = join(import.meta.dirname, "..");
// A private build, so this file never reads dist/ while another test file rebuilds it.
const OUT = join(ROOT, "node_modules", ".cache", `va-test-crash-${process.pid}`);
const CLI = join(OUT, "cli.js");

beforeAll(() => {
  execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.build.json"), "--outDir", OUT], { cwd: ROOT, stdio: "ignore" });
  writeFileSync(join(OUT, "package.json"), '{ "type": "module" }\n');
});
afterAll(() => {
  rmSync(OUT, { recursive: true, force: true });
  cleanupTemp();
});

const ORIGINAL = { "a.txt": "a original\n", "old.txt": "old original\n" };
const BROKEN = { "a.txt": "a BROKEN\n", "new.txt": "new BROKEN\n" };
// Edits a.txt, deletes old.txt, and creates new.txt, so every kind of write gets killed mid-run.
const PATCH = [
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1 +1 @@",
  "-a original",
  "+a BROKEN",
  "--- a/old.txt",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-old original",
  "--- /dev/null",
  "+++ b/new.txt",
  "@@ -0,0 +1 @@",
  "+new BROKEN",
  "",
].join("\n");

// Fails when a.txt holds the break. With <dir>/hold present it waits during the broken pass first.
const CHECK = `
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
const broken = fs.readFileSync("a.txt", "utf8").includes("BROKEN");
if (broken) {
  fs.writeFileSync(path.join(dir, "broken"), "");
  const until = Date.now() + 30000;
  while (fs.existsSync(path.join(dir, "hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
}
process.exit(broken ? 1 : 0);
`;

const hash = (s: string): string => createHash("sha256").update(s).digest("hex");
const ORIGINAL_SHA = { a: hash(ORIGINAL["a.txt"]), old: hash(ORIGINAL["old.txt"]) };

interface Fixture {
  repo: string;
  side: string;
  args: string[];
}

function fixture(): Fixture {
  const repo = makeRepo(ORIGINAL);
  const side = tempDir("va-crash-");
  writeFileSync(join(side, "break.diff"), PATCH);
  writeFileSync(join(side, "check.cjs"), CHECK);
  return { repo, side, args: ["can-fail", "--patch", join(side, "break.diff"), "--", "node", join(side, "check.cjs"), side] };
}

interface Exit {
  code: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
}

function va(cwd: string, args: string[], env: Record<string, string> = {}): { child: ChildProcess; done: Promise<Exit> } {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env: { ...process.env, NO_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (d: Buffer) => (stdout += d.toString()));
  child.stderr!.on("data", (d: Buffer) => (stderr += d.toString()));
  const done = new Promise<Exit>((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout, stderr })));
  return { child, done };
}

async function waitFor(file: string): Promise<void> {
  const until = Date.now() + 30_000;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function read(repo: string, f: string): string | undefined {
  return existsSync(join(repo, f)) ? readFileSync(join(repo, f), "utf8") : undefined;
}

/** Mid-run, each file holds its original bytes or the break's, never anything else. */
function expectOriginalOrBroken(repo: string): void {
  expect([ORIGINAL["a.txt"], BROKEN["a.txt"]]).toContain(read(repo, "a.txt"));
  expect([ORIGINAL["old.txt"], undefined]).toContain(read(repo, "old.txt"));
  expect([undefined, BROKEN["new.txt"]]).toContain(read(repo, "new.txt"));
}

function tempFiles(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => !f.startsWith(".verify") && !f.startsWith(".git") && /\.va-.*\.tmp$/.test(f));
}

/** After recovery: every file has its original sha256, no temporary file is left, and every lock generation is released. */
function expectRestored(repo: string): void {
  expect(hash(read(repo, "a.txt") ?? "")).toBe(ORIGINAL_SHA.a);
  expect(hash(read(repo, "old.txt") ?? "")).toBe(ORIGINAL_SHA.old);
  expect(existsSync(join(repo, "new.txt"))).toBe(false);
  expect(tempFiles(repo)).toEqual([]);
  const lockDir = join(repo, ".verify", "can-fail.lock");
  for (const g of readdirSync(lockDir)) expect(JSON.parse(readFileSync(join(lockDir, g), "utf8")).state, g).toBe("done");
}

/** Runs the tasks a few at a time. */
async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: size }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await fn(item);
  }));
}

// Every step a fresh run reaches, in order. a.txt, old.txt, and new.txt are written in that order; a delete
// writes no temporary file.
const RUN_STEPS = [
  "listed",
  "read",
  "created",
  "rechecked",
  "snapshot",
  "clean-pass",
  "journal",
  "temp-written#1",
  "break-file#1",
  "break-file#2",
  "temp-written#2",
  "break-file#3",
  "broken-pass",
  "restore-file#1",
  "temp-written#3",
  "restore-file#2",
  "temp-written#4",
  "restore-file#3",
  "released",
];

// Every step `va restore` reaches when it recovers that run's break.
const RECOVERY_STEPS = ["listed", "read", "created", "rechecked", "recover-file#1", "temp-written#1", "recover-file#2", "temp-written#2", "recover-file#3", "deleted-generation", "released"];

// VA_FAULT makes va SIGKILL itself; Windows has no signals, so the kill shows up differently there.
describe.skipIf(process.platform === "win32")("can-fail killed at every step", () => {
  it("a run killed at any step leaves only original or broken files, and recovery restores every byte", async () => {
    await pool(RUN_STEPS.map((s, i) => ({ s, i })), 6, async ({ s, i }) => {
      const f = fixture();
      const killed = await va(f.repo, f.args, { VA_FAULT: s }).done;
      expect(killed.signal, `VA_FAULT=${s} was never reached: ${killed.stderr}`).toBe("SIGKILL");
      expectOriginalOrBroken(f.repo);
      // Recover with `va restore` after half the steps and with the next can-fail run after the other half.
      if (i % 2 === 0) {
        const r = await va(f.repo, ["restore"]).done;
        expect(r.code, r.stderr).toBe(0);
        expectRestored(f.repo);
      }
      const next = await va(f.repo, [...f.args.slice(0, 3), "--json", ...f.args.slice(3)]).done;
      expect(next.code, `after VA_FAULT=${s}: ${next.stderr}`).toBe(0);
      expect(JSON.parse(next.stdout).verdict).toBe("can-fail");
      expectRestored(f.repo);
    });
  }, 120_000);

  it("va restore after a run killed before its break reports nothing restored", async () => {
    const f = fixture();
    expect((await va(f.repo, f.args, { VA_FAULT: "journal" }).done).signal).toBe("SIGKILL");
    const r = await va(f.repo, ["restore"]).done;
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/Nothing to restore/);
    expectRestored(f.repo);
  }, 60_000);

  it("a recovery killed at any step is finished by the next one", async () => {
    await pool(RECOVERY_STEPS, 6, async (s) => {
      const f = fixture();
      expect((await va(f.repo, f.args, { VA_FAULT: "broken-pass" }).done).signal).toBe("SIGKILL");
      const killed = await va(f.repo, ["restore"], { VA_FAULT: s }).done;
      expect(killed.signal, `VA_FAULT=${s} was never reached: ${killed.stderr}`).toBe("SIGKILL");
      expectOriginalOrBroken(f.repo);
      const r = await va(f.repo, ["restore"]).done;
      expect(r.code, r.stderr).toBe(0);
      expectRestored(f.repo);
    });
  }, 120_000);

  it("SIGTERM during the broken pass restores the files, and a kill inside that handler is recovered too", async () => {
    for (const fault of [undefined, "signal-file#2"]) {
      const f = fixture();
      writeFileSync(join(f.side, "hold"), "");
      const run = va(f.repo, f.args, fault ? { VA_FAULT: fault } : {});
      await waitFor(join(f.side, "broken"));
      run.child.kill("SIGTERM");
      const end = await run.done;
      rmSync(join(f.side, "hold"));
      if (fault) {
        expect(end.signal).toBe("SIGKILL");
        expectOriginalOrBroken(f.repo);
        expect((await va(f.repo, ["restore"]).done).code).toBe(0);
      } else {
        expect(end.code).toBe(143);
        expect((await va(f.repo, ["restore"]).done).stdout).toMatch(/Nothing to restore/);
      }
      expectRestored(f.repo);
    }
  }, 60_000);

  it("a run that listed the lock before a newer run cleaned up backs off instead of taking an old generation", async () => {
    // The race TLC found in the first draft of the lock (specs/can-fail/CanFail.create-skips-recheck.cfg).
    const f = fixture();
    writeFileSync(join(f.repo, "b.txt"), "b original\n");
    const go = join(f.side, "go");
    // P lists an empty lock directory, then waits.
    const p = va(f.repo, ["can-fail", "--edit", "b.txt", "--find", "original", "--replace", "BROKEN", "--", "node", "-e", "0"], { VA_PAUSE: `listed#1@${go}` });
    await waitFor(`${go}.paused`);
    // R1 takes generation 1, plants its break, and is killed.
    expect((await va(f.repo, f.args, { VA_FAULT: "break-file#1" }).done).signal).toBe("SIGKILL");
    // R2 takes generation 2, restores R1's break, deletes generation 1, and holds the lock in its broken pass.
    writeFileSync(join(f.side, "hold"), "");
    const r2 = va(f.repo, f.args);
    await waitFor(join(f.side, "broken"));
    // P now creates generation 1, which is free again. It must see generation 2 and refuse.
    writeFileSync(go, "");
    const pEnd = await p.done;
    expect(pEnd.code).toBe(1);
    expect(pEnd.stderr).toMatch(/Another can-fail run \(pid \d+\) is changing files in this repo/);
    expect(read(f.repo, "b.txt")).toBe("b original\n");
    rmSync(join(f.side, "hold"));
    expect((await r2.done).code).toBe(0);
    expectRestored(f.repo);
  }, 60_000);
});
