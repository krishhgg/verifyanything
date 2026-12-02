// Two registry problems that showed up on nearly every PR in this repo.
// 1. `va checks add` appended to the end of .verify/checks.json, so any two branches that each added a
//    check conflicted on merge. Kept sorted by id, independent additions land in different places.
// 2. A fail-first record names the commit it ran on. After a squash merge or rebase that commit is gone,
//    as with a sync commit. The record now carries a hash of the covered files it proved, so drift and
//    `va checks` can tell whether the proof is about the covered code as it is now.
import { spawnSync } from "node:child_process";
import { chmodSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry, recordFailFirst, saveRegistry, syncCheck, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ids = (repo: string): string[] => JSON.parse(readFileSync(join(repo, ".verify", "checks.json"), "utf8")).checks.map((c: { id: string }) => c.id);

function va(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe("checks.json order", () => {
  it("keeps the checks sorted by id on every write", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    for (const id of ["zeta", "alpha", "mid", "beta"]) upsertCheck(repo, { id, lane: "unit", command: "true", covers: ["src/**"] });
    expect(ids(repo)).toEqual(["alpha", "beta", "mid", "zeta"]);
  });

  it("leaves an unsorted file as it is until the next write", () => {
    const repo = makeRepo({
      "src/a.ts": "a\n",
      ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "z", lane: "unit", command: "true", covers: [] }, { id: "a", lane: "unit", command: "true", covers: [] }] }, null, 2) + "\n",
    });
    verificationDrift(repo);
    expect(ids(repo)).toEqual(["z", "a"]);
    saveRegistry(repo, loadRegistry(repo));
    expect(ids(repo)).toEqual(["a", "z"]);
  });

  it("lets two branches that each add a check merge without a conflict", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    for (const id of ["b-check", "m-check", "y-check"]) upsertCheck(repo, { id, lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "three checks");
    git(repo, "checkout", "-q", "-b", "one");
    upsertCheck(repo, { id: "c-check", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "commit", "-qam", "add c");
    git(repo, "checkout", "-q", "main");
    git(repo, "checkout", "-q", "-b", "two");
    upsertCheck(repo, { id: "z-check", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "commit", "-qam", "add z");
    git(repo, "checkout", "-q", "one");
    const merge = spawnSync("git", ["merge", "-q", "--no-edit", "two"], { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
    expect(merge.status, merge.stdout + merge.stderr).toBe(0);
    expect(ids(repo)).toEqual(["b-check", "c-check", "m-check", "y-check", "z-check"]);
  });
});

describe("fail-first records and the covered content", () => {
  /** A check proven on a PR branch, then the branch squash-merged into main and deleted. */
  function provenThenSquashed(): string {
    const repo = makeRepo({ "src/a.ts": "a\n", "README.md": "r\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register a");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFiles(repo, { "src/a.ts": "b\n" });
    git(repo, "commit", "-qam", "change a");
    expect(recordFailFirst(repo, "a", { commit: git(repo, "rev-parse", "HEAD"), at: new Date().toISOString(), break: "a is wrong" })).toBe(true);
    git(repo, "commit", "-qam", "prove a");
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "feature");
    git(repo, "commit", "-q", "-m", "Change a (#1)");
    git(repo, "branch", "-q", "-D", "feature");
    git(repo, "reflog", "expire", "--expire=now", "--all");
    git(repo, "gc", "-q", "--prune=now");
    return repo;
  }

  it("records a hash of the covered files with the proof", () => {
    const repo = provenThenSquashed();
    expect(loadRegistry(repo).checks[0]!.failFirst!.content).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("says the proof is on the current code after a squash merge drops its commit", () => {
    const repo = provenThenSquashed();
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirst: "seen", failFirstOn: "current-code" });
    expect(va(repo, "checks").out).toMatch(/seen failing\b(?! on older code)/);
  });

  it("says the proof is on older code once a covered file changes, committed or not", () => {
    const repo = provenThenSquashed();
    writeFiles(repo, { "src/a.ts": "c\n" });
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "older-code" });
    git(repo, "commit", "-qam", "change a again");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "older-code" });
    expect(va(repo, "checks").out).toContain("seen failing on older code");
    expect(va(repo, "drift").out).toContain("seen failing on older code");
    writeFiles(repo, { "README.md": "not covered\n" });
    writeFiles(repo, { "src/a.ts": "b\n" });
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
  });

  it("leaves a proof recorded before the hash existed without a verdict", () => {
    const repo = provenThenSquashed();
    const reg = loadRegistry(repo);
    delete reg.checks[0]!.failFirst!.content;
    saveRegistry(repo, reg);
    expect(verificationDrift(repo).checks[0]!.failFirstOn).toBeUndefined();
  });

  it("records the hash from a real can-fail run", () => {
    const repo = makeRepo(LEAP_REPO);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    const r = va(repo, "can-fail", "--check", "unit", "--edit", "src/leap.js", "--find", "return year % 4 === 0;", "--replace", "return true;");
    expect(r.code, r.out).toBe(0);
    expect(loadRegistry(repo).checks[0]!.failFirst!.content).toMatch(/^sha256:/);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
  });
});

describe("fail-first content, review findings", () => {
  const prove = (repo: string): boolean => recordFailFirst(repo, "a", { commit: git(repo, "rev-parse", "HEAD"), at: new Date().toISOString(), break: "a is wrong" });

  it("sees a covered submodule moved to another commit without staging it", () => {
    const sub = makeRepo({ "lib.ts": "one\n" });
    const first = git(sub, "rev-parse", "HEAD");
    writeFiles(sub, { "lib.ts": "two\n" });
    git(sub, "commit", "-qam", "two");
    const repo = makeRepo({ "src/a.ts": "a\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/lib");
    git(repo, "commit", "-q", "-m", "add the submodule");
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["vendor/lib"] });
    expect(prove(repo)).toBe(true);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
    git(join(repo, "vendor", "lib"), "checkout", "-q", first);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "older-code" });
  });

  it.skipIf(process.platform === "win32")("is not thrown off by a file name with a newline in it", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    writeFiles(repo, { "unrelated\nfile.txt": "x\n", "src/a.ts": "changed\n" });
    expect(prove(repo)).toBe(true);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
  });

  // git add records 100755 only when the owner may execute the file. A group or other execute bit alone
  // gives 100644, so the proof must hash the file the same way or committing it reads as a change.
  it.skipIf(process.platform === "win32")("reads the mode from the owner's execute bit, as git add does", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    writeFiles(repo, { "src/a.ts": "changed\n" });
    chmodSync(join(repo, "src", "a.ts"), 0o674);
    expect(prove(repo)).toBe(true);
    git(repo, "add", "src/a.ts");
    git(repo, "commit", "-q", "-m", "commit the proven code");
    expect(git(repo, "ls-files", "-s", "src/a.ts")).toMatch(/^100644 /);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
    chmodSync(join(repo, "src", "a.ts"), 0o744);
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "older-code" });
  });

  it.skipIf(process.platform === "win32")("keeps the index mode when core.filemode is false, so staging a file is not a change", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    git(repo, "config", "core.filemode", "false");
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    writeFiles(repo, { "src/a.ts": "changed\n" });
    chmodSync(join(repo, "src", "a.ts"), 0o755);
    expect(prove(repo)).toBe(true);
    git(repo, "add", "src/a.ts");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ failFirstOn: "current-code" });
  });
});

// --strict is a gate: it exits 1 unless every check is current. A check synced after its covered code
// changed, but never proven again, is in sync yet its only proof ran on older code, so it is not current.
describe("va drift --strict", () => {
  function provenAndSynced(): string {
    const repo = makeRepo({ "src/a.ts": "a\n", ".gitignore": ".verify/runs/\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true", covers: ["src/**"] });
    expect(recordFailFirst(repo, "a", { commit: git(repo, "rev-parse", "HEAD"), at: new Date().toISOString(), break: "a is wrong" })).toBe(true);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register and prove a");
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a");
    return repo;
  }

  it("exits 0 when the check is in sync and its proof ran on the code it covers now", () => {
    const repo = provenAndSynced();
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
    expect(va(repo, "drift", "--strict").code).toBe(0);
  });

  it("exits 1 when the check is in sync but its only proof ran on older code", () => {
    const repo = provenAndSynced();
    writeFiles(repo, { "src/a.ts": "b\n" });
    git(repo, "commit", "-qam", "change a");
    syncCheck(repo, "a");
    git(repo, "commit", "-qam", "sync a without proving it again");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirst: "seen", failFirstOn: "older-code" });
    const r = va(repo, "drift", "--strict");
    expect(r.code).toBe(1);
    expect(r.out).toContain("seen failing on older code");
  });
});
