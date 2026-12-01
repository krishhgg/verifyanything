// Drift after a squash merge. `va checks sync` on a PR branch records a commit on that branch. A squash
// merge puts the change on main as a new commit, so the recorded one is no longer in HEAD's history, and
// once the branch is deleted and git collects garbage it is gone from the clone too. Drift must say the
// sync commit was lost and how to fix it, never call the check in sync, and never crash.
import { spawnSync } from "node:child_process";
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

/** A check synced on a PR branch, then the branch squash-merged into main. Returns the lost sync commit. */
function squashMerged(): { repo: string; lost: string } {
  const repo = makeRepo({ "src/a.ts": "a\n", "README.md": "readme\n" });
  upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "register a");

  git(repo, "checkout", "-q", "-b", "feature");
  writeFiles(repo, { "src/a.ts": "b\n" });
  git(repo, "commit", "-qam", "change a");
  syncCheck(repo, "a");
  git(repo, "commit", "-qam", "sync a");
  const lost = loadRegistry(repo).checks[0]!.syncCommit!;

  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "-q", "--squash", "feature");
  git(repo, "commit", "-q", "-m", "Change a (#1)");
  // The squash commit carries the branch's checks.json, so main names the branch's commit.
  expect(loadRegistry(repo).checks[0]!.syncCommit).toBe(lost);
  return { repo, lost };
}

const driftOf = (repo: string): DriftItem => verificationDrift(repo).checks.find((c) => c.id === "a")!;

describe("drift after a squash merge", () => {
  it("says the sync commit is not in HEAD's history while the merged branch still exists", () => {
    const { repo, lost } = squashMerged();
    const d = driftOf(repo);
    expect(d.status).toBe("unknown");
    expect(d.reason).toBe(
      `sync commit ${lost.slice(0, 12)} is not in the history of HEAD. A squash merge or rebase leaves behind the commit the check was synced on. Rerun the check, then record a new sync commit with \`va checks sync a\`.`,
    );
    expect(d).toMatchObject({ changedFiles: [], commits: [] });
  });

  it("says the sync commit is missing from the clone once the branch is deleted and collected", () => {
    const { repo, lost } = squashMerged();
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
    const { repo } = squashMerged();
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a on main");
    expect(driftOf(repo)).toMatchObject({ status: "in-sync", reason: "no covered file changed since the sync commit" });
  });

  it("still reports a sync commit that HEAD contains as before", () => {
    const { repo } = squashMerged();
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a on main");
    writeFiles(repo, { "src/a.ts": "c\n" });
    git(repo, "commit", "-qam", "change a again");
    expect(driftOf(repo)).toMatchObject({ status: "needs-review", changedFiles: ["src/a.ts"] });
  });
});
