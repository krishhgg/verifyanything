// Sandboxed CLI runs (such as Codex workspace-write with network disabled, read-only .git, and read-only HOME)
// must never hang on synchronous stdin pipes, lose child Node stdout/stderr, fail on read-only key/worktree paths,
// or let parallel sandboxes undo each other's breaks across Linux PID namespaces.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { execGit, launch, runCommand } from "../src/core/exec.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
const skipPosixPerm = process.platform === "win32" || isRoot;

const unlockPaths: string[] = [];
const cleanupDirs: string[] = [];
afterEach(() => {
  while (unlockPaths.length) {
    const p = unlockPaths.pop()!;
    try {
      chmodSync(p, 0o755);
    } catch {
      // Best-effort unlock before temp cleanup.
    }
  }
  while (cleanupDirs.length) {
    const d = cleanupDirs.pop()!;
    try {
      rmSync(d, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of test-created sandbox state dirs.
    }
  }
});
afterAll(cleanupTemp);

function runVa(repo: string, args: string[], env: NodeJS.ProcessEnv) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd: repo, env, encoding: "utf8", timeout: 20_000 });
}

function sandboxStateDir(home: string, tmp: string): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const stateDir = process.platform === "win32" ? join(home, "AppData", "Local", "verifyanything") : join(home, ".local", "state", "verifyanything");
  const homeTag = createHash("sha256").update(stateDir).digest("hex").slice(0, 12);
  return join(tmp, `verifyanything-state-${uid}-${homeTag}`);
}

describe("Codex workspace-write sandbox compatibility", () => {
  it.skipIf(skipPosixPerm)("seals runs, honors base .gitattributes under read-only .git, verifies outside sandbox, and rejects same-path repo replacement", () => {
    const home = tempDir("va-sb-home-");
    const tmp = tempDir("va-sb-tmp-");
    const env = { ...process.env, HOME: home, TMPDIR: tmp };

    // Initialize the user's machine seal key in `home` beforehand, as an unsandboxed machine already has.
    const bootstrapRepo = makeRepo({ "b.txt": "b\n" });
    expect(runVa(bootstrapRepo, ["new-run", "--json"], env).status).toBe(0);

    const repo = makeRepo({
      "math.js": "export function add(a, b) { return a + b; }\n",
      "math.test.js": 'import assert from "node:assert/strict"; import { add } from "./math.js"; assert.equal(add(2, 3), 5); console.log("sum", add(2, 3));\n',
      "data.txt": "a\nb\n",
    });
    git(repo, "checkout", "-qb", "feat/refactor");
    writeFileSync(join(repo, "math.js"), "export function add(a, b) { const s = a + b; return s; }\n");
    writeFileSync(join(repo, ".gitattributes"), "*.txt text eol=crlf\n");
    writeFileSync(join(repo, "data.txt"), "a\r\nb\r\n");
    git(repo, "add", ".gitattributes", "math.js", "data.txt");
    git(repo, "commit", "-qm", "refactor and crlf attrs");

    const gitDir = join(repo, ".git");
    chmodSync(gitDir, 0o555);
    unlockPaths.push(gitDir);

    const nr = runVa(repo, ["new-run", "--json"], env);
    expect(nr.status, nr.stderr).toBe(0);
    const runId = (JSON.parse(nr.stdout) as { runId: string }).runId;
    expect(existsSync(join(gitDir, "verifyanything-run-key"))).toBe(false);

    const same = runVa(repo, ["same", "--against", "main", "--", "node", "math.test.js"], env);
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).toContain("identical output");

    // Branch adds `*.txt text eol=crlf`: read-only base checkout must use base .gitattributes (LF, 4 bytes),
    // not working-tree .gitattributes (CRLF, 6 bytes), so `va same --against main` reports a real difference.
    const eolDiff = runVa(repo, ["same", "--against", "main", "--", "node", "-e", 'console.log(require("fs").readFileSync("data.txt").length)'], env);
    expect(eolDiff.status).not.toBe(0);
    expect(eolDiff.stdout + eolDiff.stderr).toMatch(/differ|not identical/i);

    const note = runVa(repo, ["note", "from read-only git", "--kind", "note"], env);
    expect(note.status, note.stderr).toBe(0);

    const insideReport = runVa(repo, ["report"], env);
    expect(insideReport.status, insideReport.stderr).toBe(0);
    expect(insideReport.stdout).toContain("from read-only git");
    expect(insideReport.stdout).toContain("against `main`");

    // Unlock .git (exiting the sandbox): va report must still accept the run and create the clone key for future runs.
    chmodSync(gitDir, 0o755);
    const outsideReport = runVa(repo, ["report"], env);
    expect(outsideReport.status, outsideReport.stderr).toBe(0);
    expect(outsideReport.stdout).toContain("from read-only git");
    expect(existsSync(join(gitDir, "verifyanything-run-key"))).toBe(true);

    // Trust boundaries still hold: another HOME and a copy at another path must both refuse the run.
    const otherHome = tempDir("va-sb-other-home-");
    const otherHomeRep = runVa(repo, ["report", "--run", runId], { ...env, HOME: otherHome });
    expect(otherHomeRep.status).not.toBe(0);
    expect(otherHomeRep.stderr).toMatch(/has no seal from va in this repository on this machine/);

    const copy = join(tempDir("va-sb-copy-"), "repo");
    cpSync(repo, copy, { recursive: true });
    const copyRep = runVa(copy, ["report", "--run", runId], env);
    expect(copyRep.status).not.toBe(0);
    expect(copyRep.stderr).toMatch(/has no seal from va in this repository on this machine/);

    // Replaying a read-only-.git seal into a recreated repo at the EXACT same path must be refused even
    // when ext4 reuses the .git inode (both `rm -rf .git && git init` in place and recreating the same files
    // before `git init`), because `.git`'s birthtimeNs is bound into the seal.
    const savedRuns = join(tempDir("va-sb-saved-"), "runs");
    cpSync(join(repo, ".verify", "runs"), savedRuns, { recursive: true });
    // Case A: `rm -rf .git && git init` in place (same inode reuse on ext4).
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@e.com");
    git(repo, "config", "user.name", "T");
    git(repo, "add", "math.js", "math.test.js", "data.txt", ".gitattributes");
    git(repo, "commit", "-qm", "reinit");
    const reinitReplay = runVa(repo, ["report", "--run", runId], env);
    expect(reinitReplay.status).not.toBe(0);
    expect(reinitReplay.stderr).toMatch(/has no seal from va in this repository on this machine/);

    // Case B: delete repo, write the same three files BEFORE `git init`, then copy `.verify/runs` back.
    rmSync(repo, { recursive: true, force: true });
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "math.js"), "export function add(a, b) { return a + b; }\n");
    writeFileSync(join(repo, "math.test.js"), "console.log(1);\n");
    writeFileSync(join(repo, "data.txt"), "a\nb\n");
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@e.com");
    git(repo, "config", "user.name", "T");
    git(repo, "add", "math.js", "math.test.js", "data.txt");
    git(repo, "commit", "-qm", "fresh");
    mkdirSync(join(repo, ".verify"), { recursive: true });
    writeFileSync(join(repo, ".verify", ".gitignore"), "runs/\ncan-fail.lock\n");
    cpSync(savedRuns, join(repo, ".verify", "runs"), { recursive: true });
    const replayed = runVa(repo, ["report", "--run", runId], env);
    expect(replayed.status).not.toBe(0);
    expect(replayed.stderr).toMatch(/has no seal from va in this repository on this machine/);

    // Corrupt existing .git/verifyanything-run-key still fails closed.
    writeFileSync(join(repo, ".git", "verifyanything-run-key"), "not-a-valid-key");
    const corrupt = runVa(repo, ["note", "bad", "--kind", "note"], env);
    expect(corrupt.status).not.toBe(0);
    expect(corrupt.stderr).toMatch(/is not a key va wrote/);
  });

  it.skipIf(skipPosixPerm)("falls back to a private uid-owned tmpdir key when HOME and .git are read-only, and refuses unsafe tmpdir targets", () => {
    const home = tempDir("va-sb-rohome-");
    const tmp = tempDir("va-sb-rotmp-");
    cleanupDirs.push(sandboxStateDir(home, tmp));
    const repo = makeRepo({ "a.txt": "a\n" });
    const gitDir = join(repo, ".git");
    chmodSync(home, 0o555);
    chmodSync(gitDir, 0o555);
    unlockPaths.push(home, gitDir);

    const env = { ...process.env, HOME: home, TMPDIR: tmp };
    const nr = runVa(repo, ["new-run", "--json"], env);
    expect(nr.status, nr.stderr).toBe(0);
    const runId = (JSON.parse(nr.stdout) as { runId: string }).runId;
    const note = runVa(repo, ["note", "from read-only home", "--kind", "note"], env);
    expect(note.status, note.stderr).toBe(0);

    // Unlock HOME and .git (outside sandbox): the run recorded under the sandbox key must still validate.
    chmodSync(home, 0o755);
    chmodSync(gitDir, 0o755);
    const outsideReport = runVa(repo, ["report"], env);
    expect(outsideReport.status, outsideReport.stderr).toBe(0);
    expect(outsideReport.stdout).toContain("from read-only home");

    // Different HOME must not share the tmpdir fallback key.
    const otherHome = tempDir("va-sb-other2-");
    const otherRep = runVa(repo, ["report", "--run", runId], { ...env, HOME: otherHome });
    expect(otherRep.status).not.toBe(0);
    expect(otherRep.stderr).toMatch(/has no seal from va in this repository on this machine/);

    // Unsafe pre-created tmpdir fallback (world-readable 0755 or symlink) must fail closed.
    const badHome1 = tempDir("va-sb-bad1-");
    const badTmp1 = tempDir("va-sb-badtmp1-");
    const repo2 = makeRepo({ "a.txt": "a\n" });
    const preCreated = sandboxStateDir(badHome1, badTmp1);
    mkdirSync(preCreated, { mode: 0o755 });
    chmodSync(preCreated, 0o755);
    chmodSync(badHome1, 0o555);
    unlockPaths.push(badHome1);
    const bad1 = runVa(repo2, ["note", "x", "--kind", "note"], { ...process.env, HOME: badHome1, TMPDIR: badTmp1 });
    expect(bad1.status).not.toBe(0);
    expect(bad1.stderr).toMatch(/temp fallback unavailable/i);

    const badHome2 = tempDir("va-sb-bad2-");
    const badTmp2 = tempDir("va-sb-badtmp2-");
    const linkTarget = tempDir("va-sb-linktarget-");
    chmodSync(linkTarget, 0o700);
    symlinkSync(linkTarget, sandboxStateDir(badHome2, badTmp2));
    chmodSync(badHome2, 0o555);
    unlockPaths.push(badHome2);
    const bad2 = runVa(repo2, ["note", "x", "--kind", "note"], { ...process.env, HOME: badHome2, TMPDIR: badTmp2 });
    expect(bad2.status).not.toBe(0);
    expect(bad2.stderr).toMatch(/temp fallback unavailable/i);
  });

  it.skipIf(process.platform !== "linux")("FIFO stdio under CODEX_SANDBOX_NETWORK_DISABLED=1 caps floods in memory, flags detached-helper truncation, preserves /dev/stdout reopens, and cleans up", async () => {
    const tmp = tempDir("va-sb-stdio-");
    const repo = makeRepo({ "a.txt": "hello\n" });
    const prevNet = process.env.CODEX_SANDBOX_NETWORK_DISABLED;
    const prevTmp = process.env.TMPDIR;
    process.env.CODEX_SANDBOX_NETWORK_DISABLED = "1";
    process.env.TMPDIR = tmp;
    try {
      const r = await runCommand(`${JSON.stringify(process.execPath)} -e "console.log('out-ok'); console.error('err-ok');"`, { cwd: repo });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("out-ok\n");
      expect(r.stderr).toBe("err-ok\n");
      expect(r.stdoutTruncated).toBe(false);
      expect(r.stderrTruncated).toBe(false);

      // Flood is capped in memory through the FIFO (no growing temp file on disk).
      const flood = await runCommand("yes | head -n 50000", { cwd: repo, maxBuffer: 64 });
      expect(flood.stdout.length).toBe(64);
      expect(flood.stdoutTruncated).toBe(true);

      // Reopening /dev/stdout or /dev/stderr keeps earlier output instead of truncating/overwriting at offset 0.
      const reopen = await runCommand("echo one; echo two > /dev/stdout; echo three", { cwd: repo });
      expect(reopen.exitCode).toBe(0);
      expect(reopen.stdout).toBe("one\ntwo\nthree\n");

      // A detached helper still holding stdout open is drained briefly and flagged as truncated.
      // Wait for the detached shell to start before the parent exits, and wait for the parent PID to exit
      // before printing LATE RESULT so output is guaranteed to arrive during the 250ms post-exit drain window.
      const detachedStarted = join(tmp, "detached.started");
      const detached = await runCommand(
        `echo early; setsid sh -c 'touch "$1"; while kill -0 "$2" 2>/dev/null; do sleep 0.01; done; sleep 0.02; echo LATE RESULT; sleep 5' _ ${JSON.stringify(detachedStarted)} "$$" </dev/null & i=0; while [ ! -f ${JSON.stringify(detachedStarted)} ] && [ "$i" -lt 200 ]; do sleep 0.01; i=$((i+1)); done`,
        { cwd: repo },
      );
      expect(detached.exitCode).toBe(0);
      expect(detached.stdout).toContain("early");
      expect(detached.stdout).toContain("LATE RESULT");
      expect(detached.stdoutTruncated).toBe(true);

      const hash = execGit(["hash-object", "--stdin"], { cwd: repo, input: "hello\n", encoding: "utf8" }).trim();
      expect(hash).toBe("ce013625030ba8dba906f756967f9e9ca394464a");
      expect(readdirSync(tmp).filter((e) => e.startsWith("va-stdio-") || e.startsWith("va-stdin-"))).toEqual([]);
    } finally {
      if (prevNet === undefined) delete process.env.CODEX_SANDBOX_NETWORK_DISABLED;
      else process.env.CODEX_SANDBOX_NETWORK_DISABLED = prevNet;
      if (prevTmp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = prevTmp;
    }
  });

  it.skipIf(process.platform !== "linux")("treats locks from another Linux PID namespace as unknown (never breaks can-fail or state.lock)", () => {
    const home = tempDir("va-pidns-home-");
    const repo = makeRepo({ "a.txt": "original\n" });
    const env = { ...process.env, HOME: home, VA_LOCK_TIMEOUT_MS: "200" };

    // 1. Cross-PID-namespace can-fail lock (same host, dead pid in this namespace, different pidNs):
    // va restore must treat it as unknown and refuse without undoing the break, naming --force-stale.
    const lockDir = join(repo, ".verify", "can-fail.lock");
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(repo, ".verify", ".gitignore"), "runs/\ncan-fail.lock\n");
    writeFileSync(join(repo, "a.txt"), "BROKEN\n");
    writeFileSync(
      join(lockDir, "1.json"),
      JSON.stringify({
        version: 2,
        id: "ns-run-1",
        pid: 999999999,
        host: hostname(),
        pidNs: "pid:[9999999999]",
        startedAt: new Date().toISOString(),
        state: "breaking",
      }),
    );
    const rest = runVa(repo, ["restore"], env);
    expect(rest.status).not.toBe(0);
    expect(rest.stderr).toMatch(/another PID namespace/);
    expect(rest.stderr).toMatch(/--force-stale/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("BROKEN\n");
    rmSync(lockDir, { recursive: true, force: true });
    writeFileSync(join(repo, "a.txt"), "original\n");

    // 2. Cross-PID-namespace state.lock (same host, dead pid in this namespace, different pidNs):
    // lockIsStale must return false and refuse after VA_LOCK_TIMEOUT_MS instead of breaking it.
    const runsDir = join(repo, ".verify", "runs");
    mkdirSync(runsDir, { recursive: true });
    writeFileSync(
      join(runsDir, "state.lock"),
      JSON.stringify({ pid: 999999999, host: hostname(), pidNs: "pid:[9999999999]", at: new Date().toISOString(), id: "x" }),
    );
    const note = runVa(repo, ["note", "blocked", "--kind", "note"], env);
    expect(note.status).not.toBe(0);
    expect(note.stderr).toMatch(/Another va process.*has held/);
    expect(existsSync(join(runsDir, "state.lock"))).toBe(true);
  });

  const hasCodexSandbox = (() => {
    if (process.platform !== "linux" || isRoot) return false;
    try {
      const l = launch("codex", ["sandbox", "--help"]);
      return spawnSync(l.file, l.args, { stdio: "ignore" }).status === 0;
    } catch {
      return false;
    }
  })();

  it.skipIf(!hasCodexSandbox)("runs full va workflow (--patch, --edit, --against, symlink, and overlapping sandboxes) inside real codex workspace-write sandbox", async () => {
    const home = tempDir("va-codex-real-home-");
    const sbTmp = tempDir("va-codex-tmp-");
    cleanupDirs.push(sandboxStateDir(home, sbTmp));
    const repo = makeRepo({
      "math.js": "export function add(a, b) { return a + b; }\n",
      "math.test.js": 'import assert from "node:assert/strict"; import { add } from "./math.js"; assert.equal(add(2, 3), 5); console.log("ok", add(2, 3));\n',
      "slow.js": "export const val = 1;\n",
      "slow.test.js": 'import { existsSync, writeFileSync } from "node:fs"; import { val } from "./slow.js"; if (val !== 1) { writeFileSync("marker.txt", "in-broken"); const end = Date.now() + 30_000; while (!existsSync("release.txt") && Date.now() < end) await new Promise(r => setTimeout(r, 25)); process.exit(1); }\n',
    });
    symlinkSync("math.js", join(repo, "math-link.js"));
    git(repo, "add", "math-link.js");
    git(repo, "commit", "-qm", "add symlink");
    git(repo, "checkout", "-qb", "feat/refactor");
    writeFileSync(join(repo, "math.js"), "export function add(a, b) { const s = a + b; return s; }\n");
    git(repo, "commit", "-qam", "refactor");

    const patchPath = join(tempDir("va-codex-patch-"), "break.diff");
    writeFileSync(
      patchPath,
      [
        "diff --git a/math.js b/math.js",
        "--- a/math.js",
        "+++ b/math.js",
        "@@ -1 +1 @@",
        "-export function add(a, b) { const s = a + b; return s; }",
        "+export function add(a, b) { const s = a - b; return s; }",
        "",
      ].join("\n"),
    );

    chmodSync(home, 0o555);
    unlockPaths.push(home);
    // Isolate TMPDIR and exclude shared /tmp so Codex's sandbox never plants an empty `/tmp/.git`
    // that would interfere with concurrent tests (e.g. test/canfail-nested-repos.test.ts).
    const sbEnv = { ...process.env, HOME: home, TMPDIR: sbTmp };
    const sbBaseArgs = ["sandbox", "-c", 'sandbox_mode="workspace-write"', "-c", "sandbox_workspace_write.exclude_slash_tmp=true", "--", process.execPath, CLI];
    const runSb = (args: string[]) => {
      const ioDir = tempDir("va-codex-io-");
      const outPath = join(ioDir, "stdout");
      const errPath = join(ioDir, "stderr");
      const outFd = openSync(outPath, "w");
      const errFd = openSync(errPath, "w");
      try {
        const l = launch("codex", [...sbBaseArgs, ...args]);
        const res = spawnSync(l.file, l.args, {
          cwd: repo,
          env: sbEnv,
          stdio: ["ignore", outFd, errFd],
          timeout: 20_000,
        });
        return {
          status: res.status,
          stdout: readFileSync(outPath, "utf8"),
          stderr: readFileSync(errPath, "utf8"),
        };
      } finally {
        closeSync(outFd);
        closeSync(errFd);
      }
    };

    const nr = runSb(["new-run", "--json"]);
    expect(nr.status, nr.stderr).toBe(0);
    const add = runSb(["checks", "add", "unit", "--lane", "unit", "--covers", "math.js", "--", "node", "math.test.js"]);
    expect(add.status, add.stderr).toBe(0);
    const run = runSb(["run", "--check", "unit"]);
    expect(run.status, run.stderr).toBe(0);
    const cf = runSb(["can-fail", "--check", "unit", "--edit", "math.js", "--find", "a + b", "--replace", "a - b", "--expect", "AssertionError"]);
    expect(cf.status, cf.stderr).toBe(0);
    expect(cf.stdout).toContain("can fail");

    // Blocker 1: `va can-fail --patch` inside network-off Codex sandbox.
    const cfPatch = runSb(["can-fail", "--check", "unit", "--patch", patchPath, "--expect", "AssertionError"]);
    expect(cfPatch.status, cfPatch.stderr).toBe(0);
    expect(cfPatch.stdout).toContain("can fail");

    const same = runSb(["same", "--against", "main", "--", "node", "math.test.js"]);
    expect(same.status, same.stderr).toBe(0);
    expect(same.stdout).toContain("identical output");

    // Blocker 3: Overlapping second Codex sandbox while first sandbox is mid-break must refuse and NEVER undo the break.
    const io1 = tempDir("va-codex-io1-");
    const out1 = join(io1, "stdout");
    const err1 = join(io1, "stderr");
    const fdOut1 = openSync(out1, "w");
    const fdErr1 = openSync(err1, "w");
    const l1 = launch("codex", [
      ...sbBaseArgs,
      "can-fail",
      "--edit",
      "slow.js",
      "--find",
      "val = 1",
      "--replace",
      "val = 2",
      "--",
      "node",
      "slow.test.js",
    ]);
    const child1 = spawn(l1.file, l1.args, { cwd: repo, env: sbEnv, stdio: ["ignore", fdOut1, fdErr1] });
    closeSync(fdOut1);
    closeSync(fdErr1);
    const done1 = new Promise<number | null>((res) => child1.once("exit", (code) => res(code)));
    const releaseFile = join(repo, "release.txt");
    try {
      const deadline = Date.now() + 10_000;
      while (!existsSync(join(repo, "marker.txt")) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(existsSync(join(repo, "marker.txt")), "first sandbox must reach broken pass").toBe(true);
      const second = runSb(["can-fail", "--edit", "math.js", "--find", "a + b", "--replace", "a - b", "--", "node", "math.test.js"]);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toMatch(/another PID namespace/);
    } finally {
      writeFileSync(releaseFile, "go");
    }
    const code1 = await done1;
    expect(code1, readFileSync(err1, "utf8")).toBe(0);
    expect(readFileSync(out1, "utf8")).toContain("can fail");
    expect(readFileSync(join(repo, "slow.js"), "utf8")).toBe("export const val = 1;\n");
    rmSync(join(repo, "marker.txt"), { force: true });
    rmSync(releaseFile, { force: true });

    const repIn = runSb(["report"]);
    expect(repIn.status, repIn.stderr).toBe(0);
    expect(repIn.stdout).toContain("unit");
    expect(repIn.stdout).toContain("against `main`");

    // Outside sandbox: report still validates the run sealed inside the sandbox.
    chmodSync(home, 0o755);
    const repOut = execFileSync(process.execPath, [CLI, "report"], { cwd: repo, env: sbEnv, encoding: "utf8" });
    expect(repOut).toContain("unit");
    expect(repOut).toContain("against `main`");
  }, 60_000);
});
