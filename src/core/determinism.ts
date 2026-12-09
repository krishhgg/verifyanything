import { createHash } from "node:crypto";
import { renameSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { addEntryToCurrentRun, checkedOut, currentRun, entryCode, newEntryId, saveOutputs, type DeterminismEntry, type OutputSummary } from "./evidence.js";
import { OUTPUT_LIMIT, runCommand } from "./exec.js";
import { readFile } from "./files.js";
import { guardCheckRun } from "./canFail.js";
import { maskSecrets } from "./secrets.js";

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
  /** The compared stream that passed the output limit and was cut: "stdout", "stderr", or both. */
  cut?: string;
}

/** A listed file the runs did not let the comparison read: missing after every run, or never written by one. */
export interface FileProblem {
  path: string;
  problem: "missing" | "unchanged";
}

/** The lines a run is compared on: trailing whitespace and ignored lines dropped, then `match` captures or non-blank lines. */
export function normalizeOutput(text: string, match?: RegExp, ignore: RegExp[] = []): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\r\n/g, "\n").split("\n")) {
    // trimEnd, not /\s+$/, which takes quadratic time on a long run of spaces before the line's last word.
    const line = raw.trimEnd();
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

// A differing line can be megabytes long. The divergence keeps the part around the first differing
// character: a little before it, so the report's 80-character code span shows the difference.
const BEFORE_DIFF = 30;
const DIFF_WINDOW = 160;

/** Where two strings first differ, or the shorter one's length. */
function firstDiff(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/**
 * Two differing lines cut to the window around their first differing character, and that character's
 * column (1-based) in the line as printed, when cut. Credentials are masked in the whole lines first: a
 * window that starts inside one would leave out the name that marks it.
 */
function clipPair(rawA: string, rawB: string): { aText: string; bText: string; column?: number } {
  const a = maskSecrets(rawA);
  const b = maskSecrets(rawB);
  if (a.length <= DIFF_WINDOW && b.length <= DIFF_WINDOW) return { aText: a, bText: b };
  const start = Math.max(0, firstDiff(a, b) - BEFORE_DIFF);
  const cut = (s: string): string => `${start > 0 ? "..." : ""}${s.slice(start, start + DIFF_WINDOW)}${s.length > start + DIFF_WINDOW ? "..." : ""}`;
  return { aText: cut(a), bText: cut(b), column: firstDiff(rawA, rawB) + 1 };
}

/** Where the first run that differs from run 1 parts from it, by compared line (1-based). */
export function firstDivergence(runs: { label: string; lines: string[] }[]): Divergence | undefined {
  const first = runs[0];
  if (!first) return undefined;
  for (const other of runs.slice(1)) {
    const n = Math.max(first.lines.length, other.lines.length);
    for (let i = 0; i < n; i++) {
      if (first.lines[i] !== other.lines[i]) {
        return { a: first.label, b: other.label, line: i + 1, ...clipPair(first.lines[i] ?? "(no line)", other.lines[i] ?? "(no line)") };
      }
    }
  }
  return undefined;
}

/** "a", "a and b", or "a, b, and c". */
function listOf(items: string[]): string {
  return items.length < 3 ? items.join(" and ") : `${items.slice(0, -1).join(", ")}, and ${items.at(-1)}`;
}

/** Why listed files were not compared, or undefined when every one was. */
function filesReason(files: FileProblem[]): string | undefined {
  const missing = files.filter((f) => f.problem === "missing").map((f) => f.path);
  if (missing.length) {
    return `${listOf(missing)} did not exist after any run, so ${missing.length === 1 ? "it was" : "they were"} not compared. Check the ${missing.length === 1 ? "path" : "paths"}.`;
  }
  const unchanged = files.filter((f) => f.problem === "unchanged").map((f) => f.path);
  if (unchanged.length) {
    const one = unchanged.length === 1;
    return `${listOf(unchanged)} did not change during any run, so ${one ? "it was" : "they were"} not compared. The command may not write ${one ? "it" : "them"}. Check the ${one ? "path" : "paths"}.`;
  }
  return undefined;
}

/**
 * The verdict for a set of runs. Different output is nondeterministic. Matching output counts as
 * deterministic only when the comparison saw all of it and every run ended with the expected exit code.
 * A run that fails, times out, or is killed may stop before the part being compared; output cut at the
 * size limit, or a listed file no run wrote, was never compared. Matching output then proves nothing.
 */
export function judgeRuns(
  runs: ComparedRun[],
  opts: { match?: boolean; expectExit?: number; files?: FileProblem[] } = {},
): Pick<DeterminismEntry, "verdict" | "reason" | "divergence" | "unexpectedExit"> {
  const divergence = firstDivergence(runs);
  const compared = runs[0]?.lines.length ?? 0;
  // Runs that differ are nondeterministic, even when one of them printed nothing.
  if (divergence) return { verdict: "nondeterministic", reason: `${divergence.a} and ${divergence.b} differ at compared line ${divergence.line}${divergence.column ? `, character ${divergence.column}` : ""}.`, divergence };
  const stopped = runs.find((r) => typeof r.exit === "string");
  if (stopped) {
    return {
      verdict: "inconclusive",
      reason: compared === 0 ? `${stopped.label} ${stopped.exit} before printing anything to compare.` : `The outputs match, but ${stopped.label} ${stopped.exit}, so its output may be cut short.`,
    };
  }
  const first = runs[0];
  const other = runs.find((r) => r.exit !== first?.exit);
  if (first && other) return { verdict: "inconclusive", reason: `The outputs match, but ${first.label} exited with code ${first.exit} and ${other.label} exited with code ${other.exit}.` };
  const files = filesReason(opts.files ?? []);
  if (files) return { verdict: "inconclusive", reason: files };
  const expectExit = opts.expectExit ?? 0;
  if (compared === 0) {
    // A command that failed before printing needs fixing, not a different expected exit code.
    if (first && first.exit !== expectExit) return { verdict: "inconclusive", reason: `Every run exited with code ${first.exit} before printing anything to compare. Read its saved stderr to see why.` };
    const reason = opts.match
      ? "The match pattern found no lines in any run, so nothing was compared."
      : "The command printed nothing to compare. Print a state hash per step, or pass files to hash.";
    return { verdict: "inconclusive", reason };
  }
  const cut = runs.find((r) => r.cut);
  if (cut) {
    return {
      verdict: "inconclusive",
      reason: `The outputs match, but ${cut.label}'s ${cut.cut} passed the ${OUTPUT_LIMIT / (1024 * 1024)} MB limit and was cut, so the rest was not compared. The output is cut before a match pattern applies, so have the command print less, such as one state hash per step, or write its output to a file and hash that file.`,
    };
  }
  const code = first!.exit as number;
  if (code !== expectExit) {
    return {
      verdict: "inconclusive",
      reason: `Every run printed the same output and exited with code ${code}, not ${expectExit}. A run that ends with an unexpected exit code may stop before the part being compared.`,
      unexpectedExit: code,
    };
  }
  const exited = code === 0 ? "" : ` and each exited with code ${code}, as expected`;
  return { verdict: "deterministic", reason: `${runs.length} runs produced identical output${exited} (${compared} compared lines, digest ${digest(first!.lines)}).` };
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

/**
 * A listed file's identity and timestamps, or undefined when it does not exist. Any write changes the
 * change time, so a file whose state never moves was not written by the command. A relative path is
 * from the repo root, where the command runs; an absolute one names the file itself.
 */
function fileState(repo: string, path: string): string | undefined {
  let s;
  try {
    s = statSync(resolve(repo, path));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
  if (s.isDirectory()) throw new Error(`${path} is a folder, not a file. List the files inside it instead.`);
  // A FIFO never ends until a writer closes it, and a device such as /dev/zero never ends: hashing either
  // would hang va or take memory until the system stopped it.
  if (!s.isFile()) throw new Error(`${path} is not a regular file, so va same does not read it. Pass a file the command writes.`);
  return `${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`;
}

/** The most bytes of one listed file va same hashes. */
const FILE_BYTES = 256 * 1024 * 1024;

/** A listed file's sha256, read as a regular file of at most FILE_BYTES, which it may have become since fileState. */
function fileHash(repo: string, path: string): string {
  const read = readFile(resolve(repo, path), FILE_BYTES);
  if (!("bytes" in read)) throw new Error(`${path} ${read.problem}. Pass a regular file the command writes, of at most 256 MB.`);
  return createHash("sha256").update(read.bytes).digest("hex");
}

/** The most runs of each command one comparison makes. va same --times and check_determinism share it. */
export const MAX_TIMES = 1000;

export async function checkDeterminism(repoInput: string, input: DeterminismInput): Promise<DeterminismEntry> {
  const repo = resolve(repoInput);
  if (!input.commands.length) throw new Error("Pass at least one command.");
  if (input.times !== undefined && !(Number.isInteger(input.times) && input.times >= 1 && input.times <= MAX_TIMES)) {
    throw new Error(`times must be a whole number from 1 to ${MAX_TIMES}.`);
  }
  const times = input.times ?? (input.commands.length === 1 ? 3 : 1);
  if (input.commands.length * times < 2) throw new Error("Need at least two runs to compare. Raise times or pass a second command.");
  if (input.expectExit !== undefined && !Number.isInteger(input.expectExit)) throw new Error("expectExit must be a whole number.");
  const match = input.match ? new RegExp(input.match) : undefined;
  const ignore = (input.ignore ?? []).map((r) => new RegExp(r));
  const budgetMs = input.commands.length * times * (input.timeoutSeconds ?? 600) * 1000;
  // Registered while it runs, as va run is, so it never compares the output of a can-fail break.
  return guardCheckRun(repo, { what: `va same ${input.name ?? input.commands.join(" vs ")}`, budgetMs }, () => compareRuns(repo, input, times, match, ignore));
}

async function compareRuns(repo: string, input: DeterminismInput, times: number, match: RegExp | undefined, ignore: RegExp[]): Promise<DeterminismEntry> {
  const start = currentRun(repo);
  const startedIn = start.runId;
  // The result is evidence for the code the first run started on, even if HEAD or the files change meanwhile.
  const code = entryCode(checkedOut(repo));
  const name = input.name ?? input.commands.join(" vs ");
  const files = input.files ?? [];
  // Each listed file's state before the first run, then after the latest one.
  const last = new Map(files.map((f) => [f, fileState(repo, f)]));
  const seen = new Set<string>();
  const written = new Set<string>();

  // Each run's output is saved as soon as it finishes, so only its compared lines stay in memory.
  const done: { label: string; command: string; lines: string[]; saved: OutputSummary; cut: string }[] = [];
  for (const [ci, command] of input.commands.entries()) {
    for (let i = 0; i < times; i++) {
      const label = input.commands.length > 1 ? `command ${ci + 1} run ${i + 1}` : `run ${i + 1}`;
      const result = await runCommand(command, { cwd: repo, timeoutMs: (input.timeoutSeconds ?? 600) * 1000 });
      const lines = normalizeOutput(result.stdout + (input.includeStderr ? `\n${result.stderr}` : ""), match, ignore);
      for (const f of files) {
        const state = fileState(repo, f);
        if (state !== undefined) seen.add(f);
        if (state !== last.get(f)) written.add(f);
        last.set(f, state);
        lines.push(state === undefined ? `file ${f} missing` : `file ${f} sha256 ${fileHash(repo, f)}`);
      }
      const saved = saveOutputs(start, `${name} ${label}`, result);
      const cut = [result.stdoutTruncated ? "stdout" : "", input.includeStderr && result.stderrTruncated ? "stderr" : ""].filter(Boolean).join(" and ");
      done.push({ label, command, lines, saved, cut });
    }
  }

  const fileProblems: FileProblem[] = files.flatMap((path): FileProblem[] =>
    !seen.has(path) ? [{ path, problem: "missing" }] : !written.has(path) ? [{ path, problem: "unchanged" }] : [],
  );
  // The run may have been closed while the commands ran; the result goes to the run that is current now,
  // and the saved outputs move there with it. Output file names are random, so the move never replaces one.
  return addEntryToCurrentRun(repo, (run): DeterminismEntry => {
    const runs: DeterminismEntry["runs"] = [];
    const compared: ComparedRun[] = [];
    for (const { label, command, lines, saved, cut } of done) {
      if (run.dir !== start.dir) for (const p of [saved.stdout, saved.stderr]) renameSync(join(start.dir, p), join(run.dir, p));
      runs.push({ label, command, digest: digest(lines), lines: lines.length, result: saved });
      compared.push({ label, lines, exit: exitOf(saved), ...(cut ? { cut } : {}) });
    }
    const { verdict, reason, divergence, unexpectedExit } = judgeRuns(compared, { match: Boolean(match), expectExit: input.expectExit, files: fileProblems });
    return {
      type: "determinism",
      id: newEntryId(),
      at: new Date().toISOString(),
      ...code,
      name,
      commands: input.commands,
      runs,
      verdict,
      reason,
      divergence,
      ...(input.expectExit ? { expectExit: input.expectExit } : {}),
      ...(unexpectedExit !== undefined ? { unexpectedExit } : {}),
      ...(run.runId !== startedIn ? { startedIn } : {}),
    };
  }).entry;
}
