import { AsyncLocalStorage } from "node:async_hooks";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, copyFileSync, type Dirent, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { basename, dirname, join, resolve, relative, isAbsolute, win32 } from "node:path";
import { addEntryToCurrentRun, checkedOut, currentRun, currentRunId, ensureVerifyDir, entryCode, isAgentNote, movedNote, newEntryId, saveOutputs, type CanFailEntry, type CanFailVerdict } from "./evidence.js";
import { CommandCancelled, currentCancelSignal, currentPidNs, execGit, killRunningCommands, passed, pidAlive, probeEnv, programFile, realpathNative, repoFolder, runCommand, STOP_GRACE_MS, type CommandResult } from "./exec.js";
import { withManagedLauncherPath } from "../setup/copy.js";
import { TOOL_DIRS } from "./files.js";
import { gitTopLevel, headCommit, isAncestor, isGitRepo, resolveRef, trackedFilesDifferentFromRef, untrackedFiles } from "./git.js";
import { matchesAny } from "./glob.js";
import { changedBetween, checkRegExp, coveredFilesNow, getCheck, recordFailFirst, scratchCopyWarning, workingContent } from "./checks.js";
import { loadCrash, ranNoTests } from "./crash.js";
import { bare, clause } from "./text.js";
import { isVerifyState, VERIFY_DIR } from "./verifyDir.js";
import { compareFailure, comparisonText } from "./failureComparison.js";
import { isTestOrCheckFile } from "./diffChecks.js";

export { loadCrash };

export interface Edit {
  file: string;
  find: string;
  replace: string;
  /** Replace every occurrence instead of requiring exactly one. */
  all?: boolean;
}

export interface CanFailInput {
  command?: string;
  checkId?: string;
  name?: string;
  /** What the break does, in plain words. */
  description?: string;
  edits?: Edit[];
  /** A unified diff applied with `git apply`. Bytes keep a patch to a file that is not UTF-8 exact. */
  patch?: string | Uint8Array;
  /** Put product files back to this ref (for a bug fix: the base branch) while keeping test files as they are now. */
  againstRef?: string;
  /** Globs kept at their current content when using againstRef. Defaults to common test paths. */
  keep?: string[];
  timeoutSeconds?: number;
  /** A regular expression every broken run's output must match, so the check fails for the reason it claims. Defaults to the check's own. */
  expect?: string;
  /** Run each side this many times. Every unbroken run must pass and every broken run must fail. Default 1. */
  times?: number;
  /**
   * The finding a repro check reproduces. The break is then a candidate fix: the check must fail on the
   * current code and pass with the fix. Defaults to the check's own.
   */
  reproduces?: string;
}

/** For a repro check the passing side is the fix, so the same judgement runs with the sides swapped. */
const REPRO_VERDICT: Partial<Record<CanFailVerdict, CanFailVerdict>> = {
  "can-fail": "reproduces",
  "never-fails": "does-not-reproduce",
  "baseline-fails": "fix-fails",
};

/**
 * Files that hold dependencies, build settings, or test-runner settings. againstRef keeps them as they are
 * now: put back to the base, the check's own command or imports may not exist there, and the broken run
 * fails for that reason instead of the code under test.
 */
export const SETTINGS_KEEP = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/.yarnrc*",
  "**/pnpm-lock.yaml",
  "**/pnpm-workspace.yaml",
  "**/bun.lock",
  "**/bun.lockb",
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/.npmrc",
  "**/tsconfig*.json",
  "**/jsconfig*.json",
  "**/babel.config.*",
  "**/.babelrc*",
  "**/vitest.config.*",
  "**/vitest.workspace.*",
  "**/vite.config.*",
  "**/jest.config.*",
  "**/playwright.config.*",
  "**/cypress.config.*",
  "**/karma.conf.*",
  "**/.mocharc*",
  "**/pyproject.toml",
  "**/setup.cfg",
  "**/setup.py",
  "**/tox.ini",
  "**/pytest.ini",
  "**/conftest.py",
  "**/requirements*.txt",
  "**/Pipfile",
  "**/Pipfile.lock",
  "**/poetry.lock",
  "**/uv.lock",
  "**/Cargo.toml",
  "**/Cargo.lock",
  "**/go.mod",
  "**/go.sum",
  "**/go.work",
  "**/go.work.sum",
  "**/Gemfile",
  "**/Gemfile.lock",
  "**/*.gemspec",
  "**/.rspec",
  "**/pom.xml",
  "**/build.gradle",
  "**/build.gradle.kts",
  "**/settings.gradle",
  "**/settings.gradle.kts",
  "**/gradle.properties",
  "**/gradle/libs.versions.toml",
  "**/composer.json",
  "**/composer.lock",
  "**/phpunit.xml*",
  "**/*.csproj",
  "**/*.sln",
  "**/Directory.Packages.props",
  "**/Package.swift",
  "**/Package.resolved",
  "**/mix.exs",
  "**/mix.lock",
  "**/Makefile",
  "**/justfile",
];

export const DEFAULT_KEEP = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.e2e.*",
  "**/__tests__/**",
  "**/test/**",
  "**/tests/**",
  "**/spec/**",
  "**/e2e/**",
  "**/*_test.go",
  "**/test_*.py",
  "**/*_test.py",
  "**/*Tests.swift",
  "**/*Test.java",
  "**/*Test.kt",
  "**/*_spec.rb",
  "**/testdata/**",
  "**/fixtures/**",
  ".verify/**",
  ".agents/**",
  ".claude/**",
  ".cursor/**",
  ".codex/**",
  ".gemini/**",
  "AGENTS.md",
  "CLAUDE.md",
  "GEMINI.md",
  ...SETTINGS_KEEP,
];

interface Snapshot {
  path: string;
  existed: boolean;
  /** bodyHash of what the path held: the file's bytes, or the target of a symlink. */
  sha256?: string;
  backup?: string;
  mode?: number;
  /**
   * The target, in base64 since it may not be UTF-8, when the path was a symlink. It is put back as a
   * symlink, never written into its target.
   */
  link?: string;
  /** Whether the file exists once the break is applied, and its sha256 then. */
  brokenExists: boolean;
  brokenSha256?: string;
  /** The mode a patch gave the file, when it sets one. */
  brokenMode?: number;
  /**
   * For a file the break creates: how many of the folders above it did not exist, nearest first. The
   * restore removes them again once they are empty.
   */
  newDirs?: number;
}

/** The file holds its original bytes and the mode the break gave it: a break that changed only the mode. */
function holdsModeBreak(abs: string, s: Snapshot): boolean {
  return s.mode !== undefined && s.brokenMode !== undefined && s.brokenMode !== s.mode && s.link === undefined && (statSync(abs).mode & 0o7777) === s.brokenMode;
}

/**
 * One generation of the can-fail lock: .verify/can-fail.lock/<n>.json. The highest generation is the lock.
 * A run takes it by creating generation n+1, which only one process can do, and only once generation n is
 * done or its owner is gone. Generations are never reused while they are the highest, so a run that read
 * an old generation can never take a newer one by mistake.
 */
interface LockRecord {
  version: 2;
  /** The can-fail run that holds this generation. */
  id: string;
  pid: number;
  host: string;
  startedAt: string;
  /**
   * running: no break on disk, before the break or once its restore put every file back. breaking: the
   * break may be on disk. done: released. failed: released, but a restore failed.
   */
  state: "running" | "breaking" | "done" | "failed";
  backupDir?: string;
  snapshots?: Snapshot[];
  /** When the process started (processStart), so a new process that takes the pid does not look like the owner. */
  pidStart?: string;
  /** Linux PID namespace (`pid:[...]`), so a process in another sandbox/container on the same host is treated as unknown. */
  pidNs?: string;
  /** Set by va restore --force-stale once the person says the owner is gone, which va cannot see itself. */
  abandonedAt?: string;
}

/** The lock a 0.1.0 run left: one file at .verify/can-fail.lock. */
interface LegacyLock {
  id?: string;
  pid: number;
  snapshots: Snapshot[];
  /** Set by va restore --force-stale. */
  abandonedAt?: string;
}

function legacyOwner(repo: string, legacy: LegacyLock): Owner {
  return legacy.abandonedAt ? "gone" : ownerOf(repo, legacy, () => false);
}

const LOCK = "can-fail.lock";

/** Runs in this process that hold or are taking the lock. Two MCP tool calls share a pid; this tells them apart. */
const activeRuns = new Set<string>();

/**
 * Runs in this process whose break may be on disk, each with what puts its files back. An MCP server can
 * run check_can_fail in several repos at once, so one handler stops every check, waits for every run to
 * restore and release its lock, and only then exits. SIGHUP comes with a closed terminal or a dropped ssh
 * session.
 */
const breaking = new Map<string, (signal: NodeJS.Signals) => Promise<void>>();
const STOP_SIGNALS: NodeJS.Signals[] = process.platform === "win32" ? ["SIGINT", "SIGTERM"] : ["SIGINT", "SIGTERM", "SIGHUP"];
const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 };
let stopping = false;

function onStopSignal(signal: NodeJS.Signals): void {
  if (stopping) return; // a second signal while stopping changes nothing
  stopping = true;
  killRunningCommands();
  void Promise.allSettled([...breaking.values()].map((stop) => stop(signal))).then(() => process.exit(SIGNAL_EXIT[signal] ?? 1));
}

function addBreaking(id: string, stop: (signal: NodeJS.Signals) => Promise<void>): void {
  // process.on, and kept while stopping: exec.ts re-raises a signal nobody else listens for, which would
  // kill this process before the restore.
  if (!breaking.size && !stopping) for (const s of STOP_SIGNALS) process.on(s, onStopSignal);
  breaking.set(id, stop);
}

function removeBreaking(id: string): void {
  breaking.delete(id);
  if (!breaking.size && !stopping) for (const s of STOP_SIGNALS) process.removeListener(s, onStopSignal);
}

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * When a process started, or undefined when va cannot tell. With the pid it names one process: a pid that a
 * new process took, such as pid 1 in a restarted container, has another start time. On Linux it is the boot
 * id and the clock ticks since boot from /proc, so a process from before a reboot never matches either.
 */
export function processStart(repo: string, pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The name in parentheses can hold spaces; the fields after the last ")" start at field 3, so field 22,
      // the start time, is the 20th.
      const ticks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
      return ticks && /^\d+$/.test(ticks) ? `${boot}:${ticks}` : undefined;
    } catch {
      return undefined;
    }
  }
  if (process.platform === "win32") {
    const avoid = [repoFolder(repo)];
    const ps = programFile("powershell", avoid);
    if (!ps || !/\.(exe|com)$/i.test(ps)) return undefined;
    try {
      // probeEnv strips PSModulePath (avoiding PowerShell 7 -> 5.1 autoload breakage and repo module hijacking)
      // alongside other code-loading env vars and filters PATH to trusted folders.
      const out = execFileSync(
        ps,
        ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().Ticks`],
        { cwd: win32.dirname(ps), env: probeEnv(avoid), encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 },
      ).trim();
      return /^\d+$/.test(out) ? `win:${out}` : undefined;
    } catch {
      return undefined;
    }
  }
  // By full path from PATH, as va starts every program, never from the repo or the current folder: a repo's
  // own bin/ps on PATH would run its code.
  const ps = programFile("ps", [repoFolder(repo)]);
  if (!ps) return undefined;
  try {
    const out = execFileSync(ps, ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } }).trim();
    return out ? `ps:${out}` : undefined;
  } catch {
    return undefined;
  }
}

/** This process's start time, read once on first use: elsewhere than Linux it runs ps. */
let ownStart: string | undefined | null = null;
function ownStartTime(repo: string): string | undefined {
  if (ownStart === null) ownStart = processStart(repo, process.pid);
  return ownStart;
}

/**
 * What va can tell about the process behind a lock generation or a check-run record. running: alive on this
 * machine, and the same process when a start time was recorded. gone: its process ended, or a new one took
 * its pid. unknown: on another host, which may be another machine or a container with its own hostname, or
 * a live pid with no start time to compare. va treats unknown as running: it never restores over it, and it
 * names the command that clears it once the person knows the process is gone.
 */
type Owner = "running" | "gone" | "unknown";

function ownerOf(repo: string, r: { pid: number; host?: string; pidStart?: string; pidNs?: string }, inThisProcess: () => boolean): Owner {
  if (r.host !== undefined && r.host !== hostname()) return "unknown";
  const ownNs = currentPidNs();
  if (r.pidNs !== undefined && ownNs !== undefined && r.pidNs !== ownNs) return "unknown";
  if (r.pid === process.pid && (!r.pidStart || !ownStartTime(repo) || r.pidStart === ownStartTime(repo))) return inThisProcess() ? "running" : "gone";
  if (!pidAlive(repo, r.pid)) return "gone";
  if (!r.pidStart) return "unknown";
  const now = processStart(repo, r.pid);
  if (now === undefined) return "unknown";
  return now === r.pidStart ? "running" : "gone";
}

/** The process behind a lock file or record, as messages name it. */
function who(r: { pid: number; host?: string; startedAt?: string }): string {
  return `pid ${r.pid}${r.host && r.host !== hostname() ? ` on ${r.host}` : ""}${r.startedAt ? `, started ${r.startedAt}` : ""}`;
}

/** What to do about a lock file or record held by a process that is running, or that va cannot see. */
function holderAdvice(rel: string, r: { pid: number; host?: string; pidNs?: string }, owner: Owner, then: string, restore = "va restore"): string {
  if (owner === "running") return `Wait for it to finish, then ${then}.`;
  const ownNs = currentPidNs();
  const why =
    r.host !== undefined && r.host !== hostname()
      ? `va cannot see processes on ${r.host}, which may be another machine or a container with its own hostname`
      : r.pidNs !== undefined && ownNs !== undefined && r.pidNs !== ownNs
        ? `pid ${r.pid} ran in another PID namespace (such as a sandbox or container), so va cannot see whether it is still running`
        : `pid ${r.pid} is alive on this machine, but va cannot tell whether it is still that run`;
  return `${why}, so va treats it as still running. If that process is gone, run ${restore} --force-stale ${shellWord(rel)}, then ${then}. Run it only once you know: it treats the run as stopped and puts its files back.`;
}

interface TraceEvent {
  step: string;
  /** The file a per-file step acted on. */
  file?: string;
  /** What a restore found: the break (and put the original back), the original already, or something else. */
  outcome?: "restored" | "original" | "kept" | "error";
  /** A lock generation number. */
  n?: number;
  /** The files the break touches. */
  files?: string[];
}

/**
 * The steps one can-fail run or `va restore` takes, one JSON line each, in the order it takes them. Each step
 * is an action in specs/can-fail/CanFail.tla; test/canfail-trace.test.ts checks real traces against it.
 */
class Trace {
  constructor(readonly file?: string) {}

  record(event: TraceEvent): void {
    if (!this.file) return;
    try {
      appendFileSync(this.file, JSON.stringify(event) + "\n");
    } catch {
      // The trace is evidence about the run, not part of its state.
    }
  }
}

const stepCounts = new Map<string, number>();

/**
 * Records a step in the trace, then runs the test-only hooks at it. VA_FAULT=<step>[#n] kills this process
 * with SIGKILL the nth time it reaches <step>, so no handler or finally block runs, as with kill -9.
 * VA_PAUSE=<step>[#n]@<file> writes <file>.paused and waits at that step until <file> exists. VA_FAIL=<step>[#n]
 * throws an error there. None is set
 * in normal use.
 */
function step(name: string, trace?: Trace, detail: Omit<TraceEvent, "step"> = {}): void {
  trace?.record({ step: name, ...detail });
  const count = (stepCounts.get(name) ?? 0) + 1;
  stepCounts.set(name, count);
  const at = (spec: string): boolean => {
    const [s, n] = spec.split("#");
    return s === name && Number(n ?? 1) === count;
  };
  const pause = process.env.VA_PAUSE;
  const sep = pause?.indexOf("@") ?? -1;
  if (pause && sep > 0 && at(pause.slice(0, sep))) {
    const file = pause.slice(sep + 1);
    writeFileSync(`${file}.paused`, "");
    const until = Date.now() + 60_000;
    while (!existsSync(file) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  const fault = process.env.VA_FAULT;
  if (fault && at(fault)) process.kill(process.pid, "SIGKILL");
  // VA_FAIL=<step>[#n] throws there instead, as a failed system call would.
  const fail = process.env.VA_FAIL;
  if (fail && at(fail)) throw new Error(`injected failure at ${name}`);
}

/** Resolves symlinks in the longest existing prefix, so /var and /private/var on macOS compare equal. */
function canonical(path: string): string {
  let head = path;
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    rest.unshift(basename(head));
    head = parent;
  }
  try {
    head = realpathNative(head);
  } catch {
    // Keep the unresolved path; the containment check below still applies.
  }
  return join(head, ...rest);
}

/**
 * Like safeRepoPath, but resolves only the folders above the file. A symlink at the path itself stays the
 * path, so a write replaces the link instead of writing into whatever it points at.
 */
function safeRepoPathNoFollow(repo: string, file: string): string {
  const root = canonical(repo);
  const abs = resolve(repo, file);
  const rel = relative(root, join(canonical(dirname(abs)), basename(abs)));
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${file} is outside the repository.`);
  if (rel.split(/[\\/]/)[0] === ".git") throw new Error(`Refusing to touch ${file}.`);
  return rel.split("\\").join("/");
}

/**
 * The file's mode now with the executable bits set where it is readable, or cleared, as a checkout of a
 * blob with mode 100755 or 100644 leaves it. A file that does not exist yet gets 755 or its default.
 */
function withExec(abs: string, exec: boolean): number | undefined {
  const st = lstatSync(abs, { throwIfNoEntry: false });
  if (!st?.isFile()) return exec ? 0o755 : undefined;
  const m = st.mode & 0o7777;
  return exec ? m | ((m & 0o444) >> 2) : m & ~0o111;
}

/** The mode and object of each path at the ref, as `git ls-tree` lists them. A path missing there has no entry. */
function treeEntries(repo: string, ref: string, paths: string[]): Map<string, { mode: string; id: string }> {
  const entries = new Map<string, { mode: string; id: string }>();
  for (let i = 0; i < paths.length; i += 500) {
    const out = gitBytes(repo, ["ls-tree", "-z", ref, "--", ...paths.slice(i, i + 500)], ref).toString("utf8");
    for (const rec of out.split("\0").filter(Boolean)) {
      const tab = rec.indexOf("\t");
      const [mode, , id] = rec.slice(0, tab).split(" ");
      entries.set(rec.slice(tab + 1), { mode: mode!, id: id! });
    }
  }
  return entries;
}

/** The mode of each path in the index now, as `git ls-files -s` lists it. An untracked path has none. */
function indexEntries(repo: string, paths: string[]): Map<string, string> {
  const modes = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 500) {
    const out = gitBytes(repo, ["ls-files", "-s", "-z", "--", ...paths.slice(i, i + 500)], "the index").toString("utf8");
    for (const rec of out.split("\0").filter(Boolean)) {
      const tab = rec.indexOf("\t");
      modes.set(rec.slice(tab + 1), rec.slice(0, tab).split(" ")[0]!);
    }
  }
  return modes;
}

/** A boolean git config value of the repo, or undefined when it is not set. */
function gitConfigBool(repo: string, key: string): boolean | undefined {
  try {
    return execGit(["config", "--bool", "--get", key], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() === "true";
  } catch {
    return undefined;
  }
}

/** Whether git takes --attr-source (2.40 and later), which reads .gitattributes from a commit. */
function gitSupportsAttrSource(repo: string): boolean {
  try {
    execGit(["--attr-source=HEAD", "rev-parse", "HEAD"], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The output of a git command, or an error that names the file it was for. */
function gitBytes(repo: string, args: string[], what: string): Buffer {
  try {
    return execGit(["-c", "core.quotePath=false", ...args], { cwd: repo, stdio: ["ignore", "pipe", "pipe"], maxBuffer: 256 * 1024 * 1024 });
  } catch (e) {
    const err = (e as { stderr?: Buffer }).stderr?.toString().trim();
    throw new Error(`git could not read ${what}${err ? `: ${err}` : "."}`);
  }
}

function safeRepoPath(repo: string, file: string): string {
  // Comparing real paths also refuses a symlink inside the repo that points outside it.
  const root = canonical(repo);
  const rel = relative(root, canonical(resolve(repo, file)));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${file} is outside the repository.`);
  if (rel.split(/[\\/]/)[0] === ".git") throw new Error(`Refusing to touch ${file}.`);
  return rel.split("\\").join("/");
}

/** The folders above a repo-relative path, nearest first, up to the repo root. */
function foldersAbove(path: string): string[] {
  const out: string[] = [];
  for (let d = dirname(path); d !== "." && d !== "/" && d !== ""; d = dirname(d)) out.push(d);
  return out;
}

/** The paths among `dirs` that the index holds as submodules: gitlinks, mode 160000, checked out or not. */
function gitlinks(repo: string, dirs: string[]): Set<string> {
  const links = new Set<string>();
  for (let i = 0; i < dirs.length; i += 500) {
    const out = gitBytes(repo, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...dirs.slice(i, i + 500)], "the index").toString("utf8");
    for (const rec of out.split("\0").filter(Boolean)) if (rec.startsWith("160000 ")) links.add(rec.slice(rec.indexOf("\t") + 1));
  }
  return links;
}

/**
 * Throws unless every path belongs to this repository. A file in a submodule, in a clone or worktree inside the
 * repo (a folder above it holds .git), or outside git in a subfolder where va ran on its own (it holds .verify)
 * belongs to another repository with its own can-fail lock. A break there would be in this lock only, and
 * check runs in that repository read theirs. specs/can-fail/CanFailRepos.tla models it as CrossRepoBreak.
 */
function assertOwnFiles(repo: string, paths: string[]): void {
  const inGit = isGitRepo(repo);
  const dirs = [...new Set(paths.flatMap(foldersAbove))];
  const links = inGit && dirs.length ? gitlinks(repo, dirs) : new Set<string>();
  const there = (d: string, name: string): boolean => lstatSync(join(repo, d, name), { throwIfNoEntry: false }) !== undefined;
  for (const path of paths) {
    if (path.split("/").includes(".git")) throw new Error(`Refusing to touch ${path}: it is inside a .git folder, which belongs to git.`);
    for (const d of foldersAbove(path)) {
      const what = links.has(d)
        ? "a submodule, so it belongs to another git repository"
        : there(d, ".git")
          ? "a git repository of its own (it holds .git), such as a nested clone or a worktree"
          : !inGit && lstatSync(join(repo, d, VERIFY_DIR), { throwIfNoEntry: false })?.isDirectory()
            ? `a folder with its own ${VERIFY_DIR}, which va treats as a project of its own`
            : undefined;
      if (what) {
        throw new Error(
          `${path} is inside ${d}, ${what}. That folder keeps its own can-fail lock, so check runs there would not see a break planted from here. Run can-fail there instead, with --repo ${shellWord(d)} (check_can_fail with repo set to it).`,
        );
      }
    }
  }
}

/** What a path holds: a file's bytes, or the target of a symlink, which is never followed. */
type Body = Buffer | { link: Buffer };

function isLink(body: Body | undefined): body is { link: Buffer } {
  return body !== undefined && !Buffer.isBuffer(body);
}

/**
 * sha256 of a file's bytes, as hex. A symlink's is "symlink:" and the sha256 of its target, which no file's
 * hex hash can equal, so a file and a symlink never compare as the same content.
 */
function bodyHash(body: Body): string {
  return isLink(body) ? `symlink:${sha(body.link)}` : sha(body);
}

/** What the path holds, without following a symlink at it, or undefined when nothing is there. */
function readBody(abs: string): Body | undefined {
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
    throw e;
  }
  // As bytes: a target need not be UTF-8, and a string would replace what is not.
  if (st.isSymbolicLink()) return { link: readlinkSync(abs, { encoding: "buffer" }) };
  return readFileSync(abs);
}

/** bodyHash of what the path holds, or undefined when nothing is there. */
function hashOf(abs: string): string | undefined {
  const body = readBody(abs);
  return body === undefined ? undefined : bodyHash(body);
}

/** The permission bits of the file at the path, or undefined for a symlink or nothing. */
function fileMode(abs: string): number | undefined {
  const st = lstatSync(abs, { throwIfNoEntry: false });
  return st && !st.isSymbolicLink() ? st.mode & 0o7777 : undefined;
}

/** The temporary file a run writes next to `abs` before renaming it into place. */
function tempFor(abs: string, id: string): string {
  return join(dirname(abs), `.${basename(abs)}.va-${id}.tmp`);
}

/**
 * The mtime for a file written at `abs`: at least one whole second past both `now` and the mtime of what
 * `abs` holds. Build caches trust mtimes: CPython reuses a .pyc while the source has the same mtime in whole
 * seconds and the same size, and whole-second build tools such as Apple's GNU Make 3.81 on macOS rebuild
 * only when the source's whole-second mtime is strictly newer than the artifact's. When the clean or broken
 * pass just compiled an artifact at `now`, writing the break or restore at `now` lands in the same whole
 * second and skips the rebuild. Adding a whole second past `max(now, old)` ensures both the break and the
 * restore land in a strictly later whole second than both the prior file and any artifact just built.
 */
function laterMtime(abs: string): number {
  const times: number[] = [Date.now()];
  // A symlink's own mtime, and its target's. A symlink that leads nowhere, or to itself, has only its own.
  for (const read of [lstatSync, statSync]) {
    try {
      const st = read(abs, { throwIfNoEntry: false });
      if (st) times.push(st.mtimeMs);
    } catch {
      // ELOOP, or a target va cannot read.
    }
  }
  return Math.max(...times.map((t) => Math.ceil(t) + 1000));
}

/**
 * Replaces the file, or the symlink, in one rename, so a kill never leaves it half written. A symlink at
 * `abs` is replaced, never followed. `content` undefined deletes it. A file gets the mtime laterMtime gives.
 */
function writeWhole(abs: string, content: Body | undefined, id: string, mode?: number): void {
  if (content === undefined) {
    rmSync(abs, { force: true });
    return;
  }
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = tempFor(abs, id);
  rmSync(tmp, { force: true });
  if (isLink(content)) {
    symlinkSync(content.link, tmp);
  } else {
    // Private until its mode is set, so the bytes of a private file are never readable by others on the way.
    writeFileSync(tmp, content, mode === undefined ? undefined : { mode: 0o600 });
    if (mode !== undefined) chmodSync(tmp, mode);
    utimesSync(tmp, new Date(), new Date(laterMtime(abs)));
  }
  step("temp-written");
  renameSync(tmp, abs);
}

interface RestoreResult {
  /** Every file holds its original bytes. */
  ok: boolean;
  /** Files that held the break and now hold their original bytes again. */
  restored: string[];
  /** Files someone changed while the break was applied. They are left as they are. */
  conflicts: string[];
  /** The paths of those files. */
  conflictPaths: string[];
  /** Restores that failed and can be retried. The lock stays until they succeed. */
  errors: string[];
  /** The paths behind those errors. */
  errorPaths: string[];
}

/** A path as one shell word, so a space, a glob, or a quote in it stays part of the name. */
const shellWord = (path: string): string => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(path) ? path : `'${path.replace(/'/g, `'\\''`)}'`);

/**
 * Where a snapshot's backup is on disk. va records it relative to the repo, so a repo that moves, or a
 * container that mounts it at another path, keeps finding it. An older va recorded the absolute path: the
 * part from .verify/runs/ on is read against the repo's place now. trustedSnapshots checks the result.
 */
function backupPath(repo: string, backup: string): string {
  if (!isAbsolute(backup)) return resolve(repo, backup);
  const posix = backup.split("\\").join("/");
  const at = posix.lastIndexOf(`/${VERIFY_DIR}/runs/`);
  return at < 0 ? backup : join(repo, posix.slice(at + 1));
}

/** A path inside the repo as the lock records it: relative to the repo, separated by "/". */
function repoRelative(repo: string, abs: string): string {
  return relative(repo, abs).split("\\").join("/");
}

/**
 * The folders above the snapshot's path that did not exist before the run, nearest first, as it counted
 * them. Only folders above a path trustedSnapshots checked, so a count from any lock stays in the repo.
 */
function newFolders(s: Snapshot): string[] {
  const out: string[] = [];
  for (let d = dirname(s.path), i = 0; i < (s.newDirs ?? 0) && d !== "." && d !== "/" && d !== ""; d = dirname(d), i++) out.push(d);
  return out;
}

/**
 * Removes the folders a break made for a file that did not exist, nearest first, while they are empty.
 * A folder that holds anything, someone's file or another file of the break not restored yet, stays.
 */
function removeNewFolders(repo: string, s: Snapshot): void {
  for (const d of newFolders(s)) {
    try {
      rmdirSync(join(repo, d));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") return;
    }
  }
}

/** What to do about a file a 0.1.0 lock lists that no longer holds its original bytes. */
function unverifiable(repo: string, s: Snapshot): string {
  const putBack = s.existed && s.backup ? `put the original back from the repo root with: cp -- ${shellWord(repoRelative(repo, backupPath(repo, s.backup)))} ${shellWord(s.path)}` : "delete it";
  return `${s.path} differs from before an interrupted can-fail run. That run was from an older va, which did not record what its break wrote, so va cannot tell the break from later edits and left the file as it is. If ${s.path} holds only the break, ${putBack}. To keep it as it is, delete ${VERIFY_DIR}/${LOCK}. Then rerun.`;
}

/** What the path held before the run, for a message about a file the restore left as it is. */
function original(repo: string, s: Snapshot): string {
  if (!s.existed) return "It did not exist before the run.";
  // A symlink's target is kept in the lock itself, so it has no backup file.
  if (s.link !== undefined) return `Before the run it was a symlink to ${Buffer.from(s.link, "base64").toString()}.`;
  return s.backup ? `The original is in ${repoRelative(repo, backupPath(repo, s.backup))}.` : "va kept no copy of it.";
}

/**
 * What to do with a file that holds neither its original nor the break: someone or the check changed it
 * while the break was on disk. Without a choice it is left as it is and reported. "original" puts back
 * what it held before the run: the backup, the link target, no file, or the mode. "keep" keeps it as it is
 * now. Only `va restore` passes a choice, when the person asks.
 */
export type Resolve = "original" | "keep";

/**
 * Puts back each file that still holds the break. A file that holds anything else was changed by someone
 * else while the break was applied: it is left as it is, and the original stays in the backup.
 */
function restoreSnapshots(repo: string, id: string, snapshots: Snapshot[], phase: "recover" | "restore" | "signal", trace?: Trace, resolve?: Resolve): RestoreResult {
  const conflicts: string[] = [];
  const conflictPaths: string[] = [];
  const errors: string[] = [];
  const errorPaths: string[] = [];
  const restored: string[] = [];
  for (const s of snapshots) {
    const abs = join(repo, s.path);
    let outcome: TraceEvent["outcome"] = "error";
    try {
      rmSync(tempFor(abs, id), { force: true });
      const now = hashOf(abs);
      if (now === s.sha256) {
        outcome = "original";
        // A run killed after it made a file's folders, and before or after it wrote the file, leaves them.
        if (!s.existed) removeNewFolders(repo, s);
        // A patch can change only the mode. Put it back only while the file has the mode the break gave it.
        if (s.mode !== undefined && s.brokenMode !== undefined && s.brokenMode !== s.mode) {
          const mode = statSync(abs).mode & 0o7777;
          if (mode === s.brokenMode || (mode !== s.mode && resolve === "original")) {
            step("chmod");
            chmodSync(abs, s.mode);
            outcome = "restored";
          } else if (mode !== s.mode) {
            outcome = "kept";
            if (resolve !== "keep") {
              conflicts.push(`${s.path}'s mode changed while the break was applied, so it was left as it is. Its mode before the run was ${s.mode.toString(8)}.`);
              conflictPaths.push(s.path);
            }
          }
        }
        continue;
      }
      if (s.brokenExists === undefined) {
        // A lock from va 0.1.0 does not record what its break wrote, so the break cannot be told from a
        // later edit. The file stays as it is, and so does the lock, until the person picks one.
        outcome = "kept";
        errors.push(unverifiable(repo, s));
        continue;
      }
      const holdsBreak = s.brokenExists ? now !== undefined && now === s.brokenSha256 : now === undefined;
      if (!holdsBreak && resolve !== "original") {
        outcome = "kept";
        if (resolve === "keep") continue;
        conflicts.push(`${s.path} changed while the break was applied, so it was left as it is, and may still hold the break. ${original(repo, s)}`);
        conflictPaths.push(s.path);
        continue;
      }
      if (!s.existed) {
        rmSync(abs, { force: true });
        removeNewFolders(repo, s);
        outcome = "restored";
        continue;
      }
      if (s.link !== undefined) {
        writeWhole(abs, { link: Buffer.from(s.link, "base64") }, id);
        if (hashOf(abs) !== s.sha256) errors.push(`${s.path} did not restore as the symlink it was`);
        else outcome = "restored";
        continue;
      }
      const backup = backupPath(repo, s.backup!);
      const bytes = readFileSync(backup);
      if (sha(bytes) !== s.sha256) {
        errors.push(`the backup of ${s.path} at ${repoRelative(repo, backup)} does not match its recorded sha256`);
        continue;
      }
      // A file that holds the break with another mode than the break wrote was chmodded meanwhile, by someone
      // or a git switch that flipped only its executable bit: the original bytes go back with that mode,
      // unless the person asked for the original, mode and all.
      const modeNow = holdsBreak && resolve !== "original" ? fileMode(abs) : undefined;
      writeWhole(abs, bytes, id, modeNow !== undefined && modeNow !== (s.brokenMode ?? s.mode) ? modeNow : s.mode);
      if (hashOf(abs) !== s.sha256) errors.push(`${s.path} did not restore byte for byte`);
      else outcome = "restored";
    } catch (e) {
      // Whatever was decided before the failure, the file was not put back, so the lock keeps it.
      outcome = "error";
      errors.push(`Could not restore ${s.path}: ${(e as Error).message}. It still holds the break.`);
    } finally {
      if (outcome === "restored") restored.push(s.path);
      if (outcome === "error") errorPaths.push(s.path);
      step(`${phase}-file`, trace, { file: s.path, outcome });
    }
  }
  return { ok: !conflicts.length && !errors.length, restored, conflicts, conflictPaths, errors, errorPaths };
}

/**
 * The processes whose working folder is inside the repo, each keyed by pid and start time, with its command
 * line. From /proc, so Linux only; undefined elsewhere. A process of another user is skipped.
 */
function processesIn(repo: string): Map<string, string> | undefined {
  if (process.platform !== "linux") return undefined;
  const root = canonical(repo);
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p) && Number(p) !== process.pid);
  } catch {
    return undefined;
  }
  const found = new Map<string, string>();
  for (const pid of pids) {
    try {
      const rel = relative(root, readlinkSync(`/proc/${pid}/cwd`));
      if (rel.startsWith("..") || isAbsolute(rel)) continue;
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
      const cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ");
      found.set(`${pid}:${start}`, cmd.length > 120 ? `${cmd.slice(0, 117)}...` : cmd);
    } catch {
      // Gone meanwhile, a kernel thread, or another user's.
    }
  }
  return found;
}

/** How many files or problems a message names before it counts the rest, so the step after the list stays in view. */
const NAMED = 5;

/**
 * The files, or for more than NAMED, how many there are, the first few, and `all`, which says where the
 * rest are listed. A break planted by a patch or by againstRef can span hundreds of files.
 */
function someFiles(paths: string[], all?: string): string {
  if (paths.length <= NAMED) return paths.join(", ");
  return `${paths.length} files: ${paths.slice(0, NAMED).join(", ")}, and ${paths.length - NAMED} more${all ? `, ${all}` : ""}`;
}

/** The problem sentences, or for more than NAMED, the first few and a count of the rest, with `more` saying where to read them. */
function someProblems(problems: string[], more: string): string {
  if (problems.length <= NAMED) return problems.join(" ");
  const rest = problems.length - NAMED;
  return `${problems.slice(0, NAMED).join(" ")} ${rest} more like ${rest === 1 ? "it is" : "these are"} not shown here. ${more}`;
}

/** Names untracked files that againstRef left as they are, and what to do if they belong to the change. */
function untouched(files: string[]): string {
  const shown = files.slice(0, 10).join(", ") + (files.length > 10 ? `, and ${files.length - 10} more` : "");
  const one = files.length === 1;
  return `Not touched: ${shown} (untracked). If ${one ? "it is" : "they are"} part of the change, commit or stage ${one ? "it" : "them"} (git add) and rerun.`;
}

/** One run of the check. Its output is saved to the evidence run only when the entry is written. */
interface Pass {
  label: string;
  result: CommandResult;
  passed: boolean;
  /** stdout and stderr, for matching. */
  output: string;
}

interface Judgement {
  verdict: CanFailVerdict;
  /** For wrong-reason: the expect the broken output did not match. */
  missed?: string;
  /** For no-tests: whether the run that ran none was one of the clean runs, the side that must pass. */
  noTestsClean?: boolean;
  /** The runs the entry shows as clean and broken. */
  clean: Pass;
  broken: Pass;
  crash?: string;
  cleanPasses: number;
  brokenPasses: number;
}

/** The first expect a run's output does not match, and that run. */
function missedExpect(runs: Pass[], expects: string[]): { expect: string; run: Pass } | undefined {
  for (const expect of expects) {
    const re = checkRegExp(expect);
    const run = runs.find((r) => !re.test(r.output));
    if (run) return { expect, run };
  }
  return undefined;
}

/**
 * Every unbroken run must pass and every broken run must fail, for the reason each of `expects` names.
 * Runs that disagree make the check flaky. A broken run that timed out, or without `expect` one that
 * crashed while loading or compiling, did not fail for the check's reason: that is wrong-reason, with the
 * timeout or the crash line in `crash`. A run whose test runner ran no tests shows nothing either way: that
 * is no-tests, with the line that shows it in `crash`. `timeoutSeconds` is the limit the runs had, which a
 * timeout names: the time a run took past it depends on how busy the machine was.
 */
function judge(cleanRuns: Pass[], brokenRuns: Pass[], expects: string[], timeoutSeconds: number): Judgement {
  const n = cleanRuns.length;
  const cleanPasses = cleanRuns.filter((r) => r.passed).length;
  const brokenPasses = brokenRuns.filter((r) => r.passed).length;
  const pick = (runs: Pass[], odd: (r: Pass) => boolean): Pass => runs.find(odd) ?? runs[0]!;
  let clean = pick(cleanRuns, (r) => !r.passed);
  let broken = pick(brokenRuns, (r) => r.passed);
  const result = (verdict: CanFailVerdict, crash?: string): Judgement => ({ verdict, clean, broken, crash, cleanPasses, brokenPasses });
  if ([...cleanRuns, ...brokenRuns].some((r) => r.result.spawnError)) return result("error");
  for (const [runs, isClean] of [[cleanRuns, true], [brokenRuns, false]] as const) {
    for (const r of runs) {
      const none = ranNoTests(r.output);
      if (!none) continue;
      if (isClean) clean = r;
      else broken = r;
      return { ...result("no-tests", none), noTestsClean: isClean };
    }
  }
  if ((cleanPasses !== 0 && cleanPasses !== n) || (brokenPasses !== 0 && brokenPasses !== n)) return result("flaky");
  if (cleanPasses === 0) return result(brokenPasses === 0 ? "baseline-fails" : "inverted");
  if (brokenPasses === n) return result("never-fails");
  // Output cut short by the timeout shows only that the run did not finish.
  const hung = brokenRuns.find((r) => r.result.timedOut);
  if (hung) {
    broken = hung;
    return result("wrong-reason", `timed out after ${timeoutSeconds}s`);
  }
  if (expects.length) {
    const miss = missedExpect(brokenRuns, expects);
    if (!miss) return result("can-fail");
    broken = miss.run;
    return { ...result("wrong-reason", loadCrash(clean.output, miss.run.output)), missed: miss.expect };
  }
  for (const r of brokenRuns) {
    const crash = loadCrash(clean.output, r.output);
    if (crash) {
      broken = r;
      return result("wrong-reason", crash);
    }
  }
  return result("can-fail");
}

export interface RecoveryResult {
  recovered: boolean;
  files: string[];
  /** Files left as they are because someone changed them, and restores that failed. */
  problems: string[];
  /** True when a restore failed: the lock stays so the next run or `va restore` tries again. */
  retry: boolean;
  /**
   * Files that changed while a break was on disk and were left as they are. The lock stays, and checks
   * refuse, until `va restore --original` or `va restore --keep` settles them.
   */
  unresolved: string[];
  /** What --force-stale cleared, when it was passed. */
  cleared?: string;
  /** Set when files were put back: the check did not run again on them, so its build output may be stale. */
  note?: string;
}

/** A run stopped during its broken pass never runs the check on the restored files, which rewrites its build output. */
const STALE_BUILD = "The check did not run again on the restored files, so build output it wrote during the broken run may be out of date. Run the check once before you trust that output.";

interface HeldLock {
  trace: Trace;
  dir: string;
  gen: number;
  record: LockRecord;
  /** What taking the lock restored from runs that were killed. */
  recovery: RecoveryResult;
}

function lockDir(repo: string): string {
  return join(repo, VERIFY_DIR, LOCK);
}

function generations(dir: string): number[] {
  return readdirSync(dir)
    .map((f) => /^(\d+)\.json$/.exec(f)?.[1])
    .filter((g): g is string => g !== undefined)
    .map(Number)
    .sort((a, b) => a - b);
}

function readGeneration(dir: string, gen: number): LockRecord | undefined {
  const path = join(dir, `${gen}.json`);
  let text: string;
  try {
    refuseNonFile(dirname(dirname(dir)), path, lstatSync(path));
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
  try {
    return JSON.parse(text) as LockRecord;
  } catch {
    throw new Error(`Can't read the can-fail lock ${path}. If no can-fail run is active in this repo, delete it and rerun.`);
  }
}

function lockOwner(repo: string, r: LockRecord): Owner {
  if (r.state === "done" || r.state === "failed" || r.abandonedAt) return "gone";
  return ownerOf(repo, r, () => activeRuns.has(r.id));
}

/** Whether the run that holds a lock generation may still be changing files. */
function ownerActive(repo: string, r: LockRecord): boolean {
  return lockOwner(repo, r) !== "gone";
}

function busy(repo: string, file: string, r: LockRecord): Error {
  const rel = relative(repo, file).split("\\").join("/");
  const what = r.id.startsWith("restore-") ? "va restore" : "Another can-fail run";
  return new Error(`${what} (${who(r)}) holds the lock ${rel} and may be changing files in this repo. ${holderAdvice(rel, r, lockOwner(repo, r), "rerun")}`);
}

/** Creates the file with this content only if it does not exist yet. The content appears all at once. */
function createExclusive(path: string, record: LockRecord): boolean {
  const tmp = `${path}.${record.id}.tmp`;
  writeFileSync(tmp, JSON.stringify(record, null, 2));
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    rmSync(tmp, { force: true });
  }
}

function writeGeneration(lock: HeldLock, patch: Partial<LockRecord>): void {
  lock.record = { ...lock.record, ...patch };
  const path = join(lock.dir, `${lock.gen}.json`);
  const tmp = `${path}.${lock.record.id}.tmp`;
  writeFileSync(tmp, JSON.stringify(lock.record, null, 2));
  renameSync(tmp, path);
}

const SUBMODULE = `${VERIFY_DIR} is a git submodule (it has its own .git), so what is in it came with the repo instead of from va runs here. va keeps its lock and evidence in ${VERIFY_DIR} and acts only on a plain folder of this repo. Copy out the files you want to keep, such as checks.json, remove the submodule with git rm ${VERIFY_DIR}, put the files back in a new ${VERIFY_DIR} folder, and rerun.`;

/**
 * Throws when .verify, the lock folder, or its checks folder is a symbolic link, or .verify has its own .git.
 * A clone can bring .verify as a submodule, and a folder from an archive can bring the lock folder as a link.
 * Every read, write, and delete under a link would reach files outside the repo. Only lstat, so a check
 * run's wait loop can call it each time it looks.
 */
function refuseLockLinks(repo: string): void {
  // .verify first: the lstat of anything under a linked .verify would follow the link.
  for (const rel of [VERIFY_DIR, `${VERIFY_DIR}/.git`, `${VERIFY_DIR}/${LOCK}`, `${VERIFY_DIR}/${LOCK}/checks`, `${VERIFY_DIR}/${LOCK}/${NESTED}`]) {
    let st;
    try {
      st = lstatSync(join(repo, rel));
    } catch {
      continue; // missing, or under a file: nothing to follow
    }
    if (rel.endsWith(".git")) throw new Error(SUBMODULE);
    if (st.isSymbolicLink()) throw new Error(`${rel} is a symbolic link, so va would read, write, and delete files outside the repo through it. va makes this folder itself and never as a link. Delete the link with rm ${rel}, then rerun.`);
  }
}

/**
 * The repo's own lock folder. Throws when the way to it leaves the repo (refuseLockLinks), when .verify is a
 * submodule, or when git tracks anything under the lock. The lock is local state that va writes; a repo can
 * carry one in (git add -f gets past .verify/.gitignore), and one that came with a clone could name any file.
 * Call it before anything is read or written under .verify.
 */
function ownLockDir(repo: string): string {
  refuseLockLinks(repo);
  if (!existsSync(join(repo, VERIFY_DIR))) return lockDir(repo);
  let tracked: string[];
  try {
    tracked = execGit(["ls-files", "-s", "-z", "--", VERIFY_DIR], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
  } catch {
    return lockDir(repo); // not a git repository
  }
  // A submodule that is not checked out has no .git yet, but the index holds it as a gitlink, mode 160000.
  if (tracked.some((rec) => rec.startsWith("160000 ") && rec.endsWith(`\t${VERIFY_DIR}`))) throw new Error(SUBMODULE);
  const inLock = (path: string): boolean => path === `${VERIFY_DIR}/${LOCK}` || path.startsWith(`${VERIFY_DIR}/${LOCK}/`);
  if (tracked.some((rec) => inLock(rec.slice(rec.indexOf("\t") + 1)))) {
    throw new Error(
      `git tracks ${VERIFY_DIR}/${LOCK}, so it came with the repo instead of from a can-fail run here, and va does not act on it. Remove it: git rm -r --cached ${VERIFY_DIR}/${LOCK} && rm -r ${VERIFY_DIR}/${LOCK}`,
    );
  }
  return lockDir(repo);
}

/** Throws unless the path is a regular file: va writes every file under the lock itself, never as a link. */
function refuseNonFile(repo: string, path: string, st: { isFile(): boolean; isSymbolicLink(): boolean }): void {
  if (st.isFile()) return;
  const rel = relative(repo, path).split("\\").join("/");
  throw new Error(`${rel} is ${st.isSymbolicLink() ? "a symbolic link" : "not a file"}, so va did not write it and does not read it. If no va command is running in this repo, delete it with rm ${shellWord(rel)}, then rerun.`);
}

/** Throws unless the path is inside the repo's own .verify/runs, with no link on the way: where backups and traces go. */
function assertInRuns(repo: string, path: string): void {
  const runs = join(canonical(repo), VERIFY_DIR, "runs");
  const rel = relative(runs, canonical(path));
  if (!rel || rel.startsWith("..") || isAbsolute(rel) || relative(join(repo, VERIFY_DIR, "runs"), path) !== rel) {
    throw new Error(`${relative(repo, path)} leads outside ${VERIFY_DIR}/runs through a symbolic link, so va does not write there. Delete the link, then rerun.`);
  }
}

/**
 * The lock's snapshots, once each path is inside the repo and each backup inside .verify/runs, where only
 * va writes. A lock that names anything else was not written by va, and nothing it names is touched.
 */
function trustedSnapshots(repo: string, snapshots: unknown): Snapshot[] {
  const fix = `va did not write it; delete ${VERIFY_DIR}/${LOCK} and rerun.`;
  if (!Array.isArray(snapshots)) throw new Error(`The can-fail lock in ${VERIFY_DIR}/${LOCK} has no list of files. ${fix}`);
  const runs = canonical(join(repo, VERIFY_DIR, "runs"));
  for (const s of snapshots as Partial<Snapshot>[]) {
    if (typeof s?.path !== "string" || !s.path) throw new Error(`The can-fail lock in ${VERIFY_DIR}/${LOCK} names a file without a path. ${fix}`);
    try {
      if (safeRepoPathNoFollow(repo, s.path) !== s.path.split("\\").join("/").replace(/^\.\//, "")) throw new Error();
    } catch {
      throw new Error(`The can-fail lock in ${VERIFY_DIR}/${LOCK} names ${s.path}, which is outside the repository. ${fix}`);
    }
  }
  for (const s of snapshots as Snapshot[]) {
    if (s.backup === undefined) continue;
    const rel = relative(runs, canonical(backupPath(repo, String(s.backup))));
    if (rel && !rel.startsWith("..") && !isAbsolute(rel)) continue;
    // Every path is inside the repo now. The lock is the only record of a break still on disk, so va never
    // advises deleting it while one of its files holds that break.
    const broken = (snapshots as Snapshot[])
      .filter((x) => {
        const now = hashOf(join(repo, x.path));
        return x.brokenExists === undefined ? false : x.brokenExists ? now === x.brokenSha256 : now === undefined && x.existed;
      })
      .map((x) => x.path);
    const one = broken.length === 1;
    const example = broken.length <= NAMED ? `git checkout -- ${broken.map(shellWord).join(" ")}` : "git checkout -- <file> for each one";
    const holding =
      broken.length <= NAMED
        ? `${broken.join(", ")} still ${one ? "holds" : "hold"} what that lock records as its break`
        : `${broken.length} files still hold what that lock records as its break: ${broken.slice(0, NAMED).join(", ")}, and ${broken.length - NAMED} more, all listed in the lock's snapshots`;
    const next = broken.length ? `${holding}. Put ${one ? "it" : "them"} back yourself, for example with ${example}, then delete ${VERIFY_DIR}/${LOCK} and rerun.` : `Delete ${VERIFY_DIR}/${LOCK} and rerun.`;
    throw new Error(`The can-fail lock in ${VERIFY_DIR}/${LOCK} keeps the backup of ${s.path} at ${s.backup}, outside ${VERIFY_DIR}/runs, so va did not write it and does not read it. ${next}`);
  }
  return snapshots as Snapshot[];
}

/**
 * Recovers a 0.1.0 lock file. It does not record what the break wrote, so a file that changed is left as
 * it is, and the lock stays, so checks keep refusing to run, until the file is back or the lock is deleted.
 */
function recoverLegacy(repo: string, out: RecoveryResult): void {
  const path = lockDir(repo);
  let isFile = false;
  try {
    isFile = lstatSync(path).isFile();
  } catch {
    return;
  }
  if (!isFile) return;
  const legacy = JSON.parse(readFileSync(path, "utf8")) as LegacyLock;
  legacy.snapshots = trustedSnapshots(repo, legacy.snapshots);
  const owner = legacyOwner(repo, legacy);
  if (owner !== "gone") {
    const rel = `${VERIFY_DIR}/${LOCK}`;
    throw new Error(`Another can-fail run (${who(legacy)}) holds the lock ${rel} and may be changing files in this repo. ${holderAdvice(rel, legacy, owner, "rerun")}`);
  }
  const res = restoreSnapshots(repo, legacy.id ?? "", legacy.snapshots, "recover");
  // A 0.1.0 lock does not record what the break wrote, so a changed file is reported, never held.
  out.files.push(...res.restored);
  out.problems.push(...res.conflicts, ...res.errors);
  out.recovered = out.files.length > 0 || out.problems.length > 0;
  if (res.errors.length) {
    out.retry = true;
    return;
  }
  rmSync(path, { force: true });
}

/**
 * Takes the lock for run `id`, or throws if another run holds it. Then restores what runs that were killed
 * left broken, oldest lock generations last, and deletes their generations.
 */
function acquireLock(repo: string, id: string, trace: Trace, resolve?: Resolve): HeldLock {
  ownLockDir(repo);
  const recovery: RecoveryResult = { recovered: false, files: [], problems: [], retry: false, unresolved: [] };
  recoverLegacy(repo, recovery);
  if (recovery.retry) throw new Error(`Files from an interrupted run could not be restored: ${recovery.problems.join("; ")}`);
  const dir = lockDir(repo);
  mkdirSync(dir, { recursive: true });
  const pidNs = currentPidNs();
  const record: LockRecord = { version: 2, id, pid: process.pid, host: hostname(), startedAt: new Date().toISOString(), state: "running", ...(ownStartTime(repo) ? { pidStart: ownStartTime(repo) } : {}), ...(pidNs ? { pidNs } : {}) };
  activeRuns.add(id);
  try {
    for (let attempt = 0; attempt < 50; attempt++) {
      const gens = generations(dir);
      const top = gens.at(-1) ?? 0;
      step("listed", trace, { n: top });
      if (top > 0) {
        const holder = readGeneration(dir, top);
        if (!holder) continue; // a newer run deleted it; look again
        if (ownerActive(repo, holder)) {
          step("refused", trace);
          throw busy(repo, join(dir, `${top}.json`), holder);
        }
      }
      step("read", trace);
      const path = join(dir, `${top + 1}.json`);
      if (!createExclusive(path, record)) continue; // another run took it first
      step("created", trace, { n: top + 1 });
      // A run that listed before a newer run cleaned up can create an old generation again. Only the highest counts.
      const after = generations(dir);
      if ((after.at(-1) ?? 0) > top + 1) {
        rmSync(path, { force: true });
        step("backed-off", trace);
        continue;
      }
      step("rechecked", trace);
      const lock: HeldLock = { trace, dir, gen: top + 1, record, recovery };
      for (const g of after.filter((g) => g < lock.gen).reverse()) {
        const old = readGeneration(dir, g);
        if (old && (old.state === "breaking" || old.state === "failed") && old.snapshots) {
          old.snapshots = trustedSnapshots(repo, old.snapshots);
          const res = restoreSnapshots(repo, old.id, old.snapshots, "recover", trace, resolve);
          recovery.files.push(...res.restored);
          recovery.problems.push(...res.conflicts, ...res.errors);
          recovery.recovered = recovery.files.length > 0 || recovery.problems.length > 0 || resolve !== undefined;
          if (res.errors.length) recovery.retry = true;
          recovery.unresolved.push(...res.conflictPaths);
          // Keep it while a file still needs a restore or a choice, so checks refuse and its backups stay.
          // Only those files: a choice made for them must never reach a file this recovery already put back.
          const unsettled = new Set([...res.conflictPaths, ...res.errorPaths]);
          if (unsettled.size) {
            if (unsettled.size < old.snapshots.length) {
              const path = join(dir, `${g}.json`);
              const tmp = `${path}.${id}.tmp`;
              writeFileSync(tmp, JSON.stringify({ ...old, snapshots: old.snapshots.filter((s) => unsettled.has(s.path)) }, null, 2));
              renameSync(tmp, path);
            }
            continue;
          }
        }
        rmSync(join(dir, `${g}.json`), { force: true });
        step("deleted-generation", trace, { n: g });
      }
      return lock;
    }
    throw new Error("Other can-fail runs keep taking the lock in this repo. Wait for them to finish, then run can-fail again.");
  } catch (e) {
    activeRuns.delete(id);
    throw e;
  }
}

function releaseLock(lock: HeldLock, state: "done" | "failed", snapshots?: Snapshot[]): void {
  try {
    // A failed generation keeps only the files still to settle, for the next run or `va restore`.
    writeGeneration(lock, { state, ...(snapshots ? { snapshots } : {}) });
    step("released", lock.trace);
  } finally {
    activeRuns.delete(lock.record.id);
  }
}

/**
 * Throws when a check run now could see a can-fail break: a live run holds the lock, or a run that was
 * killed or failed to restore left its break on disk, in this repo or in a folder above or inside it that
 * keeps its own lock (relatedRoots). guardCheckRun calls it once the check run is registered.
 * With `register`, for a check about to be registered, a live run throws only while its break is on disk or
 * va restore is putting files back: registering reads the covered files, and runs no check. `report` is the
 * same for a report or a new run, which record the files on disk as the code the run's results are about.
 */
export function assertNoBreakOnDisk(repoInput: string, purpose: "run" | "register" | "report" = "run"): void {
  const repo = resolve(repoInput);
  assertRootClear(repo, repo, purpose);
  // A check run has registered by now and leaves its pointers; registering a check reads only.
  for (const other of relatedRoots(repo, purpose === "run")) assertRootClear(repo, other, purpose);
}

/** How messages name a folder that keeps a can-fail lock, seen from the repo a command runs in. */
interface Place {
  root: string;
  here: boolean;
  /** "in this repo", or which folder and how it relates to this repo. */
  where: string;
  /** A path inside the folder as the person can find it from this repo. */
  show: (rel: string) => string;
  /** The command that restores there. */
  restore: string;
}

function placeOf(repo: string, root: string): Place {
  if (root === repo) return { root, here: true, where: "in this repo", show: (rel) => rel, restore: "va restore" };
  const rel = relative(canonical(repo), root).split("\\").join("/");
  const inside = rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  const name = inside ? rel : root;
  return {
    root,
    here: false,
    where: `in ${name}, ${inside ? "a repository inside this one" : "a folder this repo is inside"}, which keeps its own can-fail lock`,
    show: (p) => `${name}/${p}`,
    restore: `va restore --repo ${shellWord(name)}`,
  };
}

/**
 * assertNoBreakOnDisk for one folder's lock. `can-fail` is a can-fail run here reading the lock of a folder
 * above or inside it, which refuses on what a check run refuses on.
 */
function assertRootClear(repo: string, root: string, purpose: "run" | "register" | "report" | "can-fail"): void {
  const place = placeOf(repo, root);
  try {
    rootClear(place, purpose);
  } catch (e) {
    if (place.here || (e as { refusal?: boolean }).refusal) throw e;
    // A lock va cannot read there: name the folder, since its paths are relative to it.
    throw new Error(`In ${place.show("").slice(0, -1)}: ${(e as Error).message}`);
  }
}

function rootClear(place: Place, purpose: "run" | "register" | "report" | "can-fail"): void {
  const repo = place.root;
  const dir = lockDir(repo);
  const against =
    purpose === "register"
      ? "so registering a check now would read the broken files"
      : purpose === "report"
        ? "so a report now would describe the broken files as the code it checked"
        : purpose === "can-fail"
          ? "so this run's checks would run against it"
          : "so this check would run against it";
  const refuse = (message: string): never => {
    throw Object.assign(new Error(message), { refusal: true });
  };
  ownLockDir(repo);
  let isFile: boolean;
  try {
    isFile = lstatSync(dir).isFile();
  } catch {
    return; // no lock: no can-fail run has touched this repo
  }
  const describe = who;
  const files = (paths: string[], lock: string): string => someFiles(paths.map(place.show), `all listed in ${place.show(lock)}`);
  const advice = (rel: string, r: { pid: number; host?: string; pidNs?: string }, owner: Owner): string => `Its lock is ${place.show(rel)}. ${holderAdvice(rel, r, owner, "rerun", place.restore)}`;
  if (isFile) {
    const legacy = JSON.parse(readFileSync(dir, "utf8")) as LegacyLock;
    trustedSnapshots(repo, legacy.snapshots);
    const owner = legacyOwner(repo, legacy);
    const rel = `${VERIFY_DIR}/${LOCK}`;
    if (owner !== "gone") refuse(`A can-fail run (${describe(legacy)}) has a break on disk ${place.where}, ${against}. ${advice(rel, legacy, owner)}`);
    refuse(`A can-fail run (${describe(legacy)}) was interrupted and may have left its break in ${files(legacy.snapshots.map((s) => s.path), rel)}. Run ${place.restore}, then rerun.`);
  }
  const holdingBreak = (snapshots: Snapshot[]): string[] =>
    snapshots
      .filter((s) => {
        const abs = join(repo, s.path);
        const now = hashOf(abs);
        if (now === s.sha256) return holdsModeBreak(abs, s);
        return s.brokenExists ? now === s.brokenSha256 : now === undefined;
      })
      .map((s) => s.path);
  for (const gen of generations(dir).reverse()) {
    const r = readGeneration(dir, gen);
    if (!r || r.state === "done") continue;
    const owner = lockOwner(repo, r);
    const rel = `${VERIFY_DIR}/${LOCK}/${gen}.json`;
    if (owner !== "gone") {
      if (r.state === "breaking") refuse(`A can-fail run (${describe(r)}) has a break on disk ${place.where}, ${against}. ${advice(rel, r, owner)}`);
      if (r.id.startsWith("restore-")) refuse(`va restore (${describe(r)}) is putting files back ${place.where}. ${advice(rel, r, owner)}`);
      if (purpose === "register" || purpose === "report") continue;
      refuse(`A can-fail run (${describe(r)}) is about to plant a break ${place.where}, ${against.replace("would run", "could run")}. ${advice(rel, r, owner)}`);
    }
    const left = (r.state === "breaking" || r.state === "failed") && r.snapshots ? holdingBreak(trustedSnapshots(repo, r.snapshots)) : [];
    if (left.length) refuse(`A can-fail run (${describe(r)}) was interrupted and left its break in ${files(left, rel)}. Run ${place.restore}, then rerun.`);
    // A file that is not its original: other bytes, or for a mode-only break, another mode.
    const off = (s: Snapshot): boolean => {
      const abs = join(repo, s.path);
      if (hashOf(abs) !== s.sha256) return true;
      return s.brokenMode !== undefined && s.mode !== undefined && s.link === undefined && (statSync(abs).mode & 0o7777) !== s.mode;
    };
    const unsettled = (r.state === "breaking" || r.state === "failed") && r.snapshots ? r.snapshots.filter(off).map((s) => s.path) : [];
    if (unsettled.length) {
      const one = unsettled.length === 1;
      refuse(
        `A can-fail run (${describe(r)}) could not put back ${files(unsettled, rel)}. ${one ? "It" : "They"} changed while the break was on disk, so ${one ? "it" : "they"} may still hold the break. ` +
          `Run ${place.restore} to see what ${one ? "it" : "each"} held before the run and choose what to keep, then rerun.`,
      );
    }
  }
}

/** Folders the walk for repositories inside the repo never enters: tools' output, caches, and git's own folder. */
const NO_NESTED_ROOTS = new Set([...TOOL_DIRS].filter((d) => d !== "vendor" && d !== "third_party"));
/** How many folders that walk reads at most, so a repo with a huge tree, or a home folder, stays quick. */
const NESTED_WALK_LIMIT = 20_000;
/**
 * In a lock folder, as empty folders so git never commits them, whatever the repo's ignore rules say:
 * nested/to/<path>/.va-root for each repository inside it where va ran, which runs there leave, and
 * nested/walked once the walk for older ones is done.
 */
const NESTED = "nested";
const WALKED = "walked";
const POINTERS = "to";
const POINTER = ".va-root";

/** Whether something is at the lock's path. False also when a folder on the way is a file or unreadable. */
function isLockFolder(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false; // ENOTDIR: a pointer to a folder that is now a file, or EACCES
  }
}

/** Whether the folder has a .git entry: a repository's top folder, a submodule, or a worktree. */
function hasGitEntry(dir: string): boolean {
  try {
    return lstatSync(join(dir, ".git"), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Whether va uses the folder as a repo root and keeps a can-fail lock there that it acts on. git started in
 * a folder that holds HEAD, objects, and refs takes it for a bare repository of its own, and a repo can
 * commit such a folder with a lock in it. git never commits a .git entry, so only a folder with one is a
 * repository here, and a folder without one is a root only outside every repository.
 */
function isLockRoot(dir: string): boolean {
  if (!isLockFolder(join(dir, VERIFY_DIR, LOCK))) return false;
  if (hasGitEntry(dir)) {
    // A folder inside a git repository is no root of its own: va there uses the repository's top folder.
    const top = gitTopLevel(dir);
    if (top !== undefined && canonical(top) !== dir) return false;
  } else {
    for (let d = dirname(dir); ; d = dirname(d)) {
      if (hasGitEntry(d)) return false;
      if (dirname(d) === d) break;
    }
  }
  try {
    ownLockDir(dir);
    return true;
  } catch {
    return false; // a lock that came with a clone, or a link: va does not act on it there either
  }
}

/** The pointers folder of a root's lock, or undefined when it is a link or not a folder. */
function nestedDir(root: string): string | undefined {
  const dir = join(lockDir(root), NESTED);
  try {
    const st = lstatSync(dir, { throwIfNoEntry: false });
    return st && !st.isDirectory() ? undefined : dir;
  } catch {
    return undefined;
  }
}

/**
 * Makes the folders of `parts` under `base`, one at a time, and stops at anything on the way that is not a
 * plain folder, such as a link: va never writes through one. Returns whether the last folder is there.
 */
function makeFolders(base: string, parts: string[]): boolean {
  let at = base;
  for (const part of parts) {
    at = join(at, part);
    try {
      const st = lstatSync(at, { throwIfNoEntry: false });
      if (!st) mkdirSync(at);
      else if (!st.isDirectory()) return false;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false; // made meanwhile by another run: fine
    }
  }
  return true;
}

/** Leaves a pointer to `inner` in the lock folder of `outer`, a folder above it. Kept for good: never removed. */
function leavePointer(outer: string, inner: string): void {
  const rel = relative(outer, inner).split(/[\\/]/).filter(Boolean);
  // A runs folder above va's own lock: nothing to point at, or a path that does not lead down.
  if (!rel.length || rel.includes("..") || !existsSync(lockDir(outer))) return;
  // A folder above that va cannot write to gets no pointer: runs there then find this repo only by their first walk.
  makeFolders(lockDir(outer), [NESTED, POINTERS, ...rel, POINTER]);
}

/** The folders the pointers in a root's lock folder name, each inside the root. */
function pointedTo(root: string): string[] {
  const dir = nestedDir(root);
  if (!dir) return [];
  const out: string[] = [];
  const visit = (abs: string, rel: string[]): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(abs, { withFileTypes: true });
    } catch {
      return; // none yet, or gone meanwhile
    }
    for (const e of entries) {
      // A link is no folder here, so a pointer never leads through one.
      if (!e.isDirectory()) continue;
      if (e.name === POINTER) {
        if (rel.length) out.push(join(root, ...rel));
      } else if (rel.length < 64) visit(join(abs, e.name), [...rel, e.name]);
    }
  };
  visit(join(dir, POINTERS), []);
  return out;
}

/** The folders under the root that hold a can-fail lock folder, as far as the walk limit reaches. */
function walkForLocks(root: string): string[] {
  const out: string[] = [];
  const queue = [root];
  for (let i = 0; i < queue.length && i < NESTED_WALK_LIMIT; i++) {
    const dir = queue[i]!;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // gone meanwhile, or not readable
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (e.name === VERIFY_DIR) {
        if (dir !== root && isLockFolder(join(dir, VERIFY_DIR, LOCK))) out.push(dir);
      } else if (!NO_NESTED_ROOTS.has(e.name)) queue.push(join(dir, e.name));
    }
  }
  return out;
}

/**
 * Other folders that keep a can-fail lock, and whose files a run here can read or reach: folders above the
 * repo, and repositories inside it (a submodule, a clone or worktree, or outside git a subfolder where va ran
 * on its own). `announce` is for a caller whose own file is written, a lock generation or a check-run record.
 * It then leaves a pointer to this repo in each lock folder above, so a run there finds it without walking,
 * and once, when this repo's lock folder has no walked mark yet, walks the folders below for locks from
 * before, leaves a pointer for each, and writes the mark. Without `announce`, it reads and writes nothing.
 * Found only after the caller's own file is written, so a run in such a folder that starts later sees that
 * file. specs/can-fail/CanFailRepos.tla models them as the actions Find, Walk, and Mark.
 */
function relatedRoots(repo: string, announce: boolean): string[] {
  const root = canonical(repo);
  const found: string[] = [];
  for (let d = dirname(root); d !== root; d = dirname(d)) {
    if (isLockRoot(d)) {
      found.push(d);
      if (announce) leavePointer(d, root);
    }
    if (dirname(d) === d) break;
  }
  // The mark before the pointers: a walker writes its pointers before its mark, so pointers read after the
  // mark include them. Read the other way, a run could miss them and still skip its own walk.
  const dir = nestedDir(root);
  const marked = dir !== undefined && existsSync(join(dir, WALKED));
  const below = new Set(pointedTo(root));
  step("nested-pointers");
  if (dir && !marked) {
    const walked = walkForLocks(root);
    for (const d of walked) below.add(d);
    if (announce && existsSync(lockDir(root))) {
      // The pointers first, then the mark: a run that sees the mark reads them instead of walking.
      for (const d of walked) leavePointer(root, d);
      // If it cannot be made, the next run walks again.
      makeFolders(lockDir(root), [NESTED, WALKED]);
    }
  }
  for (const d of below) {
    const rel = relative(root, d);
    if (rel && !rel.startsWith("..") && !isAbsolute(rel) && isLockRoot(d)) found.push(d);
  }
  return found;
}

/**
 * A check run: `va run`, `va affected --run`, `va same`, or run_check, run_affected_checks, and
 * check_determinism. While its commands run it keeps a file in .verify/can-fail.lock/checks/. It writes
 * that file before it reads the lock, and a can-fail run takes the lock before it lists those files and
 * waits for the live ones. So at least one side sees the other: the check refuses, or can-fail waits until
 * the check is done before it reads or breaks a file. specs/can-fail/CanFail.tla models this as
 * ChecksIsolated.
 */
interface CheckRunRecord {
  version: 1;
  id: string;
  pid: number;
  host: string;
  startedAt: string;
  /** When can-fail stops waiting for it: after its commands' timeouts and a minute to record the result. */
  until: string;
  /** What is running, for the message can-fail prints while it waits. */
  what: string;
  /** When the process started (processStart). */
  pidStart?: string;
  /** Linux PID namespace (`pid:[...]`). */
  pidNs?: string;
}

/** Check runs in this process that are still running. Two MCP tool calls share a pid; this tells them apart. */
const activeCheckRuns = new Set<string>();
/** The repos the current async call already registered a check run in, so a nested one adds nothing. */
const guardedRepos = new AsyncLocalStorage<ReadonlySet<string>>();

function checkRunsDir(repo: string): string {
  return join(lockDir(repo), "checks");
}

/**
 * Runs `fn`, the commands of one check run, while the run is registered. Throws before `fn` starts if a
 * can-fail run is active in the repo or a killed one left its break on disk (assertNoBreakOnDisk).
 */
export async function guardCheckRun<T>(repoInput: string, opts: { what: string; budgetMs: number }, fn: () => Promise<T>): Promise<T> {
  const repo = resolve(repoInput);
  const outer = guardedRepos.getStore();
  if (outer?.has(repo)) return fn();
  // Before anything is written under .verify: a link or a submodule there would take the writes outside the repo.
  ownLockDir(repo);
  ensureVerifyDir(repo);
  // A 0.1.0 lock is a file where the folder would go. assertNoBreakOnDisk refuses on it.
  if (existsSync(lockDir(repo)) && !lstatSync(lockDir(repo)).isDirectory()) assertNoBreakOnDisk(repo);
  const dir = checkRunsDir(repo);
  mkdirSync(dir, { recursive: true });
  const id = newEntryId();
  const record: CheckRunRecord = {
    version: 1,
    id,
    pid: process.pid,
    host: hostname(),
    startedAt: new Date().toISOString(),
    until: new Date(Date.now() + opts.budgetMs + 60_000).toISOString(),
    what: opts.what,
    ...(ownStartTime(repo) ? { pidStart: ownStartTime(repo) } : {}),
    ...(currentPidNs() ? { pidNs: currentPidNs() } : {}),
  };
  const path = join(dir, `${id}.json`);
  const tmp = join(dir, `.${id}.tmp`);
  activeCheckRuns.add(id);
  try {
    writeFileSync(tmp, JSON.stringify(record, null, 2));
    renameSync(tmp, path);
    // Registered first, then read the lock: a can-fail run that took it before now is seen here, and one
    // that takes it later waits for the file above.
    assertNoBreakOnDisk(repo);
    return await guardedRepos.run(new Set([...(outer ?? []), repo]), fn);
  } finally {
    activeCheckRuns.delete(id);
    rmSync(path, { force: true });
    rmSync(tmp, { force: true });
  }
}

function checkRunOwner(repo: string, r: CheckRunRecord): Owner {
  return ownerOf(repo, r, () => activeCheckRuns.has(r.id));
}

/**
 * How long waitForCheckRuns reuses a confirmed running owner, checking pidAlive in between.
 * Skips repeated powershell.exe starts on Windows and `ps -o lstart=` calls on macOS (on macOS,
 * `pidAlive` still checks `ps -o stat=` for zombies). Never caches `"unknown"` owners (such as
 * foreign hosts or foreign Linux PID namespaces), where host `pidAlive` does not apply.
 */
const VERIFY_OWNER_TTL_MS = 5_000;

/** The check runs registered in the repo whose process is still running. Deletes the files of the rest. */
function liveCheckRuns(repo: string, verified?: Map<string, number>): { record: CheckRunRecord; file: string; owner: Owner }[] {
  refuseLockLinks(repo);
  const dir = checkRunsDir(repo);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" || (e as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw e;
  }
  const ownNs = currentPidNs();
  const live: { record: CheckRunRecord; file: string; owner: Owner }[] = [];
  for (const name of names.filter((n) => /^[A-Za-z0-9-]+\.json$/.test(n))) {
    const file = join(dir, name);
    // Written whole by a rename, so a link, or a file that does not parse as a record, is not one va wrote.
    // It is left as it is: va deletes only the records of check runs whose process is gone.
    const rel = relative(repo, file).split("\\").join("/");
    const notOurs = new Error(`${rel} is not a check-run record va wrote, so can-fail cannot tell whether a check is running. If no va command is running in this repo, delete it with rm ${shellWord(rel)}, then rerun.`);
    let record: CheckRunRecord;
    try {
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st) continue; // the run ended meanwhile
      refuseNonFile(repo, file, st);
      record = JSON.parse(readFileSync(file, "utf8")) as CheckRunRecord;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // the run ended meanwhile
      if (e instanceof SyntaxError) throw notOurs;
      throw e;
    }
    if (typeof record?.pid !== "number") throw notOurs;
    const sameNs = record.pidNs === undefined || ownNs === undefined || record.pidNs === ownNs;
    const key = `${file}\0${record.pid}\0${record.pidStart ?? ""}\0${record.pidNs ?? ""}`;
    const lastVerified = verified?.get(key);
    let owner: Owner;
    if (lastVerified !== undefined && Date.now() - lastVerified < VERIFY_OWNER_TTL_MS && record.pid !== process.pid && record.host === hostname() && sameNs) {
      if (pidAlive(repo, record.pid)) {
        owner = "running";
      } else {
        verified!.delete(key);
        owner = "gone";
      }
    } else {
      owner = checkRunOwner(repo, record);
      if (owner === "running" && record.pid !== process.pid && record.host === hostname() && sameNs && record.pidStart && verified) {
        verified.set(key, Date.now());
      } else {
        verified?.delete(key);
      }
    }
    if (owner !== "gone") live.push({ record, file, owner });
    else rmSync(file, { force: true }); // its process is gone
  }
  return live;
}

/**
 * Waits until no check run is running in the repo, or in the folders above and inside it that keep their own
 * lock (`related`). checkCanFail calls it after it takes the lock and before it reads a file, so no check run
 * sees any part of a can-fail run. Throws once a check run outlives its own timeouts, and when the call is
 * cancelled.
 */
async function waitForCheckRuns(repo: string, related: string[], trace: Trace, onWait?: (message: string) => void): Promise<void> {
  let told = false;
  const verified = new Map<string, number>();
  for (let wait = 25; ; wait = Math.min(wait * 2, 500)) {
    if (currentCancelSignal()?.aborted) throw new CommandCancelled();
    const live = [repo, ...related].flatMap((root) => liveCheckRuns(root, verified).map((c) => ({ ...c, place: placeOf(repo, root) })));
    if (currentCancelSignal()?.aborted) throw new CommandCancelled();
    if (!live.length) break;
    const rel = (c: { file: string; place: Place }): string => c.place.show(relative(c.place.root, c.file).split("\\").join("/"));
    const inRoot = (c: { file: string; place: Place }): string => relative(c.place.root, c.file).split("\\").join("/");
    const where = (r: CheckRunRecord): string => `pid ${r.pid}${r.host === hostname() ? "" : ` on ${r.host}`}, ${r.what}`;
    const late = live.find((c) => !(Date.parse(c.record.until) > Date.now()));
    if (late) {
      const advice =
        late.owner === "running"
          ? `pid ${late.record.pid} is still running on this machine. Stop it, then rerun can-fail.`
          : holderAdvice(inRoot(late), late.record, late.owner, "rerun can-fail", late.place.restore);
      throw new Error(`A check run (${where(late.record)}, started ${late.record.startedAt}) is still registered in ${rel(late)} after its timeout. ${advice}`);
    }
    if (!told) {
      told = true;
      const unseen = live.filter((c) => c.owner === "unknown");
      onWait?.(
        `Waiting for a check run to finish before the break: ${live.map((c) => `${where(c.record)} (${rel(c)})`).join("; ")}.` +
          unseen.map((c) => ` ${holderAdvice(inRoot(c), c.record, c.owner, "this run goes on by itself", c.place.restore)}`).join(""),
      );
    }
    const signal = currentCancelSignal();
    if (signal?.aborted) throw new CommandCancelled();
    await new Promise<void>((done) => {
      const stop = (): void => {
        clearTimeout(timer);
        done();
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", stop);
        done();
      }, wait);
      signal?.addEventListener("abort", stop, { once: true });
    });
    if (signal?.aborted) throw new CommandCancelled();
  }
  step("drained", trace);
}

/**
 * Marks a lock file or check-run record as left by a process that is gone, once the person says so: va
 * cannot see processes on another host or in a container with its own hostname, and never decides that
 * itself. Refuses a process it can see running on this machine. For a lock, every file must hold its
 * original, or have a backup whose bytes match the snapshot, so the restore that follows can put it back or
 * leave it for the person to choose. Returns what it cleared, and whether that was a check-run record.
 */
function forceStale(repo: string, given: string): { cleared: string; checkRun: boolean } {
  const dir = ownLockDir(repo);
  const abs = resolve(repo, given);
  const rel = relative(repo, abs).split("\\").join("/");
  const inLock = relative(dir, abs).split("\\").join("/");
  const st = lstatSync(abs, { throwIfNoEntry: false });
  const kind = inLock === "" ? "legacy" : /^\d+\.json$/.test(inLock) ? "generation" : /^checks\/[A-Za-z0-9-]+\.json$/.test(inLock) ? "check" : undefined;
  if (!kind || !st) throw new Error(`${given} is not a can-fail lock file or check-run record in this repo. Pass the path an error named, such as ${VERIFY_DIR}/${LOCK}/3.json.`);
  // The lock folder itself, not a 0.1.0 lock file at its place. It keeps the only record of what each run changed.
  if (kind === "legacy" && st.isDirectory()) throw new Error(lockFolderGiven(repo, dir, given));
  refuseNonFile(repo, abs, st);
  // One of the three shapes; the fields read below are the ones `kind` says it has.
  let record: (Omit<LockRecord, "version"> & Omit<CheckRunRecord, "version"> & LegacyLock) | undefined;
  try {
    record = JSON.parse(readFileSync(abs, "utf8"));
  } catch {
    // Named below.
  }
  if (typeof record?.pid !== "number") throw new Error(`${rel} is not a lock file or check-run record va wrote. If no va command is running in this repo, delete it with rm ${shellWord(rel)}, then rerun.`);
  const running = (): Error => new Error(`${rel} belongs to ${who(record!)}, and pid ${record!.pid} is still running on this machine, so va does not clear it. Wait for it to finish, or stop it, then rerun.`);
  if (kind === "check") {
    if (checkRunOwner(repo, record as unknown as CheckRunRecord) === "running") throw running();
    rmSync(abs, { force: true });
    return { cleared: `Cleared ${rel}, the record of a check run (${who(record)}, ${record.what}).`, checkRun: true };
  }
  const owner = kind === "legacy" ? legacyOwner(repo, record) : lockOwner(repo, record as unknown as LockRecord);
  if (owner === "running") throw running();
  if (owner === "gone" && !(kind === "generation" && record.state === "breaking")) return { cleared: `${rel} was not held by a live run.`, checkRun: false };
  for (const s of record.snapshots ? trustedSnapshots(repo, record.snapshots) : []) {
    if (!s.existed || s.link !== undefined || hashOf(join(repo, s.path)) === s.sha256) continue;
    const backup = s.backup === undefined ? undefined : backupPath(repo, s.backup);
    let ok = false;
    try {
      ok = backup !== undefined && sha(readFileSync(backup)) === s.sha256;
    } catch {
      // Missing or unreadable.
    }
    if (!ok) {
      throw new Error(
        `The backup of ${s.path} at ${s.backup === undefined ? "(none recorded)" : relative(repo, backup!)} is missing or does not match the bytes recorded for it, so va could not put ${s.path} back, and it changed nothing. Put ${s.path} back yourself, for example with git checkout -- ${shellWord(s.path)}, then delete ${rel} and rerun.`,
      );
    }
  }
  const tmp = `${abs}.${newEntryId()}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...record, abandonedAt: new Date().toISOString() }, null, 2));
  renameSync(tmp, abs);
  return { cleared: `Treated ${rel} (${who(record)}) as left by a process that is gone.`, checkRun: false };
}

/** What to pass instead of the lock folder: the lock files that still hold a run, newest first. */
function lockFolderGiven(repo: string, dir: string, given: string): string {
  const held: string[] = [];
  for (const g of generations(dir).reverse()) {
    let r: LockRecord | undefined;
    try {
      r = readGeneration(dir, g);
    } catch {
      // Named all the same: va cannot tell what it holds.
    }
    if (!r || r.state !== "done") held.push(relative(repo, join(dir, `${g}.json`)).split("\\").join("/"));
  }
  const why = `${given} is the can-fail lock folder, which keeps the only record of what each can-fail run changed, so va never clears it whole.`;
  if (!held.length) return `${why} None of its lock files holds a run, so there is nothing to clear: run va restore.`;
  return `${why} Pass the lock file an error named: va restore --force-stale ${shellWord(held[0]!)}.${held.length > 1 ? ` Other lock files that hold a run: ${held.slice(1).join(", ")}.` : ""}`;
}

/**
 * Restores files left broken by a can-fail run that was killed before it could clean up. `forceStale` names a
 * lock file or check-run record whose process the person says is gone (forceStale).
 */
export function recoverInterruptedBreak(repoInput: string, opts: { resolve?: Resolve; forceStale?: string } = {}): RecoveryResult {
  const repo = resolve(repoInput);
  ownLockDir(repo);
  const forced = opts.forceStale === undefined ? undefined : forceStale(repo, opts.forceStale);
  const cleared = forced?.cleared;
  // A check-run record is not part of the lock: a can-fail run that waits on it holds the lock and goes on
  // by itself once it is gone. Taking the lock here would only refuse.
  if (forced?.checkRun) return { recovered: false, files: [], problems: [], retry: false, unresolved: [], cleared };
  ensureVerifyDir(repo);
  const id = `restore-${newEntryId()}`;
  // Trace into the current evidence run if there is one; `va restore` does not start a run of its own.
  const runId = currentRunId(repo);
  let tracePath = runId && existsSync(join(repo, VERIFY_DIR, "runs", runId)) ? join(repo, VERIFY_DIR, "runs", runId, `${id}.trace.ndjson`) : undefined;
  try {
    if (tracePath) assertInRuns(repo, tracePath);
  } catch {
    tracePath = undefined; // the trace is evidence about the restore, not part of it
  }
  const trace = new Trace(tracePath);
  const lock = acquireLock(repo, id, trace, opts.resolve);
  releaseLock(lock, "done");
  return { ...lock.recovery, ...(cleared ? { cleared } : {}), ...(lock.recovery.files.length ? { note: STALE_BUILD } : {}) };
}

/**
 * What `git apply` makes of each touched file, worked out in a scratch copy so the repo is not touched:
 * its bytes, or a symlink's target, or undefined once deleted. For a file, also its mode and whether it is
 * executable, which is the one part of the mode a patch sets.
 */
function patchedContents(repo: string, patchFile: string, paths: string[], sources: string[], strip: number): Map<string, { content?: Body; mode?: number; exec?: boolean }> {
  const scratch = realpathNative(mkdtempSync(join(tmpdir(), "va-patch-")));
  const scratchEnv = { ...process.env, GIT_CEILING_DIRECTORIES: dirname(scratch) };
  try {
    // A repo of its own, with the repo's attributes and line-ending settings, so git apply converts line
    // endings and runs filters as it would in the repo.
    execGit(["init", "-q"], { cwd: scratch, repo, stdio: "ignore", env: scratchEnv });
    for (const key of ["core.autocrlf", "core.eol", "core.safecrlf"]) {
      const value = gitConfig(repo, key);
      if (value !== undefined) execGit(["config", key, value], { cwd: scratch, repo, stdio: "ignore", env: scratchEnv });
    }
    const attributes = new Set([".gitattributes"]);
    for (const p of [...paths, ...sources]) for (let d = dirname(p); d !== "." && d !== "/" && d !== ""; d = dirname(d)) attributes.add(`${d}/.gitattributes`);
    // A symlink is copied as a symlink, even one whose target is missing, so git apply can retarget it.
    for (const p of [...paths, ...sources, ...attributes]) {
      const st = lstatSync(join(repo, p), { throwIfNoEntry: false });
      if (!st || lstatSync(join(scratch, p), { throwIfNoEntry: false })) continue;
      if (!st.isFile() && !st.isSymbolicLink()) continue;
      mkdirSync(dirname(join(scratch, p)), { recursive: true });
      if (st.isSymbolicLink()) symlinkSync(readlinkSync(join(repo, p), { encoding: "buffer" }), join(scratch, p));
      else copyFileSync(join(repo, p), join(scratch, p));
    }
    const info = gitPath(repo, "info/attributes");
    if (info && existsSync(info)) copyFileSync(info, join(scratch, ".git", "info", "attributes"));
    try {
      execGit(["apply", `-p${strip}`, "--whitespace=nowarn", patchFile], {
        cwd: scratch,
        repo,
        stdio: ["ignore", "pipe", "pipe"],
        // Keep git from finding a repository above the scratch directory.
        env: scratchEnv,
      });
    } catch (e) {
      const err = e as { stderr?: Buffer };
      throw new Error(`The patch does not apply: ${err.stderr?.toString().trim() ?? "unknown error"}`);
    }
    return new Map(
      paths.map((p) => {
        const abs = join(scratch, p);
        const st = lstatSync(abs, { throwIfNoEntry: false });
        if (!st) return [p, {}];
        if (st.isSymbolicLink()) return [p, { content: { link: readlinkSync(abs, { encoding: "buffer" }) } }];
        return [p, { content: readFileSync(abs), mode: st.mode & 0o7777, exec: (st.mode & 0o100) !== 0 }];
      }),
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** A file name from a patch header, without a timestamp after a tab or git's quotes. */
function headerPath(text: string): string | undefined {
  const path = text.replace(/\t.*$/, "").trim().replace(/^"(.*)"$/, "$1");
  return path === "/dev/null" ? undefined : path;
}

/**
 * Whether a file's old and new names carry a prefix: 0 when they are the same, and 1 when they differ
 * only in their first part, as a/ and b/ in a git diff, i/ and w/ with diff.mnemonicPrefix, or the two
 * folders of `diff -ru old new`. A rename says neither.
 */
function prefixParts(oldPath: string, newPath: string): number | undefined {
  if (oldPath === newPath) return 0;
  const rest = (p: string): string => p.split("/").slice(1).join("/");
  return rest(oldPath) !== "" && rest(oldPath) === rest(newPath) ? 1 : undefined;
}

/**
 * How many leading path parts to strip: 1 for a git diff (a/ and b/ prefixes) or a diff between two
 * folders, 0 for a diff whose paths start at the repo root, such as `mutmut show` prints. It reads the
 * file names the patch gives. Trying -p1 and then -p0 is not safe: a git patch that rightly fails with
 * -p1, such as one adding a file that exists, can apply with -p0 to another file, such as b/src/f.js.
 */
function stripLevel(repo: string, patchFile: string, patch: string): number {
  // A git header or a header with both names decides. A file's single name, for a file the patch adds or
  // deletes, counts only when nothing else does: it reads as prefixed when it starts with a/ or b/.
  const levels = new Set<number>();
  const guesses = new Set<number>();
  const lines = patch.split(/\r?\n/);
  const gitPatch = lines.some((l) => l.startsWith("diff --git "));
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      // Skip the hunk's lines, so a removed "-- x" or an added "++ x" is not read as a file name.
      let olds = Number(hunk[1] ?? 1);
      let news = Number(hunk[2] ?? 1);
      while ((olds > 0 || news > 0) && i + 1 < lines.length) {
        const body = lines[++i]!;
        if (body.startsWith("-")) olds--;
        else if (body.startsWith("+")) news--;
        else if (!body.startsWith("\\")) (olds--, news--);
      }
      continue;
    }
    let level: number | undefined;
    const git = /^diff --git (.*)$/.exec(line)?.[1];
    if (git !== undefined) {
      // Both names in one line, so only a line whose two halves have the same length can be split.
      const half = (git.length - 1) / 2;
      if (git[half] === " ") level = prefixParts(git.slice(0, half), git.slice(half + 1));
    } else if (line.startsWith("--- ") && lines[i + 1]?.startsWith("+++ ")) {
      const [from, to] = [headerPath(line.slice(4)), headerPath(lines[++i]!.slice(4))];
      if (from && to) {
        level = prefixParts(from, to);
        // Two names that differ past their first part, as `diff -u f.orig f` or `diff -u f f.new` writes them:
        // prefixed only when both carry a/ and b/. A git patch always carries its prefixes, whatever letters
        // they are (c/ and i/ with diff.mnemonicPrefix), so there such names are a rename and say nothing.
        if (level === undefined && !gitPatch) guesses.add(/^[ab]\//.test(from) && /^[ab]\//.test(to) ? 1 : 0);
      } else if (from ?? to) guesses.add(/^[ab]\//.test((from ?? to)!) ? 1 : 0);
    }
    if (level !== undefined) levels.add(level);
  }
  if (!levels.size) for (const g of guesses) levels.add(g);
  if (levels.size > 1) throw new Error("The patch writes some paths with a/ and b/ prefixes and some without, so va cannot tell which files it changes. Write every path the same way.");
  const strip = levels.has(0) ? 0 : 1;
  try {
    execGit(["apply", "--check", `-p${strip}`, "--whitespace=nowarn", patchFile], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    throw new Error(`The patch does not apply: ${(e as { stderr?: Buffer }).stderr?.toString().trim() || "unknown error"}`);
  }
  return strip;
}

/**
 * The files a patch writes, and the files it reads to make a copy. `git apply --numstat` names each file
 * the patch leaves behind; a rename's old path, which it removes, and a copy's source come from the git
 * headers. `text` is the patch, one character per byte.
 */
function touchedByPatch(repo: string, patchFile: string, strip: number, text: string): { paths: string[]; sources: string[] } {
  const out = execGit(["apply", `-p${strip}`, "--numstat", "-z", patchFile], { cwd: repo, encoding: "utf8" });
  // Each record: added \t deleted \t path \0. Older git wrote a rename as added \t deleted \t \0 old \0 new \0.
  const parts = out.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const fields = parts[i]!.split("\t");
    if (fields.length >= 3 && fields[2]) files.push(fields[2]);
    else if (fields.length >= 2) {
      if (parts[i + 1]) files.push(parts[i + 1]!);
      if (parts[i + 2]) files.push(parts[i + 2]!);
      i += 2;
    }
  }
  const header = (name: string): string[] =>
    [...text.matchAll(new RegExp(`^${name} (.+)$`, "gm"))].map((m) => Buffer.from(gitUnquote(m[1]!), "latin1").toString("utf8"));
  const renamed = header("rename from");
  return { paths: [...new Set([...files, ...renamed])], sources: [...new Set([...renamed, ...header("copy from")])] };
}

/** A path as git writes it in a patch header: as is, or in double quotes with C escapes. One char per byte. */
function gitUnquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const escapes: Record<string, string> = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", a: "\x07", b: "\b", f: "\f", v: "\v" };
  return path.slice(1, -1).replace(/\\([0-7]{3}|.)/g, (_, e: string) => (e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : (escapes[e] ?? e)));
}

/** A git config value of the repo, or undefined when it is not set. */
function gitConfig(repo: string, key: string): string | undefined {
  try {
    return execGit(["config", "--get", key], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** The absolute path git uses for a file under the repo's .git folder, such as info/attributes. */
function gitPath(repo: string, rel: string): string | undefined {
  try {
    return resolve(repo, execGit(["rev-parse", "--git-path", rel], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim());
  } catch {
    return undefined;
  }
}

export interface CanFailResult {
  entry: CanFailEntry;
  explanation: string;
}

/**
 * Why no proof was recorded when covered files changed during the unbroken run. A file git does not track
 * is most likely the check's own output, such as a test report, and it changes on every run, so rerunning
 * never helps: say so, and how to get it out of the covers. The rest changed under someone else's hand.
 */
function changedWhileClean(repo: string, changed: string[]): string {
  let untracked: Set<string>;
  try {
    untracked = new Set(untrackedFiles(repo));
  } catch {
    untracked = new Set();
  }
  const written = changed.filter((f) => untracked.has(f));
  const edited = changed.filter((f) => !untracked.has(f));
  const list = (files: string[]) => files.slice(0, 10).join(", ") + (files.length > 10 ? `, and ${files.length - 10} more` : "");
  const notes: string[] = [];
  if (written.length) {
    const it = written.length === 1 ? "it" : "them";
    notes.push(
      `${list(written)} changed while the unbroken run ran, and git does not track ${it}, so the check most likely writes ${it} itself. ` +
        `No proof can be recorded while ${it} ${written.length === 1 ? "is" : "are"} under the covers: add ${it} to .gitignore, or narrow the covers to leave ${it} out, then rerun can-fail.`,
    );
  }
  if (edited.length) notes.push(`${list(edited)} changed while the unbroken run ran, so no proof is recorded. Rerun can-fail once nothing else is editing the covered files.`);
  return notes.join(" ");
}

/**
 * `onWait` gets a line while the run waits for check runs to finish. `onStop` gets what a signal during the
 * broken pass did, once the files are put back and before the process exits: the run never returns then.
 */
export async function checkCanFail(repoInput: string, input: CanFailInput, opts: { onWait?: (message: string) => void; onStop?: (message: string) => void } = {}): Promise<CanFailResult> {
  const repo = resolve(repoInput);
  const modes = [input.edits?.length ? "edits" : undefined, input.patch !== undefined ? "patch" : undefined, input.againstRef ? "againstRef" : undefined].filter(Boolean);
  if (modes.length !== 1) throw new Error("Describe exactly one break: edits, a patch, or againstRef.");
  // Running the registered command in place of the one given would file proof for a command that never ran.
  if (input.checkId && input.command) throw new Error("Pass a check id or a command, not both. To label a command's run, pass a name.");
  if (input.keep && !input.againstRef) throw new Error("keep works only with againstRef: it names the files againstRef leaves as they are.");
  if (input.patch !== undefined && !Buffer.from(input.patch).toString("latin1").trim()) throw new Error("The patch is empty. Pass a unified diff that changes at least one file.");
  let command = input.command;
  let timeoutSeconds = input.timeoutSeconds;
  let expect = input.expect || undefined;
  let reproduces = input.reproduces || undefined;
  let covers: string[] | undefined;
  let registeredExpect: string | undefined;
  // An expect given for this run when the check has another: the broken runs must match it too.
  let narrower: string | undefined;
  let lane: string | undefined;
  let bounds: string | undefined;
  // Before anything is read or written under .verify: a link or a submodule there leads outside the repo.
  ownLockDir(repo);
  if (input.checkId) {
    const check = getCheck(repo, input.checkId);
    covers = check.covers;
    registeredExpect = check.expect;
    lane = check.lane;
    bounds = check.bounds;
    command = check.command;
    timeoutSeconds ??= check.timeoutSeconds;
    // The check's expect is the failure it exists to report, and a proof that did not match it is none.
    if (check.expect !== undefined && expect !== undefined && expect !== check.expect) narrower = expect;
    expect = check.expect ?? expect;
    reproduces ??= check.reproduces;
  }
  if (!command) throw new Error("Pass a command or a registered check id.");
  if (expect) checkRegExp(expect);
  if (narrower) checkRegExp(narrower);
  const times = input.times ?? 1;
  if (!Number.isInteger(times) || times < 1 || times > 50) throw new Error("times must be a whole number from 1 to 50.");
  input = { ...input, expect, times, reproduces };

  ensureVerifyDir(repo);
  const run = currentRun(repo);
  const id = newEntryId();
  const backupDir = join(run.dir, `can-fail-${id}`);
  assertInRuns(repo, backupDir);
  mkdirSync(backupDir, { recursive: true });
  // Hold the lock for the whole run, so no other run's break is on disk during either pass.
  const lock = acquireLock(repo, id, new Trace(join(backupDir, "trace.ndjson")));
  const held: { state: "done" | "failed"; snapshots?: Snapshot[] } = { state: "done" };
  try {
    if (currentCancelSignal()?.aborted) throw new CommandCancelled();
    if (lock.recovery.retry) throw new Error(`Files from an interrupted run could not be restored: ${lock.recovery.problems.join("; ")}`);
    if (lock.recovery.unresolved.length) {
      const { unresolved, problems } = lock.recovery;
      // Past a few files, the count and va restore stand in for a problem per file.
      const detail = unresolved.length <= NAMED ? ` ${someProblems(problems, "va restore lists each one.")}` : "";
      throw new Error(
        `A can-fail run could not put back ${someFiles(unresolved, "which va restore lists with what each held before the run")}.${detail} Run va restore to choose what to keep, then rerun can-fail.`,
      );
    }
    // Folders above and inside this repo that keep their own lock, found only now that this run holds its
    // own: a run or check run there that starts later sees this lock. One that is active there could read this
    // run's break, or plant its own under this run's checks, so this run refuses.
    const related = relatedRoots(repo, true);
    for (const other of related) assertRootClear(repo, other, "can-fail");
    // A check that started before the lock was taken would see the break. New ones refuse while the lock is held.
    await waitForCheckRuns(repo, related, lock.trace, opts.onWait);
    return await breakAndRun(repo, input, command, timeoutSeconds, lock, held, run, backupDir, { covers, expect: registeredExpect, lane, bounds }, narrower, opts.onStop);
  } finally {
    releaseLock(lock, held.state, held.snapshots);
  }
}

async function breakAndRun(
  repo: string,
  input: CanFailInput,
  command: string,
  timeoutSeconds: number | undefined,
  lock: HeldLock,
  held: { state: "done" | "failed"; snapshots?: Snapshot[] },
  run: ReturnType<typeof currentRun>,
  backupDir: string,
  /** The registered check as checkCanFail read it, for the proof. */
  check: { covers?: string[]; expect?: string; lane?: string; bounds?: string },
  /** An expect given for this run besides the check's own, which the broken runs must match too. */
  narrower: string | undefined,
  onStop?: (message: string) => void,
): Promise<CanFailResult> {
  const id = lock.record.id;
  const trace = lock.trace;
  const prior = lock.recovery;
  const name = input.name ?? input.checkId ?? command;
  const timeoutMs = (timeoutSeconds ?? 600) * 1000;

  // Work out which files the break touches and what it writes. Each file is read once, so the snapshot is
  // exactly the content the break was computed from.
  const read = new Map<string, Body | undefined>();
  const current = (rel: string): Body | undefined => {
    if (!read.has(rel)) read.set(rel, readBody(join(repo, rel)));
    return read.get(rel);
  };
  // `mode`: the mode a patch gives the file, or for againstRef the executable bit the base has. Other
  // breaks keep the file's own.
  let writes: { path: string; content?: Body; mode?: number }[] = [];
  let description = input.description;
  let untracked: string[] = [];
  let keptSettings: string[] = [];
  let baseCommit: string | undefined;
  let obstacle: string | undefined;
  let submodules: string[] = [];
  if (input.edits?.length) {
    // Matched as bytes: the file, find, and replace each as one character per byte (latin1), so a file that
    // is not UTF-8 keeps every byte the edit does not touch.
    const bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");
    const byFile = new Map<string, string>();
    for (const edit of input.edits) {
      const rel = safeRepoPath(repo, edit.file);
      const body = current(rel);
      if (isLink(body)) throw new Error(`${rel} is a symlink to ${body.link.toString()}, which does not exist.`);
      const text = byFile.get(rel) ?? body?.toString("latin1");
      if (text === undefined) throw new Error(`${rel} does not exist.`);
      const [find, replace] = [bytes(edit.find), bytes(edit.replace)];
      const count = text.split(find).length - 1;
      if (count === 0) throw new Error(`The text to find was not found in ${rel}.`);
      if (count > 1 && !edit.all) throw new Error(`The text to find appears ${count} times in ${rel}. Add more context or set all: true.`);
      byFile.set(rel, edit.all ? text.split(find).join(replace) : text.replace(find, () => replace));
    }
    writes = [...byFile.entries()].map(([path, text]) => ({ path, content: Buffer.from(text, "latin1") }));
    description ??= `edited ${someFiles(writes.map((w) => w.path))}`;
  } else if (input.patch !== undefined) {
    if (!isGitRepo(repo)) throw new Error("Applying a patch needs a git repository. Use edits instead.");
    const patchFile = join(backupDir, "break.patch");
    // Read as one character per byte, so a patch to a file that is not UTF-8 is written back unchanged.
    const raw = Buffer.from(input.patch).toString("latin1");
    const text = raw.endsWith("\n") ? raw : raw + "\n";
    // Private: its context lines can come from a private file.
    writeFileSync(patchFile, Buffer.from(text, "latin1"), { mode: 0o600 });
    const strip = stripLevel(repo, patchFile, text);
    const { paths: touched, sources } = touchedByPatch(repo, patchFile, strip, text);
    // A symlink the patch touches is the path itself, as git apply treats it, never its target.
    const paths = touched.map((path) => safeRepoPathNoFollow(repo, path));
    for (const p of paths) current(p);
    const after = patchedContents(repo, patchFile, paths, sources.map((path) => safeRepoPathNoFollow(repo, path)), strip);
    writes = paths.map((path) => {
      const { content, mode, exec } = after.get(path) ?? {};
      if (content === undefined || isLink(content)) return { path, content };
      // git apply rewrites a file with the umask's mode and keeps only its executable bit, which a patch can
      // set or clear. Take that bit alone, so a private file stays private and a text-only patch changes no mode.
      const before = lstatSync(join(repo, path), { throwIfNoEntry: false });
      if (!before?.isFile()) return { path, content, mode };
      return { path, content, ...((before.mode & 0o100) !== 0 !== exec ? { mode: withExec(join(repo, path), exec!) } : {}) };
    });
    // The proof keeps every path in brokenFiles.
    description ??= `applied a patch to ${someFiles(writes.map((w) => w.path))}`;
  } else if (input.againstRef) {
    if (!isGitRepo(repo)) throw new Error("againstRef needs a git repository.");
    const ref = input.againstRef;
    const pinned = resolveRef(repo, ref);
    if (!pinned) throw new Error(`Could not resolve "${ref}".`);
    baseCommit = pinned;
    const keep = input.keep ?? DEFAULT_KEEP;
    // Only tracked files. An untracked file may be scratch work, build output, or a symlink to outside the
    // repo, and hiding it for the broken run changes more than the code under test.
    const differing = trackedFilesDifferentFromRef(repo, pinned) ?? [];
    // .verify/ is va's own state, kept whatever the globs say: put back to the ref, the registry and proofs vanish
    // for the broken run, and a check registered meanwhile would be all the registry holds afterwards.
    const changed = differing.filter((f) => !f.startsWith(`${VERIFY_DIR}/`) && !matchesAny(f, keep));
    if (!input.keep) keptSettings = differing.filter((f) => !f.startsWith(`${VERIFY_DIR}/`) && matchesAny(f, SETTINGS_KEEP));
    const extra = untrackedFiles(repo);
    untracked = extra.filter((f) => !f.startsWith(`${VERIFY_DIR}/`) && !matchesAny(f, keep));
    if ((input.times ?? 1) > 1 && (input.expect || narrower) && !input.reproduces) {
      const counts = (f: string) => !isVerifyState(f) && (!isAgentNote(f) || matchesAny(f, check.covers ?? []));
      const unknown = extra.filter(counts);
      // Use the same interpretation of script paths, quotes and working directories
      // as the report. Load it only for comparisons that need this extra check.
      const { explicitCheckFiles } = await import("./report.js");
      const invoked = explicitCheckFiles(repo, command);
      const changedChecks = changed.filter((f) => isTestOrCheckFile(f) || invoked.has(f));
      const kept = differing.filter((f) => counts(f) && matchesAny(f, keep));
      if (input.keep) obstacle = "Repeat without custom --keep rules to compare the default inputs.";
      else if (unknown.length) obstacle = `Untracked inputs stayed in the base run (${someFiles(unknown)}). Use a clean checkout.`;
      else if (changedChecks.length) obstacle = `The check itself changed (${someFiles(changedChecks)}). Compare with an unchanged check.`;
      else if (kept.length) obstacle = `The base run kept changed inputs (${someFiles(kept)}). Compare with unchanged tests and dependencies.`;
    }
    const base = treeEntries(repo, pinned, changed);
    // A submodule is a folder with its own checkout. Moving it is not a file write, so it stays as it is.
    // A submodule is a gitlink, mode 160000, at the ref or in the index now.
    const now = indexEntries(repo, changed);
    submodules = changed.filter((path) => base.get(path)?.mode === "160000" || now.get(path) === "160000");
    const files = changed.filter((path) => !submodules.includes(path));
    // A file in one version and a folder in the other cannot be put back one file at a time.
    for (const path of files) {
      const inside = files.find((other) => other.startsWith(`${path}/`));
      const isDir = lstatSync(join(repo, path), { throwIfNoEntry: false })?.isDirectory();
      if (inside || isDir) {
        const [was, is] = base.has(path) ? ["a file", "a folder"] : ["a folder", "a file"];
        throw new Error(`${path} is ${was} in ${ref} and ${is} now, and can-fail cannot swap a file and a folder. Pass keep with "${path}" and "${path}/**" to leave both as they are now, or prove this check another way.`);
      }
    }
    if (files.length === 0) {
      throw new Error(
        `Nothing to put back: every tracked file that differs from ${ref} matches the keep globs${submodules.length ? ` or is a submodule (${submodules.join(", ")})` : ""}, so the check would run against the same code.${untracked.length ? ` ${untouched(untracked)}` : ""}`,
      );
    }
    // The bytes a checkout of the ref writes: smudge filters and line endings applied with the ref's own
    // .gitattributes, and a symlink as a symlink, or as a file holding its target where core.symlinks is false.
    const symlinks = gitConfigBool(repo, "core.symlinks") !== false;
    const attrSource = gitSupportsAttrSource(repo) ? [`--attr-source=${pinned}`] : [];
    writes = files.map((path) => {
      const entry = base.get(path);
      const rel = safeRepoPathNoFollow(repo, path);
      if (!entry) return { path: rel };
      if (entry.mode === "120000") {
        const target = gitBytes(repo, ["cat-file", "blob", entry.id], path);
        return symlinks ? { path: rel, content: { link: target } } : { path: rel, content: target, mode: withExec(join(repo, rel), false) };
      }
      return { path: rel, content: gitBytes(repo, [...attrSource, "cat-file", "--filters", `${pinned}:${path}`], path), mode: withExec(join(repo, rel), entry.mode === "100755") };
    });
    description ??= `product code put back to ${ref} (${writes.length} file${writes.length === 1 ? "" : "s"}), tests kept as they are now`;
  }

  assertOwnFiles(repo, writes.map((w) => w.path));

  // Snapshot everything the break may touch before running anything.
  const snapshots: Snapshot[] = writes.map((w, i) => {
    const abs = join(repo, w.path);
    const body = current(w.path);
    const brokenExists = w.content !== undefined;
    const brokenSha256 = w.content === undefined ? undefined : bodyHash(w.content);
    if (body === undefined) {
      // The folders above it that do not exist yet: writing the break makes them, and the restore removes them.
      let newDirs = 0;
      for (let d = dirname(w.path); d !== "." && d !== "/" && d !== "" && !lstatSync(join(repo, d), { throwIfNoEntry: false }); d = dirname(d)) newDirs++;
      return { path: w.path, existed: false, brokenExists, brokenSha256, ...(brokenExists && newDirs ? { newDirs } : {}) };
    }
    if (isLink(body)) return { path: w.path, existed: true, sha256: bodyHash(body), link: body.link.toString("base64"), brokenExists, brokenSha256 };
    const backup = join(backupDir, `${i}.bak`);
    const mode = statSync(abs).mode & 0o7777;
    // The backup stays as long as the run folder does. Private while it is written, then the file's own
    // permissions, so a 0600 .env does not leave a copy that others can read.
    writeFileSync(backup, body, { mode: 0o600, flag: "wx" });
    chmodSync(backup, mode & 0o777);
    // Relative to the repo, so the lock still finds it after the repo moves (backupPath).
    return { path: w.path, existed: true, sha256: sha(body), backup: repoRelative(repo, backup), mode, brokenExists, brokenSha256, ...(w.mode !== undefined ? { brokenMode: w.mode } : {}) };
  });
  step("snapshot", trace, { files: writes.map((w) => w.path) });

  // 1. Clean runs.
  const times = input.times ?? 1;
  // Processes a broken run started that are still running once it ends: a server the check started in its own
  // process group keeps the broken code in memory after the restore, and a later run of the check talks to it.
  const strays = new Map<string, string>();
  const pass = async (side: "unbroken" | "broken", i: number): Promise<Pass> => {
    const before = side === "broken" ? processesIn(repo) : undefined;
    const result = await runCommand(command, { cwd: repo, timeoutMs, env: withManagedLauncherPath() });
    if (before) for (const [key, cmd] of processesIn(repo) ?? []) if (!before.has(key)) strays.set(key, cmd);
    return { label: times > 1 ? `${name} (${side} ${i + 1} of ${times})` : `${name} (${side})`, result, passed: passed(result), output: `${result.stdout}\n${result.stderr}` };
  };
  // The covered files and commit the proof is about: what the unbroken runs ran on.
  const git = isGitRepo(repo);
  const coveredAtStart = git && input.checkId && check.covers ? coveredFilesNow(repo, check.covers) : undefined;
  const commit = git ? headCommit(repo) : undefined;
  // The entry is filed under the same code, even if HEAD or the files change before it is written.
  const code = entryCode(checkedOut(repo));
  const cleanRuns: Pass[] = [];
  for (let i = 0; i < times; i++) cleanRuns.push(await pass("unbroken", i));
  step("clean-pass", trace);
  const changedInClean = coveredAtStart ? changedBetween(coveredAtStart, coveredFilesNow(repo, check.covers!) ?? []) : [];

  // 2. Break, run, restore. The lock records the snapshots before any file changes.
  if (stopping) throw new Error("A signal is stopping this process, so no break was planted.");
  writeGeneration(lock, { state: "breaking", backupDir: repoRelative(repo, backupDir), snapshots });
  step("journal", trace);
  let restored = false;
  let restoreProblems: string[] = [];
  // On a signal during the broken pass, stop the check and wait for it to exit before restoring: a check
  // still running could write over the bytes the restore puts back.
  let interrupted = false;
  let running: Promise<Pass> | undefined;
  // The files the break was written to. Only these are restored. A file the break never reached holds the
  // original or someone's edit, and an edit can hold the break's own bytes: git switch to the ref that
  // --against puts back, or git stash, writes exactly those.
  const applied = new Set<string>();
  const written = (): Snapshot[] => snapshots.filter((s) => applied.has(s.path));
  const stop = async (signal: NodeJS.Signals): Promise<void> => {
    interrupted = true;
    step("interrupted", trace);
    const stopped = running ? running.then(() => undefined, () => undefined) : Promise.resolve();
    // A descendant that left the process group can hold the pipes open; do not wait on it forever.
    await Promise.race([stopped, new Promise((r) => setTimeout(r, 10_000))]);
    const res = restoreSnapshots(repo, id, written(), "signal", trace);
    const unsettled = new Set([...res.conflictPaths, ...res.errorPaths]);
    try {
      releaseLock(lock, unsettled.size ? "failed" : "done", unsettled.size ? snapshots.filter((s) => unsettled.has(s.path)) : undefined);
    } catch {
      // The next run recovers from the lock as it is.
    }
    // The process exits next, without the run of the check on the restored files that rewrites its build output.
    const problems = [...res.conflicts, ...res.errors];
    onStop?.(
      [
        `va can-fail stopped on ${signal} during the broken run${res.restored.length ? ` and put back ${someFiles(res.restored, "which the break had changed")}` : ""}.`,
        ...(problems.length ? [someProblems(problems, "va restore lists each one."), "Checks refuse to run until you settle it: run va restore (restore_interrupted_break) to see what it held before the run and choose what to keep."] : []),
        STALE_BUILD,
      ].join(" "),
    );
  };
  addBreaking(id, stop);
  const brokenRuns: Pass[] = [];
  let changedFirst: string | undefined;
  try {
    // Write the break only over the exact bytes and mode the snapshot holds. A file that changed during the
    // clean pass was edited by someone else; stop, and let the restore below undo what was already written.
    for (const [i, w] of writes.entries()) {
      const abs = join(repo, w.path);
      if (hashOf(abs) !== snapshots[i]!.sha256 || (snapshots[i]!.mode !== undefined && fileMode(abs) !== snapshots[i]!.mode)) {
        changedFirst = w.path;
        step("break-stopped", trace, { file: w.path });
        break;
      }
      writeWhole(abs, w.content, id, w.mode ?? snapshots[i]!.mode);
      applied.add(w.path);
      step("break-file", trace, { file: w.path });
    }
    if (!changedFirst) {
      for (let i = 0; i < times; i++) {
        running = pass("broken", i);
        brokenRuns.push(await running);
        // The signal handler restores, then the process exits. Stop here, so nothing else runs or restores twice.
        if (interrupted) await new Promise(() => {});
      }
      step("broken-pass", trace);
    }
  } finally {
    const res = restoreSnapshots(repo, id, written(), "restore", trace);
    restored = res.ok;
    restoreProblems = [...res.conflicts, ...res.errors];
    const unsettled = new Set([...res.conflictPaths, ...res.errorPaths]);
    if (unsettled.size) {
      held.state = "failed";
      held.snapshots = snapshots.filter((s) => unsettled.has(s.path));
    }
    // The lock still says "breaking" with every snapshot. The unbroken rerun and the evidence write come
    // before the release, and a kill or a signal there would leave a break in the lock that is no longer on
    // disk; an edit made afterwards would then read as one the break may hold. Keep only the files left to
    // settle, or none. A failed write leaves the generation as it was, which is safe: recovery checks hashes.
    try {
      writeGeneration(lock, unsettled.size ? { snapshots: held.snapshots } : { state: "running", backupDir: undefined, snapshots: undefined });
      step("settled", trace);
    } catch {
      // releaseLock writes the final state.
    }
    removeBreaking(id);
  }
  if (changedFirst || !brokenRuns.length) {
    throw new Error(`${changedFirst} changed while the clean pass ran, so no break was left in place. Rerun can-fail once nothing else is editing it.${restoreProblems.length ? ` ${someProblems(restoreProblems, "va restore lists each one.")}` : ""}`);
  }

  // A repro check must fail on the current code and pass with the candidate fix: judge with the sides swapped.
  const repro = input.reproduces;
  const expects = [input.expect, narrower].filter((e): e is string => Boolean(e));
  const judged = repro ? judge(brokenRuns, cleanRuns, expects, timeoutMs / 1000) : judge(cleanRuns, brokenRuns, expects, timeoutMs / 1000);
  // The expect a wrong-reason verdict names: the one the output did not match.
  const shownExpect = judged.missed ?? input.expect;
  let verdict = (repro && REPRO_VERDICT[judged.verdict]) || judged.verdict;
  // With againstRef the other side is the base code, not a candidate fix. A repro check that passes on this
  // code and fails on the base shows the bug is fixed here: it reproduces nothing now.
  const fixedHere = Boolean(repro && input.againstRef) && judged.verdict === "inverted" && !judged.clean.result.timedOut;
  if (fixedHere) verdict = "does-not-reproduce";
  // The base run must fail the way the bug does before va says the bug was there: a test that uses an API
  // the base lacks fails there with a TypeError or a load error instead.
  let baseReason: string | undefined;
  if (fixedHere) {
    const missed = missedExpect(brokenRuns, expects);
    const crashed = brokenRuns.map((r) => loadCrash(judged.broken.output, r.output)).find(Boolean);
    if (missed) baseReason = `its output does not match /${missed.expect}/${crashed ? `: "${crashed}"` : ""}`;
    else if (!expects.length && crashed) baseReason = `it crashed before the check could run: "${crashed}"`;
  }
  // The unbroken side once more, on the restored files, whatever the verdict: a check that builds before it
  // tests wrote its build output from the break, and this run writes it again from the restored source. For
  // a proof it also shows the failure was the break's: a check that fails only because an earlier run left
  // state behind (a database, a file outside the repo) fails here too.
  // `rerun` is the run a proof depends on, kept in the entry; `rebuilt` is the same run off a proof, which only
  // writes the build output again and is named only when it fails.
  let rerun: Pass | undefined;
  let rebuilt: Pass | undefined;
  if (restored && verdict !== "error") {
    const result = await runCommand(command, { cwd: repo, timeoutMs, env: withManagedLauncherPath() });
    const again = { label: `${name} (unbroken, after the restore)`, result, passed: passed(result), output: `${result.stdout}\n${result.stderr}` };
    if (verdict === "can-fail" || verdict === "reproduces") {
      rerun = again;
      if (rerun.passed !== !repro) verdict = "flaky";
    } else rebuilt = again;
  }
  const emptyRestore = rerun && ranNoTests(rerun.output);
  if (emptyRestore) verdict = "no-tests";
  const noTestsOn = verdict !== "no-tests" ? undefined
    : emptyRestore ? "restored" : judged.noTestsClean === Boolean(repro) ? "broken" : "current";
  // For a reproduction we judge the fix first. An empty fix must not hide a
  // different diagnostic, timeout or load failure on the original code. A
  // narrower pattern applies only to this attempt, not to earlier proofs.
  const unconfirmedRepro = repro && noTestsOn === "broken" && (
    (input.expect && missedExpect(cleanRuns, [input.expect])) ||
    cleanRuns.some((r) => r.result.timedOut || (!input.expect && loadCrash("", r.output)))
  );
  const crash = emptyRestore ?? judged.crash;
  const [cleanRun, brokenRun] = repro ? [judged.broken, judged.clean] : [judged.clean, judged.broken];
  const [cleanPasses, brokenPasses] = repro ? [judged.brokenPasses, judged.cleanPasses] : [judged.cleanPasses, judged.brokenPasses];
  let comparison: ReturnType<typeof compareFailure> | undefined;
  if (baseCommit && !repro && cleanPasses < times && times > 1 && expects.length) {
    if (!restored) obstacle = "The original files were not restored.";
    else if (submodules.length) obstacle = "The base run kept a changed submodule.";
    else if (changedInClean.length) obstacle = "Covered files changed during the current runs.";
    else if (!obstacle) {
      try {
        if (!commit || !isAncestor(repo, baseCommit, commit)) obstacle = "The base is not an ancestor of the current commit.";
        else if (!isDeepStrictEqual(code, entryCode(checkedOut(repo)))) obstacle = "The checkout changed during the comparison.";
      } catch {
        obstacle = "Git could not confirm the history or the restored files.";
      }
    }
    comparison = compareFailure(baseCommit, cleanRuns, brokenRuns, rebuilt, expects.map(checkRegExp), obstacle);
  }
  // The run it started in may have been closed meanwhile; outputs and the entry go to the run current now.
  const { run: wrote, entry } = addEntryToCurrentRun(repo, (target): CanFailEntry => {
    const saved = new Map([...cleanRuns, ...brokenRuns, ...(rerun ? [rerun] : [])].map((p) => [p, saveOutputs(target, p.label, p.result)]));
    return {
      type: "can-fail",
      id,
      at: new Date().toISOString(),
      name,
      checkId: input.checkId,
      command,
      ...code,
      ...(check.covers !== undefined ? { covers: check.covers } : {}),
      ...(check.lane ? { lane: check.lane } : {}),
      ...(check.bounds ? { bounds: check.bounds } : {}),
      timeoutSeconds: timeoutSeconds ?? 600,
      verdict,
      ...(noTestsOn ? { noTestsOn } : {}),
      ...(unconfirmedRepro ? { unconfirmedRepro: true } : {}),
      ...(comparison ? { comparison: {
        ...comparison,
        patterns: expects,
        ...(input.keep ? { customKeep: true } : {}),
        ...(rebuilt ? { afterRestore: saveOutputs(target, rebuilt.label, rebuilt.result) } : {}),
      } } : {}),
      breakDescription: description ?? "unspecified break",
      brokenFiles: writes.map((w) => w.path),
      ...(untracked.length ? { untracked: untracked.slice(0, 50) } : {}),
      clean: saved.get(cleanRun)!,
      broken: saved.get(brokenRun)!,
      ...(rerun ? { rerun: saved.get(rerun)! } : {}),
      restored,
      ...(repro ? { reproduces: repro } : {}),
      expect: shownExpect,
      crash,
      ...(times > 1 ? { times, cleanPasses, brokenPasses } : {}),
      ...(target.runId !== run.runId ? { startedIn: run.runId } : {}),
    };
  });
  const clean = entry.clean;
  const broken = entry.broken;

  // A covered file that changed during the unbroken runs leaves no single version of the code they passed on.
  // A file that was not put back may still hold the break, so nothing it ran proves anything yet.
  const proven = (verdict === "can-fail" || verdict === "reproduces") && input.checkId !== undefined && restored;
  // Pass what the run used: if someone changed the check's command or expect, or switched it between a
  // repro check and a regular one, meanwhile, the proof is not its.
  const recorded =
    proven && !changedInClean.length
      ? recordFailFirst(
          repo,
          input.checkId!,
          {
            commit,
            at: entry.at,
            ...(repro ? { break: "the current code", fix: entry.breakDescription } : { break: entry.breakDescription }),
            ...(input.expect ? { expect: input.expect } : {}),
            ...(times > 1 ? { times } : {}),
          },
          {
            command,
            reproduces: repro ?? "",
            expect: check.expect ?? "",
            lane: check.lane,
            bounds: check.bounds ?? "",
            timeoutSeconds: timeoutSeconds ?? 600,
            content: coveredAtStart && workingContent(repo, check.covers!, coveredAtStart),
          },
        )
      : undefined;
  const changedLater = recorded && coveredAtStart ? changedBetween(coveredAtStart, coveredFilesNow(repo, check.covers!) ?? []) : [];

  const all = times > 1 ? ` It did so on all ${times} runs of each.` : "";
  // The break goes mid-sentence, as the report puts it: an agent's "Replaced x." must not read "when Replaced x..".
  const what = clause(entry.breakDescription);
  // Why the run that had to fail did not count: a timeout, or a crash quoted from its output.
  const stopped = crash?.startsWith("timed out") ? crash : crash ? `crashed before the check could run: "${crash}"` : undefined;
  // The run that had to pass timed out: the unbroken run, or for a repro check the run with the fix. That
  // shows only that the check never finished, not a bug in the code or a backwards check.
  const neverFinished = judged.clean.result.timedOut ? `timed out after ${timeoutMs / 1000}s` : undefined;
  const finishIt = "Make it finish, or raise its timeout, then rerun can-fail.";
  // The proof is recorded for the check's own expect, which the narrower one only adds to.
  const narrowed = narrower ? ` Its output matched /${narrower}/ and the check's own expect /${input.expect}/, which the proof is recorded for.` : "";
  const noTestsWhere = noTestsOn === "restored" ? "after the restore" : noTestsOn === "broken" ? `when ${what}` : "on the current code";
  const explanations: Record<CanFailVerdict, string> = {
    "can-fail": `The check passes on the current code and fails when ${what}. It can catch this break.${all}${narrowed}`,
    "no-tests": `The check ran no tests ${noTestsWhere}: "${crash}". A run that tests nothing passes or fails whatever the code does, so the break proves nothing and no proof is recorded. Fix the command's test filter or path so it runs the tests it is meant to, then rerun can-fail.`,
    "never-fails": `The check passed even when ${what}. It does not detect this break, so a pass proves nothing about it. Strengthen the check or pick a break it is meant to catch.`,
    "baseline-fails": neverFinished
      ? `The check ${neverFinished} on the current code, so it never finished and the break proves nothing. ${finishIt} Read the unbroken output first.`
      : "The check already fails on the current code, so the break proves nothing. Either the code has a bug (a finding) or the check is broken. Read the unbroken output first.",
    inverted: neverFinished
      ? `The check ${neverFinished} on the current code and passed on the broken code. ${finishIt}`
      : "The check fails on the current code and passes on the broken code. The check or the break is backwards.",
    "wrong-reason":
      shownExpect && !crash?.startsWith("timed out")
        ? `The check failed when ${what}, but its output does not match /${shownExpect}/, so it did not fail for the reason expected.${crash ? ` The broken run crashed instead: "${crash}".` : ""} Read broken.tail. Pick a break that keeps the code loading and changes its behavior, or correct expect.`
        : `The check failed when ${what}, but the broken run ${stopped}. That shows only that the code stopped loading or finishing, not that the check catches the break, so no proof is recorded. Read broken.tail. Pick a break that keeps the code loading and changes its behavior, or pass expect with the failure the check should report.`,
    flaky: rerun
      ? `The check passed on the current code and failed when ${what}, then failed again on the restored code. It fails because of something an earlier run left behind, such as a database, a file outside the repo, a port in use, or build output or a cache the broken run wrote, not because of the break, so no proof is recorded. Make each run start from a clean state, then rerun can-fail.`
      : `The check gave different results on the same code. Unbroken, it passed ${cleanPasses} of ${times} runs; broken, it passed ${brokenPasses} of ${times}. A flaky check proves nothing about a break. Make it deterministic first (va same can show where runs differ), then rerun can-fail.`,
    reproduces: "",
    "does-not-reproduce": "",
    "fix-fails": "",
    error: `The command could not start: ${clean.spawnError ?? broken?.spawnError}.`,
  };
  if (repro) {
    const fix = what;
    const bug = bare(repro);
    explanations.reproduces = `The check fails on the current code and passes when ${fix}. It reproduces the bug: ${bug}.${all}${narrowed}`;
    explanations["does-not-reproduce"] = `The check passes on the current code, so it does not reproduce the bug (${bug}). Make it fail the way the bug does, or confirm the bug is still there.`;
    if (fixedHere) {
      const words = /^[A-Za-z0-9_./:=@%+,\- ]+$/.test(command) ? command : shellWord(command);
      const clear =
        input.checkId && check.lane
          ? `Clear reproduces with va checks add ${input.checkId} --lane ${check.lane} --reproduces "" -- ${words} (register_check with reproduces ""), then rerun this can-fail to prove it as a regular check.`
          : "Rerun can-fail without reproduces to prove it as a regular check.";
      explanations["does-not-reproduce"] = baseReason
        ? `The check passes on the current code, so it does not reproduce the bug (${bug}). It failed when ${fix}, but ${baseReason}, so that run does not show the bug was there. Read broken.tail, the run on ${input.againstRef}. Once you know the bug is fixed, ${clear[0]!.toLowerCase()}${clear.slice(1)}`
        : `The check passes on the current code and fails when ${fix}, so the bug looks fixed here: ${bug}. A repro check must fail on the current code, so nothing is recorded. ${clear}`;
    }
    explanations["fix-fails"] = neverFinished
      ? `The check fails on the current code and ${neverFinished} when ${fix}, so the run with the fix never finished. ${finishIt} Read broken.tail, the run with the fix.`
      : `The check fails on the current code and still fails when ${fix}. The fix is incomplete, or the check fails for another reason. Read broken.tail, the run with the fix.`;
    explanations.inverted = neverFinished
      ? `The check passes on the current code and ${neverFinished} ${input.againstRef ? `when ${fix}` : "with the fix"}. ${finishIt}`
      : "The check passes on the current code and fails with the fix. The check or the fix is backwards.";
    explanations["wrong-reason"] =
      shownExpect && !crash?.startsWith("timed out")
        ? `The check fails on the current code, but its output does not match /${shownExpect}/, so it may not fail because of the bug.${crash ? ` It crashed instead: "${crash}".` : ""} Read clean.tail, the run on the current code.`
        : `The check fails on the current code, but the run ${stopped}, so it may not fail because of the bug, and no proof is recorded. Read clean.tail, the run on the current code. Make it fail the way the bug does, or pass expect with that failure.`;
    explanations.flaky = rerun
      ? `The check failed on the current code and passed when ${fix}, then passed on the restored code too. It depends on something an earlier run left behind, such as build output or a cache the run with the fix wrote, so it proves nothing about the bug, and no proof is recorded. Make each run start from a clean state, then rerun can-fail.`
      : `The check gave different results on the same code. On the current code it passed ${cleanPasses} of ${times} runs; with the fix, ${brokenPasses} of ${times}. A flaky repro proves nothing. Make it deterministic first, then rerun can-fail.`;
  }
  let explanation = explanations[verdict];
  if (comparison) {
    const observation = comparisonText(comparison);
    explanation = comparison.status === "inconclusive" ? `${explanation} ${observation}` : observation;
  }
  const moved = movedNote(entry.startedIn, wrote.runId);
  if (moved) explanation += ` ${moved}`;
  if (recorded === false) explanation += " The check's command or expect changed, it was switched between a repro check and a regular one, or it was removed, while this ran, so the proof was not recorded. Rerun can-fail on the check as it is now.";
  if (proven && changedInClean.length) explanation += ` ${changedWhileClean(repo, changedInClean)}`;
  if (changedLater.length) explanation += ` Covered files changed while this ran (${changedLater.slice(0, 10).join(", ")}). The proof is recorded for the code as it was when the run started, so drift shows it as older code.`;
  if (untracked.length) explanation += ` ${untouched(untracked)}`;
  if (submodules.length) explanation += ` Left as it is: ${submodules.join(", ")} (a submodule${submodules.length === 1 ? "" : "s"}). can-fail does not move submodules.`;
  if (keptSettings.length) {
    const shown = keptSettings.slice(0, 10).join(", ") + (keptSettings.length > 10 ? `, and ${keptSettings.length - 10} more` : "");
    explanation += ` Kept as they are now, since they hold dependencies or test settings: ${shown}. If the fix is in one of them, pass keep with your own globs.`;
  }
  if (prior.problems.length) explanation += ` Before this run: ${prior.problems.join(" ")}`;
  const scratch = scratchCopyWarning(repo);
  if (scratch) explanation += ` ${scratch}`;
  const left = [...strays].map(([key, cmd]) => ({ pid: key.split(":")[0]!, cmd })).filter(({ pid }) => pidAlive(repo, Number(pid)));
  if (left.length) {
    const one = left.length === 1;
    explanation += ` WARNING: ${left.map(({ pid, cmd }) => `pid ${pid} (${cmd})`).join(", ")} started during the broken run and ${one ? "is" : "are"} still running in this repo, so ${one ? "it" : "they"} may still run the broken code, and the next run of the check can talk to ${one ? "it" : "them"}. If the check started ${one ? "it" : "them"}, stop ${one ? "it" : "them"} with kill ${left.map(({ pid }) => pid).join(" ")}, and make the check stop what it starts when it gets SIGTERM, which va sends to a run that times out.`;
  } else if (process.platform !== "linux" && brokenRuns.some((r) => r.result.timedOut)) {
    explanation += ` The broken run timed out, so va sent its process group SIGTERM, then SIGKILL ${STOP_GRACE_MS / 1000} seconds later. A server the check started in a process group of its own may still be running the broken code: stop it before you rerun the check.`;
  }
  // Off a proof, a run on the restored files that fails where the unbroken side passed may have left build
  // output from the break.
  if (rebuilt && !rebuilt.passed && !repro && verdict !== "flaky" && cleanPasses === times) {
    explanation += ` The check failed when it ran once more on the restored files, so build output it writes may still come from the break. Run it again before you trust that output.`;
  }
  if (!restored) {
    explanation += ` WARNING: ${someProblems(restoreProblems, "va restore lists each one.")} No proof is recorded, and checks refuse to run until you settle it: run va restore (restore_interrupted_break) to see what it held before the run and choose what to keep. The check did not run again on the restored files, so build output it wrote during the broken run may be out of date: run the check once the files are settled.`;
  }
  return { entry, explanation };
}
