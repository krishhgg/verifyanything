// A check that writes its own report under its covers, as pytest --junitxml does, changes that file on
// every run, so can-fail never records a proof for it. can-fail said another process had edited the file
// and told the person to rerun, which never helps. It now says the check most likely writes the file and
// what to do about it.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

const proofs = (repo: string) => (readFileSync(join(repo, ".verify", "checks.json"), "utf8").match(/"failFirst"/g) ?? []).length;

describe("can-fail on a check that writes an untracked file under its covers", () => {
  it("names the file as the check's own output and says how to get a proof, then records one once it is ignored", () => {
    const repo = makeRepo({
      "src/a.txt": "good\n",
      "check.sh": 'grep -q good src/a.txt; s=$?\necho "<testsuite time=\\"$(date +%s%N)\\" failures=\\"$s\\"/>" > report.xml\nexit $s\n',
    });
    expect(va(repo, "checks", "add", "gate", "--lane", "unit", "--covers", "**", "--sync", "--", "sh", "check.sh").code).toBe(0);

    const first = va(repo, "can-fail", "--check", "gate", "--edit", "src/a.txt", "--find", "good", "--replace", "bad");
    expect(proofs(repo)).toBe(0);
    expect(first.out).toMatch(/report\.xml changed while the unbroken run ran, and git does not track it, so the check most likely writes it itself/);
    expect(first.out).toMatch(/add it to \.gitignore, or narrow the covers to leave it out/);
    expect(first.out).not.toMatch(/once nothing else is editing/);

    writeFileSync(join(repo, ".gitignore"), "report.xml\n");
    git(repo, "add", ".gitignore");
    git(repo, "commit", "-q", "-m", "ignore the report");
    const second = va(repo, "can-fail", "--check", "gate", "--edit", "src/a.txt", "--find", "good", "--replace", "bad");
    expect(second.code).toBe(0);
    expect(second.out).not.toMatch(/no proof is recorded/);
    expect(proofs(repo)).toBe(1);
  });

  it("still blames another process for a tracked covered file that changed", () => {
    const repo = makeRepo({
      "src/a.txt": "good\n",
      "src/b.txt": "one\n",
      "check.sh": "grep -q good src/a.txt; s=$?\ndate +%s%N > src/b.txt\nexit $s\n",
    });
    va(repo, "checks", "add", "gate", "--lane", "unit", "--covers", "src/**", "--sync", "--", "sh", "check.sh");
    const r = va(repo, "can-fail", "--check", "gate", "--edit", "src/a.txt", "--find", "good", "--replace", "bad");
    expect(r.out).toMatch(/src\/b\.txt changed while the unbroken run ran, so no proof is recorded\. Rerun can-fail once nothing else is editing the covered files/);
    expect(proofs(repo)).toBe(0);
  });
});
