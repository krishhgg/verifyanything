// Example tests for the git helpers, on real repos. The affected and drift properties use these too;
// this file pins each helper's own contract: trimming, sorting, what a failure returns, and odd paths.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  changedFilesBetween,
  changedFilesSince,
  commitSubjects,
  currentBranch,
  dirtyFiles,
  fileAtRef,
  filesDifferentFromRef,
  gitOrThrow,
  gitTopLevel,
  headCommit,
  isAncestor,
  isGitRepo,
  listGitFiles,
  remoteUrl,
  resolveRef,
} from "../../src/core/git.js";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "../helpers.js";

afterAll(cleanupTemp);

describe("git helpers", () => {
  it("answer for a plain directory without throwing", () => {
    const dir = tempDir();
    expect(isGitRepo(dir)).toBe(false);
    expect(gitTopLevel(dir)).toBeUndefined();
    expect(headCommit(dir)).toBeUndefined();
    expect(resolveRef(dir, "HEAD")).toBeUndefined();
    expect(currentBranch(dir)).toBeUndefined();
    expect(remoteUrl(dir)).toBeUndefined();
    expect(listGitFiles(dir)).toBeUndefined();
    expect(dirtyFiles(dir)).toEqual([]);
    expect(changedFilesSince(dir, "main")).toBeUndefined();
    expect(changedFilesBetween(dir, "a", "b")).toBeUndefined();
    expect(filesDifferentFromRef(dir, "main")).toBeUndefined();
    expect(commitSubjects(dir, "a", "b", [])).toEqual([]);
  });

  it("read HEAD, the branch, the top level, and the remote, trimmed", () => {
    const repo = makeRepo({ "src/a.txt": "a\n" });
    const sha = git(repo, "rev-parse", "HEAD");
    expect(isGitRepo(join(repo, "src"))).toBe(true);
    expect(gitTopLevel(join(repo, "src"))).toBe(repo);
    expect(headCommit(repo)).toBe(sha);
    expect(resolveRef(repo, "main")).toBe(sha);
    expect(resolveRef(repo, "no-such-ref")).toBeUndefined();
    expect(currentBranch(repo)).toBe("main");
    git(repo, "checkout", "-q", "--detach");
    expect(currentBranch(repo)).toBeUndefined();
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    expect(remoteUrl(repo)).toBe("https://github.com/acme/leap.git");
    expect(remoteUrl(repo, "upstream")).toBeUndefined();
  });

  it("read the branch of a repository with no commits yet, and none for a detached HEAD", () => {
    const repo = tempDir();
    git(repo, "init", "-q", "-b", "trunk");
    expect(headCommit(repo)).toBeUndefined();
    expect(currentBranch(repo)).toBe("trunk");
    git(repo, "checkout", "-q", "-b", "feature/x");
    expect(currentBranch(repo)).toBe("feature/x");
    writeFiles(repo, { "a.txt": "a\n" });
    git(repo, "add", "a.txt");
    git(repo, "commit", "-q", "-m", "first");
    git(repo, "checkout", "-q", "--detach");
    expect(currentBranch(repo)).toBeUndefined();
  });

  it("list tracked and untracked files once each, skipping ignored ones", () => {
    const repo = makeRepo({ ".gitignore": "*.log\n", "b.txt": "b\n", "dir/a b.txt": "a\n" });
    writeFiles(repo, { "new.txt": "n\n", "x.log": "ignored\n", "dir/ünï.txt": "u\n" });
    expect(listGitFiles(repo)!.sort()).toEqual([".gitignore", "b.txt", "dir/a b.txt", "dir/ünï.txt", "new.txt"]);
  });

  it("report each uncommitted path, both sides of a staged rename, and nothing when clean", () => {
    const repo = makeRepo({ "a.txt": "a\n".repeat(40), "b.txt": "b\n" });
    expect(dirtyFiles(repo)).toEqual([]);
    git(repo, "mv", "a.txt", "moved.txt");
    writeFiles(repo, { "b.txt": "changed\n", "new dir/n.txt": "n\n" });
    expect(dirtyFiles(repo).sort()).toEqual(["a.txt", "b.txt", "moved.txt", "new dir/n.txt"]);
  });

  it("diff commits and the working tree, sorted, with both sides of a rename", () => {
    const repo = makeRepo({ "z.txt": "z\n".repeat(40), "a.txt": "a\n" });
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "mv", "z.txt", "m.txt");
    writeFiles(repo, { "a.txt": "a2\n" });
    git(repo, "commit", "-qam", "move z\tand edit a");
    expect(changedFilesBetween(repo, base, "HEAD")).toEqual(["a.txt", "m.txt", "z.txt"]);
    expect(changedFilesBetween(repo, base, "no-such-ref")).toBeUndefined();
    writeFiles(repo, { "c.txt": "untracked\n", "0.txt": "untracked\n" });
    expect(changedFilesSince(repo, base)).toEqual(["0.txt", "a.txt", "c.txt", "m.txt", "z.txt"]);
    expect(filesDifferentFromRef(repo, base)).toEqual(["0.txt", "a.txt", "c.txt", "m.txt", "z.txt"]);
    expect(filesDifferentFromRef(repo, "no-such-ref")).toBeUndefined();
    expect(commitSubjects(repo, base, "HEAD", ["z.txt"])).toEqual([{ sha: git(repo, "rev-parse", "HEAD"), subject: "move z\tand edit a" }]);
    expect(commitSubjects(repo, base, "HEAD", ["unrelated.txt"])).toEqual([]);
    expect(isAncestor(repo, base, "HEAD")).toBe(true);
    expect(isAncestor(repo, "HEAD", base)).toBe(false);
  });

  it("read a file at a ref byte for byte, including large files, and nothing for a missing one", () => {
    const big = Buffer.alloc(300_000, 7);
    const repo = makeRepo({ "a.txt": "a\n" });
    mkdirSync(join(repo, "bin"));
    writeFileSync(join(repo, "bin/big.bin"), big);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "big");
    expect(fileAtRef(repo, "HEAD", "a.txt")).toEqual(Buffer.from("a\n"));
    expect(fileAtRef(repo, "HEAD", "bin/big.bin")).toEqual(big);
    expect(fileAtRef(repo, "HEAD", "missing.txt")).toBeUndefined();
  });

  it("gitOrThrow returns output, passes input on stdin, and throws on failure", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(gitOrThrow(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main\n");
    const blob = gitOrThrow(repo, ["hash-object", "-w", "--stdin"], "hello\n").trim();
    expect(gitOrThrow(repo, ["cat-file", "-p", blob])).toBe("hello\n");
    expect(() => gitOrThrow(repo, ["rev-parse", "--verify", "no-such-ref"])).toThrow();
    const long = "x".repeat(5000) + "\n";
    expect(gitOrThrow(repo, ["cat-file", "-p", gitOrThrow(repo, ["hash-object", "-w", "--stdin"], long).trim()])).toBe(long);
  });
});
