import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntry, currentRun, newEntryId, saveOutputs, type DeterminismEntry } from "./evidence.js";
import { runCommand } from "./exec.js";

export interface DeterminismInput {
  commands: string[];
  /** Runs per command. Defaults to 3 for one command and 1 for several. */
  times?: number;
  /** Compare only lines matching this regex (the first capture group if it has one). */
  match?: string;
  /** Drop lines matching any of these regexes before comparing (timings, PIDs). */
  ignore?: string[];
  /** Repo-relative files to hash after each run. */
  files?: string[];
  includeStderr?: boolean;
  name?: string;
  timeoutSeconds?: number;
  /**
   * The exit code every run must end with. Defaults to 0. Set it when the command fails on purpose,
   * such as a script that reproduces a known bug.
   */
  expectExit?: number;
}

/** One run as the comparison sees it. */
export interface ComparedRun {
  label: string;
  lines: string[];
  /** The exit code, or why there is none: "timed out", "was killed by SIGKILL", "could not start". */
  exit: number | string;
}

/** The lines a run is compared on: trailing whitespace and ignored lines dropped, then `match` captures or non-blank lines. */
export function normalizeOutput(text: string, match?: RegExp, ignore: RegExp[] = []): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (ignore.some((re) => re.test(line))) continue;
    if (match) {
      const m = match.exec(line);
      if (!m) continue;
      out.push(m[1] ?? m[0]);
    } else if (line !== "") out.push(line);
  }
  return out;
}

export type Divergence = NonNullable<DeterminismEntry["divergence"]>;

/** Where the first run that differs from run 1 parts from it, by compared line (1-based). */
export function firstDivergence(runs: { label: string; lines: string[] }[]): Divergence | undefined {
  const first = runs[0];
  if (!first) return undefined;
  for (const other of runs.slice(1)) {
    const n = Math.max(first.lines.length, other.lines.length);
    for (let i = 0; i < n; i++) {
      if (first.lines[i] !== other.lines[i]) {
        return { a: first.label, b: other.label, line: i + 1, aText: first.lines[i] ?? "(no line)", bText: other.lines[i] ?? "(no line)" };
      }
    }
  }
  return undefined;
}

/**
 * The verdict for a set of runs. Different output is nondeterministic. Matching output counts as
 * deterministic only when every run ended with the expected exit code: a run that fails, times out, or
 * is killed may stop before the part being compared, so matching output then proves nothing.
 */
export function judgeRuns(
  runs: ComparedRun[],
  opts: { match?: boolean; expectExit?: number } = {},
): Pick<DeterminismEntry, "verdict" | "reason" | "divergence" | "unexpectedExit"> {
  const divergence = firstDivergence(runs);
  const compared = runs[0]?.lines.length ?? 0;
  // Runs that differ are nondeterministic, even when one of them printed nothing.
  if (divergence) return { verdict: "nondeterministic", reason: `${divergence.a} and ${divergence.b} differ at compared line ${divergence.line}.`, divergence };
  if (compared === 0) {
    const reason = opts.match
      ? "The match pattern found no lines in any run, so nothing was compared."
      : "The command printed nothing to compare. Print a state hash per step, or pass files to hash.";
    return { verdict: "inconclusive", reason };
  }
  const stopped = runs.find((r) => typeof r.exit === "string");
  if (stopped) return { verdict: "inconclusive", reason: `The outputs match, but ${stopped.label} ${stopped.exit}, so its output may be cut short.` };
  const first = runs[0]!;
  const other = runs.find((r) => r.exit !== first.exit);
  if (other) return { verdict: "inconclusive", reason: `The outputs match, but ${first.label} exited with code ${first.exit} and ${other.label} exited with code ${other.exit}.` };
  const code = first.exit as number;
  const expectExit = opts.expectExit ?? 0;
  if (code !== expectExit) {
    return {
      verdict: "inconclusive",
      reason: `Every run printed the same output and exited with code ${code}, not ${expectExit}. A run that ends with an unexpected exit code may stop before the part being compared.`,
      unexpectedExit: code,
    };
  }
  const exited = code === 0 ? "" : ` and each exited with code ${code}, as expected`;
  return { verdict: "deterministic", reason: `${runs.length} runs produced identical output${exited} (${compared} compared lines, digest ${digest(first.lines)}).` };
}

/** How a run ended, as judgeRuns reads it. */
function exitOf(r: { exitCode: number | null; signal: string | null; timedOut: boolean; spawnError?: string }): number | string {
  if (r.spawnError) return "could not start";
  if (r.timedOut) return "timed out";
  if (r.exitCode === null) return r.signal ? `was killed by ${r.signal}` : "ended without an exit code";
  return r.exitCode;
}

function digest(lines: string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

export async function checkDeterminism(repoInput: string, input: DeterminismInput): Promise<DeterminismEntry> {
  const repo = resolve(repoInput);
  if (!input.commands.length) throw new Error("Pass at least one command.");
  const times = input.times ?? (input.commands.length === 1 ? 3 : 1);
  if (input.commands.length * times < 2) throw new Error("Need at least two runs to compare. Raise times or pass a second command.");
  if (input.expectExit !== undefined && !Number.isInteger(input.expectExit)) throw new Error("expectExit must be a whole number.");
  const match = input.match ? new RegExp(input.match) : undefined;
  const ignore = (input.ignore ?? []).map((r) => new RegExp(r));
  const run = currentRun(repo);
  const name = input.name ?? input.commands.join(" vs ");

  const runs: DeterminismEntry["runs"] = [];
  const compared: ComparedRun[] = [];
  for (const [ci, command] of input.commands.entries()) {
    for (let i = 0; i < times; i++) {
      const label = input.commands.length > 1 ? `command ${ci + 1} run ${i + 1}` : `run ${i + 1}`;
      const result = await runCommand(command, { cwd: repo, timeoutMs: (input.timeoutSeconds ?? 600) * 1000 });
      const lines = normalizeOutput(result.stdout + (input.includeStderr ? `\n${result.stderr}` : ""), match, ignore);
      for (const f of input.files ?? []) {
        const abs = join(repo, f);
        lines.push(existsSync(abs) ? `file ${f} sha256 ${createHash("sha256").update(readFileSync(abs)).digest("hex")}` : `file ${f} missing`);
      }
      const saved = saveOutputs(run, `${name} ${label}`, result);
      runs.push({ label, command, digest: digest(lines), lines: lines.length, result: saved });
      compared.push({ label, lines, exit: exitOf(saved) });
    }
  }

  const { verdict, reason, divergence, unexpectedExit } = judgeRuns(compared, { match: Boolean(match), expectExit: input.expectExit });

  const entry: DeterminismEntry = {
    type: "determinism",
    id: newEntryId(),
    at: new Date().toISOString(),
    name,
    commands: input.commands,
    runs,
    verdict,
    reason,
    divergence,
    ...(input.expectExit ? { expectExit: input.expectExit } : {}),
    ...(unexpectedExit !== undefined ? { unexpectedExit } : {}),
  };
  addEntry(run, entry);
  return entry;
}
