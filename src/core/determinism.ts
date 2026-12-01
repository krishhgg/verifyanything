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

export function judgeRuns(
  runs: { label: string; lines: string[]; passed: boolean }[],
  opts: { match?: boolean } = {},
): Pick<DeterminismEntry, "verdict" | "reason" | "divergence"> {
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
  if (!runs.every((r) => r.passed)) return { verdict: "inconclusive", reason: "The outputs match, but at least one run exited with an error." };
  return { verdict: "deterministic", reason: `${runs.length} runs produced identical output (${compared} compared lines, digest ${digest(runs[0]!.lines)}).` };
}

function digest(lines: string[]): string {
  return createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 16);
}

export async function checkDeterminism(repoInput: string, input: DeterminismInput): Promise<DeterminismEntry> {
  const repo = resolve(repoInput);
  if (!input.commands.length) throw new Error("Pass at least one command.");
  const times = input.times ?? (input.commands.length === 1 ? 3 : 1);
  if (input.commands.length * times < 2) throw new Error("Need at least two runs to compare. Raise times or pass a second command.");
  const match = input.match ? new RegExp(input.match) : undefined;
  const ignore = (input.ignore ?? []).map((r) => new RegExp(r));
  const run = currentRun(repo);
  const name = input.name ?? input.commands.join(" vs ");

  const runs: DeterminismEntry["runs"] = [];
  const compared: { label: string; lines: string[]; passed: boolean }[] = [];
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
      compared.push({ label, lines, passed: saved.passed });
    }
  }

  const { verdict, reason, divergence } = judgeRuns(compared, { match: Boolean(match) });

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
  };
  addEntry(run, entry);
  return entry;
}
