import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";

const made: string[] = [];

export function tempDir(prefix = "va-test-"): string {
  // Real path: on macOS the temp dir is under /var, a symlink to /private/var, and git reports the real one.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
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
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "initial");
  }
  return root;
}

export function cleanupTemp(): void {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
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
