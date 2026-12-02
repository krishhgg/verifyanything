// A can-fail lock is local state va writes. A cloned repo can carry one (git add -f gets past
// .verify/.gitignore), and one that names paths outside the repo would make va restore, or the recovery
// at the start of can-fail, write or delete files anywhere. va must never act on such a lock.
import { afterAll, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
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
  const snapshots = [{ path: `../${victim.split("/").at(-1)}`, existed: true, sha256: sha(PAYLOAD), backup: join(repo, "payload.txt"), brokenExists: false }];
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
