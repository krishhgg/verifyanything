// .verify/.gitignore keeps runs out of git, but a repo can commit them anyway. A clone would then add its
// results to the committed run, and the report would show passes no one ran on this machine. va refuses
// a run folder or CURRENT that git tracks, and says how to take them out of git.
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, loadRun, recordNote } from "../src/core/evidence.js";
import { planPublish } from "../src/core/publish.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

describe("evidence committed to the repo", () => {
  it("is refused by every call that would use it, until it is taken out of git", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    fakeGitHub(repo);
    const run = currentRun(repo);
    await runAndRecord(repo, { command: "node -e 0", name: "security-audit" });
    git(repo, "add", "-f", ".verify");
    git(repo, "commit", "-q", "-m", "evidence");

    const refused = /\.verify\/runs\/\S+ is committed to git\. .*git rm -r \.verify\/runs/;
    await expect(runAndRecord(repo, { command: "node -e 0", name: "lint" })).rejects.toThrow(refused);
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
    expect(() => buildReport(repo)).toThrow(refused);
    expect(() => buildReport(repo, { runId: run.runId })).toThrow(refused);
    expect(() => planPublish(repo, { runId: run.runId })).toThrow(refused);

    git(repo, "rm", "-r", "-q", "--cached", ".verify/runs");
    git(repo, "commit", "-q", "-m", "take evidence out of git");
    await runAndRecord(repo, { command: "node -e 0", name: "lint" });
    expect(buildReport(repo).markdown).toContain("lint");
  });

  it("names a run only by a folder name, so a run id cannot reach outside .verify/runs", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    currentRun(repo);
    // A run.json outside .verify/runs, which a run id with .. would reach.
    writeFiles(repo, { ".verify/elsewhere/run.json": JSON.stringify({ runId: "elsewhere", startedAt: "", dirtyFiles: 0 }), ".verify/runs/a/b/run.json": "{}" });
    for (const id of ["..", ".", "../elsewhere", "a/b", "/tmp"]) expect(loadRun(repo, id), id).toBeUndefined();
  });
});
