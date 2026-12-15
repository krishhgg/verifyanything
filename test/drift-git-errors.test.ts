// When git cannot read the working tree, as when a submodule's git folder is gone or its HEAD names a
// missing object, `git status` and `git diff` exit 128. Drift and affected used to read that as "no
// uncommitted changes": drift called a check in sync and `va drift --strict` passed while a covered file
// held a change that broke the check, and affected ruled the check out. A failed git read is unknown, never
// clean.
import { spawnSync } from "node:child_process";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, allCurrent, recordFailFirst, runAndRecord, upsertCheck, verificationDrift, workingContent } from "../src/core/checks.js";
import { changedFilesSince, dirtyFiles, isGitRepo, repoRoot, untrackedFiles, worktreeBlobs } from "../src/core/git.js";
import { surveyRepo } from "../src/core/survey.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** An app with a submodule and a check on src/** that is synced and proven on the committed code. */
function appWithCheck(): string {
  const lib = makeRepo({ "lib.c": "v1\n" });
  const app = makeRepo({ "src/a.txt": "good\n" });
  git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
  git(app, "commit", "-q", "-m", "add submodule");
  upsertCheck(app, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["src/**"], syncCommit: "HEAD" });
  recordFailFirst(app, "t", { at: new Date().toISOString(), break: "edited src/a.txt" }, { content: workingContent(app, ["src/**"]) });
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "register check");
  expect(verificationDrift(app).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
  return app;
}

const breaks = {
  "the submodule's git folder is gone": (app: string) => rmSync(join(app, ".git", "modules", "vendor", "lib"), { recursive: true, force: true }),
  "the submodule's HEAD names a missing object": (app: string) => writeFileSync(join(app, ".git", "modules", "vendor", "lib", "HEAD"), `${"0123456789".repeat(4)}\n`),
};

describe.each(Object.entries(breaks))("when %s, so git status fails", (_, breakGit) => {
  /** The app with git unable to read its working tree, and an uncommitted change that breaks the check. */
  function broken(): string {
    const app = appWithCheck();
    breakGit(app);
    writeFileSync(join(app, "src", "a.txt"), "bad\n");
    expect(spawnSync("git", ["status"], { cwd: app }).status).not.toBe(0);
    return app;
  }

  it("the git helpers throw an error that names the command and git's reason", () => {
    const app = broken();
    expect(() => dirtyFiles(app)).toThrow(/git status failed: .*(not a git repository|does not point to a valid repository|failed in submodule|bad object|unable to read)/);
    expect(() => worktreeBlobs(app)).toThrow(/git (diff|status|rev-parse) failed/);
    expect(() => changedFilesSince(app, "HEAD")).toThrow(/git status failed/);
  });

  it("drift calls the check unknown, says why, and --strict fails", () => {
    const app = broken();
    const d = verificationDrift(app);
    const item = d.checks[0]!;
    expect(item.status).toBe("unknown");
    expect(item.reason).toMatch(/git (status|diff) failed/);
    expect(item.failFirstOn).toBeUndefined();
    expect(allCurrent(d)).toBe(false);
    const r = va(app, "drift", "--strict");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^unknown +t \[unit\]/m);
    expect(r.out).not.toContain("in sync");
  });

  it("affected rules nothing out and says why", () => {
    const app = broken();
    const res = affectedChecks(app, "HEAD");
    expect(res.affected.map((a) => a.check.id)).toEqual(["t"]);
    expect(res.affected[0]!.because.join(" ")).toMatch(/git status failed.*every check runs/);
  });

  it("va run refuses to file a result under the commit it did not run on", async () => {
    const app = broken();
    await expect(runAndRecord(app, { checkId: "t" })).rejects.toThrow(/git status failed/);
  });

  it("the survey still runs and says the uncommitted count is unknown", () => {
    const app = broken();
    const s = surveyRepo(app);
    expect(s.git.dirtyFiles).toBeUndefined();
    expect(s.unknowns.join("\n")).toMatch(/git status failed/);
  });
});

describe("untracked files", () => {
  it("is an error, not an empty list, when git cannot list them", () => {
    const app = makeRepo({ "a.txt": "x\n" });
    // A corrupt index makes every listing fail.
    writeFileSync(join(app, ".git", "index"), "not an index");
    expect(() => untrackedFiles(app)).toThrow(/git ls-files failed: .*index/);
  });
});

// git refuses some repositories outright: one another user owns (safe.directory), or one a newer git wrote
// with a format extension this git does not know. isGitRepo read any failure as "not a repository", so a
// run was recorded as outside git, with no commit, and affected said the folder was not a repo.
describe("a repository git refuses to read", () => {
  function refused(): string {
    const repo = makeRepo({ "src/a.txt": "good\n" });
    upsertCheck(repo, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["src/**"] });
    git(repo, "config", "core.repositoryformatversion", "1");
    git(repo, "config", "extensions.fromthefuture", "yes");
    expect(spawnSync("git", ["status"], { cwd: repo }).status).not.toBe(0);
    return repo;
  }

  it("is an error that names git's reason, not a folder outside git", () => {
    expect(() => isGitRepo(refused())).toThrow(/git rev-parse failed: fatal: unknown repository extension found/);
    expect(isGitRepo(tempDir())).toBe(false);
  });

  // spawn reports a missing working folder as ENOENT, the code it gives when git is not installed.
  it("is no repository at a folder that does not exist, inside a repository or not", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(isGitRepo(join(repo, "gone"))).toBe(false);
    expect(isGitRepo(join(tempDir(), "gone"))).toBe(false);
  });

  it("va run refuses to record a run as outside git", () => {
    const repo = refused();
    const r = va(repo, "run", "--", "true");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/git rev-parse failed: fatal: unknown repository extension found.*Run git rev-parse in /);
  });

  it("affected runs every check and says git failed, not that the folder is no repo", () => {
    const res = affectedChecks(refused(), "HEAD");
    expect(res.affected.map((a) => a.check.id)).toEqual(["t"]);
    expect(res.affected[0]!.because).toEqual([expect.stringMatching(/^git rev-parse failed \(fatal: unknown repository extension found.*\), so every check runs$/)]);
  });

  // repoRoot read the refusal as "not in a repository" and took the subfolder it was given for the repo.
  // There it found no checks, so affected --run passed with nothing run, and va wrote .verify/ into it.
  it("is an error from a subfolder too, never a repo root at that subfolder", () => {
    const repo = refused();
    expect(() => repoRoot(join(repo, "src"))).toThrow(/git rev-parse failed: fatal: unknown repository extension found/);
    const r = va(join(repo, "src"), "affected", "--run");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/git rev-parse failed: fatal: unknown repository extension found/);
    expect(va(join(repo, "src"), "checks", "add", "u", "--lane", "unit", "--", "true").code).toBe(1);
    expect(existsSync(join(repo, "src", ".verify"))).toBe(false);
  });

  it("is an error from a subfolder through MCP too", async () => {
    const repo = refused();
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    try {
      const r = await client.callTool({ name: "run_affected_checks", arguments: { repo: join(repo, "src") } });
      expect(r.isError).toBe(true);
      expect((r.content as { text: string }[])[0]!.text).toMatch(/git rev-parse failed: fatal: unknown repository extension found/);
    } finally {
      await client.close();
    }
    expect(existsSync(join(repo, "src", ".verify"))).toBe(false);
  });

  it("is an error for a repository another user owns", () => {
    const repo = makeRepo({ "src/a.txt": "good\n" });
    // Isolate from system/global git config (CI runners often set safe.directory = *).
    const emptyConfig = join(tempDir("va-gitconfig-"), "empty");
    writeFileSync(emptyConfig, "");
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: "1", GIT_TEST_ASSUME_DIFFERENT_OWNER: "1", NO_COLOR: "1" };
    delete env.GIT_CONFIG_PARAMETERS;
    delete env.GIT_CONFIG_COUNT;
    const r = spawnSync(process.execPath, [CLI, "affected", "--run"], { cwd: join(repo, "src"), encoding: "utf8", env });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/dubious ownership/);
    expect(existsSync(join(repo, "src", ".verify"))).toBe(false);
  });
});

// The subjects of the commits that changed covered files only help a reader review them, but an empty list
// reads as "no commits", so drift says when git log could not list them.
describe("drift when git log cannot read the commits since the sync commit", () => {
  it("says the commits are not listed, and how to see them", () => {
    const repo = makeRepo({ "src/a.txt": "v1\n" });
    const sync = git(repo, "rev-parse", "HEAD").trim();
    upsertCheck(repo, { id: "t", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    writeFileSync(join(repo, "src", "a.txt"), "v2\n");
    git(repo, "commit", "-q", "-am", "change a");
    // A date format this git does not know, from a typo or a newer git: only git log and git show read it.
    git(repo, "config", "log.date", "fromthefuture");
    expect(spawnSync("git", ["log", "-1"], { cwd: repo }).status).not.toBe(0);
    const item = verificationDrift(repo).checks[0]!;
    expect(item.status).toBe("needs-review");
    expect(item.commits).toEqual([]);
    expect(item.reason).toMatch(new RegExp(`git log failed \\(.+\\), so the commits are not listed: run git log ${sync.slice(0, 12)}\\.\\.HEAD to see them\\.$`));
  });
});
