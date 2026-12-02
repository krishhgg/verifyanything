// Command logs and entries keep full output, which can hold secrets, so va writes evidence only where git
// ignores it. A repo can ship a .verify/.gitignore without runs/, or a rule that un-ignores it; then a
// common `git add -A && git commit` would commit the logs.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRunId, loadRun, recordNote, startRun } from "../src/core/evidence.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const refused = /\.verify\/runs\/ is not ignored by git, so the command logs va keeps there, which can hold secrets, could be committed\. Add the line runs\/ to \.verify\/\.gitignore/;

describe("evidence outside git", () => {
  it("is refused before any command runs when the repo's own .verify/.gitignore does not ignore runs/, and works once it does", async () => {
    const repo = makeRepo({ ".verify/.gitignore": "# checks and plans are committed\n", "a.txt": "x\n" });
    const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await expect(runAndRecord(repo, { command: `echo using token ${token} > ran.txt`, name: "deploy-smoke" })).rejects.toThrow(refused);
    expect(existsSync(join(repo, "ran.txt"))).toBe(false);
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
    expect(() => startRun(repo)).toThrow(refused);
    git(repo, "add", "-A");
    expect(git(repo, "status", "--porcelain")).not.toContain(".verify/runs");

    writeFileSync(join(repo, ".verify/.gitignore"), "# checks and plans are committed\nruns/\n");
    await runAndRecord(repo, { command: `echo using token ${token}`, name: "deploy-smoke" });
    git(repo, "add", "-A");
    expect(git(repo, "diff", "--cached", "--name-only")).not.toContain(".verify/runs");
  });

  it("is refused when a rule brings runs/ back into git", () => {
    const repo = makeRepo({ ".verify/.gitignore": "runs/\n!runs/\n", "a.txt": "x\n" });
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
  });

  it("is allowed when another ignore file keeps runs out, and outside git", () => {
    const repo = makeRepo({ ".gitignore": ".verify/\n", ".verify/.gitignore": "# kept\n", "a.txt": "x\n" });
    expect(recordNote(repo, "note", "x").text).toBe("x");
    const plain = makeRepo({ ".verify/.gitignore": "# kept\n" }, { git: false });
    expect(recordNote(plain, "note", "x").text).toBe("x");
  });

  it("is refused when only some paths under runs/ are ignored", () => {
    const repo = makeRepo({ ".verify/.gitignore": "runs/CURRENT\n", "a.txt": "x\n" });
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
  });

  it("asks git again each time, so a rule removed from core.excludesFile is seen in the same process", () => {
    const repo = makeRepo({ ".verify/.gitignore": "# kept\n", "a.txt": "x\n" });
    const excludes = join(tempDir("va-excl-"), "ignore");
    writeFileSync(excludes, ".verify/runs/\n");
    git(repo, "config", "core.excludesFile", excludes);
    expect(recordNote(repo, "note", "x").text).toBe("x");
    writeFileSync(excludes, "\n");
    expect(() => recordNote(repo, "note", "y")).toThrow(refused);
  });

  it("leaves the open run open when it refuses to start a new one", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    const open = startRun(repo);
    writeFileSync(join(repo, ".verify/.gitignore"), "# kept\n");
    expect(() => startRun(repo)).toThrow(refused);
    expect(currentRunId(repo)).toBe(open.runId);
    expect(loadRun(repo, open.runId)!.closed).toBeUndefined();
  });

  it("is refused when a rule too long to print matches only one of the paths va writes", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    mkdirSync(join(repo, ".verify"));
    writeFileSync(join(repo, ".verify/.gitignore"), `runs/CURRENT${"*".repeat(1_100_000)}\n`);
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
  });
});
