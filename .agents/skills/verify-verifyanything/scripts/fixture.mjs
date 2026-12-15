#!/usr/bin/env node
// Makes a throwaway world to drive Verify Anything in:
//   <root>/repo        a small git repo (src/calendar.js, a leap-year function, and a passing `node --test` suite)
//   <root>/origin.git  a bare repo that stands in for GitHub; the repo's origin fetches from and pushes to it
//   <root>/ssh         stands in for ssh to github.com, so git@github.com:example/leap.git reaches origin.git
//   <root>/home        a stand-in home with existing Claude Code, Codex, and Cursor configs
//
// Usage:
//   node .agents/skills/verify-verifyanything/scripts/fixture.mjs          prints <root>
//   node .agents/skills/verify-verifyanything/scripts/fixture.mjs --json   prints {"root","repo","origin","home"}
//
// Remove it with cleanup.mjs <root>. Every commit uses fixed dates, so the repo's HEAD is the same on every run.
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const MARKER = ".va-verify-fixture";
export const FAKE_REMOTE = "git@github.com:example/leap.git";

const REPO_FILES = {
  "package.json": JSON.stringify({ name: "leap", version: "1.0.0", type: "module", exports: "./src/calendar.js", scripts: { test: "node --test" } }, null, 2) + "\n",
  "README.md": "# leap\n\n`isLeapYear(year)` returns true for leap years in the Gregorian calendar.\n\n```bash\nnpm test\n```\n",
  ".gitignore": "node_modules/\n",
  "src/calendar.js": [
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
    "import { isLeapYear } from '../src/calendar.js';",
    "",
    "test('common years', () => {",
    "  assert.equal(isLeapYear(2024), true);",
    "  assert.equal(isLeapYear(2023), false);",
    "});",
    "",
    "test('century years', () => {",
    "  assert.equal(isLeapYear(2000), true);",
    "  assert.equal(isLeapYear(1900), false);",
    "  assert.equal(isLeapYear(2100), false);",
    "});",
    "",
  ].join("\n"),
};

// Configs a person already has before setup runs. Setup must keep every byte of what is not its own.
const HOME_FILES = {
  ".claude.json": JSON.stringify({ numStartups: 4, mcpServers: { other: { type: "stdio", command: "other-server", args: [], env: {} } } }, null, 2) + "\n",
  ".codex/config.toml": 'model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other-server"\nargs = []\n',
  ".cursor/mcp.json": JSON.stringify({ mcpServers: { other: { command: "other-server", args: [] } } }, null, 2) + "\n",
  ".gemini/settings.json": JSON.stringify({ mcpServers: { other: { command: "other-server", args: [] } } }, null, 2) + "\n",
};

function write(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

export function makeFixture() {
  // Real path: on macOS the temp dir is a symlink, and git reports the real one.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "va-verify-")));
  writeFileSync(join(root, MARKER), "Made by fixture.mjs. cleanup.mjs removes this directory.\n");
  const repo = join(root, "repo");
  const origin = join(root, "origin.git");
  const home = join(root, "home");

  write(repo, REPO_FILES);
  git(root, "init", "-q", "-b", "main", repo);
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Add isLeapYear with tests");

  // publish pushes only to github.com, and checks the URL a push really goes to. So origin is a real
  // github.com URL, and core.sshCommand points at a stand-in for ssh that runs git's command against the
  // local bare repo instead of the network. The last argument git passes is the command, such as
  // git-receive-pack 'example/leap.git'.
  git(root, "init", "-q", "--bare", "-b", "main", origin);
  const ssh = join(root, "ssh");
  writeFileSync(
    ssh,
    `#!/bin/sh\n# Stands in for ssh to github.com: runs the git command it was given against ${origin}.\nfor a; do last="$a"; done\ncase "$last" in\n  git-receive-pack*) exec git receive-pack "${origin}" ;;\n  git-upload-pack*) exec git upload-pack "${origin}" ;;\n  git-upload-archive*) exec git upload-archive "${origin}" ;;\nesac\necho "fixture ssh: unexpected command: $last" >&2\nexit 1\n`,
  );
  chmodSync(ssh, 0o755);
  git(repo, "remote", "add", "origin", FAKE_REMOTE);
  git(repo, "config", "core.sshCommand", ssh);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");

  write(home, HOME_FILES);
  mkdirSync(join(home, ".claude"), { recursive: true });
  return { root, repo, origin, home };
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const f = makeFixture();
  process.stdout.write((process.argv.includes("--json") ? JSON.stringify(f, null, 2) : f.root) + "\n");
}
