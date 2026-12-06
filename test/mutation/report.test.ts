// Rules from src/core/report.ts that no test held until a mutation run planted breaks in them.
// docs/mutation.md lists the mutants each test kills and how to rerun the run.
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { upsertCheck } from "../../src/core/checks.js";
import {
  currentRun,
  readEntries,
  type ArtifactEntry,
  type CanFailEntry,
  type CheckEntry,
  type DeterminismEntry,
  type Entry,
  type OutputSummary,
  type RunInfo,
} from "../../src/core/evidence.js";
import { buildReport, closeLine, presentEntries, renderReport, reportSubject, type BuiltReport, type ReportSubject } from "../../src/core/report.js";
import { cleanupTemp, makeRepo, writeFiles } from "../helpers.js";

afterAll(cleanupTemp);

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const ok: OutputSummary = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "", stderr: "", tail: "" };
const failed: OutputSummary = { ...ok, passed: false, exitCode: 1 };
const run: RunInfo = { runId: "r1", repo: "/repo", dir: "/repo/.verify/runs/r1", startedAt: "2026-01-01T00:00:00.000Z", head: HEAD, branch: "main", dirtyFiles: 0 };
const at = "2026-01-01T00:00:01.000Z";

const check = (over: Partial<CheckEntry>): CheckEntry => ({ type: "check", id: Math.random().toString(36).slice(2), at, name: "unit", checkId: "unit", command: "npm test", result: ok, head: HEAD, ...over });
const proof = (over: Partial<CanFailEntry>): CanFailEntry => ({
  type: "can-fail",
  id: Math.random().toString(36).slice(2),
  at,
  name: "unit",
  checkId: "unit",
  command: "npm test",
  verdict: "can-fail",
  breakDescription: "the total is off by one",
  brokenFiles: ["src/cart.ts"],
  clean: ok,
  restored: true,
  head: HEAD,
  ...over,
});
const render = (entries: Entry[], subject: ReportSubject = run): string => renderReport(run, entries, (p) => p, subject);
/** The lines between the "Commit ..." line and the first blank line: what the header says about results from other code. */
const headerNotes = (md: string): string[] => md.split("\n\n")[1]!.split("\n").slice(1);

describe("the report header's lists of names", () => {
  it("reads a, b, and c for three names, and a, b, c, and d for four", () => {
    const three = render(["a", "b", "c"].map((id) => check({ checkId: id, name: id, head: OTHER })));
    expect(headerNotes(three)).toEqual([`Recorded on another commit: \`a\`, \`b\`, and \`c\` on \`${OTHER.slice(0, 10)}\`.`]);
    const four = render(["a", "b", "c", "d"].map((id) => check({ checkId: id, name: id, head: OTHER })));
    expect(headerNotes(four)).toEqual([`Recorded on another commit: \`a\`, \`b\`, \`c\`, and \`d\` on \`${OTHER.slice(0, 10)}\`.`]);
  });

  it("names repeat runs and evidence from other code, and an evidence file with no label", () => {
    const det: DeterminismEntry = { type: "determinism", id: "d", at, name: "build", commands: ["npm run build"], runs: [], verdict: "deterministic", reason: "3 runs matched", head: OTHER };
    const shot: ArtifactEntry = { type: "artifact", id: "s", at, label: "", path: "artifacts/a.png", source: "a.png", kind: "image", bytes: 1, head: OTHER };
    expect(headerNotes(render([det, shot]))).toEqual([`Recorded on another commit: \`build\` repeat runs and (no label) on \`${OTHER.slice(0, 10)}\`.`]);
  });
});

describe("which code a result counts as recorded on", () => {
  const subject = (over: Partial<ReportSubject>): ReportSubject => ({ head: HEAD, branch: "main", dirtyFiles: 0, code: "files-1", notes: {}, base: "files-1", baseNotes: {}, ...over });

  it("a result on the same files is on this code, on any commit, and notes files the commit does not hold", () => {
    expect(headerNotes(render([proof({ code: "files-1" })], subject({})))).toEqual([]);
    expect(headerNotes(render([proof({ code: "files-1", head: OTHER })], subject({})))).toEqual([]);
    expect(headerNotes(render([proof({ code: "files-1", dirty: 1 })], subject({})))).toEqual([]);
    const md = render([proof({ code: "files-2", dirty: 1, changes: "y", head: OTHER })], subject({ dirtyFiles: 1, changes: "x", code: "files-2" }));
    expect(headerNotes(md)).toEqual(["Recorded with uncommitted changes on top of this commit: `unit` fail-first."]);
    expect(md).toContain("- `unit` passes on this code and fails when the total is off by one (`src/cart.ts`).");
  });

  it("goes by commit and uncommitted changes when either side has no fingerprint", () => {
    expect(headerNotes(render([proof({})], subject({})))).toEqual([]);
    expect(headerNotes(render([proof({ code: "files-1" })], subject({ code: undefined })))).toEqual([]);
    expect(headerNotes(render([proof({})], subject({ head: OTHER })))).toEqual([`Recorded on another commit: \`unit\` fail-first on \`${HEAD.slice(0, 10)}\`.`]);
  });

  it("a result on other files is on other code: changed here, or another commit", () => {
    expect(headerNotes(render([proof({ code: "files-0" })], subject({})))).toEqual(["Uncommitted files changed after these ran: `unit` fail-first. Rerun them on this code."]);
    expect(headerNotes(render([proof({ code: "files-0", head: OTHER })], subject({})))).toEqual([`Recorded on another commit: \`unit\` fail-first on \`${OTHER.slice(0, 10)}\`.`]);
  });

  it("counts a note for agents only when the check covers it", () => {
    const shape = (covers: string[]): ReportSubject["checks"] => ({ unit: { command: "npm test", covers } });
    const e = proof({ code: "files-1", notes: { "AGENTS.md": "100644 a" } });
    expect(headerNotes(render([e], subject({ notes: { "AGENTS.md": "100644 b" }, checks: shape(["src/**"]) })))).toEqual([]);
    expect(headerNotes(render([e], subject({ notes: {}, checks: shape(["src/**", "AGENTS.md"]) })))).toEqual(["Uncommitted files changed after these ran: `unit` fail-first. Rerun them on this code."]);
    // A covered note the commit does not hold yet is a file on top of the commit.
    expect(headerNotes(render([e], subject({ notes: { "AGENTS.md": "100644 a" }, checks: shape(["AGENTS.md"]) })))).toEqual(["Recorded with uncommitted changes on top of this commit: `unit` fail-first."]);
  });

  it("does not count a result or proof for a command or expect the check no longer has", () => {
    const now = subject({ checks: { unit: { command: "npm test", covers: [], expect: "Total" } } });
    expect(headerNotes(render([proof({ code: "files-1", expect: "Total" }), proof({ code: "files-1", name: "x", checkId: "x" })], now))).toEqual([]);
    const md = render([proof({ code: "files-1", expect: "Other" }), check({ code: "files-1", command: "npm run old" })], now);
    expect(headerNotes(md)).toEqual(["Recorded for the check before its command or expect changed: `unit` (`npm run old`) and `unit` fail-first. They do not count for the check as registered now."]);
    expect(render([proof({ code: "files-1", reproduces: "Tax is wrong." })], now)).toContain("Recorded for the check before");
  });

  it("a result recorded before the first commit, on uncommitted files, is not on a later commit", () => {
    expect(headerNotes(render([proof({ head: undefined, dirty: 3 })], subject({ code: undefined })))).toEqual([
      "Recorded before this repository's first commit: `unit` fail-first. Rerun them on this commit.",
    ]);
    // Nor is a result that names no code at all.
    expect(headerNotes(render([proof({ head: undefined })], subject({ code: undefined })))).toEqual([
      "Recorded before this repository's first commit: `unit` fail-first. Rerun them on this commit.",
    ]);
  });

  it("a result with no fingerprint of its uncommitted changes counts as on the same changes", () => {
    const old = proof({ dirty: 1 });
    expect(headerNotes(render([old], subject({ code: undefined, dirtyFiles: 1, changes: "x" })))).toEqual(["Recorded with uncommitted changes on top of this commit: `unit` fail-first."]);
    expect(headerNotes(render([proof({ dirty: 1, changes: "x" })], subject({ code: undefined, dirtyFiles: 1 })))).toEqual(["Recorded with uncommitted changes on top of this commit: `unit` fail-first."]);
  });

  it("before the first commit, the same uncommitted files are this code", () => {
    const md = render([proof({ head: undefined, dirty: 2, changes: "x" })], { dirtyFiles: 2, changes: "x" });
    expect(md).toContain("- `unit` passes on this code and fails when the total is off by one (`src/cart.ts`).");
    expect(headerNotes(render([proof({ head: undefined, code: "files-1" })], { dirtyFiles: 2, code: "files-1" }))).toEqual([]);
  });

  it("counts two runs on different files as two codes, not repeats of one", () => {
    const md = render([check({ dirty: 1, changes: "x" }), check({ dirty: 1, changes: "y" })], subject({ code: undefined, dirtyFiles: 1, changes: "y" }));
    expect(md).not.toContain("runs, latest shown");
    expect(render([check({ code: "files-0" }), check({ code: "files-1" })], subject({}))).not.toContain("runs, latest shown");
    expect(render([check({ code: "files-1", head: OTHER }), check({ code: "files-1" })], subject({}))).toContain("(2 runs, latest shown)");
  });
});

describe("the subject of an older run's report", () => {
  it("is the code the run started on when the run was closed before closes kept that", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    currentRun(repo);
    const old: RunInfo = { runId: "20250101-000000-old1", repo, dir: join(repo, ".verify", "runs", "old"), startedAt: at, head: OTHER, branch: "topic", dirtyFiles: 2, changes: "c1" };
    expect(reportSubject(repo, old, [])).toEqual({ head: OTHER, branch: "topic", dirtyFiles: 2, changes: "c1" });
  });
});

describe("the report's lines for bugs and proofs", () => {
  it("names a repro check by its id, and says when its proof or its failing run is from other code", () => {
    const md = render([
      proof({ checkId: "bug", name: "the cart bug", verdict: "reproduces", reproduces: "The total is wrong.", breakDescription: "the fix is applied", head: OTHER }),
      check({ checkId: "bug2", name: "second bug", reproduces: "Tax is wrong.", result: failed }),
      check({ checkId: "bug3", name: "third bug", reproduces: "Shipping is wrong.", result: failed, head: OTHER }),
    ]);
    expect(md).toContain("- `bug`: The total is wrong. Failed on other code and passed when the fix is applied.");
    expect(md).toContain("- `bug2`: Tax is wrong. Fails on this code.");
    expect(md).toContain("- `bug3`: Shipping is wrong. Failed on other code.");
    // A blank line ends the list, so the next section starts as its own block.
    expect(md).toContain("- `bug3`: Shipping is wrong. Failed on other code.\n\n");
  });

  it("writes each kind of proof line in full", () => {
    const md = render([
      proof({ checkId: "a", name: "a", brokenFiles: [] }),
      proof({ checkId: "b", name: "b", crash: "SyntaxError: Unexpected token" }),
      proof({ checkId: "c", name: "c", times: 3 }),
      proof({ checkId: "d", name: "d", verdict: "wrong-reason", expect: "AssertionError", crash: "timed out after 5s" }),
      proof({ checkId: "e", name: "e", verdict: "wrong-reason", reproduces: "Tax is wrong.", crash: "SyntaxError: x" }),
      proof({ checkId: "f", name: "f", verdict: "flaky", rerun: failed }),
    ]);
    expect(md).toContain("- `a` passes on this code and fails when the total is off by one.\n");
    expect(md).toContain("- `b` fails when the total is off by one (`src/cart.ts`), **but only because the code stopped loading**: `SyntaxError: Unexpected token`.");
    expect(md).toContain("- `c` passes on this code and fails when the total is off by one (`src/cart.ts`), on all 3 runs.");
    expect(md).toContain("- **`d` failed for another reason** when the total is off by one (`src/cart.ts`): the broken run stopped early: `timed out after 5s`.");
    expect(md).toContain("- **`e` failed for another reason on this code**: the run stopped early: `SyntaxError: x`. It passed when the total is off by one (`src/cart.ts`).");
    expect(md).toContain("- **`f` depends on state an earlier run left behind.** It failed when the total is off by one, and again on the restored code.");
  });
});

describe("the entries a report shows", () => {
  it("leaves out an artifact whose file was deleted, and keeps the rest", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const r = currentRun(repo);
    const gone: ArtifactEntry = { type: "artifact", id: "g", at, label: "gone", path: "artifacts/gone.png", source: "gone.png", kind: "image", bytes: 1 };
    expect(presentEntries(r, [gone, check({})]).map((e) => e.id)).toEqual([expect.any(String)]);
    expect(presentEntries(r, [gone, check({})])).toHaveLength(1);
  });

  it("strips reproduces only from check results whose check no longer reproduces a bug", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "fixed", lane: "unit", command: "true" });
    upsertCheck(repo, { id: "open", lane: "unit", command: "true", reproduces: "Tax is wrong." });
    const r = currentRun(repo);
    const shown = presentEntries(r, [
      check({ checkId: "fixed", reproduces: "The total is wrong.", result: failed }),
      check({ checkId: "open", reproduces: "Tax is wrong.", result: failed }),
      check({ checkId: undefined, name: "adhoc", reproduces: "Shipping is wrong.", result: failed }),
      proof({ checkId: "fixed", verdict: "reproduces", reproduces: "The total is wrong." }),
    ]);
    expect(shown.map((e) => ("reproduces" in e ? e.reproduces : undefined))).toEqual([undefined, "Tax is wrong.", "Shipping is wrong.", "The total is wrong."]);
  });

  it("changes nothing when checks.json cannot be read", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFiles(repo, { ".verify/checks.json": "{ not json" });
    const r = currentRun(repo);
    const entries = [check({ reproduces: "The total is wrong.", result: failed })];
    expect(presentEntries(r, entries)).toEqual(entries);
  });
});

describe("the line about closing a run", () => {
  const built = (over: Partial<BuiltReport>): BuiltReport => ({ markdown: "", path: "", run, entries: 0, ...over });

  it("says what close did, and nothing without close", () => {
    expect(closeLine(built({}), false)).toBe("");
    expect(closeLine(built({ next: "r2" }), true)).toBe("Closed run r1. New evidence goes to run r2. Until it has some, publishing publishes run r1.");
    expect(closeLine(built({}), true)).toBe("Run r1 was already closed, so no run was started.");
  });
});

describe("notes passed to the report", () => {
  it("are recorded once, however their spaces differ, and only when their words match", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    buildReport(repo, { notVerified: ["the  checkout page", "gapone", "the checkout page"] });
    buildReport(repo, { notVerified: [" the checkout page ", "gap one"] });
    const notes = readEntries(currentRun(repo)).filter((e) => e.type === "note");
    expect(notes.map((n) => (n as { text: string }).text)).toEqual(["the  checkout page", "gapone", "gap one"]);
  });
});
