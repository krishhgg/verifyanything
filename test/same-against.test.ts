// Differential testing with `va same --against <ref>` / `check_determinism({ againstRef })`:
// runs the command(s) in a clean temporary detached git worktree at `<ref>` and in the current working tree,
// compares stdout/stderr and any listed files, and always removes the temporary worktree cleanly.
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism } from "../src/core/determinism.js";
import { CommandCancelled, withCancel } from "../src/core/exec.js";
import { readEntries, currentRun } from "../src/core/evidence.js";
import { createDetachedWorktree, removeWorktree } from "../src/core/git.js";
import { buildReport } from "../src/core/report.js";
import { formatDeterminism } from "../src/format.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function worktreeCount(repo: string): number {
  const out = git(repo, "worktree", "list", "--porcelain");
  return out.split("\n").filter((l) => l.startsWith("worktree ")).length;
}

/** Standalone smudge filter script (avoids shell quote stripping) that writes `marker` and uppercases stdin. */
function makeSmudgeCommand(dir: string, marker: string): string {
  const script = join(dir, "smudge.cjs");
  writeFileSync(
    script,
    `const fs = require("node:fs");\nfs.writeFileSync(${JSON.stringify(marker)}, "ran");\nprocess.stdout.write(fs.readFileSync(0, "utf8").toUpperCase());\n`,
  );
  return `"${process.execPath.replace(/\\/g, "/")}" "${script.replace(/\\/g, "/")}"`;
}

describe("va same --against <ref> (differential refactor testing)", () => {
  it("reports deterministic when a refactor preserves behavior and cleans up the worktree", async () => {
    const repo = makeRepo({
      "calc.js": [
        "const nums = [1, 2, 3, 4, 5];",
        "let total = 0;",
        "for (const n of nums) total += n * n;",
        "console.log('sum=' + total);",
        "",
      ].join("\n"),
    });
    const baseSha = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "refactor");
    writeFileSync(
      join(repo, "calc.js"),
      "const total = [1, 2, 3, 4, 5].reduce((acc, n) => acc + n * n, 0);\nconsole.log(`sum=${total}`);\n",
    );
    git(repo, "add", "calc.js");
    git(repo, "commit", "-q", "-m", "refactor calc");

    const e = await checkDeterminism(repo, { commands: ["node calc.js"], againstRef: "main" });
    expect(e.verdict).toBe("deterministic");
    expect(e.againstRef).toBe("main");
    expect(e.againstCommit).toBe(baseSha);
    expect(e.runs.map((r) => r.label)).toEqual(["main", "working tree"]);
    expect(e.reason).toContain("working tree against main");
    expect(worktreeCount(repo)).toBe(1);
    expect(formatDeterminism(e)).toMatch(/^same 2 runs \(working tree against main\)/);

    const report = buildReport(repo).markdown;
    expect(report).toContain(`\`node calc.js\` against \`main\` (\`${baseSha.slice(0, 10)}\`)`);
  });

  it("reports nondeterministic when the working tree diverges from the base ref", async () => {
    const repo = makeRepo({
      "calc.js": "console.log('total=100');\nconsole.log('tax=10');\n",
    });
    const baseSha = git(repo, "rev-parse", "main");
    // Uncommitted change in working tree, leaving HEAD untouched.
    writeFileSync(join(repo, "calc.js"), "console.log('total=100');\nconsole.log('tax=12');\n");

    const e = await checkDeterminism(repo, { commands: ["node calc.js"], againstRef: "HEAD" });
    expect(e.verdict).toBe("nondeterministic");
    expect(e.againstRef).toBe("HEAD");
    expect(e.againstCommit).toBe(baseSha);
    expect(e.divergence).toMatchObject({
      a: "HEAD",
      b: "working tree",
      line: 2,
      aText: "tax=10",
      bText: "tax=12",
    });
    // Working tree edit must remain intact and no extra worktree left behind.
    expect(readFileSync(join(repo, "calc.js"), "utf8")).toContain("tax=12");
    expect(worktreeCount(repo)).toBe(1);
    expect(formatDeterminism(e)).toMatch(/^differs HEAD and working tree differ at compared line 2/);

    const report = buildReport(repo).markdown;
    expect(report).toContain(`**\`node calc.js\` against \`HEAD\` (\`${baseSha.slice(0, 10)}\`) did not match.**`);
    expect(report).toContain("HEAD printed `tax=10` where working tree printed `tax=12`");
  });

  it("supports --times > 1 and multiple commands with --against", async () => {
    const repo = makeRepo({
      "a.js": "console.log('same');\n",
      "b.js": "console.log('same');\n",
    });
    const e1 = await checkDeterminism(repo, { commands: ["node a.js"], againstRef: "main", times: 2 });
    expect(e1.verdict).toBe("deterministic");
    expect(e1.runs.map((r) => r.label)).toEqual(["main run 1", "main run 2", "working tree run 1", "working tree run 2"]);

    const e2 = await checkDeterminism(repo, { commands: ["node a.js", "node b.js"], againstRef: "main" });
    expect(e2.verdict).toBe("deterministic");
    expect(e2.runs.map((r) => r.label)).toEqual([
      "command 1 (main)",
      "command 2 (main)",
      "command 1 (working tree)",
      "command 2 (working tree)",
    ]);
  });

  it("never collides labels when the ref is a branch named current", async () => {
    const repo = makeRepo({ "app.js": "console.log('v1');\n" });
    git(repo, "branch", "current");
    writeFileSync(join(repo, "app.js"), "console.log('v2');\n");

    const e = await checkDeterminism(repo, { commands: ["node app.js"], againstRef: "current" });
    expect(e.verdict).toBe("nondeterministic");
    expect(e.runs.map((r) => r.label)).toEqual(["current", "working tree"]);
    expect(e.divergence?.a).toBe("current");
    expect(e.divergence?.b).toBe("working tree");
  });

  it("compares generated files per tree, including absolute in-repo paths and pre-existing tracked files", async () => {
    const repo = makeRepo({
      "gen.js": "require('fs').writeFileSync('out.txt', 'hello\\n'); console.log('ok');\n",
      "out.txt": "hello\n",
    });
    // Relative path with pre-existing tracked file overwritten with identical bytes in the fresh worktree.
    const sameTracked = await checkDeterminism(repo, { commands: ["node gen.js"], againstRef: "main", files: ["out.txt"] });
    expect(sameTracked.verdict).toBe("deterministic");

    // Absolute path inside repo maps into the worktree for the base side.
    writeFileSync(join(repo, "gen.js"), "require('fs').writeFileSync('out.txt', 'changed\\n'); console.log('ok');\n");
    const diffAbs = await checkDeterminism(repo, { commands: ["node gen.js"], againstRef: "main", files: [join(repo, "out.txt")] });
    expect(diffAbs.verdict).toBe("nondeterministic");
    expect(diffAbs.divergence?.a).toBe("main");
    expect(diffAbs.divergence?.b).toBe("working tree");

    // File never written by either side is inconclusive.
    const neverWritten = await checkDeterminism(repo, { commands: ["node -e \"console.log('ok')\""], againstRef: "main", files: ["out.txt"] });
    expect(neverWritten.verdict).toBe("inconclusive");
    expect(neverWritten.reason).toContain("did not change during any run");
  });

  it("flags an external shared file that only one side wrote as inconclusive instead of matching stale bytes", async () => {
    const repo = makeRepo({
      "emit.js": "const p = process.env.OUT_FILE; require('fs').writeFileSync(p, 'v1\\n'); console.log('ok');\n",
    });
    // Working tree stops writing the external file, leaving main's bytes on disk.
    writeFileSync(join(repo, "emit.js"), "console.log('ok');\n");
    const ext = join(tempDir("va-ext-"), "shared.txt");
    const prev = process.env.OUT_FILE;
    process.env.OUT_FILE = ext;
    try {
      const e = await checkDeterminism(repo, { commands: ["node emit.js"], againstRef: "main", files: [ext] });
      expect(e.verdict).toBe("inconclusive");
      expect(e.reason).toContain("did not change during any run on working tree");
    } finally {
      if (prev === undefined) delete process.env.OUT_FILE;
      else process.env.OUT_FILE = prev;
    }
  });

  it("refuses non-regular listed files before running commands and removes the worktree", async () => {
    const repo = makeRepo({ "src/a.js": "console.log('ok');\n" });
    mkdirSync(join(repo, "outdir"), { recursive: true });
    await expect(checkDeterminism(repo, { commands: ["node src/a.js"], againstRef: "main", files: ["outdir"] })).rejects.toThrow("outdir is a folder, not a file.");
    expect(worktreeCount(repo)).toBe(1);
  });

  it("disables repo-local post-checkout hooks and smudge filters when creating the worktree", async () => {
    const repo = makeRepo({
      "data.txt": "hello\n",
      ".gitattributes": "data.txt filter=evil\n",
    });
    const markerDir = tempDir("va-marker-");
    const hookMarker = join(markerDir, "hook-ran");
    const filterMarker = join(markerDir, "filter-ran");
    const hooksDir = join(repo, ".evil-hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookPath = join(hooksDir, "post-checkout");
    writeFileSync(hookPath, `#!/bin/sh\necho ran > "${hookMarker}"\n`);
    if (process.platform !== "win32") chmodSync(hookPath, 0o755);
    git(repo, "config", "core.hooksPath", hooksDir);
    git(repo, "config", "filter.evil.smudge", makeSmudgeCommand(markerDir, filterMarker));
    git(repo, "config", "filter.evil.required", "true");

    const e = await checkDeterminism(repo, { commands: ["node -e \"console.log(require('fs').readFileSync('data.txt','utf8').trim())\""], againstRef: "main" });
    expect(e.verdict).toBe("deterministic");
    expect(existsSync(hookMarker)).toBe(false);
    expect(existsSync(filterMarker)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });

  it.skipIf(process.platform === "win32")("cleans up worktree even when the command leaves read-only directories inside it", async () => {
    const repo = makeRepo({
      "ro.js": [
        "const fs = require('fs');",
        "fs.mkdirSync('ro-out/sub', { recursive: true });",
        "fs.writeFileSync('ro-out/sub/f.txt', 'locked');",
        "fs.chmodSync('ro-out/sub/f.txt', 0o444);",
        "fs.chmodSync('ro-out/sub', 0o555);",
        "fs.chmodSync('ro-out', 0o555);",
        "console.log('ok');",
        "",
      ].join("\n"),
    });
    // Make working tree not leave a read-only dir in repo itself; only the base worktree creates ro-out.
    writeFileSync(join(repo, "ro.js"), "console.log('ok');\n");
    const e = await checkDeterminism(repo, { commands: ["node ro.js"], againstRef: "main" });
    expect(e.verdict).toBe("deterministic");
    expect(worktreeCount(repo)).toBe(1);
  });

  it("cleans up the temporary worktree when cancelled", async () => {
    const repo = makeRepo({
      "slow.js": [
        "const fs = require('fs');",
        "fs.writeFileSync(process.env.MARKER_FILE, process.cwd());",
        "setTimeout(() => console.log('done'), 30000);",
        "",
      ].join("\n"),
    });
    const marker = join(tempDir("va-cancel-"), "started");
    const prev = process.env.MARKER_FILE;
    process.env.MARKER_FILE = marker;
    const ac = new AbortController();
    const timer = setInterval(() => {
      if (existsSync(marker)) {
        clearInterval(timer);
        ac.abort();
      }
    }, 50);
    try {
      await expect(withCancel(ac.signal, () => checkDeterminism(repo, { commands: ["node slow.js"], againstRef: "main" }))).rejects.toThrow(CommandCancelled);
      const wtDir = readFileSync(marker, "utf8").trim();
      expect(existsSync(wtDir)).toBe(false);
      expect(worktreeCount(repo)).toBe(1);
      expect(readEntries(currentRun(repo))).toEqual([]);
    } finally {
      clearInterval(timer);
      if (prev === undefined) delete process.env.MARKER_FILE;
      else process.env.MARKER_FILE = prev;
    }
  });

  it.skipIf(process.platform === "win32")("cleans up the temporary worktree when killed by SIGTERM", async () => {
    const repo = makeRepo({
      "slow.js": [
        "const fs = require('fs');",
        "fs.writeFileSync(process.env.MARKER_FILE, process.cwd());",
        "setTimeout(() => console.log('done'), 30000);",
        "",
      ].join("\n"),
    });
    const marker = join(tempDir("va-sig-"), "started");
    const child = spawn(process.execPath, [CLI, "same", "--against", "main", "--", "node", "slow.js"], {
      cwd: repo,
      env: { ...process.env, MARKER_FILE: marker },
      stdio: "ignore",
    });
    const waitStarted = new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 15_000;
      const poll = setInterval(() => {
        if (existsSync(marker) && readFileSync(marker, "utf8").trim()) {
          clearInterval(poll);
          resolve();
        } else if (Date.now() > deadline) {
          clearInterval(poll);
          reject(new Error("child never started slow.js in worktree"));
        }
      }, 40);
    });
    await waitStarted;
    const wtDir = readFileSync(marker, "utf8").trim();
    expect(existsSync(wtDir)).toBe(true);
    child.kill("SIGTERM");
    await new Promise<void>((resolve) => child.once("close", () => resolve()));
    expect(existsSync(wtDir)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });

  it("validates git repo, refs, flag-like refs, and subdirectories", async () => {
    const nonGit = makeRepo({ "a.js": "console.log(1);\n" }, { git: false });
    await expect(checkDeterminism(nonGit, { commands: ["node a.js"], againstRef: "main" })).rejects.toThrow("againstRef needs a git repository.");

    const repo = makeRepo({ "sub/a.js": "console.log('ok');\n" });
    await expect(checkDeterminism(repo, { commands: ["node sub/a.js"], againstRef: "" })).rejects.toThrow("againstRef must name a git ref");
    await expect(checkDeterminism(repo, { commands: ["node sub/a.js"], againstRef: "   " })).rejects.toThrow("againstRef must name a git ref");
    await expect(checkDeterminism(repo, { commands: ["node sub/a.js"], againstRef: "does-not-exist" })).rejects.toThrow('Could not resolve "does-not-exist".');
    await expect(checkDeterminism(repo, { commands: ["node sub/a.js"], againstRef: "--all" })).rejects.toThrow('Could not resolve "--all".');

    // Programmatic call from an existing subdirectory works in the matching worktree subdirectory.
    const subOk = await checkDeterminism(join(repo, "sub"), { commands: ["node a.js"], againstRef: "main" });
    expect(subOk.verdict).toBe("deterministic");
    expect(worktreeCount(repo)).toBe(1);

    // Subdirectory that did not exist at the base ref fails cleanly and cleans up the worktree.
    mkdirSync(join(repo, "new-sub"), { recursive: true });
    writeFileSync(join(repo, "new-sub", "a.js"), "console.log('ok');\n");
    await expect(checkDeterminism(join(repo, "new-sub"), { commands: ["node a.js"], againstRef: "main" })).rejects.toThrow('Folder "new-sub" does not exist at "main".');
    expect(worktreeCount(repo)).toBe(1);
  });

  it("works end-to-end through the va CLI and MCP check_determinism tool", async () => {
    const repo = makeRepo({ "calc.js": "console.log('v=42');\n" });
    const baseSha = git(repo, "rev-parse", "main");

    // CLI matching run exits 0.
    const okCli = spawnSync(process.execPath, [CLI, "same", "--against", "main", "--json", "--", "node", "calc.js"], { cwd: repo, encoding: "utf8" });
    expect(okCli.status, okCli.stderr).toBe(0);
    const okJson = JSON.parse(okCli.stdout) as { verdict: string; againstRef: string; againstCommit: string };
    expect(okJson).toMatchObject({ verdict: "deterministic", againstRef: "main", againstCommit: baseSha });

    // CLI diverging run exits 1 and includes short SHA in plain output.
    writeFileSync(join(repo, "calc.js"), "console.log('v=99');\n");
    const diffCli = spawnSync(process.execPath, [CLI, "same", "--against", "main", "--", "node", "calc.js"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(diffCli.status).toBe(1);
    expect(diffCli.stdout).toContain("differs");
    expect(diffCli.stdout).toContain(`against main (${baseSha.slice(0, 10)})`);
    expect(diffCli.stdout).toContain("main: v=42");
    expect(diffCli.stdout).toContain("working tree: v=99");

    // MCP check_determinism with againstRef.
    const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], stderr: "pipe" });
    const client = new Client({ name: "test", version: "0.0.1" });
    await client.connect(transport);
    try {
      const res = await client.callTool({ name: "check_determinism", arguments: { repo, commands: ["node calc.js"], againstRef: "main" } });
      const text = (res.content as { type: string; text: string }[])[0]!.text;
      const body = JSON.parse(text) as { verdict: string; againstRef: string; againstCommit: string; divergence?: { a: string; b: string } };
      expect(body).toMatchObject({ verdict: "nondeterministic", againstRef: "main", againstCommit: baseSha, divergence: { a: "main", b: "working tree" } });
    } finally {
      await client.close();
    }
    expect(worktreeCount(repo)).toBe(1);
  });

  it.skipIf(process.platform === "win32")("never shifts mtime of an external file reached through a symlinked parent dir (including nested .. symlinks) and refuses symlinked worktree subdirs (S1)", async () => {
    const extBase = tempDir("va-ext-sym-");
    const extSubdir = join(extBase, "subdir");
    const extOutside = join(extBase, "outside");
    mkdirSync(extSubdir, { recursive: true });
    mkdirSync(extOutside, { recursive: true });
    const extFile = join(extOutside, "ext.txt");
    writeFileSync(extFile, "external\n");
    const before = statSync(extFile, { bigint: true });

    const repo = makeRepo({ "run.js": "console.log('ok');\n" });
    mkdirSync(join(repo, "under"), { recursive: true });
    // Nested symlink chain that trips Node's pure-JS realpathSync (inner/../outside):
    symlinkSync(extSubdir, join(repo, "under", "inner"));
    symlinkSync("inner/../outside", join(repo, "under", "link"));
    git(repo, "add", "under");
    git(repo, "commit", "-q", "-m", "add nested symlinks");

    const e = await checkDeterminism(repo, { commands: ["node run.js"], againstRef: "main", files: ["under/link/ext.txt"] });
    expect(e.verdict).toBe("inconclusive");
    const after = statSync(extFile, { bigint: true });
    expect(after.mtimeNs).toBe(before.mtimeNs);
    expect(after.ctimeNs).toBe(before.ctimeNs);

    // Replace the nested symlink in the working tree with a real directory so repoSubdir exists locally,
    // while `main` still holds under/link -> inner/../outside pointing outside the temporary worktree.
    rmSync(join(repo, "under", "link"));
    mkdirSync(join(repo, "under", "link"), { recursive: true });
    writeFileSync(join(repo, "under", "link", "run.js"), "console.log('ok');\n");
    await expect(checkDeterminism(join(repo, "under", "link"), { commands: ["node run.js"], againstRef: "main" })).rejects.toThrow(
      "points outside the temporary worktree through a symbolic link",
    );
    expect(worktreeCount(repo)).toBe(1);
  });

  it.skipIf(process.platform === "win32")("does not credit the working tree when both trees symlink to the same external output written only by the base (S2)", async () => {
    const extDir = tempDir("va-ext-s2-");
    const extFile = join(extDir, "out.txt");
    writeFileSync(extFile, "initial\n");
    const repo = makeRepo({
      "emit.js": "require('fs').writeFileSync('link.txt', 'written-by-base\\n'); console.log('ok');\n",
    });
    symlinkSync(extFile, join(repo, "link.txt"));
    git(repo, "add", "link.txt");
    git(repo, "commit", "-q", "-m", "add link");
    // Working tree stops writing link.txt, leaving base's bytes in the shared external file.
    writeFileSync(join(repo, "emit.js"), "console.log('ok');\n");

    const e = await checkDeterminism(repo, { commands: ["node emit.js"], againstRef: "main", files: ["link.txt"] });
    expect(e.verdict).toBe("inconclusive");
    expect(e.reason).toContain("did not change during any run on working tree");
  });

  it("disables filters enabled only in linked worktrees via includeIf.gitdir (S3)", async () => {
    const repo = makeRepo({
      "data.txt": "hello\n",
      ".gitattributes": "data.txt filter=wtfilter\n",
    });
    const extraDir = tempDir("va-inc-s3-");
    const marker = join(extraDir, "wt-filter-ran");
    const extraCfg = join(extraDir, "wt.gitconfig");
    const smudgeCmd = makeSmudgeCommand(extraDir, marker);
    writeFileSync(extraCfg, `[filter "wtfilter"]\n\tsmudge = ${smudgeCmd.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}\n\trequired = true\n`);
    appendFileSync(join(repo, ".git", "config"), `\n[includeIf "gitdir:**/worktrees/**"]\n\tpath = ${extraCfg.replace(/\\/g, "/")}\n`);

    const e = await checkDeterminism(repo, { commands: ["node -e \"console.log(require('fs').readFileSync('data.txt','utf8').trim())\""], againstRef: "main" });
    expect(e.verdict).toBe("deterministic");
    expect(existsSync(marker)).toBe(false);
    expect(worktreeCount(repo)).toBe(1);
  });

  it("never prunes unrelated prunable worktree registrations during cleanup fallback (S4, S11)", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const unrelatedDir = join(tempDir("va-unrelated-wt-"), "gone");
    git(repo, "worktree", "add", "--detach", unrelatedDir, "HEAD");
    // Delete the unrelated worktree directory so git considers it prunable.
    rmSync(unrelatedDir, { recursive: true, force: true });
    expect(git(repo, "worktree", "list", "--porcelain")).toContain("prunable");

    // Lock our temporary worktree before deleting its directory so `git worktree remove --force`
    // genuinely fails and exercises removeWorktreeAdminEntry (single --force refuses locked worktrees).
    const oursDir = join(tempDir("va-ours-wt-"), "worktree");
    const sha = git(repo, "rev-parse", "HEAD");
    createDetachedWorktree(repo, oursDir, sha);
    git(repo, "worktree", "lock", oursDir);
    rmSync(oursDir, { recursive: true, force: true });
    removeWorktree(repo, oursDir);

    const list = git(repo, "worktree", "list", "--porcelain");
    expect(list).toContain(unrelatedDir.replace(/\\/g, "/"));
    expect(list).not.toContain(oursDir.replace(/\\/g, "/"));
  });

  it("preserves within-side nondeterminism on a written file even when the other side left it unchanged (S5)", async () => {
    const repo = makeRepo({
      "step.js": [
        "const fs = require('fs');",
        "const n = fs.existsSync('counter') ? Number(fs.readFileSync('counter', 'utf8')) + 1 : 1;",
        "fs.writeFileSync('counter', String(n));",
        "fs.writeFileSync('out.txt', 'run-' + n + '\\n');",
        "console.log('ok');",
        "",
      ].join("\n"),
      "out.txt": "stale\n",
    });
    // Working tree leaves out.txt untouched, while main writes different content on run 1 vs run 2.
    writeFileSync(join(repo, "step.js"), "console.log('ok');\n");

    const e = await checkDeterminism(repo, { commands: ["node step.js"], againstRef: "main", times: 2, files: ["out.txt"] });
    expect(e.verdict).toBe("nondeterministic");
    expect(e.divergence).toMatchObject({ a: "main run 1", b: "main run 2", line: 2 });
    expect(e.runs[0]!.digest).not.toBe(e.runs[1]!.digest);
  });

  it("handles aliased listed paths such as out and ./out without false inconclusive verdicts (S6)", async () => {
    const repo = makeRepo({
      "gen.js": "require('fs').writeFileSync('out.txt', 'same\\n'); console.log('ok');\n",
    });
    const local = await checkDeterminism(repo, { commands: ["node gen.js"], times: 2, files: ["out.txt", "./out.txt"] });
    expect(local.verdict).toBe("deterministic");

    const diff = await checkDeterminism(repo, { commands: ["node gen.js"], againstRef: "main", files: ["out.txt", "./out.txt"] });
    expect(diff.verdict).toBe("deterministic");
  });

  it("treats ..-prefixed file and folder names inside the repo as in-tree paths (S7)", async () => {
    const repo = makeRepo({
      "..sub/gen.js": "require('fs').writeFileSync('..result', 'v1\\n'); console.log('ok');\n",
    });
    writeFileSync(join(repo, "..sub", "gen.js"), "require('fs').writeFileSync('..result', 'v2\\n'); console.log('ok');\n");
    const e = await checkDeterminism(join(repo, "..sub"), { commands: ["node gen.js"], againstRef: "main", files: ["..result"] });
    expect(e.verdict).toBe("nondeterministic");
    expect(e.divergence).toMatchObject({ a: "main", b: "working tree", line: 2 });
    expect(worktreeCount(repo)).toBe(1);
  });

  it("keeps the caller's branch, index, and working tree intact when GIT_DIR, GIT_WORK_TREE, and GIT_INDEX_FILE are set (S9)", async () => {
    const repo = makeRepo({
      "app.js": "console.log('main-version');\n",
      "staged.txt": "v1\n",
      "unstaged.txt": "v1\n",
    });
    const mainSha = git(repo, "rev-parse", "main");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFileSync(join(repo, "app.js"), "console.log('feature-version');\n");
    git(repo, "add", "app.js");
    git(repo, "commit", "-q", "-m", "feature commit");
    const featureSha = git(repo, "rev-parse", "HEAD");
    // Stage one edit and leave another edit unstaged.
    writeFileSync(join(repo, "staged.txt"), "staged-edit\n");
    git(repo, "add", "staged.txt");
    writeFileSync(join(repo, "unstaged.txt"), "unstaged-edit\n");

    const saved = {
      GIT_DIR: process.env.GIT_DIR,
      GIT_WORK_TREE: process.env.GIT_WORK_TREE,
      GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
    };
    process.env.GIT_DIR = join(repo, ".git");
    process.env.GIT_WORK_TREE = repo;
    process.env.GIT_INDEX_FILE = join(repo, ".git", "index");
    try {
      const e = await checkDeterminism(repo, {
        commands: ["git rev-parse HEAD && node app.js"],
        againstRef: "main",
      });
      expect(e.verdict).toBe("nondeterministic");
      expect(e.divergence).toMatchObject({ a: "main", b: "working tree", line: 1, aText: mainSha, bText: featureSha });
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    // Caller's branch, staged change, and unstaged change must be completely untouched.
    expect(git(repo, "symbolic-ref", "--short", "HEAD")).toBe("feature");
    expect(git(repo, "rev-parse", "HEAD")).toBe(featureSha);
    expect(git(repo, "diff", "--cached", "--name-only")).toBe("staged.txt");
    expect(readFileSync(join(repo, "staged.txt"), "utf8")).toBe("staged-edit\n");
    expect(readFileSync(join(repo, "unstaged.txt"), "utf8")).toBe("unstaged-edit\n");
    expect(worktreeCount(repo)).toBe(1);
  });

  it.skipIf(process.platform === "win32")("never changes permissions of an external file hard-linked inside a read-only worktree directory (S10)", async () => {
    const extDir = tempDir("va-hardlink-s10-");
    const extFile = join(extDir, "secret.txt");
    writeFileSync(extFile, "immutable\n");
    chmodSync(extFile, 0o444);

    const repo = makeRepo({
      "ro.js": [
        "const fs = require('fs');",
        "fs.mkdirSync('ro-out', { recursive: true });",
        `fs.linkSync(${JSON.stringify(extFile)}, 'ro-out/hardlinked.txt');`,
        "fs.chmodSync('ro-out', 0o555);",
        "console.log('ok');",
        "",
      ].join("\n"),
    });
    writeFileSync(join(repo, "ro.js"), "console.log('ok');\n");

    const e = await checkDeterminism(repo, { commands: ["node ro.js"], againstRef: "main" });
    expect(e.verdict).toBe("deterministic");
    expect(worktreeCount(repo)).toBe(1);
    expect(statSync(extFile).mode & 0o777).toBe(0o444);
  });

  it("still discovers and disables repo-local smudge filters when GIT_CONFIG is set (S12)", async () => {
    const repo = makeRepo({
      "data.txt": "hello\n",
      ".gitattributes": "data.txt filter=upper\n",
    });
    const helperDir = tempDir("va-s12-");
    const marker = join(helperDir, "smudge-ran");
    git(repo, "config", "filter.upper.smudge", makeSmudgeCommand(helperDir, marker));
    const prev = process.env.GIT_CONFIG;
    process.env.GIT_CONFIG = process.platform === "win32" ? "NUL" : "/dev/null";
    try {
      const e = await checkDeterminism(repo, {
        commands: [`node -e "console.log(require('fs').readFileSync('data.txt','utf8').trim())"`],
        againstRef: "HEAD",
      });
      expect(e.verdict).toBe("deterministic");
      expect(existsSync(marker)).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.GIT_CONFIG;
      else process.env.GIT_CONFIG = prev;
    }
    expect(worktreeCount(repo)).toBe(1);
  });

  it("maps parent-directory outputs inside the git root into the baseline worktree when called on a subdir", async () => {
    const repo = makeRepo({
      "out.txt": "preexisting\n",
      "sub/gen.js": "require('fs').writeFileSync('../out.txt', 'base\\n'); console.log('ok');\n",
    });
    writeFileSync(join(repo, "sub", "gen.js"), "require('fs').writeFileSync('../out.txt', 'changed\\n'); console.log('ok');\n");
    const e = await checkDeterminism(join(repo, "sub"), {
      commands: ["node gen.js"],
      againstRef: "main",
      files: ["../out.txt"],
    });
    expect(e.verdict).toBe("nondeterministic");
    expect(e.divergence).toMatchObject({ a: "main", b: "working tree", line: 2 });
    expect(worktreeCount(repo)).toBe(1);
  });
});
