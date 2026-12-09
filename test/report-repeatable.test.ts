// The report's Repeatable section quotes what each run printed on the first line that differs. A code span
// holds 80 characters, so a line of 81 to 160 characters that differed past character 77 was quoted as
// the same prefix for both runs, and the reader could not see what was not deterministic.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism } from "../src/core/determinism.js";
import type { DeterminismEntry, RunInfo } from "../src/core/evidence.js";
import { buildReport, renderReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const run: RunInfo = { runId: "r", repo: "/r", dir: "/r", startedAt: "2026-01-01T00:00:00Z", dirtyFiles: 0 };
const line = (md: string): string => md.split("\n").find((l) => l.includes("is not deterministic"))!;
const spans = (l: string): string[] => [...l.matchAll(/`([^`]*)`/g)].map((m) => m[1]!).slice(1);
const entry = (aText: string, bText: string, column?: number): DeterminismEntry => ({
  type: "determinism",
  id: "d",
  at: "2026-01-01T00:00:00Z",
  name: "build",
  commands: ["node build.js"],
  runs: [],
  verdict: "nondeterministic",
  reason: "x",
  divergence: { a: "run 1", b: "run 2", line: 1, aText, bText, ...(column ? { column } : {}) },
});

describe("the Repeatable section", () => {
  it("shows the differing part of a line between 81 and 160 characters, and its column", () => {
    const prefix = "build finished: 42 modules, 0 warnings, output written to dist/bundle.js, id ";
    const l = line(renderReport(run, [entry(`${prefix}0.123456789`, `${prefix}0.987654321`)]));
    const [a, b] = spans(l);
    expect(a).not.toBe(b);
    expect(a).toContain("0.123456789");
    expect(b).toContain("0.987654321");
    expect(l).toContain(`(compared line 1, column ${prefix.length + 3})`);
  });

  it("shows the difference in a line the run already cut, with the column the run kept", () => {
    const cut = (tail: string): string => `...${"x".repeat(30)}${tail}${"y".repeat(120)}...`;
    const [a, b] = spans(line(renderReport(run, [entry(cut("AAA"), cut("BBB"), 5000)])));
    expect(a).toContain("AAA");
    expect(b).toContain("BBB");
    expect(line(renderReport(run, [entry(cut("AAA"), cut("BBB"), 5000)]))).toContain("column 5000)");
  });

  it("never shows part of a credential the window starts inside", () => {
    const pw = (c: string): string => `password=${"a".repeat(70)}${c}${"z".repeat(15)}`;
    const l = line(renderReport(run, [entry(pw("A"), pw("B"))]));
    expect(l).not.toMatch(/a{5}|z{5}/);
    expect(l).toContain("column 80");
  });

  it("keeps short lines whole, with no column", () => {
    expect(line(renderReport(run, [entry("hash 1", "hash 2")]))).toBe("- **`node build.js` is not deterministic.** run 1 printed `hash 1` where run 2 printed `hash 2` (compared line 1).");
  });

  it("shows it end to end, from va same to the report", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "build.js"), 'console.log("build finished: 42 modules, 0 warnings, output written to dist/bundle.js, id " + process.hrtime.bigint())\n');
    const e = await checkDeterminism(repo, { commands: ["node build.js"], times: 2 });
    expect(e.verdict).toBe("nondeterministic");
    const [a, b] = spans(line(buildReport(repo).markdown));
    expect(a).not.toBe(b);
  });
});
