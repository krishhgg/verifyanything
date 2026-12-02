// The report says what the evidence shows: which code a result ran on in a repository with no commits
// yet, and what a repro check's proof did, with its sides the other way round from a regular check's.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import type { CanFailEntry, Entry, OutputSummary } from "../src/core/evidence.js";
import { buildReport, renderReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

describe("a repository with no commits yet", () => {
  it("names the branch, not 'Not a git checkout', and does not vouch for the first commit with a result recorded before it", async () => {
    const repo = makeRepo({ "check.sh": "exit 0\n" }, { git: false });
    git(repo, "init", "-q", "-b", "main");
    await runAndRecord(repo, { command: "sh check.sh", name: "unit" });
    expect(buildReport(repo).markdown.split("\n")[2]).toMatch(/^No commits yet on `main`, 1 uncommitted file\. Run `/);

    // The check changes before the first commit: the pass is from other files.
    writeFileSync(join(repo, "check.sh"), "exit 1\n");
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `unit`. Rerun them on this code.");

    git(repo, "add", "check.sh");
    git(repo, "commit", "-q", "-m", "first commit");
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/^Commit `[0-9a-f]{10}` on `main`\. Run `/m);
    expect(md).toContain("Recorded before this repository's first commit: `unit`. Rerun them on this commit.");
  });

  it("treats a result as on this code while no commit exists and the files are the same", async () => {
    const repo = makeRepo({ "check.sh": "exit 0\n" }, { git: false });
    git(repo, "init", "-q", "-b", "main");
    await runAndRecord(repo, { command: "sh check.sh", name: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).not.toMatch(/Recorded|Rerun/);
    expect(md).toContain("| unit: `sh check.sh` | pass |");
  });
});

describe("a repro check's fail-first proof", () => {
  const head = "a".repeat(40);
  const run = { runId: "r", repo: "/r", dir: "/r", startedAt: "2026-01-01T00:00:00Z", head, dirtyFiles: 0 };
  const out = (passed: boolean): OutputSummary => ({ passed, exitCode: passed ? 0 : 1, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" });
  const proof = (over: Partial<CanFailEntry>): CanFailEntry => ({
    type: "can-fail",
    id: over.checkId ?? "x",
    at: "2026-01-01T00:00:00Z",
    head,
    name: over.checkId ?? "x",
    command: "sh test.sh",
    verdict: "can-fail",
    breakDescription: "the fix is applied",
    brokenFiles: ["app.txt"],
    clean: out(true),
    broken: out(false),
    restored: true,
    ...over,
  });
  /** The bullets under "Seen failing first". */
  const bullets = (entries: Entry[]): string[] => {
    const md = renderReport(run, entries);
    return md.slice(md.indexOf("### Seen failing first"), md.indexOf("### Not verified")).split("\n").filter((l) => l.startsWith("- "));
  };

  it("describes a wrong-reason and an inverted repro proof the way can-fail does", () => {
    expect(
      bullets([
        proof({ checkId: "bug-a", verdict: "wrong-reason", reproduces: "the total is off by one", expect: "Total is off", clean: out(false), broken: out(true) }),
        proof({ checkId: "bug-b", verdict: "inverted", reproduces: "the tax is wrong", clean: out(true), broken: out(false) }),
        proof({ checkId: "reg", verdict: "inverted", breakDescription: "edited app.txt" }),
      ]),
    ).toEqual([
      "- **`bug-a` failed for another reason on this code**: the output does not match `Total is off`. It passed when the fix is applied (`app.txt`).",
      "- **`bug-b` passes on this code and fails when the fix is applied (`app.txt`).** The check or the fix is backwards.",
      "- **`reg` fails on this code and passes when broken.** The check or the break is backwards.",
    ]);
  });

  it("says 'the code it ran on', not 'this code', for a proof recorded on another commit", () => {
    const other = "b".repeat(40);
    expect(
      bullets([
        proof({ checkId: "bug-b", verdict: "inverted", reproduces: "the tax is wrong", head: other }),
        proof({ checkId: "bug-c", verdict: "does-not-reproduce", reproduces: "the tax is wrong", head: other }),
        proof({ checkId: "reg", verdict: "inverted", head: other }),
      ]),
    ).toEqual([
      "- **`bug-b` passes on the code it ran on and fails when the fix is applied (`app.txt`).** The check or the fix is backwards.",
      "- **`bug-c` passes on the code it ran on**, so it does not reproduce: the tax is wrong.",
      "- **`reg` fails on the code it ran on and passes when broken.** The check or the break is backwards.",
    ]);
  });

  it("matches what can-fail said, end to end", async () => {
    const repo = makeRepo({
      "test.sh": 'if grep -q fixed app.txt; then exit 0; else echo "TypeError: cannot read x"; exit 1; fi\n',
      "app.txt": "buggy\n",
      "app2.txt": "fixed\n",
    });
    upsertCheck(repo, { id: "bug-a", lane: "unit", command: "sh test.sh", covers: ["app.txt"], expect: "Total is off", reproduces: "the total is off by one" });
    const a = await checkCanFail(repo, { checkId: "bug-a", edits: [{ file: "app.txt", find: "buggy", replace: "fixed" }], description: "the fix is applied" });
    expect(a.entry.verdict).toBe("wrong-reason");
    upsertCheck(repo, { id: "bug-b", lane: "unit", command: "sh -c 'grep -q fixed app2.txt'", covers: ["app2.txt"], reproduces: "the tax is wrong" });
    const b = await checkCanFail(repo, { checkId: "bug-b", edits: [{ file: "app2.txt", find: "fixed", replace: "patched" }], description: "the fix is applied" });
    expect(b.entry.verdict).toBe("inverted");
    const md = buildReport(repo).markdown;
    expect(md).toContain("- **`bug-a` failed for another reason on this code**: the output does not match `Total is off`. It passed when the fix is applied (`app.txt`).");
    expect(md).toContain("- **`bug-b` passes on this code and fails when the fix is applied (`app2.txt`).** The check or the fix is backwards.");
  });
});
