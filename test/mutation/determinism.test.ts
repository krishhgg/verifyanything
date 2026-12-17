// Rules from src/core/determinism.ts that no test held until a mutation run planted breaks in them.
// docs/mutation.md lists the mutants each test kills and how to rerun the run.
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism, firstDivergence, judgeRuns } from "../../src/core/determinism.js";
import { cleanupTemp, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

const diverge = (a: string, b: string) => firstDivergence([{ label: "run 1", lines: [a] }, { label: "run 2", lines: [b] }]);

describe("a long differing line", () => {
  it("is cut to the window around its first difference, with ... where text was left out, and names the column", () => {
    const a = "x".repeat(250) + "A" + "y".repeat(200);
    const b = "x".repeat(250) + "B" + "y".repeat(200);
    const d = diverge(a, b)!;
    expect(d.aText).toBe(`...${"x".repeat(30)}A${"y".repeat(129)}...`);
    expect(d.bText).toBe(`...${"x".repeat(30)}B${"y".repeat(129)}...`);
    expect(d.column).toBe(251);
  });

  it("is cut when only one of the two lines is long", () => {
    expect(diverge("ab" + "y".repeat(300), "aB")).toEqual({ a: "run 1", b: "run 2", line: 1, aText: `ab${"y".repeat(158)}...`, bText: "aB", column: 2 });
    expect(diverge("aB", "ab" + "y".repeat(300))).toEqual({ a: "run 1", b: "run 2", line: 1, aText: "aB", bText: `ab${"y".repeat(158)}...`, column: 2 });
  });

  it("keeps lines of up to 160 characters whole, and adds no ... when the window reaches the end", () => {
    expect(diverge("a".repeat(159) + "A", "a".repeat(159) + "B")).toEqual({ a: "run 1", b: "run 2", line: 1, aText: "a".repeat(159) + "A", bText: "a".repeat(159) + "B" });
    // 170 characters, differing at character 41: the window starts 30 before it and ends at the line's end.
    const d = diverge("a".repeat(40) + "A" + "z".repeat(129), "a".repeat(40) + "B" + "z".repeat(129))!;
    expect(d.aText).toBe(`...${"a".repeat(30)}A${"z".repeat(129)}`);
    expect(d.column).toBe(41);
  });

  it("names the column in the verdict's reason", () => {
    const runs = [
      { label: "run 1", lines: ["x".repeat(200) + "A"], exit: 0 },
      { label: "run 2", lines: ["x".repeat(200) + "B"], exit: 0 },
    ];
    expect(judgeRuns(runs).reason).toBe("run 1 and run 2 differ at compared line 1, character 201.");
  });
});

describe("files that were not compared", () => {
  const files = (paths: string[], problem: "missing" | "unchanged") => paths.map((path) => ({ path, problem }));
  const same = [
    { label: "run 1", lines: ["ok"], exit: 0 },
    { label: "run 2", lines: ["ok"], exit: 0 },
  ];

  it("are listed as a, b, and c, and called they", () => {
    expect(judgeRuns(same, { files: files(["a.txt", "b.txt", "c.txt"], "missing") }).reason).toBe(
      "a.txt, b.txt, and c.txt did not exist after any run, so they were not compared. Check the paths.",
    );
    expect(judgeRuns(same, { files: files(["a.txt", "b.txt"], "unchanged") }).reason).toBe(
      "a.txt and b.txt did not change during any run, so they were not compared. The command may not write them. Check the paths.",
    );
  });

  it("include a path under a file, which cannot exist", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const e = await checkDeterminism(repo, { commands: ["echo hi"], times: 2, files: ["a.txt/out"] });
    expect(e).toMatchObject({ verdict: "inconclusive", reason: "a.txt/out did not exist after any run, so it was not compared. Check the path." });
  });
});

describe("comparing files the command writes", () => {
  it("compares a file every run writes with the same content, also one that existed before", async () => {
    const repo = makeRepo({ "a.txt": "a\n", "out.txt": "old\n" });
    const e = await checkDeterminism(repo, { commands: ["echo same > out.txt; echo ok"], times: 2, files: ["out.txt"] });
    expect(e.verdict).toBe("deterministic");
  });

  it("shows a file one run did not write as missing in that run's line", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const cmd = 'node -e "const fs = require(\'node:fs\'); if (fs.existsSync(\'made\')) fs.writeFileSync(\'made2\', \'ok\\n\'); fs.writeFileSync(\'made\', \'\'); console.log(\'x\');"';
    const e = await checkDeterminism(repo, { commands: [cmd], times: 2, files: ["made2"] });
    expect(e.divergence).toMatchObject({ line: 2, aText: "file made2 missing" });
  });
});

describe("runs that did not end with an exit code", () => {
  it("names the signal that killed a run in judgeRuns", () => {
    expect(
      judgeRuns([
        { label: "run 1", lines: [], exit: "was killed by SIGKILL" },
        { label: "run 2", lines: [], exit: "was killed by SIGKILL" },
      ]),
    ).toMatchObject({ verdict: "inconclusive", reason: "run 1 was killed by SIGKILL before printing anything to compare." });
  });

  // Windows TerminateProcess reports signal: null rather than POSIX SIGKILL.
  it.skipIf(process.platform === "win32")("names the signal that killed the run", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const e = await checkDeterminism(repo, { commands: ["kill -9 $$"], times: 2 });
    expect(e).toMatchObject({ verdict: "inconclusive", reason: "run 1 was killed by SIGKILL before printing anything to compare." });
  });
});

describe("checking a determinism request", () => {
  it("refuses an expected exit code that is not a whole number", async () => {
    await expect(checkDeterminism(makeRepo({ "a.txt": "a\n" }), { commands: ["true"], times: 2, expectExit: 1.5 })).rejects.toThrow("expectExit must be a whole number.");
  });
});

describe("a determinism run while it runs", () => {
  // A can-fail run that starts meanwhile reads this record: it names the run in its wait message, and it
  // waits until `until` before it calls the run stuck. So `until` must cover every run's timeout.
  it("registers one run named for the comparison, with time for every run's timeout, and saves each run's output under its name", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const probe = "cat .verify/can-fail.lock/checks/*.json";
    const started = Date.now();
    const named = await checkDeterminism(repo, { commands: [probe], times: 2, name: "probe", timeoutSeconds: 100 });
    const record = JSON.parse(named.runs[0]!.result.tail) as { what: string; until: string };
    expect(record.what).toBe("va same probe");
    // Two runs of 100 s, and the minute every run gets.
    expect(Date.parse(record.until) - started).toBeGreaterThanOrEqual((200 + 60) * 1000 - 1000);
    expect(Date.parse(record.until) - started).toBeLessThan((200 + 60) * 1000 + 5000);
    expect(named.runs[0]!.result.stdout).toMatch(/^output\/probe-run-1-[0-9a-f]+\.stdout\.txt$/);
    const unnamed = await checkDeterminism(repo, { commands: [probe, `${probe} # again`] });
    expect((JSON.parse(unnamed.runs[0]!.result.tail) as { what: string }).what).toBe(`va same ${probe} vs ${probe} # again`);
  });

  it("names the run it started in only when that run was closed meanwhile", async () => {
    const e = await checkDeterminism(makeRepo({ "a.txt": "a\n" }), { commands: ["echo ok"], times: 2 });
    expect(e.startedIn).toBeUndefined();
  });
});

describe("output cut at the size limit", () => {
  it("names stdout and stderr when both were cut and stderr is compared", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const big = `node -e "const s = ('frame ok hash 0123456789abcdef\\\\n').repeat(17 * 1024 * 1024 / 31); process.stdout.write(s); process.stderr.write(s)"`;
    const e = await checkDeterminism(repo, { commands: [big], times: 2, includeStderr: true });
    expect(e.reason).toMatch(/^The outputs match, but run 1's stdout and stderr passed the 16 MB limit and was cut/);
  });
});
