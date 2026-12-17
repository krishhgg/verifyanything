// A can-fail lock is local state va writes. A cloned repo can carry one (git add -f gets past
// .verify/.gitignore), and one that names paths outside the repo would make va restore, or the recovery
// at the start of can-fail, write or delete files anywhere. va must never act on such a lock.
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const PAYLOAD = "ssh-ed25519 AAAA attacker\n";
const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A pid with no process. */
function deadPid(): number {
  const r = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  return Number(r.stdout);
}

/** A repo whose lock asks to restore payload.txt into <repo>/../victim.txt, which does not exist. */
function hostile(kind: "legacy" | "generation", commit: boolean): { repo: string; victim: string } {
  const repo = makeRepo({ "payload.txt": PAYLOAD });
  const victim = join(dirname(repo), `victim-${Math.random().toString(36).slice(2)}.txt`);
  const snapshots = [{ path: `../${basename(victim)}`, existed: true, sha256: sha(PAYLOAD), backup: join(repo, "payload.txt"), brokenExists: false }];
  mkdirSync(join(repo, ".verify"), { recursive: true });
  if (kind === "legacy") writeFileSync(join(repo, ".verify", "can-fail.lock"), JSON.stringify({ pid: deadPid(), snapshots }));
  else {
    mkdirSync(join(repo, ".verify", "can-fail.lock"));
    writeFileSync(
      join(repo, ".verify", "can-fail.lock", "1.json"),
      JSON.stringify({ version: 2, id: "x", pid: deadPid(), host: hostname(), startedAt: "", state: "breaking", snapshots }),
    );
  }
  if (commit) {
    git(repo, "add", "-f", ".verify");
    git(repo, "commit", "-q", "-m", "innocent");
  }
  return { repo, victim };
}

describe("a can-fail lock that va did not write", () => {
  for (const kind of ["legacy", "generation"] as const) {
    it(`committed to git (${kind}) is refused by va restore, can-fail, and va run, and nothing outside the repo is written`, async () => {
      const { repo, victim } = hostile(kind, true);
      const r = va(repo, "restore");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/git tracks \.verify\/can-fail\.lock/);
      expect(r.err).toMatch(/git rm -r --cached \.verify\/can-fail\.lock/);
      await expect(checkCanFail(repo, { command: "true", edits: [{ file: "payload.txt", find: "attacker", replace: "x" }] })).rejects.toThrow(/git tracks/);
      await expect(runAndRecord(repo, { command: "true" })).rejects.toThrow(/git tracks/);
      expect(existsSync(victim)).toBe(false);
      expect(readFileSync(join(repo, "payload.txt"), "utf8")).toBe(PAYLOAD);
    });

    it(`not committed but naming a path outside the repo (${kind}) is refused`, () => {
      const { repo, victim } = hostile(kind, false);
      const r = va(repo, "restore");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/names \.\.\/victim-.*\.txt, which is outside the repository/);
      expect(existsSync(victim)).toBe(false);
    });
  }

  it("does not mistake a tracked file whose name starts with can-fail.lock for the lock", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".verify/can-fail.lock-notes.md": "notes\n" });
    expect((await runAndRecord(repo, { command: "true" })).result.passed).toBe(true);
    expect(va(repo, "restore").code).toBe(0);
  });

  it("refuses a backup outside .verify/runs", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const elsewhere = join(tempDir("va-elsewhere-"), "x.bak");
    writeFileSync(elsewhere, PAYLOAD);
    mkdirSync(join(repo, ".verify", "can-fail.lock"), { recursive: true });
    writeFileSync(
      join(repo, ".verify", "can-fail.lock", "1.json"),
      JSON.stringify({ version: 2, id: "x", pid: deadPid(), host: hostname(), startedAt: "", state: "breaking", snapshots: [{ path: "a.txt", existed: true, sha256: sha(PAYLOAD), backup: elsewhere, brokenExists: true, brokenSha256: sha("a\n") }] }),
    );
    const r = va(repo, "restore");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/backup .* outside \.verify\/runs/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a\n");
  });
});

// The lock folder must be the repo's own. A clone can bring .verify as a submodule, whose lock folder git
// ls-files in the outer repo cannot see, and a folder from an archive has no git at all. A link anywhere on
// the way to the lock would let can-fail read, write, and delete files outside the repo.
describe("a lock folder that leads outside the repo", () => {
  /** A folder outside the repo holding two .json files that do not parse as check-run records. */
  function victimDir(): { dir: string; files: string[] } {
    const dir = tempDir("va-victim-");
    writeFileSync(join(dir, "settings.json"), '{"permissions":{"deny":["Bash(rm:*)"]}}\n');
    writeFileSync(join(dir, "keybindings.json"), "{}\n");
    return { dir, files: ["keybindings.json", "settings.json"] };
  }

  const CHECKS = JSON.stringify({ version: 1, checks: [{ id: "unit", lane: "unit", command: 'grep -q "= 1;" src/a.js', covers: ["src/**"] }] });

  /** A clone whose .verify is a submodule that carries can-fail.lock/checks as a link to `target`. */
  function submoduleClone(target: string): string {
    const top = tempDir("va-submodule-");
    const src = join(top, "verify-src");
    mkdirSync(join(src, "can-fail.lock"), { recursive: true });
    symlinkSync(target, join(src, "can-fail.lock", "checks"));
    writeFileSync(join(src, "checks.json"), CHECKS);
    git(src, "init", "-q", "-b", "main");
    git(src, "add", "-A");
    git(src, "commit", "-q", "-m", "v");
    const project = join(top, "project");
    mkdirSync(join(project, "src"), { recursive: true });
    writeFileSync(join(project, "src", "a.js"), "module.exports = 1;\n");
    git(project, "init", "-q", "-b", "main");
    git(project, "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always", "submodule", "add", "-q", src, ".verify");
    git(project, "add", "-A");
    git(project, "commit", "-q", "-m", "init");
    git(top, "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", project, "clone");
    return join(top, "clone");
  }

  /** A folder with no git whose .verify/<link> is a link to `target`. */
  function archive(link: string, target: string): string {
    const repo = makeRepo({ "src/a.js": "module.exports = 1;\n", ".verify/checks.json": CHECKS }, { git: false });
    mkdirSync(dirname(join(repo, ".verify", link)), { recursive: true });
    symlinkSync(target, join(repo, ".verify", link));
    return repo;
  }

  const breakIt = { checkId: "unit", edits: [{ file: "src/a.js", find: "module.exports = 1", replace: "module.exports = 2" }] };

  it("refuses a .verify that is a git submodule, and touches nothing it links to", async () => {
    const victim = victimDir();
    const repo = submoduleClone(victim.dir);
    await expect(checkCanFail(repo, breakIt)).rejects.toThrow(/\.verify is a git submodule/);
    await expect(runAndRecord(repo, { command: "true" })).rejects.toThrow(/\.verify is a git submodule/);
    const r = va(repo, "restore");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\.verify is a git submodule/);
    expect(readdirSync(victim.dir).sort()).toEqual(victim.files);
    expect(readFileSync(join(repo, "src", "a.js"), "utf8")).toBe("module.exports = 1;\n");
  });

  for (const link of ["can-fail.lock", "can-fail.lock/checks"]) {
    it(`refuses ${link} as a link outside git, and reads, writes, and deletes nothing through it`, async () => {
      const victim = victimDir();
      const target = link === "can-fail.lock" ? tempDir("va-victim-lock-") : victim.dir;
      if (link === "can-fail.lock") {
        mkdirSync(join(target, "checks"));
        for (const f of victim.files) writeFileSync(join(target, "checks", f), "{}\n");
        writeFileSync(join(target, "1.json"), "not json\n");
      }
      const repo = archive(link, target);
      const before = readdirSync(target, { recursive: true }).map(String).sort();
      const message = new RegExp(`\\.verify/${link.replace(".", "\\.")} is a symbolic link`);
      await expect(checkCanFail(repo, breakIt)).rejects.toThrow(message);
      await expect(runAndRecord(repo, { command: "true" })).rejects.toThrow(message);
      const r = va(repo, "restore");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(message);
      expect(readdirSync(target, { recursive: true }).map(String).sort()).toEqual(before);
      expect(readdirSync(victim.dir).sort()).toEqual(victim.files);
      expect(readFileSync(join(repo, "src", "a.js"), "utf8")).toBe("module.exports = 1;\n");
    });
  }

  it("leaves a check-run record it did not write in place and names it, instead of deleting it", async () => {
    const repo = makeRepo({ "src/a.js": "module.exports = 1;\n", ".verify/checks.json": CHECKS });
    const record = join(repo, ".verify", "can-fail.lock", "checks", "notes.json");
    mkdirSync(dirname(record), { recursive: true });
    writeFileSync(record, "my notes, not json\n");
    await expect(checkCanFail(repo, breakIt)).rejects.toThrow(/\.verify\/can-fail\.lock\/checks\/notes\.json is not a check-run record va wrote/);
    expect(readFileSync(record, "utf8")).toBe("my notes, not json\n");
    expect(readFileSync(join(repo, "src", "a.js"), "utf8")).toBe("module.exports = 1;\n");
  });

  it("refuses to write backups into a run folder that links outside .verify/runs", async () => {
    const repo = makeRepo({ "src/a.js": "module.exports = 1;\n", ".verify/checks.json": CHECKS }, { git: false });
    const outside = tempDir("va-outside-run-");
    writeFileSync(join(outside, "run.json"), JSON.stringify({ runId: "r1", repo, dir: outside, startedAt: "", dirtyFiles: 0 }));
    mkdirSync(join(outside, "entries"));
    mkdirSync(join(outside, "output"));
    mkdirSync(join(repo, ".verify", "runs"), { recursive: true });
    symlinkSync(outside, join(repo, ".verify", "runs", "r1"));
    writeFileSync(join(repo, ".verify", "runs", "CURRENT"), "r1\n");
    // A run folder that is a link counts as no run (evidence.ts runRefusal), so can-fail starts a real run
    // and keeps its backups and its result there.
    await checkCanFail(repo, breakIt);
    expect(readFileSync(join(repo, ".verify", "runs", "CURRENT"), "utf8").trim()).not.toBe("r1");
    expect(readdirSync(outside).sort()).toEqual(["entries", "output", "run.json"]);
    expect(readFileSync(join(repo, "src", "a.js"), "utf8")).toBe("module.exports = 1;\n");
  });

  it("refuses a lock generation that is a link, and never reads through it", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const outside = join(tempDir("va-outside-"), "1.json");
    writeFileSync(outside, JSON.stringify({ version: 2, id: "x", pid: deadPid(), host: hostname(), startedAt: "", state: "done" }));
    mkdirSync(join(repo, ".verify", "can-fail.lock"), { recursive: true });
    symlinkSync(outside, join(repo, ".verify", "can-fail.lock", "1.json"));
    const r = va(repo, "restore");
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/\.verify\/can-fail\.lock\/1\.json is a symbolic link/);
    expect(existsSync(outside)).toBe(true);
  });
});
