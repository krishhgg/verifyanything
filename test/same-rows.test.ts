// `va same` prints one row per run under its verdict. With --expect-exit 3, a run that exits 3 is what
// the person asked for, so its row must not call it failed. Rows name how each run ended instead.
import { describe, expect, it } from "vitest";
import type { DeterminismEntry, OutputSummary } from "../src/core/evidence.js";
import { formatDeterminism } from "../src/format.js";

const result = (end: Partial<OutputSummary>): OutputSummary => ({
  passed: false,
  exitCode: null,
  signal: null,
  timedOut: false,
  durationMs: 5,
  stdout: "output/x.stdout.txt",
  stderr: "output/x.stderr.txt",
  tail: "",
  ...end,
});

function entry(ends: Partial<OutputSummary>[], extra: Partial<DeterminismEntry> = {}): DeterminismEntry {
  return {
    type: "determinism",
    id: "e1",
    at: "2026-12-01T00:00:00.000Z",
    name: "replay",
    commands: ["npm run replay"],
    runs: ends.map((end, i) => ({ label: `run ${i + 1}`, command: "npm run replay", digest: "ab12cd34ef56ab78", lines: 4, result: result(end) })),
    verdict: "inconclusive",
    reason: "reason",
    ...extra,
  };
}

/** The rows under the verdict line, with the label, digest, and line count cut off. */
const ends = (e: DeterminismEntry): string[] => formatDeterminism(e).split("\n").slice(1).map((r) => r.replace(/^ {2}run \d+ +ab12cd34ef56ab78 4 lines ?/, ""));

describe("va same rows", () => {
  it("never call a run failed when it exited with the expected code", () => {
    const e = entry([{ exitCode: 3 }, { exitCode: 3 }], { verdict: "deterministic", expectExit: 3 });
    expect(formatDeterminism(e)).not.toContain("failed");
    expect(ends(e)).toEqual(["exit 3, as expected", "exit 3, as expected"]);
  });

  it("say nothing more for a run that exited 0 when 0 was expected", () => {
    expect(ends(entry([{ exitCode: 0, passed: true }, { exitCode: 0, passed: true }], { verdict: "deterministic" }))).toEqual(["", ""]);
  });

  it("name the code and the one expected when they differ", () => {
    expect(ends(entry([{ exitCode: 0, passed: true }, { exitCode: 1 }]))).toEqual(["", "exit 1, expected 0"]);
    expect(ends(entry([{ exitCode: 0, passed: true }, { exitCode: 3 }], { expectExit: 3 }))).toEqual(["exit 0, expected 3", "exit 3, as expected"]);
  });

  it("say why a run has no exit code", () => {
    expect(ends(entry([{ timedOut: true, signal: "SIGKILL" }, { signal: "SIGTERM" }, { spawnError: "spawn sh ENOENT" }]))).toEqual([
      "timed out",
      "killed by SIGTERM",
      "could not start",
    ]);
  });
});
