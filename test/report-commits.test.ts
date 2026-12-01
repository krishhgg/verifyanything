// A run can span commits: an agent records evidence, commits a fix, and runs the checks again. The
// report header names the commit checked out when the report is written, so it must also say which
// results came from another commit, or a reviewer reads them as evidence for the wrong code.
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, readEntries, recordArtifact, recordNote, startRun } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

/** The paragraph under "## Verification", line by line. */
const header = (md: string): string[] => md.split("\n\n")[1]!.split("\n");

function commit(repo: string, file: string): string {
  writeFiles(repo, { [file]: `${file}\n` });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", file);
  return git(repo, "rev-parse", "HEAD");
}

describe("report header across commits", () => {
  it("names the results recorded on a commit other than the one checked out", async () => {
    const repo = makeRepo({ "a.txt": "a\n", "shot.png": "png" });
    const start = git(repo, "rev-parse", "HEAD");
    const run = currentRun(repo);
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    await runAndRecord(repo, { command: "node -e 0", name: "lint" });

    const fix = commit(repo, "fix.txt");
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    recordArtifact(repo, { path: "shot.png", label: "After the fix" });
    recordNote(repo, "note", "notes carry no commit");

    // Each saved result names the commit it was recorded on.
    expect(readEntries(run).filter((e) => e.type !== "note").map((e) => e.head)).toEqual([start, start, fix, fix]);

    // The header names the commit checked out now, and the results recorded before it.
    const md = buildReport(repo).markdown;
    expect(header(md)).toEqual([
      `Commit \`${fix.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      `Recorded on another commit: \`lint\` on \`${start.slice(0, 10)}\`.`,
    ]);
  });

  it("groups results by commit, lists at most four per commit, and leaves out a check rerun on the commit checked out", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const start = git(repo, "rev-parse", "HEAD");
    currentRun(repo);
    const second = commit(repo, "b.txt");
    for (const name of ["unit", "e2e", "lint", "types", "perf", "docs"]) await runAndRecord(repo, { command: "node -e 0", name });
    const third = commit(repo, "c.txt");
    await runAndRecord(repo, { command: "node -e 0", name: "smoke" });
    git(repo, "checkout", "-q", start);
    // Rerun on the start commit: its latest result is from there, so it is not listed.
    await runAndRecord(repo, { command: "node -e 0", name: "docs" });

    expect(header(buildReport(repo).markdown)[1]).toBe(
      `Recorded on other commits: \`unit\`, \`e2e\`, \`lint\`, \`types\`, and 1 more on \`${second.slice(0, 10)}\`; \`smoke\` on \`${third.slice(0, 10)}\`.`,
    );
  });

  it("keeps the header to one line when every result is from the commit checked out", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
  });
});

// A result recorded on uncommitted edits is not evidence for the commit: the same check can fail on the
// commit alone. Each result records whether the tree had uncommitted changes, and the header says so.
describe("report header and uncommitted changes", () => {
  it("names results that ran with uncommitted changes, even when the run started on a clean tree", async () => {
    const repo = makeRepo({ "value.txt": "bad\n", ".gitignore": ".verify/\n" });
    const head = git(repo, "rev-parse", "HEAD");
    const run = startRun(repo);
    writeFiles(repo, { "value.txt": "good\n" }); // an uncommitted fix
    await runAndRecord(repo, { command: "node -e \"process.exit(require('fs').readFileSync('value.txt', 'utf8') === 'good\\n' ? 0 : 1)\"", name: "unit" });
    git(repo, "checkout", "-q", "value.txt"); // the fix is discarded; HEAD still has the bug

    const [entry] = readEntries(run);
    expect(entry).toMatchObject({ type: "check", head, dirty: 1 });
    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${head.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      "Recorded with uncommitted changes on top of this commit: `unit`.",
    ]);
  });

  it("records no uncommitted changes for a clean tree, and ignores .verify/", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const run = currentRun(repo);
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    expect(readEntries(run)[0]).not.toHaveProperty("dirty");
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
  });

  it("names the commit and branch checked out now, and flags a pass from another commit with uncommitted changes", async () => {
    // The README flow: verify an uncommitted change, commit it, then commit more without rerunning.
    const repo = makeRepo({ "src/add.js": "module.exports = (a, b) => a + b;\n", ".gitignore": ".verify/\n" });
    const run = currentRun(repo);
    const base = git(repo, "rev-parse", "HEAD");
    git(repo, "checkout", "-q", "-b", "feature");
    writeFiles(repo, { "src/add.js": "module.exports = (a, b) => b + a;\n" });
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    git(repo, "commit", "-q", "-am", "Swap operands");
    writeFiles(repo, { "src/add.js": "module.exports = (a, b) => b + a + 1;\n" });
    git(repo, "commit", "-q", "-am", "Off by one");
    const tip = git(repo, "rev-parse", "HEAD");

    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${tip.slice(0, 10)}\` on \`feature\`. Run \`${run.runId}\`.`,
      `Recorded on another commit: \`unit\` on \`${base.slice(0, 10)}\` with uncommitted changes.`,
    ]);
  });
});

