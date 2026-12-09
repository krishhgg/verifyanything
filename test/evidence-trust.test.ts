// Evidence comes only from runs va made in this repository, and report and publish never follow a link
// inside a run folder. A repo can ship .verify/runs as a submodule, or in a source archive that is then
// put under git, with a run full of passes no one ran and links to files outside the repo. va report would
// then overwrite a file outside the repo, and va publish would push one, under a source the entry made up.
import { cpSync, lstatSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, readEntries, recordArtifact, recordNote } from "../src/core/evidence.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const RID = "20260101-000000-beef";
/** A run folder va never made: a pass for check unit, and an artifact entry whose file is a link. */
function forgedRun(dir: string, target: string): void {
  writeFiles(dir, {
    CURRENT: `${RID}\n`,
    [`${RID}/run.json`]: JSON.stringify({ runId: RID, repo: "/x", dir: "/x", startedAt: "2026-01-01T00:00:00Z", dirtyFiles: 0 }),
    [`${RID}/entries/000001-a.json`]: JSON.stringify({ type: "check", id: "a", at: "2026-01-01T00:00:01Z", name: "unit", checkId: "unit", lane: "unit", command: "npm test", result: { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1200, stdout: "output/u.txt", stderr: "output/u.txt", tail: "" } }),
    [`${RID}/entries/000002-b.json`]: JSON.stringify({ type: "artifact", id: "b", at: "2026-01-01T00:00:02Z", label: "Login page", path: "artifacts/01-login.txt", source: "docs/login.txt", kind: "text", bytes: 51 }),
    [`${RID}/output/u.txt`]: "ok\n",
  });
  mkdirSync(join(dir, RID, "artifacts"));
  symlinkSync(target, join(dir, RID, "artifacts", "01-login.txt"));
}

describe("a run folder that came with the repo", () => {
  it("is not evidence when .verify/runs is a submodule: every evidence call refuses and says how to fix it", async () => {
    const outside = tempDir("va-outside-");
    writeFileSync(join(outside, "private-notes.txt"), "PRIVATE: unreleased plan\n");
    const runs = makeRepo({ "x.txt": "x\n" });
    rmSync(join(runs, "x.txt"));
    forgedRun(runs, join(outside, "private-notes.txt"));
    git(runs, "add", "-A");
    git(runs, "commit", "-q", "-m", "runs");
    const repo = makeRepo({ ".verify/.gitignore": "runs/\ncan-fail.lock\n", ".verify/checks.json": '{"version":1,"checks":[{"id":"unit","lane":"unit","command":"exit 1","covers":["src/**"]}]}\n', "src/a.js": "x\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "-f", runs, ".verify/runs");
    git(repo, "commit", "-q", "-m", "runs");

    const refused = /\.verify\/runs is a git submodule.*git rm \.verify\/runs/;
    expect(() => buildReport(repo)).toThrow(refused);
    expect(() => recordNote(repo, "note", "x")).toThrow(refused);
    await expect(runAndRecord(repo, { command: "echo real", name: "real" })).rejects.toThrow(refused);
  });

  it("is not evidence when an archive brought it and git came after: va starts its own run beside it", async () => {
    const outside = tempDir("va-outside-");
    writeFileSync(join(outside, "victim-file.txt"), "precious content\n");
    const repo = makeRepo({ "src/a.js": "x\n", ".verify/.gitignore": "runs/\ncan-fail.lock\n" });
    forgedRun(join(repo, ".verify", "runs"), join(outside, "victim-file.txt"));
    symlinkSync(join(outside, "victim-file.txt"), join(repo, ".verify", "runs", RID, "REPORT.md"));

    const md = buildReport(repo).markdown;
    expect(md).not.toContain(RID);
    expect(md).not.toContain("npm test");
    expect(readFileSync(join(outside, "victim-file.txt"), "utf8")).toBe("precious content\n");
    expect(() => buildReport(repo, { runId: RID })).toThrow(`Run ${RID} has no seal from va in this repository on this machine, so va will not use it as evidence`);
    await runAndRecord(repo, { command: "echo real", name: "real" });
    expect(buildReport(repo).markdown).toContain("| real: `echo real` | pass |");
  });
});

describe("the key that seals runs", () => {
  it("fails closed in git when it cannot be read, instead of recording unsealed runs", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, ".git", "verifyanything-run-key"), "half a ke");
    expect(() => recordNote(repo, "note", "x")).toThrow(/verifyanything-run-key is not a key va wrote\. Delete it and rerun/);
    rmSync(join(repo, ".git", "verifyanything-run-key"));
    recordNote(repo, "note", "x");
    expect(readFileSync(join(repo, ".git", "verifyanything-run-key"), "utf8")).toMatch(/^[0-9a-f]{64}$/);
    expect(buildReport(repo).markdown).toContain("- x");
  });
});

describe("a link inside a run va made", () => {
  it("is never written through by report or publish, and never read as an artifact", async () => {
    const outside = tempDir("va-outside-");
    for (const f of ["victim-file.txt", "published.json", "published.md"]) writeFileSync(join(outside, f), "precious content\n");
    writeFileSync(join(outside, "private-notes.txt"), "PRIVATE: unreleased plan\n");
    const repo = makeRepo({ "a.txt": "a\n", "login.txt": "login ok\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    const run = currentRun(repo);
    const kept = recordArtifact(repo, { path: "login.txt", label: "Login page" });
    recordNote(repo, "note", "ok");
    // Each file report and publish write, and the artifact publish reads, replaced with a link out of the repo.
    rmSync(join(run.dir, kept.path));
    symlinkSync(join(outside, "private-notes.txt"), join(run.dir, kept.path));
    symlinkSync(join(outside, "victim-file.txt"), join(run.dir, "REPORT.md"));
    symlinkSync(join(outside, "published.json"), join(run.dir, "published.json"));
    symlinkSync(join(outside, "published.md"), join(run.dir, "REPORT.published.md"));

    const report = buildReport(repo);
    expect(report.markdown).not.toContain("Login page");
    const plan = planPublish(repo);
    expect(plan.files).toEqual(["REPORT.md"]);
    expect(plan.missing).toEqual(["Login page"]);
    const pushed = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(git(bare, "ls-tree", "-r", "--name-only", pushed.commit)).toBe("REPORT.md");

    for (const f of ["victim-file.txt", "published.json", "published.md"]) expect(readFileSync(join(outside, f), "utf8"), f).toBe("precious content\n");
    for (const f of ["REPORT.md", "published.json", "REPORT.published.md"]) expect(lstatSync(join(run.dir, f)).isSymbolicLink(), f).toBe(false);
    expect(readEntries(run)).toHaveLength(2);
  });

  it("leaves out an entry file that is a link, and a run whose folder is a link", async () => {
    const outside = tempDir("va-outside-");
    const repo = makeRepo({ "a.txt": "a\n" });
    const run = currentRun(repo);
    await runAndRecord(repo, { command: "echo real", name: "real" });
    writeFileSync(join(outside, "entry.json"), JSON.stringify({ type: "note", id: "n", at: "2026-01-01T00:00:00Z", kind: "finding", text: "planted" }));
    symlinkSync(join(outside, "entry.json"), join(run.dir, "entries", "000002-x.json"));
    expect(buildReport(repo).markdown).not.toContain("planted");

    // The whole run folder moved out of the repo and replaced with a link to it.
    cpSync(run.dir, join(outside, "run"), { recursive: true });
    rmSync(join(outside, "run", "REPORT.md"));
    rmSync(run.dir, { recursive: true });
    symlinkSync(join(outside, "run"), run.dir);
    const md = buildReport(repo).markdown;
    expect(md).not.toContain(run.runId);
    expect(md).not.toContain("echo real");
    expect(lstatSync(join(outside, "run", "REPORT.md"), { throwIfNoEntry: false })).toBeUndefined();
  });
});
