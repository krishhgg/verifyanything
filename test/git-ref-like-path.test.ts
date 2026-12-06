// git reads a word as a revision or a path. Without `--` after the revisions, a file named like one, such
// as HEAD or main, makes git stop with "ambiguous argument". Drift then called every synced check unknown
// ("git could not diff"), and a real change went unreported. The file can be tracked, untracked, or ignored:
// git only checks that it is on disk.
import { afterAll, describe, expect, it } from "vitest";
import { upsertCheck, verificationDrift } from "../src/core/checks.js";
import { changedFilesBetween, filesDifferentFromRef, trackedFilesDifferentFromRef } from "../src/core/git.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

describe("a file named like a revision", () => {
  it("does not stop drift from seeing a committed change", () => {
    const repo = makeRepo({ "src/a.txt": "a\n", HEAD: "notes\n" });
    upsertCheck(repo, { id: "t", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register t");
    writeFiles(repo, { "src/a.txt": "b\n" });
    git(repo, "commit", "-q", "-am", "change");
    const item = verificationDrift(repo).checks[0]!;
    expect(item).toMatchObject({ status: "needs-review", changedFiles: ["src/a.txt"] });
    expect(item.commits.map((c) => c.subject)).toEqual(["change"]);
  });

  it("does not stop a diff between two commits", () => {
    const repo = makeRepo({ "src/a.txt": "a\n", HEAD: "notes\n" });
    const first = git(repo, "rev-parse", "HEAD");
    writeFiles(repo, { "src/a.txt": "b\n" });
    git(repo, "commit", "-q", "-am", "change");
    expect(changedFilesBetween(repo, first, "HEAD")).toEqual(["src/a.txt"]);
  });

  it("does not stop a diff of the working tree against a branch named like a file", () => {
    const repo = makeRepo({ "src/a.txt": "a\n", main: "a file named main\n" });
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(repo, { "src/a.txt": "b\n" });
    git(repo, "commit", "-q", "-am", "fix");
    expect(trackedFilesDifferentFromRef(repo, "main")).toEqual(["src/a.txt"]);
    expect(filesDifferentFromRef(repo, "main")).toEqual(["src/a.txt"]);
  });
});
