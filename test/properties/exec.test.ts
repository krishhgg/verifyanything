// Property tests for runCommand: whatever process tree a command starts, nothing it started outlives it.
// Each generated tree records the PID of every shell and every sleeper it starts; afterwards every recorded
// PID must be gone. Covered: a timeout, a shell that exits while background children still hold its output,
// and the parent process being killed by a signal. Not covered: a descendant that calls setsid to leave the
// process group. POSIX only; Windows uses taskkill and is not run here.
//
// No test here depends on how fast the machine is. Each waits for the processes to report that they are up,
// or for a file the test creates, and fires runCommand's timeout itself through a fake setTimeout. The
// sleepers outlive every timeout, so a run that returns before its timeout returned because the shell exited.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { join } from "node:path";
// Real timers for waiting, even while a test fakes the global setTimeout that runCommand uses.
import { setTimeout as delay } from "node:timers/promises";
import fc from "fast-check";
import { afterAll, describe, expect, it, vi } from "vitest";
import { passed, probe, runCommand, tail, which } from "../../src/core/exec.js";
import { cleanupTemp, tempDir } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS_SLOW ?? 6);
const posix = process.platform !== "win32";

// tree.sh DEPTH FANOUT: records its PID, starts FANOUT subtrees and one sleeper, then waits.
const TREE = `echo $$ >> "$PIDS"
d=$1; f=$2
if [ "$IGNORE" = 1 ]; then trap '' TERM INT HUP; fi
if [ "$d" -gt 0 ]; then
  i=0
  while [ $i -lt $f ]; do
    if [ "$QUIET" = 1 ]; then sh "$TREE" $((d-1)) $f >/dev/null 2>&1 & else sh "$TREE" $((d-1)) $f & fi
    i=$((i+1))
  done
fi
sleep 600 &
echo $! >> "$PIDS"
echo "node $$ up"
wait
`;

function workspace(): { dir: string; env: NodeJS.ProcessEnv } {
  const dir = tempDir("va-exec-");
  writeFileSync(join(dir, "tree.sh"), TREE);
  return { dir, env: { PIDS: join(dir, "pids"), TREE: join(dir, "tree.sh") } };
}

function recorded(dir: string): number[] {
  const f = join(dir, "pids");
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean).map(Number) : [];
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  // A zombie waiting to be reaped is already dead.
  try {
    return !/^\d+ \(.*\) Z/.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

// A killed process can take a moment to be reaped. The sleepers live ten minutes, so one still here after 30s was never killed.
async function survivors(pids: number[]): Promise<number[]> {
  const deadline = Date.now() + 30_000;
  let left = pids.filter(alive);
  while (left.length && Date.now() < deadline) {
    await delay(50);
    left = left.filter(alive);
  }
  for (const pid of left) process.kill(pid, "SIGKILL");
  return left;
}

/** Kills what a failed run left behind, so a failing test does not leave sleepers running. */
async function reapOnThrow<T>(dir: string, body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (e) {
    for (const pid of recorded(dir)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    throw e;
  }
}

async function until(cond: () => boolean, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await delay(25);
  }
}

const tree = fc.record({
  depth: fc.integer({ min: 0, max: 2 }),
  fanout: fc.integer({ min: 1, max: 3 }),
  ignore: fc.boolean(),
  quiet: fc.boolean(),
});
const nodes = (t: { depth: number; fanout: number }): number => Array.from({ length: t.depth + 1 }, (_, i) => t.fanout ** i).reduce((a, b) => a + b, 0);

describe.skipIf(!posix)("runCommand leaves no process behind", () => {
  // The test fires the timeout itself: once every process in the tree is up, or at once, while the shell
  // may still be starting it.
  it("kills the whole tree on timeout", async () => {
    await fc.assert(
      fc.asyncProperty(tree, fc.boolean(), async (t, whenUp) => {
        const { dir, env } = workspace();
        await reapOnThrow(dir, async () => {
          vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
          let run: ReturnType<typeof runCommand>;
          try {
            run = runCommand(`sh "$TREE" ${t.depth} ${t.fanout}`, { cwd: dir, env: { ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" }, timeoutMs: 800 });
            try {
              if (whenUp) await until(() => recorded(dir).length >= 2 * nodes(t));
            } finally {
              vi.advanceTimersByTime(800);
            }
          } finally {
            vi.useRealTimers();
          }
          const r = await run;
          expect(r.timedOut).toBe(true);
          if (whenUp) expect(recorded(dir)).toHaveLength(2 * nodes(t));
          expect(await survivors(recorded(dir))).toEqual([]);
        });
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);

  // The sleepers outlive the timeout, so a run that waited for them to close its output would time out.
  it("returns when the shell exits, even while background children hold its output, and kills them", async () => {
    await fc.assert(
      fc.asyncProperty(tree, async (t) => {
        const { dir, env } = workspace();
        await reapOnThrow(dir, async () => {
          const r = await runCommand(`sh "$TREE" ${t.depth} ${t.fanout} & until [ $(wc -l < "$PIDS" 2>/dev/null || echo 0) -ge ${2 * nodes(t)} ]; do sleep 0.05; done; echo done`, {
            cwd: dir,
            env: { ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" },
            timeoutMs: 30_000,
          });
          expect(r.timedOut).toBe(false);
          expect(r.exitCode).toBe(0);
          expect(r.stdout).toContain("done");
          expect(recorded(dir)).toHaveLength(2 * nodes(t));
          expect(await survivors(recorded(dir))).toEqual([]);
        });
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);

  // A test harness can start a server with detached: true, which puts it in its own session, out of reach
  // of the group kill, while it still holds the shell's output. The run must not wait for it to exit. This
  // helper runs until the test kills it, so a run that waited for it would end only at its timeout. The time
  // is counted from the moment the shell exits, so how long Node takes to start on a busy machine is left out:
  // what is left is the second the run waits for output still in flight, which 10 s bounds loosely.
  it("returns soon after the shell exits when a helper in its own session holds its output, and calls a pass a pass", async () => {
    const { dir } = workspace();
    const pidFile = join(dir, "helper.pid");
    const exited = join(dir, "exited");
    const start = `node -e "const c = require('child_process').spawn('sleep', ['600'], { detached: true, stdio: 'inherit' }); require('fs').writeFileSync('${pidFile}', String(c.pid)); c.unref(); console.log('server started'); process.on('exit', () => require('fs').writeFileSync('${exited}', String(Date.now())))"`;
    try {
      const r = await runCommand(start, { cwd: dir, timeoutMs: 30_000 });
      const waited = Date.now() - Number(readFileSync(exited, "utf8"));
      expect(alive(Number(readFileSync(pidFile, "utf8"))), "the helper ended before the run returned").toBe(true);
      expect(waited, `the run returned ${waited} ms after the shell exited`).toBeLessThan(10_000);
      expect(r).toMatchObject({ exitCode: 0, timedOut: false });
      expect(r.stdout).toContain("server started");
    } finally {
      if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
    }
  }, 60_000);

  it("flags output a helper still held open when the run stopped reading it", async () => {
    const { dir } = workspace();
    const pidFile = join(dir, "helper.pid");
    const go = join(dir, "go");
    // The helper prints part of its output now, and the rest only once the run has returned and the test
    // writes the go file. So the run cannot see the rest, however slow the machine.
    const start = `node -e "const c = require('child_process').spawn('sh', ['-c', 'n=0; while [ ! -f ${go} ] && [ \\$n -lt 1200 ]; do sleep 0.05; n=\\$((n+1)); done; echo suffix'], { detached: true, stdio: 'inherit' }); require('fs').writeFileSync('${pidFile}', String(c.pid)); c.unref(); console.log('prefix')"`;
    try {
      const r = await runCommand(start, { cwd: dir, timeoutMs: 30_000 });
      writeFileSync(go, "");
      expect(r.stdout).toContain("prefix");
      expect(r.stdout).not.toContain("suffix");
      expect(r.stdoutTruncated).toBe(true);
    } finally {
      if (existsSync(pidFile)) {
        try {
          process.kill(Number(readFileSync(pidFile, "utf8")), "SIGKILL");
        } catch {
          // Gone already.
        }
      }
    }
  }, 30_000);

  it("kills the tree when the parent process is killed by a signal", async () => {
    const stripTypes = (nodeModule as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes;
    if (!stripTypes) return; // Node without module.stripTypeScriptTypes (added in 22.13).
    await fc.assert(
      fc.asyncProperty(tree, fc.constantFrom("SIGTERM", "SIGINT", "SIGHUP"), fc.boolean(), async (t, signal, otherListener) => {
        const { dir, env } = workspace();
        // exec.ts imports only node builtins, so a type-stripped copy runs as is.
        writeFileSync(join(dir, "exec.mjs"), stripTypes(readFileSync(join(import.meta.dirname, "../../src/core/exec.ts"), "utf8")));
        writeFileSync(
          join(dir, "parent.mjs"),
          [
            `import { runCommand } from "./exec.mjs";`,
            // can-fail installs its own handler that restores files and exits; model that case too.
            otherListener ? `process.once(${JSON.stringify(signal)}, () => process.exit(99));` : "",
            // Longer than the wait for the tree below, so only the signal ends this run.
            `await runCommand('sh "$TREE" ${t.depth} ${t.fanout}', { cwd: process.cwd(), timeoutMs: 300000 });`,
          ].join("\n"),
        );
        const parent = spawn(process.execPath, ["--no-warnings", "parent.mjs"], { cwd: dir, env: { ...process.env, ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" }, stdio: "ignore" });
        const exited = new Promise<{ code: number | null; signal: string | null }>((res) => parent.on("exit", (code, sig) => res({ code, signal: sig })));
        await reapOnThrow(dir, async () => {
          try {
            await until(() => recorded(dir).length >= 2 * nodes(t));
          } finally {
            parent.kill(signal);
          }
          const how = await exited;
          // Without another listener the parent still dies by the signal, as it would without ours.
          expect(how).toEqual(otherListener ? { code: 99, signal: null } : { code: null, signal });
          expect(await survivors(recorded(dir))).toEqual([]);
        });
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);
});

// The listeners for exit and signals, called directly so vitest's own handlers never fire.
// process.kill aimed at this process is recorded instead of sent.
describe.skipIf(!posix)("exit and signal listeners", () => {
  const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const counts = (): number[] => [...SIGNALS.map((s) => process.listenerCount(s)), process.listenerCount("exit")];
  type Listener = (...args: unknown[]) => void;
  const added = (event: string, before: Listener[]): Listener[] => (process.listeners(event as "exit") as Listener[]).filter((l) => !before.includes(l));

  async function withStubbedSelfKill<T>(fn: (kills: [number, unknown][]) => Promise<T>): Promise<T> {
    const real = process.kill;
    const kills: [number, unknown][] = [];
    process.kill = ((pid: number, sig?: string | number) => {
      if (pid === process.pid) {
        kills.push([pid, sig]);
        return true;
      }
      return real.call(process, pid, sig);
    }) as typeof process.kill;
    try {
      return await fn(kills);
    } finally {
      process.kill = real;
    }
  }

  it("listens only while commands run, once however many run at a time", async () => {
    // Each command waits for a file the test creates, so b is still running when a ends.
    const dir = tempDir();
    const waitFor = (name: string): string => `until [ -e ${name} ]; do sleep 0.01; done`;
    const before = counts();
    const a = runCommand(waitFor("a-go"), { cwd: dir });
    const b = runCommand(waitFor("b-go"), { cwd: dir });
    expect(counts()).toEqual(before.map((n) => n + 1));
    writeFileSync(join(dir, "a-go"), "");
    expect((await a).exitCode).toBe(0);
    expect(counts()).toEqual(before.map((n) => n + 1));
    writeFileSync(join(dir, "b-go"), "");
    expect((await b).exitCode).toBe(0);
    expect(counts()).toEqual(before);
  });

  it("kills running commands on exit", async () => {
    const before = process.listeners("exit") as Listener[];
    const p = runCommand("sleep 30", { cwd: tempDir(), timeoutMs: 20_000 });
    const mine = added("exit", before);
    expect(mine).toHaveLength(1);
    mine[0]!(0);
    const r = await p;
    expect(r).toMatchObject({ signal: "SIGKILL", timedOut: false, exitCode: null });
  });

  it.each(SIGNALS)("on %s, kills running commands and leaves the exit to another listener", async (signal) => {
    const other = (): void => {};
    process.on(signal, other);
    try {
      await withStubbedSelfKill(async (kills) => {
        const before = process.listeners(signal) as Listener[];
        const p = runCommand("sleep 30", { cwd: tempDir(), timeoutMs: 20_000 });
        const mine = added(signal, before);
        expect(mine).toHaveLength(1);
        mine[0]!(signal);
        expect(await p).toMatchObject({ signal: "SIGKILL", timedOut: false });
        expect(kills).toEqual([]);
      });
    } finally {
      process.removeListener(signal, other);
    }
  });

  it("on a signal nothing else listens for, kills running commands, stops listening, and dies by the signal", async () => {
    const signal = SIGNALS.find((s) => process.listenerCount(s) === 0);
    if (!signal) return; // The test runner listens for all three here.
    await withStubbedSelfKill(async (kills) => {
      const before = counts();
      const p = runCommand("sleep 30", { cwd: tempDir(), timeoutMs: 20_000 });
      const mine = process.listeners(signal) as Listener[];
      expect(mine).toHaveLength(1);
      mine[0]!(signal);
      expect(kills).toEqual([[process.pid, signal]]);
      expect(counts()).toEqual(before);
      expect(await p).toMatchObject({ signal: "SIGKILL", timedOut: false });
    });
  });
});

describe.skipIf(!posix)("runCommand output and result", () => {
  const writer = (fd: 1 | 2, n: number): string => `node -e "const s='abcdefghij'.repeat(${Math.ceil(n / 10)}).slice(0, ${n}); require('fs').writeSync(${fd}, s)"`;

  it("keeps exactly maxBuffer bytes of each stream and flags what it dropped", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 0, max: 200_000 }), fc.integer({ min: 0, max: 200_000 }), fc.constantFrom(0, 1, 10, 65_536, 100_000, 300_000), async (out, err, max) => {
        const r = await runCommand(`${writer(1, out)} && ${writer(2, err)}`, { cwd: tempDir(), maxBuffer: max });
        const want = (n: number): string => "abcdefghij".repeat(Math.ceil(n / 10)).slice(0, Math.min(n, max));
        expect(r.stdout).toBe(want(out));
        expect(r.stderr).toBe(want(err));
        expect(r.stdoutTruncated).toBe(out > max);
        expect(r.stderrTruncated).toBe(err > max);
        expect(r.exitCode).toBe(0);
      }),
      { numRuns: 12 },
    );
  }, 120_000);

  it("keeps output that exactly fills maxBuffer without calling it truncated", async () => {
    const r = await runCommand(`${writer(1, 10)} && ${writer(2, 10)}`, { cwd: tempDir(), maxBuffer: 10 });
    expect(r).toMatchObject({ stdout: "abcdefghij", stderr: "abcdefghij", stdoutTruncated: false, stderrTruncated: false });
    const over = await runCommand(`${writer(1, 11)} && ${writer(2, 11)}`, { cwd: tempDir(), maxBuffer: 10 });
    expect(over).toMatchObject({ stdout: "abcdefghij", stderr: "abcdefghij", stdoutTruncated: true, stderrTruncated: true });
  });

  it("reports exit codes, timing, and whether the run passed", async () => {
    const started = Date.now();
    const r = await runCommand("echo out; echo err >&2; exit 3", { cwd: tempDir() });
    expect(r).toMatchObject({ exitCode: 3, signal: null, timedOut: false, stdout: "out\n", stderr: "err\n", stdoutTruncated: false, stderrTruncated: false });
    expect(r.durationMs).toBeGreaterThanOrEqual(0);
    expect(r.durationMs).toBeLessThanOrEqual(Date.now() - started + 5);
    expect(passed(r)).toBe(false);
    expect(passed(await runCommand("true", { cwd: tempDir() }))).toBe(true);
    const slow = await runCommand("sleep 5", { cwd: tempDir(), timeoutMs: 200 });
    // va sends SIGTERM first, so a command that does not handle it ends by it; SIGKILL follows only if it lingers.
    expect(slow).toMatchObject({ timedOut: true, signal: "SIGTERM" });
    expect(passed(slow)).toBe(false);
  });

  it("gives the command no stdin, so a command that reads it ends at once", async () => {
    // With stdin open, cat would wait until the timeout.
    const r = await runCommand("cat; echo done", { cwd: tempDir(), timeoutMs: 30_000 });
    expect(r).toMatchObject({ timedOut: false, exitCode: 0, stdout: "done\n" });
  });

  it("sets CI=1 unless CI is already set, and applies extra env on top", async () => {
    const saved = process.env.CI;
    try {
      delete process.env.CI;
      expect((await runCommand('printf %s "$CI"', { cwd: tempDir() })).stdout).toBe("1");
      process.env.CI = "true";
      expect((await runCommand('printf %s "$CI"', { cwd: tempDir() })).stdout).toBe("true");
      expect((await runCommand('printf %s "$CI-$X"', { cwd: tempDir(), env: { CI: "no", X: "y" } })).stdout).toBe("no-y");
    } finally {
      if (saved === undefined) delete process.env.CI;
      else process.env.CI = saved;
    }
  });

  it("reports a command that could not start, and stops listening", async () => {
    const before = [process.listenerCount("SIGINT"), process.listenerCount("exit")];
    const r = await runCommand("true", { cwd: join(tempDir(), "missing") });
    expect(r.spawnError).toMatch(/ENOENT/);
    expect(r.exitCode).toBeNull();
    expect(passed(r)).toBe(false);
    expect([process.listenerCount("SIGINT"), process.listenerCount("exit")]).toEqual(before);
  });
});

describe("tail, which, and probe", () => {
  it("tail keeps the last lines and says how many came before", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("a", "b c", "", "  d"), { maxLength: 12 }), fc.integer({ min: 1, max: 6 }), fc.constantFrom("", "\n", " \n\t"), (lines, k, trailing) => {
        const all = (lines.join("\n") + trailing).replace(/\s+$/, "").split("\n");
        const want = all.length <= k ? all.join("\n") : [`... (${all.length - k} earlier lines)`, ...all.slice(-k)].join("\n");
        expect(tail(lines.join("\n") + trailing, k)).toBe(want);
      }),
      { numRuns: 500 },
    );
    expect(tail(Array.from({ length: 45 }, (_, i) => `l${i}`).join("\n"))).toBe(["... (5 earlier lines)", ...Array.from({ length: 40 }, (_, i) => `l${i + 5}`)].join("\n"));
  });

  it("tail stays short in characters: long lines are cut, a progress bar shows its last state, and the whole tail has a cap", () => {
    // One JSON line of 5 MB, as jest --json and vitest --reporter=json print.
    const json = tail(JSON.stringify({ results: "x".repeat(5_000_000) }));
    expect(json.length).toBeLessThan(500);
    expect(json).toMatch(/^\{"results":"x+ \.\.\. \(4999\d{3} more characters\)$/);
    expect(tail("10%\r20%\r30%\ndone")).toBe("30%\ndone");
    const long = Array.from({ length: 30 }, (_, i) => `${i} ${"y".repeat(390)}`);
    const t = tail(long.join("\n"), 30);
    expect(t.length).toBeLessThanOrEqual(4100);
    expect(t.split("\n").at(-1)).toBe(long.at(-1));
    expect(t.split("\n")[0]).toMatch(/^\.\.\. \(\d+ earlier lines\)$/);
  });

  it.skipIf(!posix)("which finds a program on PATH and nothing for a missing one", () => {
    const sh = which("sh");
    expect(sh).toMatch(/\/sh$/);
    expect(sh && existsSync(sh)).toBe(true);
    expect(sh).toBe(sh!.trim());
    expect(which("no-such-program-va-test")).toBeUndefined();
  });

  it("probe returns trimmed output, and the error text when the program fails, is missing, or hangs", () => {
    expect(probe(process.execPath, ["-e", "console.log('  hi  ')"])).toEqual({ ok: true, output: "hi" });
    expect(probe(process.execPath, ["-e", "console.error(' bad '); process.exit(2)"])).toEqual({ ok: false, output: "bad" });
    expect(probe(process.execPath, ["-e", "console.log(' only out '); process.exit(2)"])).toEqual({ ok: false, output: "only out" });
    const missing = probe(join(tempDir(), "no-such-program"), []);
    expect(missing.ok).toBe(false);
    expect(missing.output).toMatch(/ENOENT/);
    expect(probe(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 300 }).ok).toBe(false);
  });
});
