import { loadCrash, testCountProblem } from "./crash.js";
import type { CommandResult } from "./exec.js";

export type FailureComparison = { baseCommit: string } & (
  | { status: "candidate-only" | "also-on-base" }
  | { status: "inconclusive"; reason: string }
);

interface Attempt {
  passed: boolean;
  result: CommandResult;
  output: string;
}

// Compare the whole diagnostic, including the part outside the expected pattern. A match on
// "wrong year" alone could hide a different failing year. Never put the raw output in the report.
function diagnostic(attempt: Attempt, patterns: RegExp[]): string | undefined {
  const lines: string[] = [];
  for (const pattern of patterns) {
    const matches = attempt.output.matchAll(new RegExp(pattern.source, "gm"));
    const start = lines.length;
    for (const match of matches) {
      if (!match[0].trim() || lines.length >= 100) return;
      const from = attempt.output.lastIndexOf("\n", match.index - 1) + 1;
      const end = attempt.output.indexOf("\n", match.index + match[0].length);
      if ((end < 0 ? attempt.output.length : end) - from > 4096) return;
      lines.push(attempt.output.slice(from, end < 0 ? undefined : end));
    }
    if (lines.length === start) return;
  }
  return JSON.stringify([attempt.result.exitCode, lines]);
}

// Only suppress a warning present in every passing run. Do this work once, and
// only when a failed attempt actually contains a potential startup error.
function sharedOutput(runs: Attempt[]): string {
  const lines = (run: Attempt) => new Set(run.output.split("\n").map((line) => line.trim()));
  const common = lines(runs[0]!);
  for (const run of runs.slice(1)) {
    const seen = lines(run);
    for (const line of common) if (!seen.has(line)) common.delete(line);
  }
  return [...common].join("\n");
}

/** An observation about a failing check. It never changes the verdict or grants a proof. */
export function compareFailure(
  baseCommit: string, candidate: Attempt[], base: Attempt[], restored: Attempt | undefined,
  patterns: RegExp[], obstacle?: string,
): FailureComparison {
  const unknown = (reason: string): FailureComparison => ({ status: "inconclusive", baseCommit, reason });
  if (obstacle) return unknown(obstacle);
  if (candidate.length < 2 || base.length < 2) return unknown("Repeat both sides with --times 2 or more.");
  if (!patterns.length || patterns.some((p) => p.test(""))) return unknown("Use --expect with a specific failure message.");
  for (const run of [...candidate, ...base, ...(restored ? [restored] : [])]) {
    const r = run.result;
    if (r.timedOut) return unknown("A run timed out.");
    if (r.spawnError || r.signal || r.exitCode === null || r.exitCode >= 126) return unknown("A command could not start or stopped unexpectedly.");
    if (r.stdoutTruncated || r.stderrTruncated) return unknown("The command output was truncated.");
    const problem = testCountProblem(run.output);
    if (problem) return unknown("empty" in problem ? "A run reported no tests." : "The runner may have skipped every test. Use verbose output.");
  }
  if (!restored || restored.passed) return unknown("The failure did not repeat after the restore.");
  if (candidate.some((r) => r.passed) || base.some((r) => r.passed !== base[0]!.passed)) {
    return unknown("Repeated runs gave different results on the same files.");
  }
  // Parser tests can deliberately log handled exceptions even on a passing suite.
  let reference: string | undefined;
  for (const run of [...candidate, ...base, restored]) {
    if (run.passed || !loadCrash("", run.output)) continue;
    if (!base[0]!.passed || loadCrash(reference ??= sharedOutput(base), run.output)) {
      return unknown("A run reported a load or compilation error.");
    }
  }
  const expected = diagnostic(candidate[0]!, patterns);
  if (!expected) return unknown("Use --expect with a specific diagnostic that appears in the failure output.");
  if (diagnostic(restored, patterns) !== expected) return unknown("The diagnostic changed after the restore.");
  if (candidate.slice(1).some((r) => diagnostic(r, patterns) !== expected)) return unknown("The current runs reported different failures.");
  if (base[0]!.passed) return { status: "candidate-only", baseCommit };
  if (base.some((r) => diagnostic(r, patterns) !== expected)) return unknown("The base reported a different failure.");
  return { status: "also-on-base", baseCommit };
}

export function comparisonText(result: FailureComparison, here = "the current code"): string {
  const base = result.baseCommit.slice(0, 10);
  switch (result.status) {
    case "candidate-only": return `The check failed on ${here} and passed on the base ${base}. Investigate this change.`;
    case "also-on-base": return `The check failed on ${here} and also failed on the base ${base} with the same diagnostic. Other failures may still be new.`;
    case "inconclusive": return `The comparison with ${base} was inconclusive. ${result.reason}`;
  }
}
