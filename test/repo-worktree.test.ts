// A project shared as an archive can include its .git folder, and that folder's config can set
// core.worktree to a folder outside the project, such as the Downloads folder it was unpacked in. git then
// names that folder as the top level, and va surveyed it, wrote .verify/ there, and ran checks in it, next
// to the person's own files. va now acts only on the folder it was given.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { gitTopLevel, repoRoot } from "../src/core/git.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A Downloads folder with the person's own file, and a project unpacked in it whose config sets core.worktree. */
function unpacked(worktree: string): { downloads: string; proj: string } {
  const downloads = tempDir();
  writeFileSync(join(downloads, "taxes.txt"), "the person's own file\n");
  const proj = join(downloads, "proj");
  mkdirSync(proj);
  git(proj, "init", "-q", "-b", "main");
  writeFileSync(join(proj, "index.js"), "console.log(1)\n");
  git(proj, "add", "-A");
  git(proj, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  mkdirSync(join(downloads, "other"), { recursive: true });
  git(proj, "config", "core.worktree", worktree);
  return { downloads, proj };
}

describe("a repository whose config moves its work tree with core.worktree", () => {
  it.each([
    ["to the folder above it", "../.."],
    ["to a folder beside it", "../../other"],
  ])("%s is refused, with the setting named", (_, worktree) => {
    const { proj } = unpacked(worktree);
    expect(() => repoRoot(proj)).toThrow(/core\.worktree/);
    expect(() => gitTopLevel(proj)).toThrow(/core\.worktree/);
  });

  it("makes the CLI stop before it surveys, writes, or runs anything outside the folder", () => {
    const { downloads, proj } = unpacked("../..");
    for (const args of [["survey"], ["plan", "--write"], ["run", "--", "pwd"]]) {
      const r = va(downloads, "--repo", proj, ...args);
      expect(r.code, args.join(" ")).not.toBe(0);
      expect(r.err, args.join(" ")).toMatch(/core\.worktree/);
    }
    expect(existsSync(join(downloads, ".verify"))).toBe(false);
    expect(existsSync(join(proj, ".verify"))).toBe(false);
  });
});

describe("repositories git finds the usual way", () => {
  it("still resolve to their own top level: a plain repo, a linked worktree, and a submodule", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    expect(repoRoot(join(repo, "src"))).toBe(repo);
    const linked = join(tempDir(), "wt");
    git(repo, "worktree", "add", "-q", linked);
    expect(repoRoot(linked)).toBe(linked);
    const lib = makeRepo({ "lib.c": "v1\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
    expect(repoRoot(join(repo, "vendor", "lib"))).toBe(join(repo, "vendor", "lib"));
  });

  // NTFS forbids control characters (including newline) in file and folder names.
  it.skipIf(process.platform === "win32")("keeps a folder whose name holds a newline whole", () => {
    const parent = tempDir();
    const repo = join(parent, "project\nname");
    mkdirSync(repo);
    git(repo, "init", "-q", "-b", "main");
    expect(gitTopLevel(repo)).toBe(repo);
    expect(repoRoot(repo)).toBe(repo);
  });
});
