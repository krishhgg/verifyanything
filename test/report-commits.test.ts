// A run can span commits: an agent records evidence, commits a fix, and runs the checks again. The
// report header names the commit checked out when the report is written, so it must also say which
// results came from another commit, or a reviewer reads them as evidence for the wrong code.
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { addEntry, currentRun, readEntries, recordArtifact, recordNote, startRun, type CanFailEntry } from "../src/core/evidence.js";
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
    // The fix it passed on is gone, so the pass says nothing about the code checked out now.
    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${head.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      "Uncommitted files changed after these ran: `unit`. Rerun them on this code.",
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


// A command runs for a while, and HEAD or the files can change under it: another agent commits, or the
// person stashes their edits. A result is evidence for the code its command started on, so it is filed
// under that code, never under whatever is checked out when the command ends.
describe("the code a result is filed under", () => {
  const grepGood = "grep -q good state.txt";

  it("is the commit the command started on, when HEAD moves while it runs", async () => {
    const repo = makeRepo({ "state.txt": "good\n", ".gitignore": ".verify/\n" });
    const start = git(repo, "rev-parse", "HEAD");
    const run = currentRun(repo);
    // The command passes on the start commit, then commits a change that breaks it before it exits.
    const command = `${grepGood} && echo bad > state.txt && git -c user.name=t -c user.email=t@t commit -qam B`;
    const entry = await runAndRecord(repo, { command, name: "unit" });
    const moved = git(repo, "rev-parse", "HEAD");
    expect(moved).not.toBe(start);
    expect(entry).toMatchObject({ head: start });
    expect(entry).not.toHaveProperty("dirty");
    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${moved.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      `Recorded on another commit: \`unit\` on \`${start.slice(0, 10)}\`.`,
    ]);
  });

  it("keeps the uncommitted changes the command started on, when they are discarded while it runs", async () => {
    const repo = makeRepo({ "state.txt": "bad\n", ".gitignore": ".verify/\n" });
    const head = git(repo, "rev-parse", "HEAD");
    const run = currentRun(repo);
    writeFiles(repo, { "state.txt": "good\n" }); // an uncommitted fix
    const entry = await runAndRecord(repo, { command: `${grepGood} && git checkout -q -- state.txt`, name: "unit" });
    expect(entry).toMatchObject({ head, dirty: 1 });
    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${head.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`,
      "Uncommitted files changed after these ran: `unit`. Rerun them on this code.",
    ]);
  });
});

// The header vouches for one commit. The table must show the result recorded on that commit, not a
// newer one from another commit that hides a failure here.
describe("the result the table shows for a check", () => {
  it("is the latest one recorded on the reported code, even when a later run was on another commit", async () => {
    const repo = makeRepo({ "state.txt": "good\n", ".gitignore": ".verify/\n" });
    writeFiles(repo, { "state.txt": "bad\n" });
    git(repo, "commit", "-q", "-am", "the PR");
    const pr = git(repo, "rev-parse", "HEAD");
    const command = "grep -q good state.txt";
    expect((await runAndRecord(repo, { command, name: "unit" })).result.passed).toBe(false);
    git(repo, "checkout", "-q", "HEAD~1");
    expect((await runAndRecord(repo, { command, name: "unit" })).result.passed).toBe(true);
    git(repo, "checkout", "-q", "main");

    const md = buildReport(repo).markdown;
    expect(header(md)).toHaveLength(1);
    expect(header(md)[0]).toContain(`Commit \`${pr.slice(0, 10)}\``);
    expect(md).toContain("| unit: `grep -q good state.txt` | **FAIL** (exit 1) |");
    expect(md).not.toContain("| pass");
  });
});

// Results recorded on a clean tree, or on other uncommitted edits, are not evidence for the uncommitted
// code checked out now. The header must say so, so the agent knows to rerun them.
describe("results recorded before the uncommitted files changed", () => {
  const check = "node -e 0";

  it("are named when the tree was clean then and is not now", async () => {
    const repo = makeRepo({ "value.txt": "good\n", ".gitignore": ".verify/\n" });
    const head = git(repo, "rev-parse", "HEAD");
    const run = currentRun(repo);
    await runAndRecord(repo, { command: check, name: "c" });
    writeFiles(repo, { "value.txt": "bad\n" });
    expect(header(buildReport(repo).markdown)).toEqual([
      `Commit \`${head.slice(0, 10)}\` on \`main\`, 1 uncommitted file. Run \`${run.runId}\`.`,
      "Uncommitted files changed after these ran: `c`. Rerun them on this code.",
    ]);
  });

  it("are named when the uncommitted edits changed again after the run", async () => {
    const repo = makeRepo({ "value.txt": "good\n", ".gitignore": ".verify/\n" });
    writeFiles(repo, { "value.txt": "edit one\n" });
    await runAndRecord(repo, { command: check, name: "c" });
    writeFiles(repo, { "value.txt": "edit two\n" });
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `c`. Rerun them on this code.");
  });

  it("are not named once rerun on the uncommitted code checked out now", async () => {
    const repo = makeRepo({ "value.txt": "good\n", ".gitignore": ".verify/\n" });
    await runAndRecord(repo, { command: check, name: "c" });
    writeFiles(repo, { "value.txt": "edit\n" });
    await runAndRecord(repo, { command: check, name: "c" });
    expect(header(buildReport(repo).markdown).slice(1)).toEqual(["Recorded with uncommitted changes on top of this commit: `c`."]);
  });
});

// Closing a run writes the report the PR gets. Asking for that run's report later, or publishing it,
// must name the same code, not the commit the run started on, where nothing may have run.
describe("a closed run's report", () => {
  it("names the code its close-time report named", async () => {
    const repo = makeRepo({ "app.txt": "v1\n", ".gitignore": ".verify/\n" });
    const run = startRun(repo);
    writeFiles(repo, { "app.txt": "v2\n" });
    git(repo, "commit", "-q", "-am", "B: the change");
    const b = git(repo, "rev-parse", "HEAD");
    await runAndRecord(repo, { command: "grep -q v2 app.txt", name: "unit" });

    const atClose = buildReport(repo, { close: true }).markdown;
    expect(header(atClose)).toEqual([`Commit \`${b.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`]);
    expect(buildReport(repo, { runId: run.runId }).markdown).toBe(atClose);
  });

  it("names the code checked out when va new-run closed it", async () => {
    const repo = makeRepo({ "app.txt": "v1\n", ".gitignore": ".verify/\n" });
    const run = startRun(repo);
    git(repo, "commit", "-q", "--allow-empty", "-m", "B");
    const b = git(repo, "rev-parse", "HEAD");
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    startRun(repo);
    git(repo, "commit", "-q", "--allow-empty", "-m", "C");
    expect(header(buildReport(repo, { runId: run.runId }).markdown)).toEqual([`Commit \`${b.slice(0, 10)}\` on \`main\`. Run \`${run.runId}\`.`]);
  });
});

describe("repeat runs", () => {
  it("are filed under the commit the first run started on", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const start = git(repo, "rev-parse", "HEAD");
    const { checkDeterminism } = await import("../src/core/determinism.js");
    const entry = await checkDeterminism(repo, { commands: ["git -c user.name=t -c user.email=t@t commit -q --allow-empty -m again && echo same"], times: 2 });
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(start);
    expect(entry.head).toBe(start);
  });
});

// The fail-first section is evidence like the table: one line per check and break, the latest on this
// code. An attempt that a later one replaced stays out of the PR body.
describe("fail-first lines", () => {
  const proof = (over: Partial<CanFailEntry>): CanFailEntry => ({
    type: "can-fail",
    id: Math.random().toString(36).slice(2),
    at: new Date().toISOString(),
    name: "c",
    checkId: "c",
    command: "sh check.sh",
    verdict: "can-fail",
    breakDescription: "value set to bad",
    brokenFiles: ["value"],
    clean: { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "", stderr: "", tail: "" },
    restored: true,
    ...over,
  });

  it("list only the latest attempt at the same break, and the header names the check once", () => {
    const repo = makeRepo({ "value": "good\n", ".gitignore": ".verify/\n" });
    const run = currentRun(repo);
    addEntry(run, proof({ verdict: "wrong-reason", expect: "value is not good" }));
    addEntry(run, proof({}));
    addEntry(run, proof({ breakDescription: "value removed" }));
    writeFiles(repo, { "value": "edited\n" });
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("failed for another reason");
    expect(md.match(/^- `c` /gm)).toHaveLength(2);
    expect(header(md)[1]).toBe("Uncommitted files changed after these ran: `c` fail-first and `c` fail-first. Rerun them on this code.");
  });

  it("say a proof from other code is not about this code", () => {
    const repo = makeRepo({ "value": "good\n", ".gitignore": ".verify/\n" });
    addEntry(currentRun(repo), proof({}));
    writeFiles(repo, { "later.txt": "later\n" });
    git(repo, "add", "later.txt");
    git(repo, "commit", "-q", "-m", "later");
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `c` fails when value set to bad (`value`), but that proof ran on other code. Prove it again on this code.");
    expect(md).not.toContain("passes on this code");
  });

  it("read as one sentence when the break and the finding are written as sentences", () => {
    const repo = makeRepo({ "value": "bad\n", ".gitignore": ".verify/\n" });
    const run = currentRun(repo);
    addEntry(run, proof({ breakDescription: "The value is set to bad." }));
    addEntry(run, proof({ checkId: "r", name: "r", verdict: "reproduces", reproduces: "The value is bad.", breakDescription: "The value is set to good." }));
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `c` passes on this code and fails when the value is set to bad (`value`).");
    expect(md).toContain("- `r`: The value is bad. Fails on this code and passes when the value is set to good.");
    expect(md).not.toContain("..");
  });
});

describe("uncommitted changes inside a submodule", () => {
  it("count as changed code when the submodule's files change after a run", async () => {
    const lib = makeRepo({ "value": "good\n" });
    const repo = makeRepo({ ".gitignore": ".verify/\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "sub");
    git(repo, "commit", "-q", "-m", "add sub");
    writeFiles(repo, { "sub/value": "edited\n" });
    await runAndRecord(repo, { command: "grep -q edited sub/value", name: "c" });
    writeFiles(repo, { "sub/value": "bad\n" });
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `c`. Rerun them on this code.");
  });
});

// A repro check is registered with reproduces while its bug stands. Once the bug is fixed and reproduces
// is cleared, the check is an ordinary check: the report must not keep telling the reviewer to clear it.
describe("a repro check whose bug was fixed and cleared", () => {
  it("shows its latest result as an ordinary pass once the registration no longer reproduces", async () => {
    const repo = makeRepo({ "value": "good\n", "check.sh": 'test "$(cat value)" = good || { echo "value is not good"; exit 1; }\n', ".gitignore": ".verify/runs/\n" });
    const { upsertCheck } = await import("../src/core/checks.js");
    upsertCheck(repo, { id: "r", lane: "unit", command: "sh check.sh", reproduces: "value is bad" });
    await runAndRecord(repo, { checkId: "r" });
    expect(buildReport(repo).markdown).toContain("| r: `sh check.sh` | pass, **the bug looks fixed**");
    upsertCheck(repo, { id: "r", lane: "unit", command: "sh check.sh", reproduces: "" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("| r: `sh check.sh` | pass |");
    expect(md).not.toContain("the bug looks fixed");
  });
});
