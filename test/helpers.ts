import { chmodSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import type { SetupContext } from "../src/setup/clients.js";

const made: string[] = [];

export function tempDir(prefix = "va-test-"): string {
  // Real path: on macOS /var links to /private/var, and on Windows native realpath expands 8.3 short names (RUNNER~1 -> runneradmin) to match git.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
  made.push(dir);
  return dir;
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content);
  }
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

export function makeRepo(files: Record<string, string>, opts: { git?: boolean } = {}): string {
  const root = tempDir();
  writeFiles(root, files);
  if (opts.git !== false) {
    git(root, "init", "-q", "-b", "main");
    git(root, "config", "user.name", "Test");
    git(root, "config", "user.email", "test@example.com");
    git(root, "config", "core.autocrlf", "false");
    git(root, "config", "core.longpaths", "true");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "initial");
  }
  return root;
}

function makeWritable(path: string): void {
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink()) return;
    chmodSync(path, st.isDirectory() ? 0o700 : 0o600);
    if (st.isDirectory()) {
      for (const entry of readdirSync(path)) makeWritable(join(path, entry));
    }
  } catch {
    // Best effort before rmSync.
  }
}

export function cleanupTemp(): void {
  for (const d of made.splice(0)) {
    try {
      rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
        makeWritable(d);
        rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } else {
        throw e;
      }
    }
  }
}

/** A tiny Node project whose test suite passes, for fail-first and run tests. */
export const LEAP_REPO: Record<string, string> = {
  "package.json": JSON.stringify({ name: "leap", version: "1.0.0", type: "module", scripts: { test: "node --test" } }, null, 2),
  "src/leap.js": [
    "export function isLeapYear(year) {",
    "  if (year % 400 === 0) return true;",
    "  if (year % 100 === 0) return false;",
    "  return year % 4 === 0;",
    "}",
    "",
  ].join("\n"),
  "test/leap.test.js": [
    "import { test } from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { isLeapYear } from '../src/leap.js';",
    "",
    "test('common cases', () => {",
    "  assert.equal(isLeapYear(2024), true);",
    "  assert.equal(isLeapYear(2023), false);",
    "  assert.equal(isLeapYear(2000), true);",
    "});",
    "",
    "test('century years', () => {",
    "  assert.equal(isLeapYear(1900), false);",
    "  assert.equal(isLeapYear(2100), false);",
    "});",
    "",
  ].join("\n"),
};

/**
 * A github.com remote whose pushes land in a local bare repo, with no network. The remote is
 * git@github.com:<owner>/<repo>.git, and the repo's core.sshCommand is a script that runs the git command
 * it is given in a folder holding the bare repo, instead of connecting. `ssh` replaces that script, for
 * tests of how publish talks to ssh. Returns the bare repo.
 */
export function fakeGitHub(repo: string, opts: { ownerRepo?: string; remote?: string; ssh?: string } = {}): string {
  const ownerRepo = opts.ownerRepo ?? "acme/leap";
  const root = tempDir("va-github-");
  const bare = join(root, `${ownerRepo}.git`);
  mkdirSync(bare, { recursive: true });
  git(bare, "init", "-q", "--bare");
  const ssh = join(root, "ssh");
  const run = `for a; do last="$a"; done\ncd "$(dirname "$0")" && exec sh -c "$(printf %s "$last" | sed 's/^git-/git /')"\n`;
  writeFileSync(ssh, `#!/bin/sh\n# Stands in for ssh to github.com: runs the git command it was given against the repos in this folder.\n${opts.ssh ?? run}`, { mode: 0o755 });
  git(repo, "remote", "add", opts.remote ?? "origin", `git@github.com:${ownerRepo}.git`);
  // Forward slashes and quotes so Git for Windows' MSYS2 sh does not strip backslashes or split spaces.
  git(repo, "config", "core.sshCommand", `'${ssh.replace(/\\/g, "/")}'`);
  return bare;
}

/** Asserts that a child terminated by VA_FAULT (SIGKILL) died abruptly (SIGKILL on POSIX, non-zero exit on Windows). */
export function expectKilled(r: { status: number | null; signal: NodeJS.Signals | null }): void {
  if (process.platform === "win32") {
    if (r.signal !== "SIGKILL" && !(r.status !== null && r.status !== 0)) {
      throw new Error(`expected child to be killed, got status=${String(r.status)} signal=${String(r.signal)}`);
    }
  } else if (r.signal !== "SIGKILL") {
    throw new Error(`expected SIGKILL, got status=${String(r.status)} signal=${String(r.signal)}`);
  }
}


/**
 * A second launcher for tests that switch launchers: Node running another install of this package.
 * Setup copies nothing for it, so a test can switch to it as often as it likes. Its paths do not exist.
 */
export const OTHER_LAUNCHER: SetupContext["launcher"] = { kind: "local", command: "/opt/node/bin/node", args: ["/opt/verifyanything/dist/cli.js", "mcp"] };

/** A context for a stand-in home with {@link OTHER_LAUNCHER}. */
export const otherContext = (home: string): SetupContext => ({ home, realHome: false, launcher: OTHER_LAUNCHER });
