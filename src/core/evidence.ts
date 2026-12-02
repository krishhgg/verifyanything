import { closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve, relative, extname, basename, isAbsolute, posix, sep } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { currentBranch, dirtyFiles, headCommit, isGitRepo, worktreeBlobs } from "./git.js";
import { execGit, tail, type CommandResult, passed } from "./exec.js";
import { artifactKind, HEAD_BYTES, keepingOf, MASK_LIMIT, maskedText, nameRefusal, TOO_LARGE, type Refusal } from "./keep.js";
import { matchesAny } from "./glob.js";

export const VERIFY_DIR = ".verify";

/** The code checked out at one moment: a commit and branch, and the uncommitted changes on top of them. */
export interface Checkout {
  head?: string;
  branch?: string;
  /** How many files had uncommitted changes, outside .verify/. */
  dirtyFiles: number;
  /** A fingerprint of those changes, so two moments with the same count can still be told apart. Absent when there were none. */
  changes?: string;
  /**
   * For each registered check with results in the run, a fingerprint of the files it covers, as `va checks`
   * reads them. A result whose covered files are the same is a result on this code, whatever else changed.
   */
  covered?: Record<string, string>;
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
  /** For a registered check's result or proof: a fingerprint of the files the check covers (see coveredOf). */
  covered?: string;
}

export interface CheckEntry extends EntryBase {
  type: "check";
  name: string;
  checkId?: string;
  lane?: string;
  command: string;
  result: OutputSummary;
  /** The finding a repro check reproduces. A failure is then the bug showing, not a regression. */
  reproduces?: string;
  /**
   * For a repro check that failed: why the failure is not the bug showing, such as a timeout, or output
   * that misses the check's expect. A failure without it is the bug.
   */
  notReproduced?: string;
  /** The run that was current when the command started, when someone closed it before the result was written. */
  startedIn?: string;
}

/** Whether a check's run shows the bug it reproduces: it failed, and not for a reason that says nothing about the bug. */
export function showsBug(e: CheckEntry): boolean {
  return Boolean(e.reproduces) && !e.result.passed && !e.notReproduced;
}

/** For a repro check, the break is a candidate fix: reproduces, does-not-reproduce, and fix-fails replace can-fail, never-fails, and baseline-fails. */
export type CanFailVerdict = "can-fail" | "never-fails" | "baseline-fails" | "inverted" | "wrong-reason" | "flaky" | "reproduces" | "does-not-reproduce" | "fix-fails" | "error";

export interface CanFailEntry extends EntryBase {
  type: "can-fail";
  name: string;
  checkId?: string;
  command: string;
  verdict: CanFailVerdict;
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

/** Makes .verify/runs and .verify/.gitignore. Refuses when a link would send them, and all evidence, outside the repo. */
export function ensureVerifyDir(repo: string): string {
  const link = verifyLink(repo);
  if (link) throw new Error(`${link} is a symbolic link, so va would write evidence outside the repo. Replace it with a real ${link.endsWith(".gitignore") ? "file" : "folder"}, then rerun.`);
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
  let out: string;
  let failed: string | undefined;
  try {
    out = execGit(["check-ignore", "--no-index", "--stdin", "-z"], { cwd: repo, encoding: "utf8", input: RUN_PATHS.join("\0"), stdio: ["pipe", "pipe", "pipe"] });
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
  const ignored = new Set(out.split("\0").filter(Boolean));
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

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: the process exists but belongs to someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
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
  let text: string;
  let mtimeMs: number;
  try {
    text = readFileSync(path, "utf8");
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    return false; // Gone already: not stale, just free.
  }
  let owner: { pid?: unknown; host?: unknown } | undefined;
  try {
    owner = JSON.parse(text) as typeof owner;
  } catch {
    owner = undefined;
  }
  if (typeof owner?.pid !== "number") return Date.now() - mtimeMs > OWNERLESS_STALE_MS;
  // A lock from another machine on a shared disk cannot be checked, so it is never broken.
  return owner.host === hostname() && !pidAlive(owner.pid);
}

/**
 * Deletes a stale lock. Only the holder of the breaker lock may do it, and it checks again first, so
 * two waiters cannot both break the lock and both get in (specs/state, no-breaker).
 */
function breakStaleLock(path: string, owner: string): void {
  const breaker = `${path}.breaker`;
  if (!createExclusive(breaker, owner)) return;
  try {
    if (lockIsStale(path)) unlinkSync(path);
  } finally {
    unlinkSync(breaker);
  }
}

/**
 * Runs fn while holding a lock file of its own, such as one publish per run. It never waits: a live
 * holder makes it throw `busy`. A lock whose owner died is taken over.
 */
export function withFileLock<T>(path: string, busy: string, fn: () => T): T {
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() });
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
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() });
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

/** The lock file's text: who holds it now. Undefined when it is gone. */
function lockText(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return undefined;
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
  const owner = JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString(), id: randomBytes(4).toString("hex") });
  const started = Date.now();
  let holder: string | undefined;
  let since = started;
  for (let wait = 1; !createExclusive(path, owner); wait = Math.min(wait * 2, 50)) {
    if (lockIsStale(path)) breakStaleLock(path, owner);
    else {
      const now = Date.now();
      const text = lockText(path);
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
        throw new Error(
          `Another va process${typeof pid === "number" ? ` (pid ${pid})` : ""} has held ${path} for over ${Math.round(LOCK_TIMEOUT_MS / 1000)}s. If no agent or va command is working in this repo, delete ${path} and ${path}.breaker, then retry.`,
        );
      }
      if (now - started > LOCK_WAIT_MS) {
        throw new Error(
          `Other va calls kept ${path} busy for over ${Math.round(LOCK_WAIT_MS / 1000)}s, each holding it briefly, so this call gave up. Nothing is stuck: retry once fewer agents or va commands are working in this repo.`,
        );
      }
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
    if (open && !open.closed) markClosed(repo, open, opts.closedAs ?? { ...checkedOut(repo), covered: coveredOf(repo, checkIds(readEntries(open))) });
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
  const info: RunInfo = { runId, repo, dir, startedAt: new Date().toISOString(), ...checkedOut(repo), ...extra };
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

function uncommittedPaths(repo: string): string[] {
  return dirtyFiles(repo).filter((f) => !f.startsWith(".verify/"));
}

/** How many files have uncommitted changes, leaving out the evidence under .verify/. 0 outside git. */
export function uncommittedFiles(repo: string): number {
  return uncommittedPaths(repo).length;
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
    const abs = join(repo, path);
    let state: string;
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) state = `link ${readlinkSync(abs)}`;
      else if (st.isDirectory()) {
        // A submodule: its checked-out commit and its own uncommitted changes.
        const sub = existsSync(join(abs, ".git")) ? checkedOut(abs) : undefined;
        state = sub ? `submodule ${sub.head ?? "none"} ${sub.changes ?? "clean"}` : "folder";
      } else if (st.size <= budget) {
        budget -= st.size;
        state = `${st.mode & 0o111 ? "x" : "-"} ${createHash("sha256").update(readFileSync(abs)).digest("hex")}`;
      } else state = `${st.mode & 0o111 ? "x" : "-"} ${st.size} bytes, modified ${st.mtimeMs}`;
    } catch {
      state = "deleted";
    }
    hash.update(`${path}\0${state}\n`);
  }
  return `sha256:${hash.digest("hex")}`;
}

/** Files va writes under .verify/, which no check covers; files people write there, such as PROMISES.md, count. As checks.ts reads it. */
const VA_FILES = new Set(["checks.json", "PLAN.md", "plan.json", ".gitignore", "can-fail.lock"]);
function vaOwnState(path: string): boolean {
  if (!path.startsWith(`${VERIFY_DIR}/`)) return false;
  const rest = path.slice(VERIFY_DIR.length + 1);
  return VA_FILES.has(rest) || rest.startsWith("runs/") || rest.startsWith("can-fail.lock/");
}

/**
 * For each check id, a fingerprint of the files on disk that the registered check covers: each path, mode,
 * and blob id, as `va checks` reads covered files. A check that is gone, covers nothing, or a registry that
 * cannot be read gives none. The registry is read here, not through checks.ts, which imports this module.
 */
export function coveredOf(repo: string, ids: Iterable<string>, listing?: { path: string; mode: string; id: string }[]): Record<string, string> {
  const out: Record<string, string> = {};
  let checks: { id?: unknown; covers?: unknown }[];
  try {
    const parsed = JSON.parse(readFileSync(join(repo, VERIFY_DIR, "checks.json"), "utf8").replace(/^\uFEFF/, "")) as { checks?: unknown } | null;
    // An entry that is not an object names no check; va checks says what is wrong with it.
    checks = Array.isArray(parsed?.checks) ? (parsed.checks as unknown[]).filter((c): c is { id?: unknown; covers?: unknown } => typeof c === "object" && c !== null) : [];
  } catch {
    return out;
  }
  let blobs: { path: string; mode: string; id: string }[] | undefined | null = listing ?? null;
  for (const id of new Set(ids)) {
    const covers = checks.find((c) => c.id === id)?.covers;
    if (!Array.isArray(covers) || !covers.length || !covers.every((g) => typeof g === "string")) continue;
    blobs ??= worktreeBlobs(repo, (p) => !vaOwnState(p));
    if (!blobs) return out;
    let matched: { path: string; mode: string; id: string }[];
    try {
      matched = blobs.filter((f) => matchesAny(f.path, covers as string[]));
    } catch {
      continue; // A cover va checks would refuse: compare the whole tree instead.
    }
    // No file matched (sub/** sees only the submodule's gitlink): nothing to compare, so compare the whole tree.
    if (!matched.length) continue;
    const hash = createHash("sha256");
    for (const b of matched.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
      // A submodule is listed by its commit; its own uncommitted changes count too, as changesFingerprint counts them.
      const inside = b.mode === "160000" ? ` ${checkedOut(join(repo, b.path)).changes ?? "clean"}` : "";
      hash.update(`${b.path}\0${b.mode} ${b.id}${inside}\n`);
    }
    out[id] = `sha256:${hash.digest("hex")}`;
  }
  return out;
}

/** The checks with a result or a proof in these entries. */
export function checkIds(entries: Entry[]): string[] {
  return entries.flatMap((e) => ((e.type === "check" || e.type === "can-fail") && e.checkId !== undefined ? [e.checkId] : []));
}

/** The branch HEAD names in a repository with no commits yet, which rev-parse cannot give. */
function unbornBranch(repo: string): string | undefined {
  try {
    return execGit(["symbolic-ref", "--quiet", "--short", "HEAD"], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The commit, branch, and uncommitted changes checked out now. In a repository with no commits yet there
 * is a branch but no commit; outside git there is neither.
 */
export function checkedOut(repo: string): Checkout {
  if (!isGitRepo(repo)) return { dirtyFiles: 0 };
  const paths = uncommittedPaths(repo);
  const changes = changesFingerprint(repo, paths);
  const head = headCommit(repo);
  // With checks registered, keep the files on disk as of this moment: a check reads its starting code here,
  // and its result is filed under the covered files the command started on (addEntry).
  if (existsSync(join(repo, VERIFY_DIR, "checks.json"))) {
    const blobs = worktreeBlobs(repo, (p) => !vaOwnState(p));
    if (blobs) {
      listings.delete(listingKey(repo, head, changes));
      listings.set(listingKey(repo, head, changes), blobs);
      if (listings.size > 8) listings.delete(listings.keys().next().value!);
    }
  }
  return { head, branch: head ? currentBranch(repo) : unbornBranch(repo), dirtyFiles: paths.length, ...(changes ? { changes } : {}) };
}

/** The files on disk at the latest checkedOut calls, by repo and the code they were read at. */
const listings = new Map<string, { path: string; mode: string; id: string }[]>();
const listingKey = (repo: string, head: string | undefined, changes: string | undefined): string => `${repo}\0${head ?? ""}\0${changes ?? ""}`;

/**
 * The fields an entry keeps about the code it was recorded on. Work that runs a command takes this before
 * the command starts and passes it in the entry, so the result is filed under the code it ran on even if
 * HEAD or the files change while it runs.
 */
export function entryCode(at: Checkout = { dirtyFiles: 0 }): Pick<EntryBase, "head" | "dirty" | "changes"> {
  return { head: at.head, ...(at.dirtyFiles ? { dirty: at.dirtyFiles } : {}), ...(at.changes ? { changes: at.changes } : {}) };
}

/** A file under .verify/runs that is not valid JSON: a crash mid-write, or a hand edit. */
class BrokenRunFile extends Error {}

/** Parses a JSON file va wrote in a run, or names the file and the next step. */
function parseRunFile<T>(repo: string, file: string, fix: string): T {
  const text = readFileSync(file, "utf8");
  try {
    return JSON.parse(text) as T;
  } catch (e) {
    throw new BrokenRunFile(`${relative(repo, file).split(sep).join("/")} is not valid JSON (${(e as Error).message}). ${fix}`);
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

export function loadRun(repoInput: string, runId: string): RunInfo | undefined {
  const repo = resolve(repoInput);
  if (!RUN_ID.test(runId) || runId === "." || runId === "..") return undefined;
  const file = join(repo, VERIFY_DIR, "runs", runId, "run.json");
  if (!existsSync(file)) return undefined;
  refuseCommitted(repo, [`${VERIFY_DIR}/runs/${runId}`]);
  const info = parseRunFile<RunInfo>(repo, file, "Run va new-run to start a fresh run. This one stays on disk as it is.");
  return { ...info, repo, dir: join(repo, VERIFY_DIR, "runs", runId) };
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
  return readFileSync(pointer, "utf8").trim() || undefined;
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
  if ((entry.type === "check" || entry.type === "can-fail") && entry.checkId !== undefined && entry.covered === undefined) {
    // The covered files as the command started on them: the listing checkedOut kept when the run read its
    // starting code. Without one, the files now stand for them only if the code is still what it was.
    const start = listings.get(listingKey(run.repo, entry.head, entry.changes));
    let usable = Boolean(start);
    if (!start) {
      const now = checkedOut(run.repo);
      usable = now.head === entry.head && now.changes === entry.changes;
    }
    if (usable) {
      const covered = coveredOf(run.repo, [entry.checkId], start)[entry.checkId];
      if (covered) entry.covered = covered;
    }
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
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => parseRunFile<Entry>(run.repo, join(dir, f), fix));
}

function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "output";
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

export function saveOutputs(run: RunInfo, name: string, result: CommandResult): OutputSummary {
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
    tail: tail(combined, 30),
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
  const real = realpathSync(given);
  const shown = real === given ? opts.path : `${opts.path} (a link to ${real})`;
  if (isCommandLog(real)) {
    throw new Error(
      `Refused to keep ${shown}. It is a command log va keeps on this machine because it can hold secrets, and the report already shows the result. To share output, copy the lines that show the result into a file and attach that, or quote them in a note.`,
    );
  }
  // What attach keeps follows src/core/keep.ts: credential files and data va cannot read are refused,
  // images and video are kept as they are, and text is kept with credentials masked, as the report shows them.
  const refused = (r: Refusal): Error => new Error(`Refused to keep ${shown}. ${r.why} ${r.instead}`);
  const byName = nameRefusal(real);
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
    const rel = relative(realpathSync(repo), real);
    const outside = isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`);
    return addEntryToCurrentRun(repo, (run): ArtifactEntry => {
      // Number the copy after the files already there. Every writer holds the lock, so the name is free.
      let name: string;
      let dest: string;
      for (let n = readdirSync(join(run.dir, "artifacts")).length + 1; ; n++) {
        name = `${String(n).padStart(2, "0")}-${slugify(opts.label)}${extname(real).toLowerCase()}`;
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

export function recordNote(repoInput: string, kind: NoteEntry["kind"], text: string): NoteEntry {
  // Under the state lock, like every other entry, so a note never lands in a run after its report.
  return addEntryToCurrentRun(repoInput, (): NoteEntry => ({ type: "note", id: newEntryId(), at: new Date().toISOString(), kind, text })).entry;
}

export function artifactName(path: string): string {
  return basename(path);
}
