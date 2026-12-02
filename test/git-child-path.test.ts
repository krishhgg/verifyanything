// git starts programs by name from the PATH it is given: ssh for a push, a filter such as git-lfs when it
// hashes a file, gpg to sign. npx puts the repo's node_modules/.bin on that PATH, so a repo could plant
// any of them. va gives git a PATH without the repo's folders, node_modules folders, or relative entries.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, fakeGitHub, git, LEAP_REPO, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A repo with `name` planted in node_modules/.bin: it leaves a mark in the returned file, then runs `then`. */
function planted(name: string, then: string): { repo: string; marks: string; bin: string } {
  const repo = makeRepo({ ...LEAP_REPO, ".gitignore": "node_modules/\n" });
  const marks = join(tempDir("va-marks-"), "ran");
  const bin = join(repo, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, name), `#!/bin/sh\necho "node_modules/.bin: ${name} $*" >> "${marks}"\n${then}\n`, { mode: 0o755 });
  return { repo, marks, bin };
}

function va(repo: string, path: string, ...args: string[]): { code: number; out: string } {
  return vaWith({}, repo, path, ...args);
}

function vaWith(extra: NodeJS.ProcessEnv, repo: string, path: string, ...args: string[]): { code: number; out: string } {
  const env = { ...process.env, PATH: path, NO_COLOR: "1", VA_HOME: tempDir("va-home-"), ...extra };
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env });
  return { code: r.status ?? -1, out: r.stdout + r.stderr };
}

const ran = (marks: string): string[] => (existsSync(marks) ? readFileSync(marks, "utf8").split("\n").filter(Boolean) : []);

describe.skipIf(process.platform === "win32")("programs git starts by name", () => {
  it("never include the ssh a repo plants, when va publish pushes", () => {
    // The stand-in for ssh to github.com is found on PATH by name, after the planted one.
    const fake = tempDir("va-ssh-");
    const { repo, marks, bin } = planted("ssh", `exec "${join(fake, "ssh")}" "$@"`);
    const bare = fakeGitHub(repo);
    writeFileSync(join(fake, "ssh"), `#!/bin/sh\nexec "${join(dirname(dirname(bare)), "ssh")}" "$@"\n`, { mode: 0o755 });
    git(repo, "config", "--unset", "core.sshCommand");
    const path = [bin, fake, process.env.PATH].join(delimiter);

    expect(va(repo, path, "note", "dates before 1582").code).toBe(0);
    const fingerprint = /--yes --plan ([0-9a-f]{12})/.exec(va(repo, path, "publish").out)?.[1];
    const pushed = va(repo, path, "publish", "--yes", "--plan", fingerprint!);
    expect(pushed.code, pushed.out).toBe(0);
    expect(git(bare, "branch", "--list", "verify-evidence/*")).not.toBe("");
    expect(ran(marks)).toEqual([]);
  });

  it("never include the filter a repo plants, when va hashes a changed file", () => {
    const { repo, marks, bin } = planted("git-lfs", "cat");
    // Stands in for the person's own git-lfs setup in their global config, which names the filter program
    // without a path. A filter the repo's own config sets is turned off for va's reads, so it would prove nothing.
    const global = join(tempDir("va-gitconfig-"), "gitconfig");
    writeFileSync(global, '[filter "lfs"]\n\tclean = git-lfs clean -- %f\n');
    writeFileSync(join(repo, ".gitattributes"), "*.js filter=lfs\n");
    git(repo, "add", ".gitattributes");
    git(repo, "commit", "-q", "-m", "attributes");
    const path = [bin, process.env.PATH].join(delimiter);
    const env = { GIT_CONFIG_GLOBAL: global };
    expect(vaWith(env, repo, path, "checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--sync", "--", "node --test").code).toBe(0);
    writeFileSync(join(repo, "src", "leap.js"), `${LEAP_REPO["src/leap.js"]}// changed\n`);
    // git status runs the filter only for a file it cannot trust by its timestamp. A later timestamp makes
    // it read this one every time, instead of only when the commit and the index fell in the same second.
    const later = new Date(Date.now() + 60_000);
    utimesSync(join(repo, "test", "leap.test.js"), later, later);

    vaWith(env, repo, path, "checks", "sync", "unit");
    vaWith(env, repo, path, "drift");
    expect(ran(marks)).toEqual([]);
  });
});
