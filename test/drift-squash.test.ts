// Drift after a squash merge. `va checks sync` on a PR branch records a commit on that branch. A squash
// merge puts the change on main as a new commit, so the recorded one is no longer in HEAD's history, and
// once the branch is deleted and git collects garbage it is gone from the clone too. A sync also records a
// hash of the covered content, so drift can still tell whether the covered code changed. A sync recorded
// before that hash existed has nothing to compare: drift must say the sync commit was lost and how to fix
// it, never call the check in sync, and never crash.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry, syncCheck, upsertCheck, verificationDrift, type DriftItem } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout + r.stderr };
}

/**
 * A check synced on a PR branch, then the branch squash-merged into main. Returns the lost sync commit.
 * With `legacy`, the sync has no content hash, as one recorded before drift compared content.
 */
function squashMerged(opts: { legacy?: boolean; onMain?: Record<string, string> } = {}): { repo: string; lost: string } {
  const repo = makeRepo({ "src/a.ts": "a\n", "README.md": "readme\n" });
  upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "register a");

  git(repo, "checkout", "-q", "-b", "feature");
  writeFiles(repo, { "src/a.ts": "b\n" });
  git(repo, "commit", "-qam", "change a");
  syncCheck(repo, "a");
  if (opts.legacy) {
    const file = join(repo, ".verify", "checks.json");
    const reg = JSON.parse(readFileSync(file, "utf8"));
    delete reg.checks[0].syncContent;
    writeFileSync(file, JSON.stringify(reg, null, 2) + "\n");
  }
  git(repo, "commit", "-qam", "sync a");
  const lost = loadRegistry(repo).checks[0]!.syncCommit!;

  git(repo, "checkout", "-q", "main");
  if (opts.onMain) {
    writeFiles(repo, opts.onMain);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "change on main while the PR is open");
  }
  git(repo, "merge", "-q", "--squash", "feature");
  git(repo, "commit", "-q", "-m", "Change a (#1)");
  // The squash commit carries the branch's checks.json, so main names the branch's commit.
  expect(loadRegistry(repo).checks[0]!.syncCommit).toBe(lost);
  return { repo, lost };
}

const driftOf = (repo: string): DriftItem => verificationDrift(repo).checks.find((c) => c.id === "a")!;

function collect(repo: string, lost: string): void {
  git(repo, "branch", "-q", "-D", "feature");
  git(repo, "reflog", "expire", "--expire=now", "--all");
  git(repo, "gc", "-q", "--prune=now");
  expect(spawnSync("git", ["cat-file", "-e", `${lost}^{commit}`], { cwd: repo }).status).not.toBe(0);
}

describe("drift after a squash merge, for a sync recorded with the covered content", () => {
  it("records the covered content with each sync", () => {
    const { repo } = squashMerged();
    expect(loadRegistry(repo).checks[0]!.syncContent).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("is in sync when the covered files are as they were at the sync, with the branch kept or deleted", () => {
    const { repo, lost } = squashMerged();
    expect(driftOf(repo)).toMatchObject({
      status: "in-sync",
      reason: `sync commit ${lost.slice(0, 12)} is not in the history of HEAD, as after a squash merge or rebase, and the covered files have the same content as at that sync`,
    });
    collect(repo, lost);
    expect(driftOf(repo)).toMatchObject({ status: "in-sync", reason: expect.stringContaining(`sync commit ${lost.slice(0, 12)} is not in this clone`) });
    expect(va(repo, "drift").out).toMatch(/in sync\s+a \[unit\]/);
  });

  it("needs review when a covered file changes on main after the merge", () => {
    const { repo, lost } = squashMerged();
    writeFiles(repo, { "src/a.ts": "c\n" });
    git(repo, "commit", "-qam", "change a on main");
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: ["src/a.ts"] });
    expect(driftOf(repo).reason).toContain("the covered files changed since that sync");
    collect(repo, lost);
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: [] });
    expect(va(repo, "drift", "--strict").code).toBe(1);
  });

  it("needs review when main changed a covered file while the PR was open", () => {
    const { repo } = squashMerged({ onMain: { "src/b.ts": "b\n" } });
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: ["src/b.ts"] });
  });

  it("ignores changes to files the check does not cover", () => {
    const { repo, lost } = squashMerged({ onMain: { "README.md": "new readme\n" } });
    collect(repo, lost);
    expect(driftOf(repo).status).toBe("in-sync");
  });

  it("reports uncommitted changes to a covered file", () => {
    const { repo } = squashMerged();
    writeFiles(repo, { "src/a.ts": "dirty\n" });
    expect(driftOf(repo)).toMatchObject({ status: "uncommitted", changedFiles: ["src/a.ts"] });
  });

  it("hashes the new covers when an update changes them, so drift compares the right files", () => {
    const { repo, lost } = squashMerged();
    const before = loadRegistry(repo).checks[0]!.syncContent;
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**", "README.md"] });
    expect(loadRegistry(repo).checks[0]!.syncContent).not.toBe(before);
    git(repo, "commit", "-qam", "cover the readme too");
    expect(driftOf(repo).status).toBe("in-sync");
    collect(repo, lost);
    // The sync commit is gone. Covers that only narrow are hashed at HEAD, whose files the old hash vouches for.
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    expect(loadRegistry(repo).checks[0]!.syncContent).toBeDefined();
    expect(driftOf(repo).status).toBe("in-sync");
    // Wider covers name files nothing hashed at the sync, so there is no content to compare them with.
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**", "README.md"] });
    expect(loadRegistry(repo).checks[0]!.syncContent).toBeUndefined();
    expect(driftOf(repo).status).toBe("unknown");
  });
});

describe("drift after a squash merge, for a sync recorded before the content hash", () => {
  it("says the sync commit is not in HEAD's history while the merged branch still exists", () => {
    const { repo, lost } = squashMerged({ legacy: true });
    const d = driftOf(repo);
    expect(d.status).toBe("unknown");
    expect(d.reason).toBe(
      `sync commit ${lost.slice(0, 12)} is not in the history of HEAD. A squash merge or rebase leaves behind the commit the check was synced on. Rerun the check, then record a new sync commit with \`va checks sync a\`.`,
    );
    expect(d).toMatchObject({ changedFiles: [], commits: [] });
  });

  it("says the sync commit is missing from the clone once the branch is deleted and collected", () => {
    const { repo, lost } = squashMerged({ legacy: true });
    git(repo, "branch", "-q", "-D", "feature");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    expect(spawnSync("git", ["cat-file", "-e", `${lost}^{commit}`], { cwd: repo }).status).not.toBe(0);

    const d = driftOf(repo);
    expect(d.status).toBe("unknown");
    expect(d.reason).toBe(
      `sync commit ${lost.slice(0, 12)} is not in this clone. A squash merge or rebase leaves behind the commit the check was synced on, and a shallow clone may not have it. Rerun the check, then record a new sync commit with \`va checks sync a\`.`,
    );

    // va drift and va checks print the reason and exit cleanly; --strict counts the check as not in sync.
    const drift = va(repo, "drift");
    expect(drift.code).toBe(0);
    expect(drift.out).toContain(`is not in this clone. A squash merge or rebase`);
    expect(drift.out).toContain("va checks sync a");
    expect(va(repo, "drift", "--strict").code).toBe(1);
    const list = va(repo, "checks");
    expect(list.code).toBe(0);
    expect(list.out).not.toContain("in sync");
  });

  it("is in sync again after the check is synced on main", () => {
    const { repo } = squashMerged({ legacy: true });
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a on main");
    expect(driftOf(repo)).toMatchObject({ status: "in-sync", reason: "no covered file changed since the sync commit" });
  });

  it("still reports a sync commit that HEAD contains as before", () => {
    const { repo } = squashMerged({ legacy: true });
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a on main");
    writeFiles(repo, { "src/a.ts": "c\n" });
    git(repo, "commit", "-qam", "change a again");
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: ["src/a.ts"] });
  });
});

describe("drift after a squash merge, for covers that match no file", () => {
  it("is unknown, not in sync, when the content hash matches only because nothing is covered", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["scr/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register a");
    git(repo, "checkout", "-q", "-b", "feature");
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "feature");
    git(repo, "commit", "-q", "-m", "Sync a (#1)");
    expect(driftOf(repo)).toMatchObject({ status: "unknown", unmatchedCovers: ["scr/**"] });
  });
});

describe("drift after a squash merge, review findings", () => {
  it("needs review when a covered script loses its executable bit", () => {
    const repo = makeRepo({ "run.sh": "#!/bin/sh\necho ok\n" });
    if (process.platform !== "win32") chmodSync(join(repo, "run.sh"), 0o755);
    git(repo, "update-index", "--chmod=+x", "run.sh");
    git(repo, "commit", "-q", "-m", "make run.sh executable");
    upsertCheck(repo, { id: "a", lane: "unit", command: "./run.sh", covers: ["run.sh"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register a");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFiles(repo, { "run.sh": "#!/bin/sh\necho ok again\n" });
    git(repo, "commit", "-qam", "change run.sh");
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "feature");
    git(repo, "commit", "-q", "-m", "Change run.sh (#1)");
    expect(driftOf(repo)).toMatchObject({ status: "in-sync", reason: expect.stringContaining("as after a squash merge") });
    git(repo, "update-index", "--chmod=-x", "run.sh");
    git(repo, "commit", "-q", "-m", "drop the executable bit");
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: ["run.sh"] });
  });

  it("keeps the hash when an update repeats the same covers after the sync commit is gone", () => {
    const { repo, lost } = squashMerged();
    collect(repo, lost);
    const before = loadRegistry(repo).checks[0]!.syncContent;
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"], description: "now with a description" });
    expect(loadRegistry(repo).checks[0]!.syncContent).toBe(before);
    expect(driftOf(repo).status).toBe("in-sync");
  });
});
