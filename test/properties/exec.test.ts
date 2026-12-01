// Property tests for runCommand: whatever process tree a command starts, nothing it started outlives it.
// Each generated tree records the PID of every shell and every sleeper it starts; afterwards every recorded
// PID must be gone. Covered: a timeout, a shell that exits while background children still hold its output,
// and the parent process being killed by a signal. Not covered: a descendant that calls setsid to leave the
// process group. POSIX only; Windows uses taskkill and is not run here.
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import * as nodeModule from "node:module";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { runCommand } from "../../src/core/exec.js";
import { cleanupTemp, tempDir } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS_SLOW ?? 8);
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
sleep 30 &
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

async function survivors(pids: number[]): Promise<number[]> {
  const deadline = Date.now() + 5000;
  let left = pids.filter(alive);
  while (left.length && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
    left = left.filter(alive);
  }
  for (const pid of left) process.kill(pid, "SIGKILL");
  return left;
}

async function until(cond: () => boolean, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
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
  it("kills the whole tree on timeout", async () => {
    await fc.assert(
      fc.asyncProperty(tree, async (t) => {
        const { dir, env } = workspace();
        const r = await runCommand(`sh "$TREE" ${t.depth} ${t.fanout}`, { cwd: dir, env: { ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" }, timeoutMs: 1500 });
        expect(r.timedOut).toBe(true);
        expect(recorded(dir).length).toBeGreaterThan(0);
        expect(await survivors(recorded(dir))).toEqual([]);
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);

  it("returns when the shell exits, even while background children hold its output, and kills them", async () => {
    await fc.assert(
      fc.asyncProperty(tree, async (t) => {
        const { dir, env } = workspace();
        const started = Date.now();
        const r = await runCommand(`sh "$TREE" ${t.depth} ${t.fanout} & until [ $(wc -l < "$PIDS" 2>/dev/null || echo 0) -ge ${2 * nodes(t)} ]; do sleep 0.05; done; echo done`, {
          cwd: dir,
          env: { ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" },
          timeoutMs: 8000,
        });
        expect(r.timedOut).toBe(false);
        expect(r.exitCode).toBe(0);
        expect(r.stdout).toContain("done");
        expect(Date.now() - started).toBeLessThan(5000);
        expect(recorded(dir)).toHaveLength(2 * nodes(t));
        expect(await survivors(recorded(dir))).toEqual([]);
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);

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
            `await runCommand('sh "$TREE" ${t.depth} ${t.fanout}', { cwd: process.cwd(), timeoutMs: 60000 });`,
          ].join("\n"),
        );
        const parent = spawn(process.execPath, ["--no-warnings", "parent.mjs"], { cwd: dir, env: { ...process.env, ...env, IGNORE: t.ignore ? "1" : "0", QUIET: t.quiet ? "1" : "0" }, stdio: "ignore" });
        const exited = new Promise<{ code: number | null; signal: string | null }>((res) => parent.on("exit", (code, sig) => res({ code, signal: sig })));
        await until(() => recorded(dir).length >= 2 * nodes(t));
        parent.kill(signal);
        const how = await exited;
        // Without another listener the parent still dies by the signal, as it would without ours.
        expect(how).toEqual(otherListener ? { code: 99, signal: null } : { code: null, signal });
        expect(await survivors(recorded(dir))).toEqual([]);
      }),
      { numRuns: RUNS, endOnFailure: true },
    );
  }, 120_000);
});
