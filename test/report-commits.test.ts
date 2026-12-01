// A run can span commits: an agent records evidence, commits a fix, and runs the checks again. The
// report header names the commit the run started on, so it must also say which results came from
// another commit, or a reviewer reads them as evidence for the wrong code.
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, readEntries, recordArtifact, recordNote } from "../src/core/evidence.js";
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
  it("names the results recorded on a commit other than the one the run started on", async () => {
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

    const md = buildReport(repo).markdown;
    expect(header(md)).toEqual([
      `Commit \`${start.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      `Recorded on another commit: \`unit\` and After the fix on \`${fix.slice(0, 10)}\`.`,
    ]);
  });

  it("groups results by commit, lists at most four per commit, and leaves out a check rerun on the start commit", async () => {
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

  it("keeps the header to one line when every result is from the start commit", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
  });
});
