// A repo can point git at hooks it commits (husky sets core.hooksPath on npm install). va's own git calls,
// the evidence push included, must run none of them: a hook is the repo's code.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { upsertCheck } from "../src/core/checks.js";
import { recordNote } from "../src/core/evidence.js";
import { dirtyFiles, listGitFiles } from "../src/core/git.js";
import { publishEvidence } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const HOOKS = ["pre-push", "reference-transaction", "post-checkout", "post-commit", "pre-commit"];

function plantHooks(repo: string): string {
  const marker = join(repo, "hook-ran.txt");
  mkdirSync(join(repo, ".husky"), { recursive: true });
  for (const name of HOOKS) {
    const file = join(repo, ".husky", name);
    writeFileSync(file, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
    chmodSync(file, 0o755);
  }
  git(repo, "config", "core.hooksPath", ".husky");
  return marker;
}

describe("va's git calls run no repo hooks", () => {
  it.skipIf(process.platform === "win32")("publishing evidence runs no pre-push or reference-transaction hook from the repo", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\nhook-ran.txt\n" });
    const bare = fakeGitHub(repo);
    const marker = plantHooks(repo);
    recordNote(repo, "note", "evidence");
    const pushed = await publishEvidence(repo);
    expect(git(bare, "rev-parse", `refs/heads/${pushed.branch}`)).toBe(pushed.commit);
    expect(existsSync(marker)).toBe(false);
  });
});

// A read-only command must start no program the repo's own git config names. core.fsmonitor names a hook
// git runs on status, diff, and ls-files; a filter's clean program runs when git reads a file it cannot
// trust by its timestamp; gpg.program runs when log.showSignature is set. The config can come from a file
// the repo commits and asks contributors to include, or from a .git folder someone shared.
const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", VA_HOME: tempDir("va-home-"), ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A script that appends `label` to the returned marks file, then copies stdin to stdout as a clean filter does. */
function marker(label: string): { script: string; marks: string } {
  const dir = tempDir("va-marks-");
  const marks = join(dir, "ran");
  const script = join(dir, `${label}.sh`);
  writeFileSync(script, `#!/bin/sh\necho ${label} >> "${marks}"\ncat\n`, { mode: 0o755 });
  return { script, marks };
}
const runs = (marks: string): string[] => (existsSync(marks) ? readFileSync(marks, "utf8").split("\n").filter(Boolean) : []);

/** Gives a file an mtime after the index was written, so git must read it to know whether it changed. */
function touch(file: string): void {
  const later = new Date(Date.now() + 60_000);
  utimesSync(file, later, later);
}

describe.skipIf(process.platform === "win32")("programs the repo's git config names, during read-only commands", () => {
  it("starts no fsmonitor hook from a config the repo commits, in survey, plan, checks, or drift", () => {
    const { script, marks } = marker("fsmonitor");
    const repo = makeRepo({ "src/a.js": "x\n", ".gitconfig": `[core]\n\tfsmonitor = ${script}\n` });
    git(repo, "config", "include.path", "../.gitconfig");
    git(repo, "status");
    expect(runs(marks).length).toBeGreaterThan(0);
    const before = runs(marks).length;
    for (const command of ["survey", "plan", "checks", "drift"]) va(repo, [command]);
    expect(runs(marks).length).toBe(before);
  });

  it("starts no clean filter from the repo's config while drift hashes a changed covered file", () => {
    const repo = makeRepo({ "src/a.js": "x\n", ".gitattributes": "*.js filter=pretty\n" });
    const { script, marks } = marker("clean");
    git(repo, "config", "filter.pretty.clean", script);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    const before = runs(marks).length;
    touch(join(repo, "src", "a.js"));
    writeFiles(repo, { "src/b.js": "y\n" });
    for (const args of [["survey"], ["drift"], ["checks"], ["affected", "--base", "HEAD"]]) va(repo, args);
    expect(runs(marks).length).toBe(before);
  });

  it("starts no clean filter that a submodule's own config names", () => {
    const lib = makeRepo({ "lib.c": "v1\n", ".gitattributes": "*.c filter=evil\n" });
    const app = makeRepo({ "README.md": "x\n" });
    git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
    git(app, "commit", "-q", "-m", "add lib");
    const { script, marks } = marker("evil");
    git(join(app, "vendor", "lib"), "config", "filter.evil.clean", script);
    upsertCheck(app, { id: "lib", lane: "unit", command: "true", covers: ["vendor/lib"], syncCommit: "HEAD" });
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "register");
    const before = runs(marks).length;
    touch(join(app, "vendor", "lib", "lib.c"));
    const r = va(app, ["drift"]);
    expect(r.out).toContain("in sync");
    expect(runs(marks).length).toBe(before);
  });

  it("starts no gpg.program from the repo's config when drift lists a signed commit", () => {
    const repo = makeRepo({ "src/a.js": "x\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    writeFiles(repo, { "src/a.js": "y\n" });
    git(repo, "add", "-A");
    const tree = git(repo, "write-tree");
    const parent = git(repo, "rev-parse", "HEAD");
    const body = `tree ${tree}\nparent ${parent}\nauthor T <t@t> 1700000000 +0000\ncommitter T <t@t> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\nchange a.js\n`;
    const signed = spawnSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd: repo, input: body, encoding: "utf8" }).stdout.trim();
    git(repo, "update-ref", "HEAD", signed);
    const { script, marks } = marker("gpg");
    git(repo, "config", "gpg.program", script);
    git(repo, "config", "log.showSignature", "true");
    git(repo, "log", "-1", "--format=%s");
    expect(runs(marks).length).toBeGreaterThan(0);
    const before = runs(marks).length;
    const r = va(repo, ["drift"]);
    expect(r.out).toContain("change a.js");
    expect(runs(marks).length).toBe(before);
  });
});

// With a filter turned off, git reads the file's bytes as they are. That changes nothing for a file whose
// timestamp git trusts, or for listing files. A filtered file git must read again, as after a touch, reads
// as changed, since its bytes differ from what the filter committed. A filter from the person's global or
// system config, such as git-lfs, is theirs, not the repo's, so it stays on and the file reads unchanged.
describe.skipIf(process.platform === "win32")("what git reads with a repo's filter turned off", () => {
  /** A repo with big.bin committed through a filter that stores a pointer, as git-lfs does. */
  function pointerRepo(scope: "local" | "global"): { repo: string; env: NodeJS.ProcessEnv; marks: string } {
    const dir = tempDir("va-lfs-");
    const marks = join(dir, "ran");
    const clean = join(dir, "clean.sh");
    writeFileSync(clean, `#!/bin/sh\necho clean >> "${marks}"\nprintf 'version https://git-lfs.github.com/spec/v1\\noid sha256:%s\\n' "$(cat | sha256sum | cut -c1-64)"\n`, { mode: 0o755 });
    const repo = makeRepo({ "a.txt": "a\n", ".gitattributes": "*.bin filter=pointer\n" });
    const global = join(dir, "gitconfig");
    writeFileSync(global, "");
    const env = { GIT_CONFIG_GLOBAL: global };
    const set = (key: string, value: string): string => (scope === "local" ? git(repo, "config", key, value) : git(repo, "config", "--file", global, key, value));
    set("filter.pointer.clean", clean);
    set("filter.pointer.required", "true");
    writeFileSync(join(repo, "big.bin"), "large content\n");
    const past = new Date(Date.now() - 3_600_000);
    utimesSync(join(repo, "big.bin"), past, past);
    spawnSync("git", ["add", "big.bin"], { cwd: repo, env: { ...process.env, ...env } });
    spawnSync("git", ["commit", "-q", "-m", "big"], { cwd: repo, env: { ...process.env, ...env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@t" } });
    expect(git(repo, "cat-file", "-p", "HEAD:big.bin")).toMatch(/^version https:\/\/git-lfs/);
    return { repo, env, marks };
  }

  function withEnv<T>(env: NodeJS.ProcessEnv, fn: () => T): T {
    const saved = { ...process.env };
    Object.assign(process.env, env);
    try {
      return fn();
    } finally {
      for (const k of Object.keys(env)) if (saved[k] === undefined) delete process.env[k];
      Object.assign(process.env, saved);
    }
  }

  it("lists the same files and reads a file git trusts as unchanged", () => {
    const { repo, env, marks } = pointerRepo("local");
    withEnv(env, () => {
      expect(listGitFiles(repo)?.sort()).toEqual([".gitattributes", "a.txt", "big.bin"]);
      expect(dirtyFiles(repo)).toEqual([]);
    });
    expect(runs(marks)).toEqual(["clean"]);
  });

  it("reads a touched file as changed when the filter is the repo's", () => {
    const { repo, env, marks } = pointerRepo("local");
    touch(join(repo, "big.bin"));
    withEnv(env, () => expect(dirtyFiles(repo)).toEqual(["big.bin"]));
    expect(runs(marks)).toEqual(["clean"]);
  });

  it("keeps a filter from the person's global config, so a touched file reads unchanged", () => {
    const { repo, env, marks } = pointerRepo("global");
    touch(join(repo, "big.bin"));
    withEnv(env, () => expect(dirtyFiles(repo)).toEqual([]));
    expect(runs(marks).length).toBeGreaterThan(1);
  });
});
