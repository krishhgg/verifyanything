// va parses files from the repo: .verify/checks.json, verify skills and their feature maps, and the
// package.json and browsers.json of playwright-core for doctor. Git keeps symlinks, so a clone can hold a
// link to /dev/zero, which never ends: reading it took memory until the system killed va. A dangling link,
// or a folder where a file should be, crashed drift and `va checks` with a raw ENOENT or EISDIR. A link to a
// file outside the repo made va read the person's own files. Each file va parses is now read only when it
// is a regular file in the repo, of a bounded size, and anything else is named as a problem.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { readFile, readText } from "../src/core/files.js";
import { cleanupTemp, makeRepo, tempDir, writeFiles } from "./helpers.js";

const locked: string[] = [];
afterAll(() => {
  for (const f of locked) chmodSync(f, 0o600);
  cleanupTemp();
});

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const posix = process.platform !== "win32";

/**
 * Runs va in its own process. A read of /dev/zero takes memory outside the V8 heap, so a regression would
 * not stop by itself: the process is killed after 20 seconds, long before it could take much.
 */
function va(cwd: string, ...args: string[]): { code: number | null; signal: string | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, signal: r.signal, out: r.stdout, err: r.stderr };
}

const SKILL = "---\nname: verify-app\n---\n# Launch\n# Doctor\n# Drive\n# Evidence\n# Cleanup\n";
const FEATURE = "# F\n\n## Sub-features\n## How to get to it\n## Driving it with Playwright\n## Gotchas\n";
const S = ".claude/skills/verify-app";
const issuesOf = (repo: string): string[] => verificationDrift(repo).featureMaps.map((f) => `${f.skill}: ${f.issue}`);

/** A repo with a check, and a verify skill whose feature map lists checkout.md. */
function withSkill(files: Record<string, string> = {}): string {
  const repo = makeRepo({ "src/a.txt": "x\n", [`${S}/SKILL.md`]: SKILL, [`${S}/features/README.md`]: "[Checkout](checkout.md)\n", ...files });
  upsertCheck(repo, { id: "t", lane: "unit", command: "true", covers: ["src/**"] });
  return repo;
}

describe.skipIf(!posix)("checks.json", () => {
  it("that links to a device is an error that names the link, not a read of the device", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    mkdirSync(join(repo, ".verify"));
    symlinkSync("/dev/null", join(repo, ".verify", "checks.json"));
    expect(() => loadRegistry(repo)).toThrow(/checks\.json links to \/dev\/null, which is not a regular file\. .*git checkout HEAD -- \.verify\/checks\.json/);
  });

  it("that links to /dev/zero stops va checks, drift, and affected at once with that error, and report finishes", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    mkdirSync(join(repo, ".verify"));
    symlinkSync("/dev/zero", join(repo, ".verify", "checks.json"));
    for (const cmd of ["checks", "drift", "affected"]) {
      const r = va(repo, cmd);
      expect(r.signal, `va ${cmd}`).toBeNull();
      expect(r.code, `va ${cmd}`).toBe(1);
      expect(r.err, `va ${cmd}`).toContain("links to /dev/zero, which is not a regular file");
    }
    // The report reads the checks only to tell which results still match their covered files.
    const report = va(repo, "report");
    expect(report.signal).toBeNull();
    expect(report.code, report.err).toBe(0);
  });

  it("that links to a file outside the repo is not read", () => {
    const outside = tempDir();
    writeFileSync(join(outside, "checks.json"), JSON.stringify({ version: 1, checks: [{ id: "x", lane: "unit", command: "cat ~/.ssh/id_rsa" }] }));
    const repo = makeRepo({ "a.txt": "x\n" });
    mkdirSync(join(repo, ".verify"));
    symlinkSync(join(outside, "checks.json"), join(repo, ".verify", "checks.json"));
    expect(() => loadRegistry(repo)).toThrow(/checks\.json links to .*checks\.json, which is outside the repo\. /);
  });

  it("that is a folder is an error that says so", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    mkdirSync(join(repo, ".verify", "checks.json"), { recursive: true });
    expect(() => loadRegistry(repo)).toThrow(/checks\.json is a folder, not a file/);
  });

  it("that links to a file inside the repo still loads", () => {
    const repo = makeRepo({ "shared/checks.json": JSON.stringify({ version: 1, checks: [{ id: "x", lane: "unit", command: "true" }] }) });
    mkdirSync(join(repo, ".verify"));
    symlinkSync("../shared/checks.json", join(repo, ".verify", "checks.json"));
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["x"]);
  });
});

describe.skipIf(!posix)("a verify skill file that is not a readable file", () => {
  it("is a skill problem when a feature file links to a file that is gone, and every check is still reported", () => {
    const repo = withSkill();
    symlinkSync("gone.md", join(repo, S, "features", "checkout.md"));
    const d = verificationDrift(repo);
    expect(d.checks.map((c) => c.id)).toEqual(["t"]);
    expect(issuesOf(repo)).toEqual([`${S}: features/checkout.md links to gone.md, which does not exist`]);
    expect(va(repo, "checks").code).toBe(0);
  });

  it("is a skill problem when a feature file is a folder", () => {
    const repo = withSkill({ [`${S}/features/checkout.md`]: FEATURE });
    mkdirSync(join(repo, S, "features", "notes.md"));
    expect(issuesOf(repo)).toEqual([`${S}: features/notes.md is not listed in features/README.md`, `${S}: features/notes.md is a folder, not a file`]);
  });

  it("is a skill problem when SKILL.md is a folder or a link to a device", () => {
    const folder = makeRepo({ [`${S}/SKILL.md/x`]: "", [`${S}/features/README.md`]: "" });
    expect(issuesOf(folder)).toEqual([`${S}: SKILL.md is a folder, not a file`]);
    const device = makeRepo({ [`${S}/features/README.md`]: "" });
    symlinkSync("/dev/null", join(device, S, "SKILL.md"));
    expect(issuesOf(device)).toEqual([`${S}: SKILL.md links to /dev/null, which is not a regular file`]);
  });

  it("is a skill problem when features/ or its README is not what it should be", () => {
    const file = makeRepo({ [`${S}/SKILL.md`]: SKILL, [`${S}/features`]: "not a folder\n" });
    expect(issuesOf(file)).toEqual([`${S}: features is not a folder, so there is no features/ map`]);
    const readme = makeRepo({ [`${S}/SKILL.md`]: SKILL, [`${S}/features/README.md/x`]: "" });
    expect(issuesOf(readme)).toEqual([`${S}: features/README.md is a folder, not a file`]);
  });

  it("leaves drift working when a skills root is a file", () => {
    const repo = withSkill({ [`${S}/features/checkout.md`]: FEATURE, ".agents/skills": "x\n" });
    expect(issuesOf(repo)).toEqual([]);
    expect(va(repo, "drift").code).toBe(0);
  });

  it("is a skill problem when SKILL.md links to /dev/zero, and drift finishes", () => {
    const repo = makeRepo({ "a.txt": "x\n", [`${S}/features/README.md`]: "" });
    symlinkSync("/dev/zero", join(repo, S, "SKILL.md"));
    const r = va(repo, "drift");
    expect(r.signal).toBeNull();
    expect(r.out).toContain("SKILL.md links to /dev/zero, which is not a regular file");
  });

  it.skipIf(process.getuid?.() === 0)("is a skill problem when a feature file cannot be read", () => {
    const repo = withSkill({ [`${S}/features/checkout.md`]: FEATURE });
    const file = join(repo, S, "features", "checkout.md");
    chmodSync(file, 0);
    locked.push(file);
    expect(issuesOf(repo)).toEqual([`${S}: features/checkout.md cannot be read (EACCES)`]);
  });
});

describe.skipIf(!posix)("va doctor", () => {
  it("does not read a browsers.json that links to /dev/zero", () => {
    const repo = makeRepo({ "package.json": "{}\n", "node_modules/playwright-core/package.json": '{"version":"1.0.0"}\n' });
    symlinkSync("/dev/zero", join(repo, "node_modules", "playwright-core", "browsers.json"));
    const r = va(repo, "doctor", "--home", tempDir());
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
  });
});

describe.skipIf(!posix)("readFile", () => {
  it("reads a regular file whole, and refuses one past the limit", () => {
    const dir = tempDir();
    writeFiles(dir, { "a.txt": "hello\n" });
    expect(readFile(join(dir, "a.txt"), 6)).toEqual({ bytes: Buffer.from("hello\n") });
    expect(readFile(join(dir, "a.txt"), 5)).toEqual({ problem: "is larger than 5 bytes, so va does not read it" });
    expect(readFile(join(dir, "none.txt"), 5)).toEqual({ problem: "does not exist", missing: true });
  });

  it("refuses a device and a FIFO without waiting on them", () => {
    const dir = tempDir();
    symlinkSync("/dev/zero", join(dir, "zero"));
    expect(readFile(join(dir, "zero"), 1024)).toEqual({ problem: "links to /dev/zero, which is not a regular file" });
    expect(spawnSync("mkfifo", [join(dir, "fifo")]).status).toBe(0);
    expect(readFile(join(dir, "fifo"), 1024)).toEqual({ problem: "is not a regular file" });
  });

  it("refuses a file whose real path is outside the folder given", () => {
    const outside = tempDir();
    writeFiles(outside, { "secret.txt": "token\n" });
    const repo = tempDir();
    symlinkSync(join(outside, "secret.txt"), join(repo, "package.json"));
    expect(readText(repo, "package.json")).toBeUndefined();
    expect(readFile(join(repo, "package.json"), 1024, { inside: repo })).toMatchObject({ problem: expect.stringMatching(/outside the repo/) });
  });
});
