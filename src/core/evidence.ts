import { closeSync, constants, type Stats, copyFileSync, existsSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { constants as bufferConstants } from "node:buffer";
import { homedir, hostname, tmpdir } from "node:os";
import { join, resolve, relative, extname, basename, dirname, isAbsolute, posix, sep } from "node:path";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { assertNoBreakOnDisk } from "./canFail.js";
import type { FailureComparison } from "./failureComparison.js";
import { collectDiffChecks, type DiffCheckFile, type DiffChecks } from "./diffChecks.js";
import { fileShare, shareSum } from "./freshness.js";
import { currentBranch, dirtyFiles, hasRawBytes, headCommit, isGitRepo, nameBytes, namePath, treeBlobs, untrackedFiles, worktreeBlobs } from "./git.js";
import { currentPidNs, execGit, pidAlive, realpathNative, tail, type CommandResult, passed } from "./exec.js";
import { artifactKind, HEAD_BYTES, keepingOf, MASK_LIMIT, maskedText, nameRefusal, TOO_LARGE, type Refusal } from "./keep.js";
import { readFile, readFileText } from "./files.js";
import { maskSecrets } from "./secrets.js";
import { isVerifyState, VERIFY_DIR } from "./verifyDir.js";

/** The code checked out at one moment: a commit and branch, and the uncommitted changes on top of them. */
export interface Checkout {
  head?: string;
  branch?: string;
  /** How many files had uncommitted changes, outside .verify/. */
  dirtyFiles: number;
  /** A fingerprint of those changes, so two moments with the same count can still be told apart. Absent when there were none. */
  changes?: string;
  /**
   * How many uncommitted submodules have a name that is not UTF-8. va cannot run git in a folder it cannot
   * name as text, so it cannot see whether one changed. Absent when there are none.
   */
  unreadable?: number;
  /** A fingerprint of the files on disk that a check's result can depend on (see filesOf). Absent outside git. */
  code?: string;
  /** The notes for agents on disk, each path with its mode and blob id (see isAgentNote). */
  notes?: Record<string, string>;
  /**
   * The untracked files git does not ignore, other than notes, each path with its mode and blob id, kept
   * apart from `code` so the run's outputs can be left out (see freshness.ts). Absent past UNTRACKED_KEPT
   * files, when they all count in `code`.
   */
  untrackedBlobs?: Record<string, string>;
  /**
   * The fingerprint a va from before fingerprint sums recorded: one sha256 over every file `code` counts
   * and every untracked file. A result that carries one is judged by it.
   */
  oldCode?: string;
  /** For a report: the untracked files the run's commands wrote while they ran (EntryBase.wrote). Results are judged without them. */
  outputs?: string[];
  /** code and notes for the files the commit holds, so the report can tell results on uncommitted files. */
  base?: string;
  baseNotes?: Record<string, string>;
  /** For each registered check with results in the run, the definition its results and proofs are judged by (see freshness.ts). */
  checks?: Record<string, CheckShape>;
  /** Test and check files changed in the diff, for the report's changed-tests visibility section. */
  diffChecks?: DiffChecks;
}

export type { DiffCheckFile, DiffChecks };

/** What decides whether a registered check's result or proof is still about the check: see freshness.ts. */
export interface CheckShape {
  command: string;
  covers: string[];
  expect?: string;
  reproduces?: string;
  lane?: string;
  bounds?: string;
  timeoutSeconds?: number;
}

export interface RunInfo extends Checkout {
  runId: string;
  repo: string;
  dir: string;
  startedAt: string;
  /** Set once the run is closed: when, and the code its report named then. A closed run's report keeps naming that code. */
  closed?: Checkout & { at: string };
  /** The run that va report --close closed when it started this one. Publishing falls back to it while this run is empty. */
  after?: string;
  /** Proof that va made this run in this repository: see sealOf. */
  seal?: string;
}

/**
 * A path as evidence stores it: separated by `/` on every OS. Reports and GitHub links read these
 * paths, and GitHub needs `/`. Node's file functions accept `/` on Windows too.
 */
function storedPath(nativePath: string): string {
  return nativePath.split(sep).join("/");
}

export interface OutputSummary {
  passed: boolean;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  spawnError?: string;
  durationMs: number;
  /** Paths relative to the run directory, separated by `/`. */
  stdout: string;
  stderr: string;
  tail: string;
}

interface EntryBase {
  id: string;
  at: string;
  /**
   * The commit checked out when the command started, or when the entry was saved for one that runs no
   * command. A run can span commits. Notes have none.
   */
  head?: string;
  /**
   * How many files had uncommitted changes, outside .verify/, at that moment. Absent when there were none.
   * A result with uncommitted changes is not evidence for `head` alone.
   */
  dirty?: number;
  /** A fingerprint of those uncommitted changes, so the report can tell when they changed after the result. */
  changes?: string;
  /** The files the command started on, as Checkout.code, Checkout.notes, and Checkout.untrackedBlobs keep them. */
  code?: string;
  notes?: Record<string, string>;
  untrackedBlobs?: Record<string, string>;
  /** The untracked files the command created or changed while it ran: its outputs, as a test report or a screenshot. */
  wrote?: string[];
  /**
   * The check's covers when the entry was saved. A file they named still counts for this result after the
   * covers change (see freshness.ts), so an edit to checks.json cannot make a stale result current.
   */
  covers?: string[];
}

export interface CheckEntry extends EntryBase {
  type: "check";
  name: string;
  checkId?: string;
  lane?: string;
  command: string;
  result: OutputSummary;
  /** A test runner reported no tests, even though the command succeeded. */
  noTests?: string;
  /** Runner counts alone leave it unclear whether any test ran. */
  unconfirmedTests?: true;
  /** The runner summary may be missing from a successful command's captured output. */
  incompleteOutput?: true;
  /** A strict decision that must stay with the command even if the run is closed immediately. */
  strictFailure?: string;
  /** For a formal check: the bounds it ran at, such as "2 workers, 3 retries". */
  bounds?: string;
  /** The finding a repro check reproduces. A failure is then the bug showing, not a regression. */
  reproduces?: string;
  /** The failure pattern used to classify a reproduction when it ran. */
  expect?: string;
  /**
   * For a repro check that failed: why the failure is not the bug showing, such as a timeout, or output
   * that misses the check's expect. A failure without it is the bug.
   */
  notReproduced?: string;
  /** The run that was current when the command started, when someone closed it before the result was written. */
  startedIn?: string;
  /** When run with --repeat N (N > 1): total runs, runs that exited 0, runs that reproduced a repro bug, and whether runs disagreed. */
  repeat?: number;
  passes?: number;
  reproduced?: number;
  flaky?: boolean;
  /** Effective per-run timeout in seconds used when this check ran. */
  timeoutSeconds?: number;
}

/** Whether a check's run shows the bug it reproduces: it failed cleanly on every run, not for a reason that says nothing about the bug. */
export function showsBug(e: CheckEntry): boolean {
  return Boolean(e.reproduces) && !e.result.passed && !e.notReproduced && !e.flaky;
}

/** A confirmed reproduction agrees with the check's expectation even when strict mode rejects the bug. */
export function metExpectation(e: CheckEntry): boolean {
  return e.reproduces ? showsBug(e) : !e.flaky && e.result.passed;
}

export function gatePassed(e: CheckEntry): boolean {
  return !e.strictFailure && metExpectation(e);
}

/** For a repro check, the break is a candidate fix: reproduces, does-not-reproduce, and fix-fails replace can-fail, never-fails, and baseline-fails. */
export type CanFailVerdict = "can-fail" | "never-fails" | "baseline-fails" | "inverted" | "wrong-reason" | "flaky" | "no-tests" | "reproduces" | "does-not-reproduce" | "fix-fails" | "error";

export interface CanFailEntry extends EntryBase {
  type: "can-fail";
  name: string;
  checkId?: string;
  command: string;
  verdict: CanFailVerdict;
  /** A filtered break alone does not invalidate a separate proof on the unbroken code. */
  noTestsOn?: "current" | "broken" | "restored";
  /** The proposed fix ran no tests and the original failure did not confirm the known bug. */
  unconfirmedRepro?: true;
  /** Advisory only, when an ordinary check failed here and ran against an earlier revision. */
  comparison?: FailureComparison & { patterns?: string[]; customKeep?: true; afterRestore?: OutputSummary };
  breakDescription: string;
  brokenFiles: string[];
  /** The first unbroken run that failed, or the first one. */
  clean: OutputSummary;
  /** The broken run that decided the verdict: the first that passed or missed `expect`, or the first one. */
  broken?: OutputSummary;
  restored: boolean;
  /** The regular expression every broken run's output had to match. */
  expect?: string;
  /**
   * Why the run that had to fail does not count, for wrong-reason: a load or compile crash quoted from its
   * output, or "timed out after Ns".
   */
  crash?: string;
  /** The unbroken side run once more after the restore. If it fails, an earlier run left state behind. */
  rerun?: OutputSummary;
  /** The finding a repro check reproduces. The break was a candidate fix. */
  reproduces?: string;
  /** The run that was current when can-fail started, when someone closed it before the result was written. */
  startedIn?: string;
  /** With againstRef: untracked files left as they are, which may hold part of the change. */
  untracked?: string[];
  /** How many times each side ran, when more than once. */
  times?: number;
  cleanPasses?: number;
  brokenPasses?: number;
  /** Proof-time lane, bounds, and effective timeout so registry edits to those fields do not inherit old credit. */
  lane?: string;
  bounds?: string;
  timeoutSeconds?: number;
}

export interface DeterminismEntry extends EntryBase {
  type: "determinism";
  name: string;
  commands: string[];
  runs: { label: string; command: string; digest: string; lines: number; result: OutputSummary }[];
  verdict: "deterministic" | "nondeterministic" | "inconclusive";
  reason: string;
  /** aText and bText are cut to the part around the first differing character when the lines are long; column names that character. */
  divergence?: { a: string; b: string; line: number; aText: string; bText: string; column?: number };
  /** The exit code every run had to end with, when it was not 0. */
  expectExit?: number;
  /** Set when the outputs matched and every run ended with this same exit code, but not the expected one. */
  unexpectedExit?: number;
  /** The run that was current when the first command started, when someone closed it before the result was written. */
  startedIn?: string;
  /** When compared against another git ref in a temporary worktree: the ref passed and its resolved commit. */
  againstRef?: string;
  againstCommit?: string;
}

export interface ArtifactEntry extends EntryBase {
  type: "artifact";
  label: string;
  /** Relative to the run directory, separated by `/`. */
  path: string;
  /** The file the bytes came from, after following links: repo-relative and separated by `/`, or absolute for a file outside the repo. */
  source: string;
  kind: "image" | "video" | "text" | "other";
  bytes: number;
  feature?: string;
  proves?: string;
  /** Set when credentials in the file were replaced with *** in the copy kept, as the report masks them. */
  masked?: true;
  /** How many values were replaced. */
  maskedValues?: number;
}

export interface NoteEntry extends EntryBase {
  type: "note";
  kind: "not-verified" | "finding" | "note";
  text: string;
}

export type Entry = CheckEntry | CanFailEntry | DeterminismEntry | ArtifactEntry | NoteEntry;

/**
 * The first of .verify, .verify/runs, and .verify/.gitignore that is a symbolic link, if any. A clone can
 * bring one as a link to a folder or file outside the repo, and every write under it would follow the link.
 */
export function verifyLink(repo: string): string | undefined {
  for (const rel of [VERIFY_DIR, `${VERIFY_DIR}/runs`, `${VERIFY_DIR}/.gitignore`]) {
    try {
      if (lstatSync(join(repo, rel)).isSymbolicLink()) return rel;
    } catch {
      // Missing, or under a file: nothing to follow.
    }
  }
  return undefined;
}

/**
 * .verify or .verify/runs when it is a git submodule's checkout. A repo can ship its run folders that way,
 * and git would then change them on every submodule update, under runs va made here too.
 */
function verifySubmodule(repo: string): string | undefined {
  return [VERIFY_DIR, `${VERIFY_DIR}/runs`].find((rel) => existsSync(join(repo, rel, ".git")));
}

/** Makes .verify/runs and .verify/.gitignore. Refuses when a link would send them, and all evidence, outside the repo. */
export function ensureVerifyDir(repo: string): string {
  const link = verifyLink(repo);
  if (link) throw new Error(`${link} is a symbolic link, so va would write evidence outside the repo. Replace it with a real ${link.endsWith(".gitignore") ? "file" : "folder"}, then rerun.`);
  const sub = verifySubmodule(repo);
  if (sub) {
    throw new Error(
      `${sub} is a git submodule, so its run folders came with the repo instead of from runs va made on this machine, and git can change them. Remove the submodule (git rm ${sub}), then rerun.`,
    );
  }
  const dir = join(repo, VERIFY_DIR);
  mkdirSync(join(dir, "runs"), { recursive: true });
  const gi = join(dir, ".gitignore");
  if (!existsSync(gi)) writeFileSync(gi, "# Evidence from local runs stays out of git. Checks and plans are committed.\nruns/\ncan-fail.lock\n");
  return dir;
}

/** One path of each kind va writes under .verify/runs/. git must ignore every one of them. */
const RUN_PATHS = ["runs/", "runs/CURRENT", "runs/state.lock", "runs/va-probe/run.json", "runs/va-probe/entries/e.json", "runs/va-probe/output/o.stdout.txt", "runs/va-probe/artifacts/a.png", "runs/va-probe/REPORT.md"].map((p) => `${VERIFY_DIR}/${p}`);

/**
 * Refuses to write evidence where git would not ignore it. Command logs and entries keep the full output,
 * which can hold secrets, so they must never reach a commit. A repo can ship its own .verify/.gitignore
 * without runs/, ignore only some files under it, or add a rule such as !runs/ that lets them back in.
 * Asked of git each time, which weighs every ignore file, core.excludesFile and a worktree's own
 * exclude file included.
 */
function assertRunsIgnored(repo: string): void {
  // Without --verbose, git prints only the paths a rule ignores: short paths, never a rule, and a path a
  // ! rule brings back is left out. Every path must come back.
  // Pass the fixed ASCII RUN_PATHS as arguments rather than --stdin: Node's synchronous stdin pipe hangs
  // in network-disabled Linux sandboxes such as Codex workspace-write.
  let out: string;
  let failed: string | undefined;
  try {
    out = execGit(["check-ignore", "--no-index", "--", ...RUN_PATHS], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const { status, stdout, stderr, message } = e as { status?: number; stdout?: unknown; stderr?: unknown; message?: string };
    // Exit 1: none of the paths is ignored. Outside git there is nothing to check. Any other failure refuses.
    if (status === 1 && typeof stdout === "string") out = stdout;
    else if (!isGitRepo(repo)) return;
    else {
      out = "";
      failed = (typeof stderr === "string" && stderr.trim()) || message || "git check-ignore failed";
    }
  }
  const ignored = new Set(out.split(/\r?\n/).filter(Boolean));
  const open = RUN_PATHS.find((p) => !ignored.has(p));
  if (failed) throw new Error(`va could not ask git whether ${VERIFY_DIR}/runs/ is ignored (${failed.split("\n")[0]}), so it records no evidence there. Fix what git reports, then rerun.`);
  if (open) {
    throw new Error(
      `${VERIFY_DIR}/runs/ is not ignored by git, so the command logs va keeps there, which can hold secrets, could be committed. Add the line runs/ to ${VERIFY_DIR}/.gitignore and remove any rule that brings it back, such as !runs/ (git check-ignore -v --no-index ${open} names the rule git uses), then rerun.`,
    );
  }
}

// Two agents can work in one repo, each with its own MCP server, and a person can run va beside them.
// Writes that read a shared file, change it, and save it hold the state lock, so no process saves over
// another's change. specs/state models this protocol.

const STATE_LOCK = "state.lock";
/** How long one live holder may keep the state lock before a waiter gives up and says so. */
const LOCK_TIMEOUT_MS = Number(process.env.VA_LOCK_TIMEOUT_MS) || 10_000;
/** How long a waiter keeps going behind live calls that each hold the lock briefly and take turns. */
const LOCK_WAIT_MS = Number(process.env.VA_LOCK_WAIT_MS) || 5 * 60_000;
/** A lock file with no owner written yet is stale after this long. */
const OWNERLESS_STALE_MS = 5_000;
const heldLocks = new Set<string>();

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** The most a lock file va wrote holds: one line that names its owner. */
const LOCK_BYTES = 64 * 1024;

/**
 * A lock file's text, or undefined when it is gone. va writes each lock as a small regular file, never as
 * a link. A repo can commit a link at a lock's name, and one to /dev/zero or a FIFO would make every va
 * call that reads it take memory or wait forever, so anything else is refused with what to do.
 */
function readLock(path: string): string | undefined {
  const maxAttempts = process.platform === "win32" ? 8 : 3;
  for (let attempt = 1; ; attempt++) {
    let st: Stats;
    try {
      st = lstatSync(path);
    } catch {
      return undefined; // free
    }
    const read = st.isSymbolicLink() ? { problem: "is a symbolic link" } : readFile(path, LOCK_BYTES);
    if ("bytes" in read) return read.bytes.toString("utf8");
    // A regular file that failed to read was most likely released, or released and taken again, after the
    // lstat (or transiently locked by NTFS rename on Windows). Look again: a lock that is gone is free,
    // and one that came back is read afresh.
    if (st.isFile() && attempt < maxAttempts) {
      if (process.platform === "win32") sleepSync(5);
      continue;
    }
    throw new Error(`${path} ${read.problem}, so va did not write it and does not read it. If no agent or va command is working in this repo, delete ${path}, then retry.`);
  }
}

/** Creates the file only if it does not exist. */
function createExclusive(path: string, text: string): boolean {
  let fd: number;
  try {
    fd = openSync(path, "wx");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  return true;
}

/** A lock is stale when its owner's pid is not running on this host, or it never got an owner. */
function lockIsStale(path: string): boolean {
  const text = readLock(path);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return false; // Gone already: not stale, just free.
  }
  if (text === undefined) return false;
  let owner: { pid?: unknown; host?: unknown; pidNs?: unknown } | undefined;
  try {
    owner = JSON.parse(text) as typeof owner;
  } catch {
    owner = undefined;
  }
  if (typeof owner?.pid !== "number") return Date.now() - mtimeMs > OWNERLESS_STALE_MS;
  // A lock from another machine or another Linux PID namespace (e.g. a separate Codex sandbox on the same
  // host) cannot be checked, so it is never broken automatically.
  const ownNs = currentPidNs();
  if (typeof owner.pidNs === "string" && ownNs !== undefined && owner.pidNs !== ownNs) return false;
  // A zombie holder is gone too: a va killed under a parent that never reaps it, such as a shell that exec'd.
  return owner.host === hostname() && !pidAlive(dirname(path), owner.pid);
}

/**
 * Deletes a stale lock. Only the holder of the breaker lock may do it, and it checks again first, so
 * two waiters cannot both break the lock and both get in (specs/state, no-breaker). False when another
 * process holds the breaker, or left it behind when it stopped mid-break: the caller then waits, and
 * times out, as behind a live holder.
 */
function breakStaleLock(path: string, owner: string): boolean {
  const breaker = `${path}.breaker`;
  if (!createExclusive(breaker, owner)) return false;
  try {
    if (lockIsStale(path)) unlinkSync(path);
  } finally {
    unlinkSync(breaker);
  }
  return true;
}

/**
 * Runs fn while holding a lock file of its own, such as one publish per run. It never waits: a live
 * holder makes it throw `busy`. A lock whose owner died is taken over.
 */
export function withFileLock<T>(path: string, busy: string, fn: () => T): T {
  const pidNs = currentPidNs();
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), ...(pidNs ? { pidNs } : {}), at: new Date().toISOString() });
  if (!createExclusive(path, owner)) {
    if (lockIsStale(path)) breakStaleLock(path, owner);
    if (!createExclusive(path, owner)) throw new Error(busy);
  }
  try {
    return fn();
  } finally {
    rmSync(path, { force: true });
  }
}

/** withFileLock for work that awaits: the lock is held until the promise settles. */
export async function withFileLockAsync<T>(path: string, busy: string, fn: () => Promise<T>): Promise<T> {
  const pidNs = currentPidNs();
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), ...(pidNs ? { pidNs } : {}), at: new Date().toISOString() });
  if (!createExclusive(path, owner)) {
    if (lockIsStale(path)) breakStaleLock(path, owner);
    if (!createExclusive(path, owner)) throw new Error(busy);
  }
  try {
    return await fn();
  } finally {
    rmSync(path, { force: true });
  }
}

/**
 * Runs fn while holding .verify/runs/state.lock. Nested calls in one process share the lock.
 *
 * The timeout judges the holder, not the wait: it starts again whenever another call takes the lock, since
 * each holder writes its own owner text. A waiter gives up, and suggests deleting the lock, only when one
 * holder has kept it for LOCK_TIMEOUT_MS. Behind live calls that each hold it briefly it keeps waiting, up
 * to LOCK_WAIT_MS in all, and then says the repo is busy, not that anything is stuck.
 */
export function withStateLock<T>(repoInput: string, fn: () => T): T {
  const dir = join(ensureVerifyDir(resolve(repoInput)), "runs");
  const path = join(dir, STATE_LOCK);
  if (heldLocks.has(path)) return fn();
  // The random id tells two holders apart, even one process taking the lock twice in a millisecond.
  const pidNs = currentPidNs();
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), ...(pidNs ? { pidNs } : {}), at: new Date().toISOString(), id: randomBytes(4).toString("hex") });
  const started = Date.now();
  let holder: string | undefined;
  let since = started;
  for (let wait = 1; !createExclusive(path, owner); wait = Math.min(wait * 2, 50)) {
    // A stale lock is broken at once, unless a breaker is in the way. Then this waits and times out as it
    // does behind a live holder: a breaker left by a process that stopped mid-break never goes by itself.
    const stale = lockIsStale(path);
    if (stale && breakStaleLock(path, owner)) continue;
    const now = Date.now();
    const text = readLock(path);
    if (text !== holder) {
      holder = text;
      since = now;
    } else if (now - since > LOCK_TIMEOUT_MS) {
      let pid: unknown;
      try {
        pid = (JSON.parse(text ?? "") as { pid?: unknown }).pid;
      } catch {
        pid = undefined;
      }
      const who = typeof pid === "number" ? ` (pid ${pid})` : "";
      throw new Error(
        stale
          ? `${path} belongs to a va process${who} that is not running, and ${path}.breaker, left by a va process that stopped while taking the lock over, keeps va from taking it. If no agent or va command is working in this repo, delete ${path} and ${path}.breaker, then retry.`
          : `Another va process${who} has held ${path} for over ${Math.round(LOCK_TIMEOUT_MS / 1000)}s. If no agent or va command is working in this repo, delete ${path} and ${path}.breaker, then retry.`,
      );
    }
    if (now - started > LOCK_WAIT_MS) {
      throw new Error(
        `Other va calls kept ${path} busy for over ${Math.round(LOCK_WAIT_MS / 1000)}s, each holding it briefly, so this call gave up. Nothing is stuck: retry once fewer agents or va commands are working in this repo.`,
      );
    }
    sleepSync(wait);
  }
  heldLocks.add(path);
  try {
    return fn();
  } finally {
    heldLocks.delete(path);
    rmSync(path, { force: true });
  }
}

/**
 * Writes a file whole or not at all: a temp file in runs/ (gitignored, so a crash leaves nothing to
 * commit), then a rename. Readers without the lock see the old file or the new one, never half of one.
 */
export function writeFileAtomic(repoInput: string, path: string, text: string): void {
  const tmp = join(ensureVerifyDir(resolve(repoInput)), "runs", `.${basename(path)}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
  writeFileSync(tmp, text);
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(tmp, path);
      return;
    } catch (e) {
      // Windows refuses to replace a file another process has open for a moment.
      const code = (e as NodeJS.ErrnoException).code;
      if (attempt >= 20 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) {
        rmSync(tmp, { force: true });
        throw e;
      }
      sleepSync(10);
    }
  }
}

// What a run's seal proves, and what it does not.
//
// va seals each run it starts with an HMAC of the run's id and start time, under a key that belongs to this
// person on this machine (in their own state folder, outside every repository), mixed with a random key in
// this clone's git folder and the real path of that folder. A run folder counts as evidence only when its
// seal matches, so a run that came from anywhere else does not count: one committed or shipped in a source
// archive, one in a copy of the repo made with its .git (a tarball, a zip, rsync, cp -r) on another machine
// or by another person, and one copied into another clone or a copy of this one at another path.
//
// The seal does not prove the results in a run are true. It covers the run, not each entry, and anyone who
// can act as this person on this machine can read the key and edit an entry or seal a run of their own.
// It is a mark of where va recorded the run, not a signature someone else could check.

/** The keys that seal runs, by file, read once per process. */
const keyFiles = new Map<string, Buffer>();

/**
 * Where this person's own va state lives: ~/.local/state/verifyanything, or AppData\Local\verifyanything
 * on Windows, in their home folder. Not XDG_STATE_HOME or VA_HOME: an agent starts va's MCP server with only
 * a few environment variables, HOME among them, and the server must find the key the CLI made.
 */
export function userStateDir(): string {
  return process.platform === "win32" ? join(homedir(), "AppData", "Local", "verifyanything") : join(homedir(), ".local", "state", "verifyanything");
}

/** True when creating a missing key file was rejected by a read-only filesystem or sandbox boundary. */
function isReadOnlyCreateError(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === "EROFS" || code === "EACCES" || code === "EPERM";
}

/**
 * Creates `dir` and any missing parent directories one level at a time so an `EROFS`/`EACCES`/`EPERM`
 * failure on an existing read-only ancestor surfaces directly instead of Node's `mkdirSync(..., { recursive: true })`
 * masking it as `ENOENT` on the leaf.
 */
function mkdirParents(dir: string, mode: number): void {
  const missing: string[] = [];
  let cur = dir;
  while (!existsSync(cur)) {
    missing.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (let i = missing.length - 1; i >= 0; i--) {
    try {
      mkdirSync(missing[i]!, { mode });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}

/**
 * Per-user fallback state directory under the OS temp folder, used ONLY when `userStateDir()` does not yet
 * hold `run-seal-key` and cannot be written (for example inside a read-only-$HOME sandbox such as Codex
 * workspace-write). Keyed by uid and a hash of `userStateDir()` so different homes never share a key.
 */
function sandboxUserStateDir(): string {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const homeTag = createHash("sha256").update(userStateDir()).digest("hex").slice(0, 12);
  return join(tmpdir(), `verifyanything-state-${uid}-${homeTag}`);
}

/**
 * Reads (and when `create` is true, creates) the per-user sandbox fallback key under `tmpdir()`.
 * Verifies directory and file ownership, non-symlink status, and private 0700/0600 permissions on POSIX so
 * another local user cannot spoof or pre-create the key in a shared temp directory.
 */
function readSafeTmpUserKey(create: boolean): Buffer | undefined {
  // Windows has no POSIX uid ownership check on shared temp dirs; only use the tmpdir fallback on POSIX.
  if (process.platform === "win32") return undefined;
  const dir = sandboxUserStateDir();
  const file = join(dir, "run-seal-key");
  const myUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const checkPrivateOwned = (st: Stats, kind: "dir" | "file"): boolean => {
    if (st.isSymbolicLink()) return false;
    if (kind === "dir" ? !st.isDirectory() : !st.isFile()) return false;
    if (myUid !== undefined && (st.uid !== myUid || (st.mode & 0o077) !== 0)) return false;
    return true;
  };
  let dirSt: Stats | undefined;
  try {
    dirSt = lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !create) return undefined;
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (mkErr) {
      if ((mkErr as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    }
    try {
      dirSt = lstatSync(dir);
    } catch {
      return undefined;
    }
  }
  if (!checkPrivateOwned(dirSt, "dir")) return undefined;

  let fileSt: Stats | undefined;
  try {
    fileSt = lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT" || !create) return undefined;
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmp, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
      try {
        linkSync(tmp, file);
      } catch (linkErr) {
        if ((linkErr as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
      } finally {
        rmSync(tmp, { force: true });
      }
      fileSt = lstatSync(file);
    } catch {
      return undefined;
    }
  }
  if (!checkPrivateOwned(fileSt, "file")) return undefined;
  let text: string;
  try {
    text = readFileSync(file, "utf8").trim();
  } catch {
    return undefined;
  }
  if (!/^[0-9a-f]{64}$/.test(text)) return undefined;
  return Buffer.from(text, "hex");
}

/**
 * The 32 random bytes in `file`, made on first use. The key appears whole or not at all: written to a temp
 * file, then linked into place. A key va cannot load fails closed: without it va could not tell its runs
 * from shipped ones. When `allowMissingReadOnly` is true, returns undefined ONLY if `file` genuinely does
 * not exist (ENOENT) and creating it fails with a read-only/sandbox error; an existing corrupt or unreadable
 * file still fails closed.
 */
function keyIn(file: string, what: string, fix: string, allowMissingReadOnly?: false): Buffer;
function keyIn(file: string, what: string, fix: string, allowMissingReadOnly: true): Buffer | undefined;
function keyIn(file: string, what: string, fix: string, allowMissingReadOnly = false): Buffer | undefined {
  const known = keyFiles.get(file);
  if (known) return known;
  let exists = true;
  try {
    lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") exists = false;
    else throw new Error(`va could not create or read ${file}, ${what} (${(e as Error).message}). ${fix}`);
  }
  let text: string;
  try {
    if (!exists) {
      mkdirParents(dirname(file), 0o700);
      const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
      writeFileSync(tmp, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 });
      try {
        linkSync(tmp, file);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      } finally {
        rmSync(tmp, { force: true });
      }
    }
    text = readFileSync(file, "utf8").trim();
  } catch (e) {
    if (!exists && allowMissingReadOnly && isReadOnlyCreateError(e)) return undefined;
    throw new Error(`va could not create or read ${file}, ${what} (${(e as Error).message}). ${fix}`);
  }
  if (!/^[0-9a-f]{64}$/.test(text)) {
    throw new Error(`${file} is not a key va wrote. Delete it and rerun; the runs va made before then will no longer count as evidence.`);
  }
  const key = Buffer.from(text, "hex");
  keyFiles.set(file, key);
  return key;
}

/** This clone's part of the seal for each repo: git's folder, by its real path, read once per process. */
const clones = new Map<string, { gitDir: string } | null>();

/** The key that seals the runs va makes in this repository, or undefined outside git, where va cannot tell its runs from shipped ones. */
interface SealKey {
  /** This person's key on this machine (from userStateDir, or safe tmpdir fallback when home is read-only). */
  user: Buffer;
  /** True when `user` came from the tmpdir sandbox fallback rather than userStateDir(). */
  userFromSandbox: boolean;
  /** The random key in this clone's git folder, or null when .git is read-only and has no key yet. */
  clone: Buffer | null;
  /** The real path of this clone's git folder. */
  gitDir: string;
  /** Device + inode + creation-time identity of this clone's git folder, binding read-only/sandbox seals to this clone instance. */
  gitId: string;
}

function gitDirIdentity(gitDir: string): string {
  try {
    const st = lstatSync(gitDir, { bigint: true });
    return `${gitDir}\0${st.dev}:${st.ino}:${st.birthtimeNs}`;
  } catch {
    return gitDir;
  }
}

function sealKey(repo: string): SealKey | undefined {
  let known = clones.get(repo);
  if (known === undefined) {
    try {
      const gitDir = resolve(repo, execGit(["rev-parse", "--git-common-dir"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
      known = { gitDir: realpathNative(gitDir) };
    } catch {
      known = null; // Not a git repository.
    }
    clones.set(repo, known);
  }
  if (!known) return undefined;
  const gitId = gitDirIdentity(known.gitDir);
  const clone = keyIn(
    join(known.gitDir, "verifyanything-run-key"),
    "the key that marks the runs it makes in this repository",
    "Make git's folder writable, then rerun.",
    true,
  ) ?? null;
  const state = userStateDir();
  const stateKeyFile = join(state, "run-seal-key");
  const primaryUser = keyIn(
    stateKeyFile,
    "your key that marks the runs va makes on this machine",
    `Make ${state} writable, then rerun.`,
    true,
  );
  if (primaryUser) {
    return { user: primaryUser, userFromSandbox: false, clone, gitDir: known.gitDir, gitId };
  }
  const tmpUser = readSafeTmpUserKey(true);
  if (tmpUser) {
    return { user: tmpUser, userFromSandbox: true, clone, gitDir: known.gitDir, gitId };
  }
  throw new Error(
    `va could not create or read ${stateKeyFile}, your key that marks the runs va makes on this machine (read-only home and temp fallback unavailable). Run va once outside the sandbox or make ${state} writable, then rerun.`,
  );
}

function sealOfReadOnlyGit(user: Buffer, gitId: string, runId: string, startedAt: string): string {
  return createHmac("sha256", user).update(`va-run-seal-rogit-1\0${gitId}\0${runId}\0${startedAt}`).digest("hex");
}

function sealOfSandbox(user: Buffer, gitId: string, runId: string, startedAt: string): string {
  return createHmac("sha256", user).update(`va-run-seal-sandbox-1\0${gitId}\0${runId}\0${startedAt}`).digest("hex");
}

function sealOf(key: SealKey, runId: string, startedAt: string): string {
  if (key.userFromSandbox) return sealOfSandbox(key.user, key.gitId, runId, startedAt);
  if (key.clone === null) return sealOfReadOnlyGit(key.user, key.gitId, runId, startedAt);
  return createHmac("sha256", key.user).update(`va-run-seal-2\0${key.clone.toString("hex")}\0${key.gitDir}\0${runId}\0${startedAt}`).digest("hex");
}

function sealMatches(key: SealKey, runId: string, startedAt: string, seal: string): boolean {
  if (seal === sealOf(key, runId, startedAt)) return true;
  // A run recorded inside a read-only-.git sandbox (va-run-seal-rogit-1) still belongs to this user and
  // this clone once the repo is used outside the sandbox where .git/verifyanything-run-key exists.
  if (!key.userFromSandbox && key.clone !== null && seal === sealOfReadOnlyGit(key.user, key.gitId, runId, startedAt)) return true;
  // A run recorded inside a read-only-$HOME sandbox (va-run-seal-sandbox-1) still belongs to this user and
  // this clone once checked outside the sandbox, as long as the private tmpdir fallback key exists.
  if (!key.userFromSandbox) {
    const tmpUser = readSafeTmpUserKey(false);
    if (tmpUser && seal === sealOfSandbox(tmpUser, key.gitId, runId, startedAt)) return true;
  }
  return false;
}

/**
 * Why va will not use a run folder as evidence it recorded, or undefined when it may. The folder, its
 * run.json, and its entries, output, and artifacts folders must be real, not links, and the run must
 * carry this repository's seal.
 */
function runRefusal(repo: string, runId: string, info: RunInfo | undefined): string | undefined {
  const dir = join(repo, VERIFY_DIR, "runs", runId);
  for (const rel of ["", "run.json", "entries", "output", "artifacts"]) {
    try {
      if (lstatSync(join(dir, rel)).isSymbolicLink()) return `${rel ? `${rel} in run ${runId}` : `Run folder ${runId}`} is a symbolic link`;
    } catch {
      // Missing: an older run, or a folder va makes when it needs it.
    }
  }
  const key = sealKey(repo);
  if (key && info && (typeof info.seal !== "string" || !sealMatches(key, runId, String(info.startedAt), info.seal))) return `Run ${runId} has no seal from va in this repository on this machine`;
  return undefined;
}

/**
 * The path of a file inside a run folder, or undefined when it is missing, is not a regular file, or is
 * reached through a symbolic link, or when the path leaves the run folder. Report and publish read and
 * link run files only through this, so a link planted in a run folder never leads outside it.
 */
export function runFile(run: RunInfo, rel: string): string | undefined {
  const parts = rel.split("/");
  if (!rel || isAbsolute(rel) || rel.includes("\\") || parts.some((p) => p === "" || p === "." || p === "..")) return undefined;
  let at = run.dir;
  try {
    if (!lstatSync(at).isDirectory()) return undefined;
    for (const [i, part] of parts.entries()) {
      at = join(at, part);
      const st = lstatSync(at);
      if (st.isSymbolicLink() || (i < parts.length - 1 ? !st.isDirectory() : !st.isFile())) return undefined;
    }
  } catch {
    return undefined;
  }
  return at;
}

/**
 * A run file's bytes, read without following a link at its own name, or undefined as runFile gives. Only a
 * regular file: opening a FIFO waits for a writer, and a device never ends.
 */
export function readRunFile(run: RunInfo, rel: string): Buffer | undefined {
  const path = runFile(run, rel);
  if (!path) return undefined;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    return fstatSync(fd).isFile() ? readFileSync(fd) : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a file in a run folder whole, through a temp file and a rename. The rename replaces a link at
 * that name instead of writing through it, and a run folder that is itself a link is refused.
 */
export function writeRunFile(run: RunInfo, name: string, text: string): string {
  const path = join(run.dir, name);
  let real = false;
  try {
    real = lstatSync(run.dir).isDirectory();
  } catch {
    real = false;
  }
  if (!real) throw new Error(`Run folder ${run.runId} is a symbolic link or is missing, so va will not write ${name} there. Start a fresh run with va new-run.`);
  writeFileAtomic(run.repo, path, text);
  return path;
}

function runIdNow(): string {
  const d = new Date();
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomBytes(2).toString("hex")}`;
}

export function newEntryId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
}

/**
 * Starts a fresh run and points CURRENT at it. The run that was current is closed on purpose, and keeps
 * `closedAs` as the code its report names: by default, the code checked out now. `reported` says a
 * report closed it, so the new run remembers it for publishing.
 */
export function startRun(repoInput: string, opts: { closedAs?: Checkout; reported?: boolean } = {}): RunInfo {
  const repo = resolve(repoInput);
  // The closed run keeps the files on disk as the code it is about, and the new one starts from them.
  assertNoBreakOnDisk(repo, "report");
  return withStateLock(repo, () => {
    // Refuse before the open run is closed, so a refusal changes nothing.
    assertRunsIgnored(repo);
    let open: RunInfo | undefined;
    try {
      open = readCurrentRun(repo);
    } catch (e) {
      // A current run whose run.json is broken cannot be closed. Leave it on disk and start a fresh one.
      if (!(e instanceof BrokenRunFile)) throw e;
    }
    if (open && !open.closed) {
      let as = opts.closedAs;
      if (!as) {
        const diffChecks = collectDiffChecks(repo);
        as = { ...checkedOut(repo), checks: checkShapes(repo, checkIds(readEntries(open))), ...(diffChecks ? { diffChecks } : {}) };
      }
      markClosed(repo, open, as);
    }
    return createRun(repo, opts.reported && open ? { after: open.runId } : {});
  });
}

function createRun(repo: string, extra: { after?: string } = {}): RunInfo {
  const base = ensureVerifyDir(repo);
  let runId = runIdNow();
  let dir = join(base, "runs", runId);
  // Two runs started in the same second can draw the same id; never share a folder.
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      runId = runIdNow();
      dir = join(base, "runs", runId);
    }
  }
  mkdirSync(join(dir, "entries"), { recursive: true });
  mkdirSync(join(dir, "output"), { recursive: true });
  mkdirSync(join(dir, "artifacts"), { recursive: true });
  const startedAt = new Date().toISOString();
  const key = sealKey(repo);
  const info: RunInfo = { runId, repo, dir, startedAt, ...checkedOut(repo), ...extra, ...(key ? { seal: sealOf(key, runId, startedAt) } : {}) };
  writeFileSync(join(dir, "run.json"), JSON.stringify(info, null, 2) + "\n");
  writeFileAtomic(repo, join(base, "runs", "CURRENT"), runId + "\n");
  return info;
}

/**
 * Marks a run closed, keeping the code its report names from now on. A run's report names the code
 * checked out while the run is open, so a closed run keeps the code checked out when it closed.
 */
function markClosed(repo: string, run: RunInfo, as: Checkout): void {
  const info: RunInfo = { ...run, closed: { at: new Date().toISOString(), ...as } };
  writeFileAtomic(repo, join(run.dir, "run.json"), JSON.stringify(info, null, 2) + "\n");
}

function uncommittedPaths(repo: string, untracked = true): string[] {
  return dirtyFiles(repo, untracked).filter((f) => !isVerifyState(f));
}

/** How many files have uncommitted changes, leaving out va's own state under .verify/. 0 outside git. */
export function uncommittedFiles(repo: string): number {
  return uncommittedPaths(repo).length;
}

/**
 * A regular file's bytes, at most maxBytes, or undefined. The file is opened without following a link and
 * without waiting on a FIFO, and its type and size are checked on the opened file, so a file swapped for a
 * FIFO or a device after lstat is never read. A file that grows past maxBytes while it is read gives undefined.
 */
function regularBytes(path: string | Buffer, maxBytes: number): Buffer | undefined {
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  } catch {
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, maxBytes + 1));
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return undefined;
      chunks.push(Buffer.from(chunk.subarray(0, n)));
    }
    return Buffer.concat(chunks, total);
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
}

/** Bytes of uncommitted files hashed by content. Past this, a file counts by size and modification time. */
const CHANGES_BYTES = 64 * 1024 * 1024;

/**
 * A fingerprint of the uncommitted changes: each changed path and what is on disk there now. Two
 * moments with the same fingerprint have the same code on top of the commit. Undefined when there are none.
 */
function changesFingerprint(repo: string, paths: string[]): string | undefined {
  if (!paths.length) return undefined;
  const hash = createHash("sha256");
  let budget = CHANGES_BYTES;
  for (const path of [...paths].sort()) {
    // The exact bytes of a name that is not UTF-8, so its file is found and two such names stay apart.
    const abs = namePath(repo, path);
    let state: string;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) state = `link ${readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        // A submodule: its checked-out commit and its own uncommitted changes.
        const sub = typeof abs === "string" && existsSync(join(abs, ".git")) ? checkedOut(abs) : undefined;
        state = sub ? `submodule ${sub.head ?? "none"} ${sub.changes ?? "clean"}` : "folder";
      } else if (!st.isFile()) {
        // A FIFO, socket, or device. Opening a FIFO waits for a writer, and a device may never end, so it is
        // never read, as worktreeBlobs leaves it unread too.
        state = "unreadable";
      } else {
        const x = st.mode & 0o111 ? "x" : "-";
        const bytes = st.size <= budget ? regularBytes(abs, budget) : undefined;
        if (bytes) budget -= bytes.length;
        state = bytes ? `${x} ${createHash("sha256").update(bytes).digest("hex")}` : `${x} ${st.size} bytes, modified ${st.mtimeMs}`;
      }
    } catch {
      state = "deleted";
    }
    hash.update(nameBytes(path));
    hash.update(`\0${state}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * Notes written for agents to read: AGENTS.md, CLAUDE.md, and GEMINI.md in any folder, the Markdown files of the skills
 * under .agents/skills/, .claude/skills/, and .gemini/skills/, and the promise table .verify/PROMISES.md. The skill's hand-off
 * writes them after the proofs, so a check's result counts them only when its covers name them (see
 * freshness.ts). A skill's scripts are code a check may run, so they count like any other file.
 */
export function isAgentNote(path: string): boolean {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name === "AGENTS.md" || name === "CLAUDE.md" || name === "GEMINI.md" || path === `${VERIFY_DIR}/PROMISES.md` || (/^\.(?:agents|claude|gemini)\/skills\//.test(path) && /\.(?:md|markdown)$/i.test(name));
}

type Blob = { path: string; mode: string; id: string };

/**
 * Untracked files kept one by one, path by path. Past this many, they all count like tracked files, as
 * before va kept them apart: a repo that ignores nothing would make each entry hold every file it has.
 */
const UNTRACKED_KEPT = 1000;

/**
 * The fingerprint freshness.ts compares: a sum of a share for every listed file but va's own state, the
 * notes for agents, and the `untracked` paths, by path, mode, and blob id (see fileShare); each note on its
 * own; and each untracked file on its own, which freshness.ts adds to the sum when a check counts it.
 * `inside` adds what a submodule's commit leaves out.
 */
function filesOf(blobs: Blob[], inside: (b: Blob) => string, untracked: Set<string> = new Set()): { code: string; oldCode: string; notes: Record<string, string>; untracked: Record<string, string>; apart: boolean } {
  const shares: bigint[] = [];
  const old = createHash("sha256");
  const notes: Record<string, string> = {};
  const loose: Record<string, string> = Object.create(null); // A file may be named __proto__.
  const apart = untracked.size <= UNTRACKED_KEPT;
  for (const b of [...blobs].sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0))) {
    if (isVerifyState(b.path)) continue;
    if (isAgentNote(b.path)) {
      notes[b.path] = `${b.mode} ${b.id}`;
      continue;
    }
    const state = `${b.mode} ${b.id}${inside(b)}`;
    old.update(nameBytes(b.path)).update(`\0${state}\n`);
    if (apart && untracked.has(b.path)) loose[b.path] = `${b.mode} ${b.id}`;
    else shares.push(fileShare(b.path, state));
  }
  return { code: shareSum(shares), oldCode: `sha256:${old.digest("hex")}`, notes, untracked: loose, apart };
}

/**
 * The untracked files, other than notes and va's state, that differ from `before`: what a command wrote
 * while it ran, when `before` is what checkedOut kept apart as it started. Empty past UNTRACKED_KEPT files.
 */
function wroteSince(repo: string, before: Record<string, string>): string[] {
  try {
    const paths = new Set(untrackedFiles(repo).filter((p) => !isVerifyState(p) && !isAgentNote(p)));
    if (!paths.size || paths.size > UNTRACKED_KEPT) return [];
    return (worktreeBlobs(repo, (p) => paths.has(p)) ?? [])
      .filter((b) => before[b.path] !== `${b.mode} ${b.id}`)
      .map((b) => b.path)
      .sort();
  } catch {
    return [];
  }
}

/**
 * A submodule's own uncommitted changes to the files it tracks, which the commit it has checked out leaves
 * out. An untracked file inside it, such as a build output, is left out, as dirtyFiles leaves it out of the
 * superproject's count: no commit in the superproject could take it.
 */
function submoduleChanges(repo: string, b: Blob): string {
  if (b.mode !== "160000") return "";
  // va cannot run git in a folder whose name is not UTF-8; checkedOut counts it as unknown (unhashable).
  if (hasRawBytes(b.path)) return " unknown";
  const sub = join(repo, b.path);
  return ` ${(isGitRepo(sub) && changesFingerprint(sub, uncommittedPaths(sub, false))) || "clean"}`;
}

/**
 * For each check id, the definition its results and proofs are judged by, read from checks.json as it is
 * now. A check that is gone, or an entry va checks would refuse, gives none. The registry is read here, not
 * through checks.ts, which imports this module.
 */
export function checkShapes(repo: string, ids: Iterable<string>): Record<string, CheckShape> {
  const out: Record<string, CheckShape> = {};
  let checks: Record<string, unknown>[];
  try {
    // Read as loadRegistry reads it: a link to /dev/zero or outside the repo is never read.
    const parsed = JSON.parse(readFileText(join(repo, VERIFY_DIR, "checks.json"), 16 * 1024 * 1024, { inside: repo }).replace(/^\uFEFF/, "")) as { checks?: unknown } | null;
    checks = Array.isArray(parsed?.checks) ? (parsed.checks as unknown[]).filter((c): c is Record<string, unknown> => typeof c === "object" && c !== null) : [];
  } catch {
    return out;
  }
  for (const id of new Set(ids)) {
    const c = checks.find((x) => x.id === id);
    if (!c || typeof c.command !== "string") continue;
    const covers = Array.isArray(c.covers) && c.covers.every((g) => typeof g === "string") ? (c.covers as string[]) : [];
    out[id] = {
      command: c.command,
      covers,
      ...(typeof c.expect === "string" ? { expect: c.expect } : {}),
      ...(typeof c.reproduces === "string" ? { reproduces: c.reproduces } : {}),
      ...(typeof c.lane === "string" ? { lane: c.lane } : {}),
      ...(typeof c.bounds === "string" && c.bounds !== "" ? { bounds: c.bounds } : {}),
      ...(typeof c.timeoutSeconds === "number" ? { timeoutSeconds: c.timeoutSeconds } : {}),
    };
  }
  return out;
}

/** The checks with a result or a proof in these entries. */
export function checkIds(entries: Entry[]): string[] {
  return entries.flatMap((e) => ((e.type === "check" || e.type === "can-fail") && e.checkId !== undefined ? [e.checkId] : []));
}

/**
 * The commit, branch, and uncommitted changes checked out now. In a repository with no commits yet there
 * is a branch but no commit; outside git there is neither.
 */
/**
 * How many uncommitted paths, outside .verify/, va cannot fingerprint: a folder whose name is not UTF-8,
 * which git lists for a submodule. va reads such a file by its exact bytes (decodeName), but it can run
 * git only in a folder it can name as text, so a change inside that submodule would not show.
 */
function unhashable(repo: string, paths: string[]): number {
  return paths.filter((p) => {
    if (!hasRawBytes(p)) return false;
    try {
      return lstatSync(namePath(repo, p)).isDirectory();
    } catch {
      return false;
    }
  }).length;
}

export function checkedOut(repo: string): Checkout {
  if (!isGitRepo(repo)) return { dirtyFiles: 0 };
  const paths = uncommittedPaths(repo);
  const changes = changesFingerprint(repo, paths);
  const head = headCommit(repo);
  // A file va cannot fingerprint by content: its changes cannot be seen, so the code now matches no
  // earlier fingerprint, and no result counts as recorded on it (freshness.ts).
  const unreadable = unhashable(repo, paths);
  const unseen = unreadable ? ` unreadable ${randomBytes(8).toString("hex")}` : "";
  const out: Checkout = {
    head,
    branch: currentBranch(repo),
    dirtyFiles: paths.length,
    ...(changes ? { changes: changes + unseen } : {}),
    ...(unreadable ? { unreadable } : {}),
  };
  const blobs = worktreeBlobs(repo, (p) => !isVerifyState(p));
  if (!blobs) return out;
  const now = filesOf(blobs, (b) => submoduleChanges(repo, b), new Set(untrackedFiles(repo)));
  now.code += unseen;
  const committed = head ? treeBlobs(repo, head) : undefined;
  const base = committed ? filesOf(committed, (b) => (b.mode === "160000" ? " clean" : "")) : undefined;
  const loose = now.apart ? { untrackedBlobs: now.untracked } : {};
  return { ...out, code: now.code, oldCode: now.oldCode + unseen, notes: now.notes, ...loose, ...(base ? { base: base.code, baseNotes: base.notes } : {}) };
}

/**
 * The fields an entry keeps about the code it was recorded on. Work that runs a command takes this before
 * the command starts and passes it in the entry, so the result is filed under the code it ran on even if
 * HEAD or the files change while it runs.
 */
export function entryCode(at: Checkout = { dirtyFiles: 0 }): Pick<EntryBase, "head" | "dirty" | "changes" | "code" | "notes" | "untrackedBlobs"> {
  return {
    head: at.head,
    ...(at.dirtyFiles ? { dirty: at.dirtyFiles } : {}),
    ...(at.changes ? { changes: at.changes } : {}),
    ...(at.code ? { code: at.code, notes: at.notes ?? {}, ...(at.untrackedBlobs ? { untrackedBlobs: at.untrackedBlobs } : {}) } : {}),
  };
}

/** A file under .verify/runs that is not valid JSON: a crash mid-write, or a hand edit. */
class BrokenRunFile extends Error {}

/**
 * The most a JSON file in a run can hold and still be parsed: the longest string Node can make. An entry
 * va writes can be large, such as a va same comparison of 1,000 runs of several commands, and a regular
 * file always ends, so the cap only stops a file JSON.parse could never take.
 */
const RUN_FILE_BYTES = bufferConstants.MAX_STRING_LENGTH;

/**
 * Parses a JSON file va wrote in a run, or names the file and the next step. Only a regular file in the
 * repo of bounded size is read: a FIFO or a device at its name would make va wait forever or take memory.
 */
function parseRunFile<T>(repo: string, file: string, fix: string): T {
  const shown = relative(repo, file).split(sep).join("/");
  const read = readFile(file, RUN_FILE_BYTES, { inside: repo });
  if (!("bytes" in read)) {
    if ("missing" in read && read.missing) throw new Error(`${shown} ${read.problem}.`);
    throw new BrokenRunFile(`${shown} ${read.problem}. ${fix}`);
  }
  try {
    return JSON.parse(read.bytes.toString("utf8")) as T;
  } catch (e) {
    throw new BrokenRunFile(`${shown} is not valid JSON (${(e as Error).message}). ${fix}`);
  }
}

/** A run id is a folder name va made: no path separators, and not . or .. */
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

/**
 * Refuses evidence that git tracks. A repo can commit a run folder and CURRENT, and a clone would then
 * add its results to that run and report passes no one ran on this machine. Evidence comes only from
 * runs va made here, which .verify/.gitignore keeps out of git.
 */
function refuseCommitted(repo: string, rels: string[]): void {
  let out: string;
  try {
    out = execGit(["ls-files", "-z", "--", ...rels], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return; // Not a git repository: nothing is committed.
  }
  const hit = out.split("\0").find(Boolean);
  if (hit) {
    throw new Error(
      `${hit} is committed to git. Evidence must come from runs va made on this machine, so va will not use a run from the repo's history. Remove them with git rm -r ${VERIFY_DIR}/runs (add --cached to keep your own runs on disk), commit that, and run va again.`,
    );
  }
}

/**
 * A run va made in this repository, or undefined when there is none by that id. A run folder va did not
 * make here (see runRefusal) counts as none, so the next evidence starts a fresh run beside it.
 */
export function loadRun(repoInput: string, runId: string): RunInfo | undefined {
  const repo = resolve(repoInput);
  if (!RUN_ID.test(runId) || runId === "." || runId === "..") return undefined;
  const file = join(repo, VERIFY_DIR, "runs", runId, "run.json");
  if (!existsSync(file)) return undefined;
  refuseCommitted(repo, [`${VERIFY_DIR}/runs/${runId}`]);
  if (runRefusal(repo, runId, undefined)) return undefined;
  const info = parseRunFile<RunInfo>(repo, file, "Run va new-run to start a fresh run. This one stays on disk as it is.");
  if (runRefusal(repo, runId, info)) return undefined;
  return { ...info, repo, dir: join(repo, VERIFY_DIR, "runs", runId) };
}

/** Why there is no usable run by this id, in one sentence that says what to do. */
export function noRun(repoInput: string, runId: string): string {
  const repo = resolve(repoInput);
  const dir = join(repo, VERIFY_DIR, "runs", runId);
  let why: string | undefined;
  if (RUN_ID.test(runId) && existsSync(join(dir, "run.json"))) {
    try {
      why = runRefusal(repo, runId, undefined) ?? runRefusal(repo, runId, parseRunFile<RunInfo>(repo, join(dir, "run.json"), ""));
    } catch {
      why = undefined;
    }
  }
  return why
    ? `${why}, so va will not use it as evidence: it may have come with the repo (as a submodule, in an archive, or in a copy made on another machine or at another path), or the repo moved since. Record new evidence with va run, va attach, or va note.`
    : `No run "${runId}".`;
}

function readCurrentRun(repo: string): RunInfo | undefined {
  const id = currentRunId(repo);
  return id ? loadRun(repo, id) : undefined;
}

/** The open run that new evidence goes into, started on first use. */
export function currentRun(repoInput: string): RunInfo {
  const repo = resolve(repoInput);
  ensureVerifyDir(repo);
  assertRunsIgnored(repo);
  // Look again under the lock: two processes that both find no run must not both make one.
  return readCurrentRun(repo) ?? withStateLock(repo, () => readCurrentRun(repo) ?? createRun(repo));
}

export function currentRunId(repoInput: string): string | undefined {
  const repo = resolve(repoInput);
  const pointer = join(repo, VERIFY_DIR, "runs", "CURRENT");
  if (!existsSync(pointer)) return undefined;
  refuseCommitted(repo, [`${VERIFY_DIR}/runs/CURRENT`]);
  // A link would read a run id from a file outside the repo, and a FIFO or device would never end. The next
  // run va starts replaces it.
  if (lstatSync(pointer).isSymbolicLink()) return undefined;
  const read = readFile(pointer, 1024);
  return ("bytes" in read && read.bytes.toString("utf8").trim()) || undefined;
}

export function listRuns(repoInput: string): string[] {
  const dir = join(resolve(repoInput), VERIFY_DIR, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

/**
 * Writes an entry, built by `make`, to the run that is current at write time. The state lock covers the
 * choice and the write, so `va report --close` cannot close the run in between. Work that ran a command
 * for a while calls this at the end rather than writing to the run it started in.
 */
export function addEntryToCurrentRun<E extends Entry>(repoInput: string, make: (run: RunInfo) => E): { run: RunInfo; entry: E } {
  const repo = resolve(repoInput);
  return withStateLock(repo, () => {
    const run = currentRun(repo);
    const entry = make(run);
    addEntry(run, entry);
    return { run, entry };
  });
}

/** The line to print when a result went to a newer run than the one it started in. */
export function movedNote(startedIn: string | undefined, runId: string): string | undefined {
  return startedIn ? `Run ${startedIn} was closed while this ran, so this result is in run ${runId}.` : undefined;
}

/**
 * Saves an entry in the run. An entry that does not name its code (see entryCode) is filed under the
 * code checked out now.
 */
export function addEntry(run: RunInfo, entry: Entry): void {
  if (entry.type !== "note" && !("head" in entry)) Object.assign(entry, entryCode(checkedOut(run.repo)));
  else if (entry.type !== "note" && entry.untrackedBlobs) {
    // The entry names the code its command started on; what the command wrote since is its output.
    const wrote = wroteSince(run.repo, entry.untrackedBlobs);
    if (wrote.length) entry.wrote = wrote;
  }
  if ((entry.type === "check" || entry.type === "can-fail") && entry.checkId !== undefined && entry.covers === undefined) {
    const covers = checkShapes(run.repo, [entry.checkId])[entry.checkId]?.covers;
    if (covers !== undefined) entry.covers = covers;
  }
  for (const key of ["head", "dirty", "changes"] as const) if (entry[key] === undefined) delete entry[key];
  // A sequence number keeps entries in the order they were recorded; timestamps alone tie within a millisecond.
  const dir = join(run.dir, "entries");
  const seq = readdirSync(dir).filter((f) => f.endsWith(".json")).length + 1;
  const name = `${String(seq).padStart(6, "0")}-${entry.at.replace(/[:.]/g, "")}-${entry.id}.json`;
  writeFileSync(join(dir, name), JSON.stringify(entry, null, 2) + "\n", { flag: "wx" });
}

/**
 * The run `va report --close` closed when it started `run`, while `run` is still empty. A report or a
 * publish with no run id means that run then, so a gap added right after the close lands with the results
 * it is about, and publishing still pushes them.
 */
export function closedBefore(repo: string, run: RunInfo | undefined): RunInfo | undefined {
  return run?.after && entryCount(run) === 0 ? loadRun(repo, run.after) : undefined;
}

/** How many entries a run holds, without reading them. */
export function entryCount(run: RunInfo): number {
  const dir = join(run.dir, "entries");
  return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".json")).length : 0;
}

export function readEntries(run: RunInfo): Entry[] {
  const dir = join(run.dir, "entries");
  if (!existsSync(dir)) return [];
  const fix = `Fix the file, or move it out of ${relative(run.repo, dir).split(sep).join("/")} to leave that entry out of the run, then rerun.`;
  // An entry that is a link is not one va wrote, so it is left out.
  return readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && f.name.endsWith(".json"))
    .map((f) => f.name)
    .sort()
    .map((f) => parseRunFile<Entry>(run.repo, join(dir, f), fix));
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "output";
}

/**
 * The extension an attached file is stored with: the letters and digits that start the original's, in
 * lowercase. The stored name reaches the report, the PR, and the branch publish pushes, so a control byte
 * or other text a file name carries after its extension stays out of it: shot.md<ESC>[k is stored as .md.
 */
function storedExtension(path: string): string {
  return /^\.[a-z0-9]{1,16}/.exec(extname(path).toLowerCase())?.[0] ?? "";
}

/** Writes a new file, never over another run's output. */
function writeNew(path: string, text: string): boolean {
  try {
    writeFileSync(path, text, { flag: "wx" });
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  }
}

export function saveOutputs(run: RunInfo, name: string, result: CommandResult, opts: { maskTail?: boolean } = {}): OutputSummary {
  const header = `$ ${result.command}\n# cwd: ${result.cwd}\n# started: ${result.startedAt}\n# exit: ${result.exitCode ?? "none"}${result.signal ? ` signal ${result.signal}` : ""}${result.timedOut ? " (timed out)" : ""}\n\n`;
  let stdout: string;
  let stderr: string;
  for (;;) {
    const stem = `${slugify(name)}-${randomBytes(3).toString("hex")}`;
    stdout = posix.join("output", `${stem}.stdout.txt`);
    stderr = posix.join("output", `${stem}.stderr.txt`);
    if (writeNew(join(run.dir, stdout), header + result.stdout + (result.stdoutTruncated ? "\n[output truncated]\n" : ""))) break;
  }
  writeFileSync(join(run.dir, stderr), result.stderr + (result.stderrTruncated ? "\n[output truncated]\n" : "") + (result.spawnError ? `\n[spawn error] ${result.spawnError}\n` : ""));
  const combined = [result.stdout, result.stderr].filter((s) => s.trim()).join("\n");
  return {
    passed: passed(result),
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    spawnError: result.spawnError,
    durationMs: result.durationMs,
    stdout,
    stderr,
    tail: tail(opts.maskTail ? maskSecrets(combined) : combined, 30),
  };
}

export { artifactKind };

/** Whether a path is one of va's command logs: .verify/runs/<run>/output/<file>. */
function isCommandLog(real: string): boolean {
  const parts = real.split(sep);
  return parts.some((part, i) => part === VERIFY_DIR && parts[i + 1] === "runs" && parts[i + 3] === "output" && i + 5 === parts.length);
}

/** The first `n` bytes of a file, or all of a smaller one. */
function readHead(path: string, n: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(Math.min(statSync(path).size, n));
    const read = readSync(fd, head, 0, head.length, 0);
    return head.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

export function recordArtifact(
  repoInput: string,
  opts: { path: string; label: string; feature?: string; proves?: string },
): ArtifactEntry {
  const repo = resolve(repoInput);
  const given = resolve(repo, opts.path);
  if (!existsSync(given) || !statSync(given).isFile()) throw new Error(`No file at ${given}`);
  // A link is judged, copied, and recorded by the file it leads to, so a repo path cannot hide where the bytes came from.
  const real = realpathNative(given);
  // On Windows, realpathNative expands 8.3 short names and normalizes drive/name case even without a symlink.
  const isSymlinked = process.platform === "win32" ? realpathSync(given).toLowerCase() !== given.toLowerCase() : real !== given;
  const shown = !isSymlinked ? opts.path : `${opts.path} (a link to ${real})`;
  if (isCommandLog(real)) {
    throw new Error(
      `Refused to keep ${shown}. It is a command log va keeps on this machine because it can hold secrets, and the report already shows the result. To share output, copy the lines that show the result into a file and attach that, or quote them in a note.`,
    );
  }
  // What attach keeps follows src/core/keep.ts: credential files and data va cannot read are refused,
  // images and video are kept as they are, and text is kept with credentials masked, as the report shows them.
  const refused = (r: Refusal): Error => new Error(`Refused to keep ${shown}. ${r.why} ${r.instead}`);
  // Folders above the repo say nothing about a file in it: a repo can sit under ~/.codex/worktrees. A file
  // outside the repo is judged by its whole path.
  const rel = relative(realpathNative(repo), real);
  const outside = isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
  const byName = nameRefusal(outside ? real : rel);
  if (byName) throw refused(byName);
  const keeping = keepingOf(readHead(real, HEAD_BYTES), real);
  if ("refuse" in keeping) throw refused(keeping.refuse);
  let copy: { data: Buffer; masked: number } | undefined;
  if ("text" in keeping) {
    if (statSync(real).size > MASK_LIMIT) throw refused(TOO_LARGE);
    const out = maskedText(readFileSync(real), real);
    if ("refuse" in out) throw refused(out.refuse);
    copy = out;
  }
  // Copy first, outside the state lock, since a video can take a while. Then, holding the lock, move the
  // copy into the run that is current at that moment, so report --close cannot close the run in between.
  const staged = join(ensureVerifyDir(repo), "runs", `.artifact-${process.pid}-${randomBytes(4).toString("hex")}.tmp`);
  if (copy) writeFileSync(staged, copy.data);
  else copyFileSync(real, staged);
  try {
    return addEntryToCurrentRun(repo, (run): ArtifactEntry => {
      // Number the copy after the files already there. Every writer holds the lock, so the name is free.
      let name: string;
      let dest: string;
      for (let n = readdirSync(join(run.dir, "artifacts")).length + 1; ; n++) {
        // The name reaches the report's links, the PR, and the pushed branch, so a credential in the label
        // is masked before the slug is made, as the label is everywhere it is shown.
        name = `${String(n).padStart(2, "0")}-${slugify(maskSecrets(opts.label))}${storedExtension(real)}`;
        dest = join(run.dir, "artifacts", name);
        if (!existsSync(dest)) break;
      }
      renameSync(staged, dest);
      return {
        type: "artifact",
        id: newEntryId(),
        at: new Date().toISOString(),
        label: opts.label,
        path: posix.join("artifacts", name),
        // A file outside the repo keeps its absolute path, which only means something on this machine.
        source: outside ? real : storedPath(rel),
        kind: artifactKind(real),
        bytes: statSync(dest).size,
        feature: opts.feature,
        proves: opts.proves,
        ...(copy?.masked ? { masked: true as const, maskedValues: copy.masked } : {}),
      };
    }).entry;
  } finally {
    rmSync(staged, { force: true });
  }
}

/** Refuses a note with no text: the report would list a gap or a finding that says nothing. */
export function assertNoteText(text: string, what = "A note"): void {
  if (!text.trim()) throw new Error(`${what} is empty. Write what was not verified, the finding, or the note.`);
}

export function recordNote(repoInput: string, kind: NoteEntry["kind"], text: string): NoteEntry {
  assertNoteText(text);
  // Under the state lock, like every other entry, so a note never lands in a run after its report.
  return addEntryToCurrentRun(repoInput, (): NoteEntry => ({ type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text })).entry;
}

export function artifactName(path: string): string {
  return basename(path);
}
