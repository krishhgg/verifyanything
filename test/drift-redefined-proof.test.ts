// The fail-first proof in checks.json named no command, expect, or reproduces. When a hand edit, a PR, or a
// clean merge swapped a check's command and left failFirst alone, `va drift --strict` passed, `va checks`
// said "seen failing", and verification_drift said failFirst "seen", for a check that can never fail. A proof
// belongs only to the check it ran as, by the rule the report uses (freshness.ts).
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { allCurrent, loadRegistry, saveRegistry, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with a check that is proven, committed, and synced, so drift --strict passes. */
function proven(): string {
  const repo = makeRepo({ "src/a.txt": "good\n" });
  expect(va(repo, "checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--", "grep", "-q", "good", "src/a.txt").code).toBe(0);
  expect(va(repo, "can-fail", "--check", "unit", "--edit", "src/a.txt", "--find", "good", "--replace", "bad").code).toBe(0);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "check");
  expect(va(repo, "checks", "sync", "unit").code).toBe(0);
  git(repo, "commit", "-q", "-a", "-m", "sync");
  expect(va(repo, "drift", "--strict").code).toBe(0);
  return repo;
}

/** Edits the check in checks.json by hand and commits it, as a PR or a merge would. */
function edit(repo: string, change: (check: Record<string, unknown>) => void): void {
  const file = join(repo, ".verify", "checks.json");
  const reg = JSON.parse(readFileSync(file, "utf8")) as { checks: Record<string, unknown>[] };
  change(reg.checks[0]!);
  writeFileSync(file, `${JSON.stringify(reg, null, 2)}\n`);
  git(repo, "commit", "-q", "-a", "-m", "edit the check");
}

describe("a proof after checks.json changes the check by hand", () => {
  it("does not count for a new command", () => {
    const repo = proven();
    edit(repo, (c) => (c.command = "true"));
    const d = verificationDrift(repo);
    expect(d.checks[0]!.failFirst).toBe("redefined");
    expect(allCurrent(d)).toBe(false);
    const strict = va(repo, "drift", "--strict");
    expect(strict.code).toBe(1);
    expect(strict.out).toMatch(/proof is for another command, expect, or reproduces/);
    const list = va(repo, "checks");
    expect(list.out).not.toMatch(/seen failing, in sync/);
    expect(list.out).toMatch(/proof is for another command, expect, or reproduces/);
  });

  it("does not count for a new reproduces", () => {
    const repo = proven();
    edit(repo, (c) => (c.reproduces = "issue 7"));
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("redefined");
    expect(va(repo, "drift", "--strict").code).toBe(1);
  });

  it("does not count for a new expect the proof did not match", () => {
    const repo = proven();
    edit(repo, (c) => (c.expect = "AssertionError"));
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("redefined");
    expect(va(repo, "drift", "--strict").code).toBe(1);
  });

  it("still counts when only the description changes", () => {
    const repo = proven();
    edit(repo, (c) => (c.description = "greps for good"));
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("seen");
    expect(va(repo, "drift", "--strict").code).toBe(0);
  });

  it("names the command, reproduces, and expect it ran with", () => {
    const repo = proven();
    const proof = loadRegistry(repo).checks[0]!.failFirst!;
    expect(proof.command).toBe("grep -q good src/a.txt");
    expect(proof.reproduces).toBeUndefined();
  });

  // A proof from a va that did not record its command cannot be judged by it. It counts as before, so a
  // repo's proofs do not all turn stale on upgrade. Proving the check again ties the proof to its command.
  it("from a va that did not record the command, still counts", () => {
    const repo = proven();
    const reg = loadRegistry(repo);
    delete reg.checks[0]!.failFirst!.command;
    saveRegistry(repo, reg);
    git(repo, "commit", "-q", "--allow-empty", "-a", "-m", "old proof");
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("seen");
  });
});
