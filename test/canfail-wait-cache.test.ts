import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { checkCanFail, processStart } from "../src/core/canFail.js";
import { currentPidNs } from "../src/core/exec.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

// Verifies that waitForCheckRuns caches a confirmed processStart check for VERIFY_OWNER_TTL_MS
// instead of re-querying /proc/<pid>/stat or spawning ps/powershell on every 25-500 ms poll.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, readFileSync: vi.fn(real.readFileSync) };
});
vi.mock("node:child_process", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:child_process")>();
  return { ...real, execFileSync: vi.fn(real.execFileSync) };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");
const realCp = await vi.importActual<typeof import("node:child_process")>("node:child_process");

afterAll(cleanupTemp);

let watchedPid: number | undefined;
let processStartQueries = 0;
let lastStatWasWatched = false;

beforeEach(() => {
  watchedPid = undefined;
  processStartQueries = 0;
  lastStatWasWatched = false;
  vi.mocked(readFileSync).mockImplementation(((p: Parameters<typeof readFileSync>[0], opts?: Parameters<typeof readFileSync>[1]) => {
    // On Linux, processStart reads /proc/<pid>/stat immediately followed by /proc/sys/kernel/random/boot_id,
    // whereas isZombie reads only /proc/<pid>/stat. Tracking the pair counts only processStart(watchedPid).
    if (process.platform === "linux" && watchedPid && typeof p === "string") {
      if (p.startsWith("/proc/") && p.endsWith("/stat")) {
        lastStatWasWatched = p === `/proc/${watchedPid}/stat`;
      } else if (p === "/proc/sys/kernel/random/boot_id" && lastStatWasWatched) {
        processStartQueries += 1;
        lastStatWasWatched = false;
      }
    }
    return realFs.readFileSync(p, opts as never);
  }) as typeof readFileSync);
  vi.mocked(execFileSync).mockImplementation(((file: string, args?: readonly string[], opts?: unknown) => {
    if (watchedPid && /(?:powershell\.exe|\/ps)$/i.test(file) && args?.some((a) => a.includes(String(watchedPid)))) {
      processStartQueries += 1;
    }
    return realCp.execFileSync(file, args as never, opts as never);
  }) as typeof execFileSync);
});

describe("waitForCheckRuns processStart caching", () => {
  it("reuses a confirmed running owner across polls and reacts immediately once the process exits", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" }, { git: false });
    const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
    const holderExited = new Promise<void>((done) => holder.once("close", () => done()));
    try {
      const pid = holder.pid!;
      const pidStart = processStart(repo, pid);
      expect(pidStart).toBeTruthy();
      const checksDir = join(repo, ".verify", "can-fail.lock", "checks");
      mkdirSync(checksDir, { recursive: true });
      const pidNs = currentPidNs();
      writeFileSync(
        join(checksDir, "wait-cache.json"),
        JSON.stringify({
          version: 1,
          id: "wait-cache",
          pid,
          host: hostname(),
          startedAt: new Date().toISOString(),
          until: new Date(Date.now() + 60_000).toISOString(),
          what: "long check",
          ...(pidStart ? { pidStart } : {}),
          ...(pidNs ? { pidNs } : {}),
        }),
      );

      watchedPid = pid;
      processStartQueries = 0;

      const waits: string[] = [];
      const proof = checkCanFail(
        repo,
        {
          command: 'node -e "process.exit(require(\'node:fs\').readFileSync(\'a.txt\', \'utf8\').includes(\'BROKEN\') ? 1 : 0)"',
          edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }],
        },
        { onWait: (m) => waits.push(m) },
      );

      // Wait ~1.2 s so waitForCheckRuns executes 5+ poll intervals (25, 50, 100, 200, 400, 500 ms).
      await new Promise((r) => setTimeout(r, 1200));
      expect(waits.length).toBe(1);
      const queriesBeforeExit = processStartQueries;
      holder.kill("SIGKILL");
      await holderExited;

      const res = await proof;
      expect(res.entry.verdict).toBe("can-fail");
      // One processStart call on the initial poll, then reused via pidAlive for the rest of the 1.2 s wait.
      expect(queriesBeforeExit).toBe(1);
    } finally {
      try {
        holder.kill("SIGKILL");
      } catch {}
    }
  });
});
