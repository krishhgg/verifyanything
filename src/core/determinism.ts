import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, realpathSync, renameSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { addEntryToCurrentRun, checkedOut, currentRun, entryCode, newEntryId, saveOutputs, type DeterminismEntry, type OutputSummary } from "./evidence.js";
import { killRunningCommands, OUTPUT_LIMIT, runCommand } from "./exec.js";
import { withManagedLauncherPath } from "../setup/copy.js";
import { readFile } from "./files.js";
import { createDetachedWorktree, gitTopLevel, isGitRepo, removeTempDir, removeWorktree, resolveRef, unsetGitRepoEnv } from "./git.js";
import { guardCheckRun } from "./canFail.js";
import { findSecrets, maskSecrets } from "./secrets.js";

export interface DeterminismInput {
  commands: string[];
  /** Runs per command (and per side with againstRef). Defaults to 3 for a single local command, and 1 otherwise. */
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
  /**
   * Compare the command(s) in the current working tree against a clean temporary git worktree
   * checked out at this ref (for example `main`). Useful for differential testing a refactor.
   */
  againstRef?: string;
}

/** One run as the comparison sees it. */
export interface ComparedRun {
  label: string;
  lines: string[];
  /** Display-safe lines with credentials masked from the original lines before any `--match` capture stripped key names. */
  maskedLines?: string[];
  /** True when this run executed inside the temporary `--against <ref>` base worktree. */
  base?: boolean;
  /** The exit code, or why there is none: "timed out", "was killed by SIGKILL", "could not start". */
  exit: number | string;
  /** The compared stream that passed the output limit and was cut: "stdout", "stderr", or both. */
  cut?: string;
}

/** A listed file the runs did not let the comparison read: missing after every run, or never written by one. */
export interface FileProblem {
  path: string;
  problem: "missing" | "unchanged";
  /** Set when comparing against another ref and only one side left the file unchanged. */
  side?: string;
}

/**
 * Splits `normText` (LF-normalized) into raw lines paired with secret-masked lines computed from
 * whole-output credential spans so multiline secrets (such as YAML `name: API_KEY\nvalue: ...` or PEM
 * blocks) are masked before any per-line `--match` capture extraction runs.
 */
function maskLinesWithSpans(normText: string): { raw: string; masked: string }[] {
  const spans = findSecrets(normText);
  const out: { raw: string; masked: string }[] = [];
  let lineStart = 0;
  let k = 0;
  while (lineStart <= normText.length) {
    const nl = normText.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? normText.length : nl;
    const raw = normText.slice(lineStart, lineEnd);
    while (k < spans.length && spans[k]!.end <= lineStart) k++;
    let masked = raw;
    if (k < spans.length && spans[k]!.start < lineEnd) {
      let buf = "";
      let at = lineStart;
      for (let j = k; j < spans.length && spans[j]!.start < lineEnd; j++) {
        const s = spans[j]!;
        if (s.start > at) buf += normText.slice(at, s.start);
        buf += s.by ?? "***";
        at = Math.min(s.end, lineEnd);
      }
      if (at < lineEnd) buf += normText.slice(at, lineEnd);
      masked = buf;
    }
    out.push({ raw, masked });
    if (nl === -1) break;
    lineStart = nl + 1;
  }
  return out;
}

/**
 * Extracts normalized compared lines alongside secret-masked display lines.
 * Masking runs on the complete output before `--match` capture extraction so neither single-line
 * (`API_KEY=(.+)`) nor multiline (`name: API_KEY\nvalue: (.+)`) captures can leak credentials.
 */
function normalizeLines(text: string, match?: RegExp, ignore: RegExp[] = []): { value: string; masked: string }[] {
  const cleanMatch = match ? new RegExp(match.source, match.flags.replace(/[gy]/g, "")) : undefined;
  const normText = text.replace(/\r\n/g, "\n");
  const out: { value: string; masked: string }[] = [];
  for (const { raw, masked: rawMasked } of maskLinesWithSpans(normText)) {
    // trimEnd, not /\s+$/, which takes quadratic time on a long run of spaces before the line's last word.
    const line = raw.trimEnd();
    if (ignore.some((re) => re.test(line))) continue;
    const maskedLine = rawMasked.trimEnd();
    if (cleanMatch) {
      const m = cleanMatch.exec(line);
      if (!m) continue;
      const value = m[1] ?? m[0];
      let masked: string;
      if (maskedLine === line) {
        masked = maskSecrets(value);
      } else {
        const mm = cleanMatch.exec(maskedLine);
        masked = mm ? maskSecrets(mm[1] ?? mm[0]) : maskedLine;
      }
      out.push({ value, masked });
    } else if (line !== "") {
      out.push({ value: line, masked: maskedLine });
    }
  }
  return out;
}

/** The lines a run is compared on: trailing whitespace and ignored lines dropped, then `match` captures or non-blank lines. */
export function normalizeOutput(text: string, match?: RegExp, ignore: RegExp[] = []): string[] {
  return normalizeLines(text, match, ignore).map((l) => l.value);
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
  const diffAt = firstDiff(a, b);
  const start = Math.max(0, diffAt - BEFORE_DIFF);
  const cut = (s: string): string => `${start > 0 ? "..." : ""}${s.slice(start, start + DIFF_WINDOW)}${s.length > start + DIFF_WINDOW ? "..." : ""}`;
  return { aText: cut(a), bText: cut(b), column: diffAt + 1 };
}

/** Where the first run that differs from run 1 parts from it, by compared line (1-based). */
export function firstDivergence(runs: { label: string; lines: string[]; maskedLines?: string[] }[]): Divergence | undefined {
  const first = runs[0];
  if (!first) return undefined;
  for (const other of runs.slice(1)) {
    const n = Math.max(first.lines.length, other.lines.length);
    for (let i = 0; i < n; i++) {
      if (first.lines[i] !== other.lines[i]) {
        const dispA = first.maskedLines ? (first.maskedLines[i] ?? "(no line)") : (first.lines[i] ?? "(no line)");
        const dispB = other.maskedLines ? (other.maskedLines[i] ?? "(no line)") : (other.lines[i] ?? "(no line)");
        return { a: first.label, b: other.label, line: i + 1, ...clipPair(dispA, dispB) };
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
  const unchangedAll = files.filter((f) => f.problem === "unchanged" && !f.side).map((f) => f.path);
  if (unchangedAll.length) {
    const one = unchangedAll.length === 1;
    return `${listOf(unchangedAll)} did not change during any run, so ${one ? "it was" : "they were"} not compared. The command may not write ${one ? "it" : "them"}. Check the ${one ? "path" : "paths"}.`;
  }
  const firstSide = files.find((f) => f.problem === "unchanged" && f.side)?.side;
  if (firstSide) {
    const unchangedSide = files.filter((f) => f.problem === "unchanged" && f.side === firstSide).map((f) => f.path);
    const one = unchangedSide.length === 1;
    return `${listOf(unchangedSide)} did not change during any run on ${firstSide}, so ${one ? "it was" : "they were"} not compared. The command on ${firstSide} may not write ${one ? "it" : "them"}. Check the ${one ? "path" : "paths"}.`;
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
  opts: { match?: boolean; expectExit?: number; files?: FileProblem[]; againstRef?: string; extraDivergence?: Divergence } = {},
): Pick<DeterminismEntry, "verdict" | "reason" | "divergence" | "unexpectedExit"> {
  const divergence = firstDivergence(runs) ?? opts.extraDivergence;
  const compared = runs[0]?.lines.length ?? 0;
  const expectExit = opts.expectExit ?? 0;
  // A run that timed out, was killed by a signal, or failed to start never finished, so its partial
  // or empty output cannot establish nondeterminism or a real differential mismatch.
  const stopped = runs.find((r) => typeof r.exit === "string");
  if (stopped) {
    return {
      verdict: "inconclusive",
      reason: divergence
        ? `${stopped.label} ${stopped.exit}, so its output was cut short and could not be compared reliably.`
        : compared === 0
          ? `${stopped.label} ${stopped.exit} before printing anything to compare.`
          : `The outputs match, but ${stopped.label} ${stopped.exit}, so its output may be cut short.`,
    };
  }
  // In differential mode (--against <ref>), if one side exited as expected while the other side exited
  // unexpectedly (especially on the base worktree, which holds only git-tracked files and lacks gitignored
  // dependencies/builds, or with empty output), report inconclusive with both exit codes rather than a misleading
  // "printed (no line)" content diff.
  if (opts.againstRef) {
    const okRun = runs.find((r) => r.exit === expectExit);
    const badRun = runs.find((r) => typeof r.exit === "number" && r.exit !== expectExit);
    if (okRun && badRun) {
      const isBaseSide = Boolean(badRun.base) || badRun.label === opts.againstRef || badRun.label.startsWith(`${opts.againstRef} `);
      if (isBaseSide || badRun.lines.length === 0) {
        const hint = isBaseSide
          ? " The temporary worktree holds only git-tracked files, so commands that rely on gitignored files (such as node_modules, build output, or .venv) may fail there."
          : "";
        return {
          verdict: "inconclusive",
          reason: `${badRun.label} exited with code ${badRun.exit} (expected ${expectExit}) while ${okRun.label} exited with code ${okRun.exit}.${hint}`,
        };
      }
    }
  }
  // Runs that differ are nondeterministic, even when one of them printed nothing.
  if (divergence) return { verdict: "nondeterministic", reason: `${divergence.a} and ${divergence.b} differ at compared line ${divergence.line}${divergence.column ? `, character ${divergence.column}` : ""}.`, divergence };
  const first = runs[0];
  const other = runs.find((r) => r.exit !== first?.exit);
  if (first && other) return { verdict: "inconclusive", reason: `The outputs match, but ${first.label} exited with code ${first.exit} and ${other.label} exited with code ${other.exit}.` };
  const files = filesReason(opts.files ?? []);
  if (files) return { verdict: "inconclusive", reason: files };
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
  const scope = opts.againstRef ? ` (working tree against ${opts.againstRef})` : "";
  return { verdict: "deterministic", reason: `${runs.length} runs${scope} produced identical output${exited} (${compared} compared lines, digest ${digest(first!.lines)}).` };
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
 * change time, so a file whose state never moves was not written by the command.
 */
function fileState(target: string, displayPath: string): string | undefined {
  let s;
  try {
    s = statSync(target, { bigint: true });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
  if (s.isDirectory()) throw new Error(`${displayPath} is a folder, not a file. List the files inside it instead.`);
  // A FIFO never ends until a writer closes it, and a device such as /dev/zero never ends: hashing either
  // would hang va or take memory until the system stopped it.
  if (!s.isFile()) throw new Error(`${displayPath} is not a regular file, so va same does not read it. Pass a file the command writes.`);
  return `${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;
}

/** The most bytes of one listed file va same hashes. */
const FILE_BYTES = 256 * 1024 * 1024;

/** A listed file's sha256, read as a regular file of at most FILE_BYTES, which it may have become since fileState. */
function fileHash(target: string, displayPath: string): string {
  const read = readFile(target, FILE_BYTES);
  if (!("bytes" in read)) throw new Error(`${displayPath} ${read.problem}. Pass a regular file the command writes, of at most 256 MB.`);
  return createHash("sha256").update(read.bytes).digest("hex");
}

function optionalFileHash(target: string): string | undefined {
  const read = readFile(target, FILE_BYTES);
  return "bytes" in read ? createHash("sha256").update(read.bytes).digest("hex") : undefined;
}

/** OS-native realpath resolution; returns undefined when resolution fails so containment checks fail closed. */
function tryRealNative(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch {
    return undefined;
  }
}

function real(path: string): string {
  return tryRealNative(path) ?? path;
}

/** Component-aware containment check: true when `target` is `folder` or inside it. */
function isWithin(folder: string, target: string): boolean {
  const rel = relative(folder, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

const activeWorktrees = new Set<() => void>();
const STOP_SIGNALS: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };

function cleanupAllWorktrees(): void {
  for (const clean of [...activeWorktrees]) {
    activeWorktrees.delete(clean);
    try {
      clean();
    } catch {
      // Best-effort cleanup during exit or signal handling.
    }
  }
}

function detachWorktreeHandlers(): void {
  process.removeListener("exit", cleanupAllWorktrees);
  for (const s of STOP_SIGNALS) process.removeListener(s, onWorktreeSignal);
}

function onWorktreeSignal(signal: NodeJS.Signals): void {
  killRunningCommands();
  cleanupAllWorktrees();
  detachWorktreeHandlers();
  // If another listener besides exec.ts's onSignal is registered (e.g. can-fail's restore handler),
  // let it finish its own cleanup and exit. Otherwise terminate with this signal as Node would have.
  if (process.listeners(signal).some((fn) => fn.name !== "onSignal")) return;
  if (process.platform === "win32") process.exit(SIGNAL_EXIT[signal] ?? 1);
  process.kill(process.pid, signal);
}

function registerWorktreeCleanup(clean: () => void): () => void {
  if (activeWorktrees.size === 0) {
    process.on("exit", cleanupAllWorktrees);
    for (const s of STOP_SIGNALS) process.on(s, onWorktreeSignal);
  }
  let done = false;
  const onceClean = (): void => {
    if (done) return;
    done = true;
    activeWorktrees.delete(onceClean);
    if (activeWorktrees.size === 0) detachWorktreeHandlers();
    clean();
  };
  activeWorktrees.add(onceClean);
  return onceClean;
}

function runLabel(side: string | undefined, ci: number, cmdCount: number, runIndex: number, times: number): string {
  if (side === undefined) {
    return cmdCount > 1 ? `command ${ci + 1} run ${runIndex + 1}` : `run ${runIndex + 1}`;
  }
  const base = cmdCount > 1 ? `command ${ci + 1} (${side})` : side;
  return times > 1 ? `${base} run ${runIndex + 1}` : base;
}

/** The most runs of each command one comparison makes. va same --times and check_determinism share it. */
export const MAX_TIMES = 1000;

interface ResolvedAgainst {
  ref: string;
  commit: string;
  gitRoot: string;
  repoSubdir: string;
}

export async function checkDeterminism(repoInput: string, input: DeterminismInput): Promise<DeterminismEntry> {
  const repo = resolve(repoInput);
  if (!input.commands.length) throw new Error("Pass at least one command.");
  if (input.times !== undefined && !(Number.isInteger(input.times) && input.times >= 1 && input.times <= MAX_TIMES)) {
    throw new Error(`times must be a whole number from 1 to ${MAX_TIMES}.`);
  }
  let against: ResolvedAgainst | undefined;
  if (input.againstRef !== undefined) {
    if (!input.againstRef.trim()) throw new Error("againstRef must name a git ref, such as main.");
    if (!isGitRepo(repo)) throw new Error("againstRef needs a git repository.");
    const commit = resolveRef(repo, input.againstRef);
    if (!commit) throw new Error(`Could not resolve "${input.againstRef}".`);
    const gitRoot = gitTopLevel(repo);
    if (!gitRoot) throw new Error("againstRef needs a git repository.");
    const realGitRoot = real(gitRoot);
    const realRepoPath = real(repo);
    const repoSubdir = isWithin(realGitRoot, realRepoPath) ? relative(realGitRoot, realRepoPath) : "";
    against = { ref: input.againstRef, commit, gitRoot, repoSubdir };
  }
  const sideCount = against ? 2 : 1;
  const times = input.times ?? (input.commands.length * sideCount === 1 ? 3 : 1);
  if (input.commands.length * sideCount * times < 2) throw new Error("Need at least two runs to compare. Raise times or pass a second command.");
  if (input.expectExit !== undefined && !Number.isInteger(input.expectExit)) throw new Error("expectExit must be a whole number.");
  const match = input.match ? new RegExp(input.match) : undefined;
  const ignore = (input.ignore ?? []).map((r) => new RegExp(r));
  const budgetMs = input.commands.length * sideCount * times * (input.timeoutSeconds ?? 600) * 1000;
  const what = `va same ${input.name ?? input.commands.join(" vs ")}${against ? ` against ${against.ref}` : ""}`;
  // Registered while it runs, as va run is, so it never compares the output of a can-fail break.
  return guardCheckRun(repo, { what, budgetMs }, () => compareRuns(repo, input, times, match, ignore, against));
}

async function compareRuns(
  repo: string,
  input: DeterminismInput,
  times: number,
  match: RegExp | undefined,
  ignore: RegExp[],
  against?: ResolvedAgainst,
): Promise<DeterminismEntry> {
  const start = currentRun(repo);
  const startedIn = start.runId;
  // The result is evidence for the code the first run started on, even if HEAD or the files change meanwhile.
  const code = entryCode(checkedOut(repo));
  const name = input.name ?? input.commands.join(" vs ");
  const files = input.files ?? [];
  const treeRoot = against ? against.gitRoot : repo;
  const realTreeRoot = real(treeRoot);
  const realRepo = real(repo);

  const resolveFile = (sideTreeRoot: string, f: string): { path: string; inTree: boolean } => {
    const absInRepo = resolve(repo, f);
    let rel: string | undefined = isWithin(treeRoot, absInRepo) ? relative(treeRoot, absInRepo) : undefined;
    if (rel === undefined) {
      const absInRealRepo = resolve(realRepo, f);
      if (isWithin(realTreeRoot, absInRealRepo)) rel = relative(realTreeRoot, absInRealRepo);
    }
    return rel !== undefined ? { path: resolve(sideTreeRoot, rel), inTree: true } : { path: absInRepo, inTree: false };
  };

  let cleanupWorktree: (() => void) | undefined;
  let realWorktreeDir: string | undefined;
  type Side = { name: string | undefined; cwd: string; treeRoot: string; isWorktree: boolean; seen: Set<string>; written: Set<string> };
  const sides: Side[] = [];

  try {
    if (against) {
      const tempParent = real(mkdtempSync(join(tmpdir(), "va-same-")));
      const worktreeDir = join(tempParent, "worktree");
      cleanupWorktree = registerWorktreeCleanup(() => {
        removeWorktree(against.gitRoot, worktreeDir);
        removeTempDir(tempParent);
      });
      createDetachedWorktree(against.gitRoot, worktreeDir, against.commit);
      realWorktreeDir = tryRealNative(worktreeDir);
      if (!realWorktreeDir) throw new Error(`Could not resolve temporary worktree at "${worktreeDir}".`);
      const worktreeCwd = against.repoSubdir ? join(worktreeDir, against.repoSubdir) : worktreeDir;
      if (against.repoSubdir) {
        if (!statSync(worktreeCwd, { throwIfNoEntry: false })?.isDirectory()) {
          throw new Error(`Folder "${against.repoSubdir}" does not exist at "${against.ref}".`);
        }
        const realWorktreeCwd = tryRealNative(worktreeCwd);
        if (!realWorktreeCwd || !isWithin(realWorktreeDir, realWorktreeCwd)) {
          throw new Error(`Folder "${against.repoSubdir}" at "${against.ref}" points outside the temporary worktree through a symbolic link, so va will not run commands there.`);
        }
      }
      sides.push(
        { name: against.ref, cwd: worktreeCwd, treeRoot: worktreeDir, isWorktree: true, seen: new Set(), written: new Set() },
        { name: "working tree", cwd: repo, treeRoot, isWorktree: false, seen: new Set(), written: new Set() },
      );
    } else {
      sides.push({ name: undefined, cwd: repo, treeRoot, isWorktree: false, seen: new Set(), written: new Set() });
    }

    // Validate every listed file on every tree before running any command, rejecting folders, FIFOs, and devices.
    const checked = new Set<string>();
    for (const side of sides) {
      for (const f of files) {
        const target = resolveFile(side.treeRoot, f);
        if (checked.has(target.path)) continue;
        checked.add(target.path);
        const state = fileState(target.path, f);
        // Freshly checked-out files in the disposable worktree can share the same coarse timestamp tick as
        // a fast command that overwrites them immediately; shift only regular files whose real path stays
        // inside the temporary worktree (never following symlinked parent folders to external files).
        const realTarget = side.isWorktree && target.inTree ? tryRealNative(target.path) : undefined;
        if (
          state !== undefined &&
          side.isWorktree &&
          target.inTree &&
          realWorktreeDir &&
          lstatSync(target.path, { throwIfNoEntry: false })?.isFile() &&
          realTarget !== undefined &&
          isWithin(realWorktreeDir, realTarget)
        ) {
          try {
            const earlier = Date.now() / 1000 - 2;
            utimesSync(target.path, earlier, earlier);
          } catch {
            // Best-effort on read-only files.
          }
        }
      }
    }

    // Each run's output is saved as soon as it finishes, so only its compared lines stay in memory.
    const done: { sideIndex: number; label: string; command: string; outputLines: string[]; maskedOutputLines: string[]; fileLines: { path: string; line: string }[]; saved: OutputSummary; cut: string }[] = [];
    for (const [sideIndex, side] of sides.entries()) {
      // Snapshot this side's files right before its commands run so a previous side's write to a shared
      // target (for example via symlinks in both trees to the same external file) never credits this side.
      const sideLast = new Map<string, { stat: string; hash?: string } | undefined>();
      for (const f of files) {
        const target = resolveFile(side.treeRoot, f);
        if (sideLast.has(target.path)) continue;
        const state = fileState(target.path, f);
        sideLast.set(target.path, state === undefined ? undefined : { stat: state, hash: optionalFileHash(target.path) });
      }
      for (const [ci, command] of input.commands.entries()) {
        for (let i = 0; i < times; i++) {
          const label = runLabel(side.name, ci, input.commands.length, i, times);
          const result = await runCommand(command, {
            cwd: side.cwd,
            timeoutMs: (input.timeoutSeconds ?? 600) * 1000,
            env: withManagedLauncherPath(side.isWorktree ? unsetGitRepoEnv() : undefined),
          });
          const normalized = normalizeLines(result.stdout + (input.includeStderr ? `\n${result.stderr}` : ""), match, ignore);
          const outputLines = normalized.map((l) => l.value);
          const maskedOutputLines = normalized.map((l) => l.masked);
          const fileLines: { path: string; line: string }[] = [];
          // Sample each unique target path once per run and defer updating sideLast until every alias
          // (such as "out" and "./out") has been checked against the pre-run snapshot.
          const sampled = new Map<string, { state: string | undefined; hash: string | undefined }>();
          for (const f of files) {
            const target = resolveFile(side.treeRoot, f);
            let cur = sampled.get(target.path);
            if (!cur) {
              const state = fileState(target.path, f);
              const hash = state === undefined ? undefined : fileHash(target.path, f);
              cur = { state, hash };
              sampled.set(target.path, cur);
            }
            const prev = sideLast.get(target.path);
            if (cur.state !== undefined) side.seen.add(f);
            const changed =
              cur.state !== prev?.stat ||
              (cur.hash !== undefined && prev?.hash !== undefined && cur.hash !== prev.hash);
            if (changed) side.written.add(f);
            fileLines.push({ path: f, line: cur.state === undefined ? `file ${f} missing` : `file ${f} sha256 ${cur.hash}` });
          }
          for (const [p, cur] of sampled) {
            sideLast.set(p, cur.state === undefined ? undefined : { stat: cur.state, hash: cur.hash });
          }
          // Mask the complete combined output before truncating to the 30-line tail so multiline
          // credentials whose header line falls above the tail cannot leak, while raw logs stay local.
          const saved = saveOutputs(start, `${name} ${label}`, result, { maskTail: true });
          const cut = [result.stdoutTruncated ? "stdout" : "", input.includeStderr && result.stderrTruncated ? "stderr" : ""].filter(Boolean).join(" and ");
          done.push({ sideIndex, label, command, outputLines, maskedOutputLines, fileLines, saved, cut });
        }
      }
    }

    const fileProblems: FileProblem[] = [];
    const staleBySide = sides.map(() => new Set<string>());
    for (const path of files) {
      const seenAny = sides.some((s) => s.seen.has(path));
      if (!seenAny) {
        fileProblems.push({ path, problem: "missing" });
        continue;
      }
      const writtenAny = sides.some((s) => s.written.has(path));
      if (!writtenAny) {
        fileProblems.push({ path, problem: "unchanged" });
        for (const set of staleBySide) set.add(path);
        continue;
      }
      if (against) {
        for (const [si, s] of sides.entries()) {
          if (s.seen.has(path) && !s.written.has(path) && s.name) {
            fileProblems.push({ path, problem: "unchanged", side: s.name });
            staleBySide[si]!.add(path);
          }
        }
      }
    }
    // Pre-existing files that a side never wrote are not command outputs; exclude them from cross-side
    // comparison so differing pre-existing files across two trees report inconclusive rather than a false
    // cross-side divergence, while still comparing runs within any side that DID write the file.
    const unchangedPaths = new Set(fileProblems.filter((p) => p.problem === "unchanged").map((p) => p.path));

    // The run may have been closed while the commands ran; the result goes to the run that is current now,
    // and the saved outputs move there with it. Output file names are random, so the move never replaces one.
    return addEntryToCurrentRun(repo, (run): DeterminismEntry => {
      const runs: DeterminismEntry["runs"] = [];
      const compared: ComparedRun[] = [];
      const perSideRuns: { label: string; lines: string[]; maskedLines: string[] }[][] = sides.map(() => []);
      for (const { sideIndex, label, command, outputLines, maskedOutputLines, fileLines, saved, cut } of done) {
        const sideStale = staleBySide[sideIndex]!;
        const ownFileLines = fileLines.filter((fl) => !sideStale.has(fl.path)).map((fl) => fl.line);
        const crossFileLines = fileLines.filter((fl) => !unchangedPaths.has(fl.path)).map((fl) => fl.line);
        const ownLines = [...outputLines, ...ownFileLines];
        const ownMasked = [...maskedOutputLines, ...ownFileLines.map((l) => maskSecrets(l))];
        const crossLines = [...outputLines, ...crossFileLines];
        const crossMasked = [...maskedOutputLines, ...crossFileLines.map((l) => maskSecrets(l))];
        if (run.dir !== start.dir) for (const p of [saved.stdout, saved.stderr]) renameSync(join(start.dir, p), join(run.dir, p));
        runs.push({ label, command, digest: digest(ownLines), lines: ownLines.length, result: saved });
        compared.push({ label, lines: crossLines, maskedLines: crossMasked, ...(sides[sideIndex]!.isWorktree ? { base: true } : {}), exit: exitOf(saved), ...(cut ? { cut } : {}) });
        perSideRuns[sideIndex]!.push({ label, lines: ownLines, maskedLines: ownMasked });
      }
      let extraDivergence: Divergence | undefined;
      if (unchangedPaths.size) {
        for (const sideRuns of perSideRuns) {
          if (sideRuns.length < 2) continue;
          const d = firstDivergence(sideRuns);
          if (d) {
            extraDivergence = d;
            break;
          }
        }
      }
      const { verdict, reason, divergence, unexpectedExit } = judgeRuns(compared, {
        match: Boolean(match),
        expectExit: input.expectExit,
        files: fileProblems,
        againstRef: against?.ref,
        extraDivergence,
      });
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
        ...(against ? { againstRef: against.ref, againstCommit: against.commit } : {}),
      };
    }).entry;
  } finally {
    cleanupWorktree?.();
  }
}
