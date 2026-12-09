// After a squash merge the commit a check was synced and proven on is gone from the clone. Registering the
// check again with the same covers in another order, or with covers that only narrow them, used to drop
// the sync ("sync commit ... is not in this clone") and put the proof on older code, though no file had
// changed, so `va drift --strict` failed. `va checks add` said only "Updated t".
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { allCurrent, loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** Check t on `covers`, synced and proven on a feature branch, then squash-merged into main and the branch gone. */
function squashed(covers: string): string {
  const repo = makeRepo({ "src/a.txt": "good\n", "src/b.txt": "other\n", "test/t.txt": "t\n" });
  git(repo, "checkout", "-q", "-b", "feat");
  writeFiles(repo, { "src/b.txt": "other\nmore\n" });
  git(repo, "commit", "-q", "-am", "feat work");
  expect(va(repo, "checks", "add", "t", "--lane", "unit", "--covers", covers, "--sync", "--", "grep", "-q", "good", "src/a.txt").code).toBe(0);
  expect(va(repo, "can-fail", "--check", "t", "--edit", "src/a.txt", "--find", "good", "--replace", "bad").code).toBe(0);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "proof");
  git(repo, "checkout", "-q", "main");
  git(repo, "merge", "--squash", "-q", "feat");
  git(repo, "commit", "-q", "-m", "squash");
  git(repo, "branch", "-q", "-D", "feat");
  git(repo, "reflog", "expire", "--expire=now", "--all");
  git(repo, "gc", "-q", "--prune=now");
  const d = verificationDrift(repo);
  expect(d.checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
  return repo;
}

describe("re-registering a check after a squash merge", () => {
  it("keeps the sync and the proof when the same covers come in another order", () => {
    const repo = squashed("src/**,test/**");
    const before = loadRegistry(repo).checks[0]!;
    const r = upsertCheck(repo, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["test/**", "src/**"] });
    expect(r.warning ?? "").not.toMatch(/sync|older code/);
    expect(r.check.syncContent).toBe(before.syncContent);
    expect(r.check.failFirst).toEqual(before.failFirst);
    const d = verificationDrift(repo);
    expect(d.checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
    expect(allCurrent(d)).toBe(true);
  });

  it("keeps the sync and the proof on the current code when the covers narrow and no file changed", () => {
    const repo = squashed("src/**");
    const r = upsertCheck(repo, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["src/a.txt"] });
    expect(r.warning ?? "").not.toMatch(/sync|older code/);
    const d = verificationDrift(repo);
    expect(d.checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
    expect(va(repo, "drift", "--strict").code).toBe(0);
  });

  it("still puts the proof on older code, and says so, when the narrowed code changed since the proof", () => {
    const repo = squashed("src/**");
    writeFiles(repo, { "src/a.txt": "good\nchanged\n" });
    git(repo, "commit", "-q", "-am", "change a");
    const r = upsertCheck(repo, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["src/a.txt"] });
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "older-code" });
    // It was on older code already, so nothing was lost by this change.
    expect(r.warning ?? "").not.toMatch(/older code/);
  });

  it("says when new covers drop the sync and leave the proof on older code", () => {
    const repo = squashed("src/**");
    const r = va(repo, "checks", "add", "t", "--lane", "unit", "--covers", "src/**,test/**", "--", "grep", "-q", "good", "src/a.txt");
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain("Updated t");
    expect(r.out).toMatch(/sync commit [0-9a-f]{12} is not in this clone.*va checks sync t/);
    expect(r.out).toMatch(/drift shows the proof on older code.*va can-fail --check t/);
  });
});

describe("covers that only look narrower", () => {
  it("does not carry a proof onto ./Makefile, which matches a Makefile at any depth", () => {
    const repo = makeRepo({ Makefile: "all:\n", "nested/Makefile": "all:\n", "src/a.txt": "good\n" });
    expect(va(repo, "checks", "add", "t", "--lane", "unit", "--covers", "{Makefile,src/**}", "--sync", "--", "grep", "-q", "good", "src/a.txt").code).toBe(0);
    expect(va(repo, "can-fail", "--check", "t", "--edit", "src/a.txt", "--find", "good", "--replace", "bad").code).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "proof");
    writeFiles(repo, { "nested/Makefile": "all: changed\n" });
    git(repo, "commit", "-q", "-am", "change the nested Makefile");
    expect(va(repo, "checks", "add", "t", "--lane", "unit", "--covers", "./Makefile", "--", "grep", "-q", "good", "src/a.txt").code).toBe(0);
    expect(verificationDrift(repo).checks[0]?.failFirstOn).not.toBe("current-code");
  });
});
