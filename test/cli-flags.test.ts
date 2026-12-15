// The help says every command takes --repo and --json, so they work before the command too. `va help
// --json` is one JSON document, and `va <command> --help` prints that command's help. A flag's value is
// never read as a subcommand. Values setup cannot use are refused, not read as yes. A stray word in
// `va checks add` gets the hint that fits it, and `can-fail --edit` finds a file the way `--patch` does.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", input: "", env: { ...process.env, NO_COLOR: "1", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A stand-in home, so nothing here can reach the real agent configs. */
function home(): NodeJS.ProcessEnv {
  const h = tempDir("va-home-");
  return { VA_HOME: h, HOME: h, CLAUDE_CONFIG_DIR: join(h, "claude"), CODEX_HOME: join(h, "codex") };
}

describe("global flags", () => {
  it("takes --json before the command", () => {
    const repo = makeRepo({ "a.js": "x\n" });
    const r = va(repo, ["--json", "survey"]);
    expect(r.code, r.err).toBe(0);
    expect(JSON.parse(r.out).root).toBe(repo);
  });

  it("takes --repo before the command", () => {
    const repo = makeRepo({ "a.js": "x\n" });
    for (const args of [["--repo", repo, "survey", "--json"], [`--repo=${repo}`, "--json", "survey"]]) {
      const r = va(tempDir(), args);
      expect(r.code, r.err).toBe(0);
      expect(JSON.parse(r.out).root).toBe(repo);
    }
  });

  it("prints the help as one JSON document with --json", () => {
    for (const args of [["help", "--json"], ["--json", "help"], ["--json"]]) {
      const r = va(tempDir(), args);
      expect(r.code).toBe(0);
      expect(JSON.parse(r.out).help).toContain("va checks add <id>");
    }
  });

  it("skips a global flag's value when it looks for the help topic", () => {
    const repo = makeRepo({ "a.js": "x\n" });
    const all = va(tempDir(), ["help", "--repo", repo]);
    expect(all.code, all.err).toBe(0);
    expect(all.out).toContain("va checks add <id>");
    const checks = va(tempDir(), ["--repo", repo, "help", "checks"]);
    expect(checks.code, checks.err).toBe(0);
    expect(checks.out).toContain("va checks add <id>");
    expect(checks.out).not.toContain("va setup");
  });

  it("prints a command's help for --help or -h after it, and runs nothing", () => {
    const env = home();
    const survey = va(tempDir(), ["survey", "--help"]);
    expect(survey.code, survey.err).toBe(0);
    expect(survey.out).toContain("va survey [repo]");
    expect(survey.out).not.toContain("va setup");
    const setup = va(tempDir(), ["setup", "-h"], env);
    expect(setup.code, setup.err).toBe(0);
    expect(setup.out).toContain("--no-skill");
    expect(setup.out).toContain("Every command but va mcp takes --repo");
    const add = va(tempDir(), ["checks", "add", "--help"]);
    expect(add.code).toBe(0);
    expect(add.out).toContain("va checks add <id> --lane <lane>");
    // After --, --help belongs to the command va runs.
    const same = va(tempDir(), ["same", "--times", "2", "--", "echo", "--help"]);
    expect(same.code, same.err).toBe(0);
    expect(same.out).toMatch(/^deterministic/);
  });

  it("does not read a flag's value as the checks subcommand", () => {
    const repo = makeRepo({ "a.js": "x\n" });
    const r = va(repo, ["checks", "--lane", "unit", "add", "t", "--", "true"]);
    expect(r.code, r.err).toBe(0);
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["t"]);
    expect(va(repo, ["checks", "--ref", "HEAD", "sync", "t"]).code).toBe(0);
  });

  it("refuses --repo for va mcp, which serves the repo each tool call names", () => {
    const r = va(tempDir(), ["mcp", "--repo", "/does/not/exist"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain("va mcp takes no flags");
  });
});

describe("va setup --skill", () => {
  it.each([
    ["false", false],
    ["no", false],
    ["0", false],
    ["False", false],
    ["off", false],
    ["true", true],
    ["yes", true],
  ])("reads --skill %s as %s", (value, installs) => {
    const r = va(tempDir(), ["setup", "--client", "codex", "--mcp", "--skill", value, "--dry-run"], home());
    expect(r.code, r.err).toBe(0);
    expect(r.out.includes("Install the verify-anything skill")).toBe(installs);
  });

  it("refuses a value that is not yes or no", () => {
    const env = home();
    const r = va(tempDir(), ["setup", "--client", "codex", "--skill", "banana", "--yes"], env);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`--skill must be true or false, not "banana"`);
  });
});

describe("a stray word in va checks add", () => {
  it.each(["./test.sh", "scripts/test.sh", "npm"])("tells to put the command %s after --", (word) => {
    const repo = makeRepo({ "test.sh": "#!/bin/sh\n", "scripts/test.sh": "#!/bin/sh\n" });
    const r = va(repo, ["checks", "add", "unit", "--lane", "unit", word]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "${word}". Put the command after --`);
    expect(r.err).not.toContain("Quote a glob");
  });

  it("tells to quote a glob for a word right after a --covers value", () => {
    const repo = makeRepo({ "src/a.js": "", "src/b.js": "" });
    const r = va(repo, ["checks", "add", "unit", "--lane", "unit", "--covers", "src/a.js", "src/b.js", "--", "true"]);
    expect(r.code).toBe(2);
    expect(r.err).toContain(`Unexpected argument "src/b.js". Quote a glob so the shell does not expand it, as in --covers 'src/*'`);
  });
});

describe("va can-fail --edit from a subfolder", () => {
  it("finds the file the way --patch and va attach do, from the current folder", () => {
    const repo = makeRepo({ "src/a.js": "export const v = 1;\n", "a.js": "export const v = 1;\n" });
    expect(va(repo, ["checks", "add", "c", "--lane", "unit", "--", "grep", "-q", "v = 1", "src/a.js"]).code).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "check");
    const r = va(join(repo, "src"), ["can-fail", "--check", "c", "--edit", "a.js", "--find", "v = 1", "--replace", "v = 2"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toMatch(/^can fail c/);
    expect(r.out).toContain("edited src/a.js");
  });

  it("reads a relative path from the current folder with --repo too, and names the path it tried", () => {
    const repo = makeRepo({ "src/a.js": "export const v = 1;\n" });
    expect(va(repo, ["checks", "add", "c", "--lane", "unit", "--", "grep", "-q", "v = 1", "src/a.js"]).code).toBe(0);
    const outside = tempDir();
    const wrong = va(outside, ["can-fail", "--repo", repo, "--check", "c", "--edit", "src/a.js", "--find", "v = 1", "--replace", "v = 2"]);
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain(`${join(outside, "src", "a.js")} is outside the repository.`);
    const r = va(outside, ["can-fail", "--repo", repo, "--check", "c", "--edit", join(repo, "src", "a.js"), "--find", "v = 1", "--replace", "v = 2"]);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("edited src/a.js");
  });
});
