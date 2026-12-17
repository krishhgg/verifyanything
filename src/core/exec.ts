import { AsyncLocalStorage } from "node:async_hooks";
import {
  spawn,
  execFileSync,
  type ExecFileSyncOptions,
  type ExecFileSyncOptionsWithBufferEncoding,
  type ExecFileSyncOptionsWithStringEncoding,
} from "node:child_process";
import { accessSync, closeSync, constants, existsSync, mkdtempSync, openSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Socket } from "node:net";
import { devNull, homedir, tmpdir } from "node:os";
import { isAbsolute, join, posix, win32 } from "node:path";

export interface CommandResult {
  command: string;
  cwd: string;
  startedAt: string;
  durationMs: number;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  /** True when the process could not be started at all. */
  spawnError?: string;
  stdout: string;
  stderr: string;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
}

export interface RunOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Bytes kept per stream. Output past this is dropped and flagged. */
  maxBuffer?: number;
  /** Stops the command when it aborts. Defaults to the signal of the surrounding withCancel. */
  signal?: AbortSignal;
  /** Folders excluded from program lookup and PATH in {@link runProgram}. Defaults to `[repoFolder(cwd)]`. */
  avoid?: string[];
  /** Called synchronously when the process is force-stopped (timeout, abort, or signal), e.g. to stop a Docker container. */
  onStop?: () => void;
}

/** Thrown by runCommand when its command was cancelled. The command is stopped, and its result is not evidence. */
export class CommandCancelled extends Error {
  constructor() {
    super("The call was cancelled, so its command was stopped and nothing was recorded.");
    this.name = "CommandCancelled";
  }
}

// The cancel signal of the tool call a command belongs to. An MCP tool call sets it, and every command
// started inside the call, however deep, stops when the call is cancelled.
const cancelSignal = new AsyncLocalStorage<AbortSignal>();

/** Runs fn so that every command it starts stops, and throws CommandCancelled, once signal aborts. */
export function withCancel<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  return signal ? cancelSignal.run(signal, fn) : fn();
}

/** The cancel signal of the surrounding withCancel, for work that waits without running a command. */
export function currentCancelSignal(): AbortSignal | undefined {
  return cancelSignal.getStore();
}

/** How long a command's output is read after its shell exits, when something else still holds it open. */
const DRAIN_MS = 1000;

/**
 * How long a command that timed out has after SIGTERM before its process group gets SIGKILL. Its trap or
 * signal handler can stop a server it started in a process group of its own, which no kill of this group reaches.
 */
export const STOP_GRACE_MS = 5000;

/** Bytes runCommand keeps per stream unless told otherwise. */
export const OUTPUT_LIMIT = 16 * 1024 * 1024;

export function passed(result: CommandResult): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.spawnError;
}

/** Whether any process of the group `pid` leads is still running. */
function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Kills a command's process tree. `cwd` is the folder it ran in, whose repo taskkill must not come from. */
function killTree(pid: number, cwd: string): void {
  try {
    if (process.platform === "win32") {
      // By full path: a bare taskkill would come from the working folder first.
      const taskkill = programFile("taskkill", [repoFolder(cwd)]);
      if (taskkill) execFileSync(taskkill, ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // The group may already be gone.
  }
}

// Process groups of commands still running, each with the folder its command runs in. Each is detached
// from our own group, so a signal that kills this process does not reach them; we kill them ourselves on
// the way out.
const running = new Map<number, { cwd: string; onStop?: () => void }>();
const signals = (): NodeJS.Signals[] => (process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"]);

function killRunning(): void {
  for (const [pid, info] of running) {
    killTree(pid, info.cwd);
    try {
      info.onStop?.();
    } catch {
      // Best-effort cleanup.
    }
  }
  running.clear();
}

/** Kills the process group of every command still running. can-fail calls it on a signal, before it restores files. */
export function killRunningCommands(): void {
  killRunning();
}

function onSignal(signal: NodeJS.Signals): void {
  killRunning();
  // With no other listener, die by the signal as Node would have. Otherwise that listener decides (can-fail restores files, then exits).
  if (process.listenerCount(signal) === 1) {
    disarm();
    process.kill(process.pid, signal);
  }
}

let armed = false;

/** Listens for exit and signals. Called before spawning: a signal that lands mid-spawn then waits for the PID to be recorded. */
function arm(): void {
  if (armed) return;
  armed = true;
  process.on("exit", killRunning);
  for (const s of signals()) process.on(s, onSignal);
}

function disarm(): void {
  if (!armed) return;
  armed = false;
  process.removeListener("exit", killRunning);
  for (const s of signals()) process.removeListener(s, onSignal);
}

function release(pid: number | undefined): void {
  if (pid !== undefined) running.delete(pid);
  if (running.size === 0) disarm();
}

/**
 * Runs a shell command in its own process group. Nothing it starts outlives it: the group is killed on
 * timeout, when the shell exits (background children would otherwise hold its output open), and when this
 * process exits or is killed by SIGINT, SIGTERM, or SIGHUP. A descendant that calls setsid escapes this.
 */
export function runCommand(command: string, opts: RunOptions): Promise<CommandResult> {
  // The command is the person's own and runs with their PATH. The shell itself starts by full path: Node
  // starts a bare cmd.exe when %ComSpec% is unset, and Windows looks for that in the working folder first.
  const shell = process.platform === "win32" ? windowsShell() : "/bin/sh";
  return start({ file: command, args: [], shell, shown: command, env: { CI: process.env.CI ?? "1" } }, opts);
}

/**
 * Runs a program with arguments, no shell, the way runCommand runs a command: in its own process group,
 * stopped on timeout, on cancel, and when this process is killed. For git push and the like, which a
 * person must be able to cancel. The program starts by the full path {@link launch} finds outside the
 * repo `opts.cwd` is in, and gets a PATH without that repo's folders, as {@link execGit} does.
 */
export function runProgram(name: string, args: string[], opts: RunOptions): Promise<CommandResult> {
  const shown = [name, ...args].join(" ");
  const avoid = opts.avoid ?? [repoFolder(opts.cwd)];
  let l: Launch;
  try {
    l = launch(name, args, avoid);
  } catch (e) {
    const startedAt = new Date().toISOString();
    const result = { command: shown, cwd: opts.cwd, startedAt, durationMs: 0, exitCode: null, signal: null, timedOut: false, stdout: "", stderr: "" };
    return Promise.resolve({ ...result, spawnError: (e as Error).message, stdoutTruncated: false, stderrTruncated: false });
  }
  return start({ file: l.file, args: l.args, verbatim: l.windowsVerbatimArguments, shell: false, shown, env: {}, avoid }, opts);
}

/** The longest delay setTimeout holds, about 24.8 days. Past it, Node fires the timer after 1 ms. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * The timeout the timer gets. Every caller checks its own, but a longer one would kill the command at once
 * and report it timed out, so it is cut to the longest setTimeout holds.
 */
function timerMs(ms: number | undefined): number {
  return ms === undefined || Number.isNaN(ms) ? 10 * 60 * 1000 : Math.min(Math.max(ms, 1), MAX_TIMER_MS);
}

interface Start {
  file: string;
  args: string[];
  /** A shell to run `file` in, by full path, or false to start `file` itself. */
  shell: string | false;
  shown: string;
  env: NodeJS.ProcessEnv;
  verbatim?: boolean;
  /** When set, the program gets a PATH without these folders, node_modules folders, or relative entries. */
  avoid?: string[];
}

let cachedPidNs: string | null | undefined;
/**
 * The Linux PID namespace identifier (`pid:[...]`) of this process, or undefined on other platforms or
 * when `/proc` is unavailable. Lock files record it alongside `host` so processes in distinct PID
 * namespaces (such as parallel Codex sandboxes on the same host) never mistake each other's PIDs for
 * dead or local processes.
 */
export function currentPidNs(): string | undefined {
  if (cachedPidNs === undefined) {
    if (process.platform !== "linux") cachedPidNs = null;
    else {
      try {
        cachedPidNs = readlinkSync("/proc/self/ns/pid");
      } catch {
        cachedPidNs = null;
      }
    }
  }
  return cachedPidNs ?? undefined;
}

/**
 * Inside Linux sandboxes that disable networking via seccomp (such as Codex `workspace-write` with
 * network off, which sets `CODEX_SANDBOX_NETWORK_DISABLED=1`), libuv's `socketpair(AF_UNIX)` stdio pipes
 * silently drop stdout/stderr from child Node.js processes and hang `execFileSync` with `input`.
 * Capturing child stdout/stderr through private `0600` POSIX FIFOs (real kernel pipes, not AF_UNIX
 * socketpairs) keeps streaming `maxBuffer` caps, detached-helper truncation, and `/dev/stdout` reopen
 * support. The FIFO paths are unlinked immediately once all four descriptors are open so even SIGKILL
 * leaves no temp folder behind.
 */
function shouldUseSandboxPipeWorkaround(): boolean {
  return process.platform === "linux" && process.env.CODEX_SANDBOX_NETWORK_DISABLED === "1";
}

interface FifoStdio {
  outWriteFd: number;
  errWriteFd: number;
  outStream: Socket;
  errStream: Socket;
}

function createFifoStdio(cwd: string): FifoStdio {
  const dir = mkdtempSync(join(tmpdir(), "va-stdio-"));
  const outFifo = join(dir, "stdout");
  const errFifo = join(dir, "stderr");
  let rOut: number | undefined;
  let wOut: number | undefined;
  let rErr: number | undefined;
  let wErr: number | undefined;
  let outStream: Socket | undefined;
  let errStream: Socket | undefined;
  try {
    const mk = launch("mkfifo", ["-m", "0600", outFifo, errFifo], [repoFolder(cwd)]);
    execFileSync(mk.file, mk.args, { stdio: ["ignore", "pipe", "pipe"] });
    // Open reader non-blocking first so the matching O_WRONLY open returns immediately without blocking.
    rOut = openSync(outFifo, constants.O_RDONLY | constants.O_NONBLOCK);
    wOut = openSync(outFifo, constants.O_WRONLY);
    rErr = openSync(errFifo, constants.O_RDONLY | constants.O_NONBLOCK);
    wErr = openSync(errFifo, constants.O_WRONLY);
    outStream = new Socket({ fd: rOut, readable: true, writable: false });
    rOut = undefined; // Owned by outStream now.
    errStream = new Socket({ fd: rErr, readable: true, writable: false });
    rErr = undefined; // Owned by errStream now.
    outStream.on("error", () => {});
    errStream.on("error", () => {});
    return { outWriteFd: wOut, errWriteFd: wErr, outStream, errStream };
  } catch (err) {
    outStream?.destroy();
    errStream?.destroy();
    for (const fd of [rOut, wOut, rErr, wErr]) {
      if (fd !== undefined) try { closeSync(fd); } catch {}
    }
    throw err;
  } finally {
    // All four endpoints are open (or closed on error), so remove the FIFO paths immediately.
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

function start(what: Start, opts: RunOptions): Promise<CommandResult> {
  const maxBuffer = opts.maxBuffer ?? OUTPUT_LIMIT;
  const startedAt = new Date();
  const signal = opts.signal ?? cancelSignal.getStore();
  if (signal?.aborted) return Promise.reject(new CommandCancelled());
  const command = what.shown;
  return new Promise((resolve, reject) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let outTruncated = false;
    let errTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;

    const useFifoStdio = shouldUseSandboxPipeWorkaround();
    let fifo: FifoStdio | undefined;
    if (useFifoStdio) {
      try {
        fifo = createFifoStdio(opts.cwd);
      } catch (e) {
        reject(e);
        return;
      }
    }

    arm();
    const env = { ...process.env, ...what.env, ...opts.env };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(what.file, what.args, {
        cwd: opts.cwd,
        env: what.avoid ? trustedPathEnv(env, what.avoid) : env,
        shell: what.shell,
        windowsVerbatimArguments: what.verbatim,
        detached: process.platform !== "win32",
        stdio: fifo ? ["ignore", fifo.outWriteFd, fifo.errWriteFd] : ["ignore", "pipe", "pipe"],
      });
    } catch (spawnErr) {
      if (fifo) {
        try { closeSync(fifo.outWriteFd); } catch {}
        try { closeSync(fifo.errWriteFd); } catch {}
        fifo.outStream.destroy();
        fifo.errStream.destroy();
      }
      if (running.size === 0) disarm();
      reject(spawnErr);
      return;
    }
    if (fifo) {
      try { closeSync(fifo.outWriteFd); } catch {}
      try { closeSync(fifo.errWriteFd); } catch {}
    }

    const outStream = fifo ? fifo.outStream : child.stdout!;
    const errStream = fifo ? fifo.errStream : child.stderr!;

    const finish = (exitCode: number | null, exitSignal: string | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Not the grace poll: a process of the group that holds no output pipe can outlive the result, and still
      // gets SIGKILL when the grace ends.
      clearTimeout(drain);
      signal?.removeEventListener("abort", onAbort);
      if (fifo) {
        fifo.outStream.destroy();
        fifo.errStream.destroy();
      }
      // Rejected only once the process group is gone, so a caller that restores files does so after it.
      if (cancelled) {
        reject(new CommandCancelled());
        return;
      }
      resolve({
        command,
        cwd: opts.cwd,
        startedAt: startedAt.toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        exitCode,
        signal: exitSignal,
        timedOut,
        spawnError,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutTruncated: outTruncated,
        stderrTruncated: errTruncated,
      });
    };

    if (child.pid) running.set(child.pid, { cwd: opts.cwd, onStop: opts.onStop });
    let exited = false;
    let drain: NodeJS.Timeout | undefined;
    // After a timeout's SIGTERM: whether the group is still stopping, and what the "exit" handler left to run
    // once it is gone or has had SIGKILL.
    let stopping = false;
    let afterStop: (() => void) | undefined;
    const runOnStop = (): void => {
      try {
        opts.onStop?.();
      } catch {
        // Best-effort cleanup.
      }
    };
    const timer = setTimeout(() => {
      // The shell has exited, so the command did not time out: only a helper it started still holds the output.
      if (exited) return;
      timedOut = true;
      if (!child.pid) return;
      if (process.platform === "win32") {
        killTree(child.pid, opts.cwd);
        runOnStop();
        return;
      }
      // Ask first, as GNU timeout does, so the command's trap or SIGTERM handler can stop what it started.
      // The whole group gets the grace, not only the shell: `sh -c "node check.js"` dies on SIGTERM at once
      // while node is still in its handler. Whatever is left when the grace ends gets SIGKILL.
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {
        // The group may already be gone.
      }
      stopping = true;
      const pid = child.pid;
      const deadline = Date.now() + STOP_GRACE_MS;
      const poll = setInterval(() => {
        if (groupAlive(pid) && Date.now() < deadline) return;
        clearInterval(poll);
        if (groupAlive(pid)) killTree(pid, opts.cwd);
        runOnStop();
        stopping = false;
        afterStop?.();
      }, 50);
    }, timerMs(opts.timeoutMs));
    const onAbort = (): void => {
      cancelled = true;
      if (child.pid) killTree(child.pid, opts.cwd);
      runOnStop();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let outEnded = false;
    let errEnded = false;
    let exitResult: { code: number | null; signal: string | null } | undefined;
    const maybeFifoClose = (): void => {
      if (!fifo || !exitResult || stopping || !outEnded || !errEnded) return;
      release(child.pid);
      finish(exitResult.code, exitResult.signal);
    };
    outStream.on("end", () => {
      outEnded = true;
      maybeFifoClose();
    });
    errStream.on("end", () => {
      errEnded = true;
      maybeFifoClose();
    });
    outStream.on("data", (chunk: Buffer) => {
      if (outBytes + chunk.length > maxBuffer) {
        outTruncated = true;
        const room = maxBuffer - outBytes;
        if (room > 0) out.push(chunk.subarray(0, room));
        outBytes = maxBuffer;
        return;
      }
      out.push(chunk);
      outBytes += chunk.length;
    });
    errStream.on("data", (chunk: Buffer) => {
      if (errBytes + chunk.length > maxBuffer) {
        errTruncated = true;
        const room = maxBuffer - errBytes;
        if (room > 0) err.push(chunk.subarray(0, room));
        errBytes = maxBuffer;
        return;
      }
      err.push(chunk);
      errBytes += chunk.length;
    });
    child.on("error", (e) => {
      release(child.pid);
      finish(null, null, e.message);
    });
    // Background children that outlive the shell keep its pipes open, so "close" would wait for them.
    // Kill the group as soon as the shell exits; their output so far stays readable.
    child.on("exit", (code, exitSignal) => {
      exited = true;
      exitResult = { code, signal: exitSignal };
      // A helper started in its own session (detached: true, as test harnesses start servers) is out of
      // reach of the kill below and holds the output open for as long as it runs. Read what arrives for a
      // moment, then stop waiting for it.
      const drainThenFinish = (): void => {
        if (fifo && outEnded && errEnded) {
          release(child.pid);
          finish(code, exitSignal);
          return;
        }
        drain = setTimeout(() => {
          // Output still open now is cut off: say so, as when it passes maxBuffer.
          if (!outEnded) outTruncated = true;
          if (!errEnded) errTruncated = true;
          outStream.destroy();
          errStream.destroy();
          release(child.pid);
          finish(code, exitSignal);
        }, DRAIN_MS);
      };
      // A timed-out group still has its grace: the poll above kills what is left when it ends.
      if (stopping) {
        afterStop = drainThenFinish;
        return;
      }
      if (child.pid && process.platform !== "win32") killTree(child.pid, opts.cwd);
      drainThenFinish();
    });
    child.on("close", (code, signal) => {
      // With FIFO stdio, child.on("close") fires right after exit before the FIFO Socket streams drain.
      if (fifo) return;
      release(child.pid);
      finish(code, signal);
    });
  });
}

// Agents read tails in tool results, so a long line (a JSON reporter, a minified bundle, a snapshot)
// is cut, and the whole tail has a cap. The full output stays in the saved stdout and stderr files.
const TAIL_LINE_CHARS = 400;
const TAIL_LINE_KEEP = 300;
const TAIL_CHARS = 4000;

/** The last lines of a command's output, at most `maxChars` characters in all. */
export function tail(text: string, lines = 40, maxChars = TAIL_CHARS): string {
  // trimEnd, not /\s+$/: that regex takes quadratic time on a long run of spaces before the last word.
  const all = text
    .trimEnd()
    .split(/\r?\n/)
    // A progress bar redraws its line after \r; keep what the terminal showed last.
    .map((l) => l.slice(l.lastIndexOf("\r") + 1))
    .map((l) => (l.length > TAIL_LINE_CHARS ? `${l.slice(0, TAIL_LINE_KEEP)} ... (${l.length - TAIL_LINE_KEEP} more characters)` : l));
  let kept = all.slice(-lines);
  let size = kept.reduce((n, l) => n + l.length + 1, 0);
  while (kept.length > 1 && size > maxChars) {
    size -= kept[0]!.length + 1;
    kept = kept.slice(1);
  }
  const dropped = all.length - kept.length;
  return dropped ? [`... (${dropped} earlier lines)`, ...kept].join("\n") : kept.join("\n");
}

/** An environment variable by any case. Windows names PATH "Path", and a copy of process.env keeps that name. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (env[name] !== undefined) return env[name];
  const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase() && env[k] !== undefined);
  return key === undefined ? undefined : env[key];
}

/** A Windows path that names its drive or server, so it means the same file from any folder. */
export function fullWindowsPath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(path);
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * cmd.exe by its full path: %ComSpec%, or System32 in %SystemRoot%. Windows looks a bare `cmd` up in
 * the current folder first, so a repo could put its own cmd.exe there.
 */
export function windowsShell(env: NodeJS.ProcessEnv = process.env): string {
  const comspec = envValue(env, "ComSpec");
  if (comspec && fullWindowsPath(comspec)) return comspec;
  const root = envValue(env, "SystemRoot");
  return win32.join(root && fullWindowsPath(root) ? root : "C:\\Windows", "System32", "cmd.exe");
}

/** A node_modules folder on PATH. npx adds node_modules/.bin of the repo it runs in, and of each folder above it. */
const nodeModulesFolder = (dir: string): boolean => /(^|[\\/])node_modules([\\/]|$)/i.test(dir);

/** Canonicalizes `path` using OS native realpath (expanding Windows 8.3 short names), falling back to JS realpathSync if native fails (e.g. RAM disks). */
export function realpathNative(path: string): string {
  try {
    return realpathSync.native(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP" || code === "EACCES" || code === "EPERM") throw e;
    return realpathSync(path);
  }
}

/** A path with links resolved, or the path itself when it cannot be resolved. */
function real(path: string): string {
  try {
    return realpathNative(path);
  } catch {
    return path;
  }
}

/** Whether `path` is `folder` or inside it, as written or with links resolved. */
function inside(path: string, folder: string, windows = process.platform === "win32"): boolean {
  const p = windows ? win32 : posix;
  const within = (a: string, b: string): boolean => {
    const rel = p.relative(p.resolve(b), p.resolve(a));
    // Only a whole ".." segment leaves the folder; a folder named "..tools" is inside it.
    return rel === "" || (rel !== ".." && !rel.startsWith(`..${p.sep}`) && !p.isAbsolute(rel));
  };
  return within(path, folder) || within(real(path), real(folder));
}

/** The folders on PATH in `env`, in order. On Windows an entry may be quoted or padded with spaces. */
function pathFolders(env: NodeJS.ProcessEnv, windows: boolean): string[] {
  const value = envValue(env, "PATH") ?? "";
  return windows ? value.split(";").map((d) => d.trim().replace(/^"(.*)"$/, "$1")) : value.split(":");
}

/**
 * Whether va may start a program from the PATH folder `dir`. A repo can put a folder on PATH, or a
 * program in front of the real one, in four ways, and each is refused: an empty or relative entry, which
 * names the current folder or one below it; the current folder itself; a node_modules folder, which npx
 * puts there for the repo it runs in and each folder above it; and a folder inside `avoid`, the repo
 * being worked on.
 */
function trustedFolder(dir: string, cwd: string, avoid: readonly string[], windows: boolean): boolean {
  if (windows ? !fullWindowsPath(dir) : !posix.isAbsolute(dir)) return false;
  // The current folder by any name: as written, or through a link to it.
  const key = (p: string): string => (windows ? win32.normalize(p).replace(/[\\/]+$/, "").toLowerCase() : posix.resolve(p));
  const same = key(dir) === key(cwd) || key(real(dir)) === key(real(cwd));
  return !same && !nodeModulesFolder(dir) && !avoid.some((a) => inside(dir, a, windows));
}

/**
 * The file Windows starts for `name` from a folder on PATH: the first folder that has the name with a
 * PATHEXT extension, such as claude.cmd. cmd.exe and `where` look in the current folder first, so a
 * repo could put its own claude.cmd or npx.cmd in front. This never does: it skips the folders
 * {@link trustedFolder} refuses, and files Windows cannot start by name, such as the shell script npm
 * puts next to claude.cmd.
 */
export function findWindowsProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(), avoid: readonly string[] = []): string | undefined {
  const exts = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim()).filter(Boolean);
  const ext = win32.extname(name).toUpperCase();
  const names = exts.some((e) => e.toUpperCase() === ext) ? [name] : exts.map((e) => `${name}${e.toLowerCase()}`);
  for (const dir of pathFolders(env, true)) {
    if (!trustedFolder(dir, cwd, avoid, true)) continue;
    for (const n of names) {
      const file = win32.join(dir, n);
      if (isFile(file)) return file;
    }
  }
  return undefined;
}

/**
 * The program a shell would start for `name` on Linux or macOS: the first PATH folder that has it as an
 * executable file. Like {@link findWindowsProgram}, it skips the folders {@link trustedFolder} refuses.
 */
export function findPosixProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd(), avoid: readonly string[] = []): string | undefined {
  for (const dir of pathFolders(env, false)) {
    if (!trustedFolder(dir, cwd, avoid, false)) continue;
    const file = posix.join(dir, name);
    try {
      if (!statSync(file).isFile()) continue;
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // Not in this folder, or not executable.
    }
  }
  return undefined;
}

/** Programs found so far, by everything the lookup depends on. A program that was not found is looked up again next time. */
const found = new Map<string, string>();

/**
 * The full path of the program `name` from a folder on PATH, never from the current folder, a relative
 * PATH entry, a node_modules folder, or a folder inside one in `avoid`. Every program va starts is
 * found here and started by this path. A result is kept for the life of the process, while the file is
 * still there. A name that is not found is looked up again, so a tool installed while the MCP server
 * runs is found.
 */
export function programFile(name: string, avoid: readonly string[] = []): string | undefined {
  const windows = process.platform === "win32";
  const cwd = process.cwd();
  const key = JSON.stringify([windows, name, envValue(process.env, "PATH"), windows ? envValue(process.env, "PATHEXT") : "", cwd, avoid]);
  const known = found.get(key);
  if (known !== undefined && isFile(known)) return known;
  const file = windows ? findWindowsProgram(name, process.env, cwd, avoid) : findPosixProgram(name, process.env, cwd, avoid);
  if (file === undefined) found.delete(key);
  else found.set(key, file);
  return file;
}

/**
 * The file a shell would start for `bin`, from a folder on PATH, never from the current folder or a
 * node_modules folder. See {@link programFile}.
 */
export function which(bin: string): string | undefined {
  return programFile(bin);
}

/**
 * The repo `dir` belongs to: the nearest folder at or above it that holds .git, or `dir` itself when
 * none does. va starts no program from inside it.
 */
export function repoFolder(dir: string): string {
  const p = process.platform === "win32" ? win32 : posix;
  const from = p.resolve(dir);
  for (let d = from; ; d = p.dirname(d)) {
    if (existsSync(p.join(d, ".git"))) return d;
    if (p.dirname(d) === d) return from;
  }
}

/**
 * Whether the process runs. A zombie does not: it was killed or exited, and its parent has not reaped it, as
 * under a container's pid 1 that is not an init, or a shell that exec'd another program. It still answers
 * kill(pid, 0) and keeps its start time, and kill -9 cannot remove it, so counting it as running would hold
 * a lock until its parent exits. Off Linux va asks ps, never one from inside the repo `dir` belongs to.
 */
export function pidAlive(dir: string, pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (e) {
    // EPERM: the process exists but belongs to another user.
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  return !isZombie(dir, pid);
}

/** Whether the process is a zombie (state Z) or dead (X). False when va cannot tell. */
function isZombie(dir: string, pid: number): boolean {
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      // The state is field 3, right after the name in parentheses, which can hold spaces.
      return /^[ZX]/.test(stat.slice(stat.lastIndexOf(")") + 2));
    } catch {
      return false;
    }
  }
  if (process.platform === "win32") return false;
  const ps = programFile("ps", [repoFolder(dir)]);
  if (!ps) return false;
  try {
    return /^[ZX]/.test(execFileSync(ps, ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } }).trim());
  } catch {
    return false;
  }
}

/**
 * `env` with a PATH of only the folders {@link trustedFolder} accepts. git gets it, so the programs it
 * starts by name, such as the ssh of a push, a git-lfs filter, or gpg, do not come from the repo either.
 */
export function trustedPathEnv(env: NodeJS.ProcessEnv, avoid: readonly string[]): NodeJS.ProcessEnv {
  const windows = process.platform === "win32";
  const cwd = process.cwd();
  const path = pathFolders(env, windows)
    .filter((d) => trustedFolder(d, cwd, avoid, windows))
    .join(windows ? ";" : ":");
  const out: NodeJS.ProcessEnv = {};
  // Windows names it Path, and a copy of process.env keeps that name; one PATH under any case is kept.
  const key = Object.keys(env).find((k) => (windows ? k.toUpperCase() === "PATH" : k === "PATH")) ?? "PATH";
  for (const [k, v] of Object.entries(env)) if (windows ? k.toUpperCase() !== "PATH" : k !== "PATH") out[k] = v;
  out[key] = path;
  return out;
}

/** A program to start, as execFileSync and spawn take it. */
export interface Launch {
  file: string;
  args: string[];
  /** Set when `args` is one cmd.exe command line that must reach cmd.exe as it is. */
  windowsVerbatimArguments?: boolean;
}

// cmd.exe reads %NAME% as a variable even inside double quotes or after ^. %cd:~,% is an empty slice of
// the %cd% variable, so writing each % as %%cd:~,% leaves a lone % that cannot start a name.
const keepPercent = (s: string): string => s.replace(/%/g, "%%cd:~,%");

/**
 * One argument for a .cmd or .bat script started through cmd.exe. cmd.exe reads that line twice: once
 * to start the script, and again when the script's own line passes %* on, as npm's .cmd shims do. ^
 * escapes are used up by the first read, but text inside double quotes stays literal in both, so the
 * whole argument goes in quotes, and a quote inside becomes "" to keep cmd.exe's quote count even.
 * Backslashes before a quote and at the end double, so the program's C runtime parser reads the
 * argument back unchanged; programs built with it since 2008, Node among them, read "" inside quotes as
 * one quote. This is cross-spawn's approach, and Rust's after BatBadBut (CVE-2024-24576).
 */
function cmdArgument(arg: string): string {
  let out = '"';
  let backslashes = 0;
  for (const c of arg) {
    if (c === "\\") {
      backslashes += 1;
      continue;
    }
    out += c === '"' ? `${"\\".repeat(2 * backslashes)}""` : `${"\\".repeat(backslashes)}${c}`;
    backslashes = 0;
  }
  return keepPercent(`${out}${"\\".repeat(2 * backslashes)}"`);
}

/**
 * How to start a program found on PATH, such as claude, codex, or npm: by the full path
 * {@link programFile} finds outside `avoid`, so a repo's node_modules/.bin, or on Windows its current
 * folder, never supplies it. Windows starts only .exe and .com files by name, and npm installs CLIs as
 * .cmd scripts, so there an .exe or .com starts directly, and anything else runs through cmd.exe with
 * the path and every argument quoted to arrive unchanged. It throws for a name it cannot find. It looks the name up on this process's PATH,
 * not on a PATH passed to spawn. A line break in an argument throws on Windows: cmd.exe ends the command
 * there, and nothing escapes it.
 */
export function launch(name: string, args: string[], avoid: readonly string[] = []): Launch {
  const windows = process.platform === "win32";
  const file = (windows ? /[\\/]/ : /\//).test(name) ? name : programFile(name, avoid);
  // Started by name, the program would come from PATH as it is, node_modules folders included, and on
  // Windows from the current folder first.
  if (!file) throw Object.assign(new Error(`${name} is not in any folder on PATH, so it cannot start.`), { code: "ENOENT" });
  if (!windows || /\.(exe|com)$/i.test(file)) return { file, args };
  const broken = [file, ...args].find((a) => /[\r\n]/.test(a));
  if (broken !== undefined) throw new Error(`cmd.exe cannot pass on a line break, so ${name} cannot get this argument on Windows: ${JSON.stringify(broken)}`);
  // cmd.exe ends an unquoted command name at a space even after ^, so the path is quoted too. A path cannot contain ".
  const line = [`"${keepPercent(file)}"`, ...args.map(cmdArgument)].join(" ");
  // /d skips AutoRun commands, and /v:off keeps !NAME! literal where the registry turns delayed expansion on.
  return { file: windowsShell(), args: ["/d", "/v:off", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true };
}

/** Runs a program found on PATH, the way {@link launch} starts it, and returns what execFileSync returns. */
export function execProgram(name: string, args: string[], opts: ExecFileSyncOptions = {}): string | Buffer {
  const l = launch(name, args);
  // execFileSync hands its options to spawnSync, which reads windowsVerbatimArguments; @types/node leaves it out.
  const options: ExecFileSyncOptions & { windowsVerbatimArguments?: boolean } = { ...opts, windowsVerbatimArguments: l.windowsVerbatimArguments };
  return execFileSync(l.file, l.args, options);
}

/**
 * Options that keep git from running hooks. A repo can point core.hooksPath at hooks it commits (husky
 * does on npm install), and a hook is the repo's code. va's own git calls need no hook, so none runs.
 * core.fsmonitor names a hook too, which status, diff, and ls-files start; an empty value turns it off in
 * every git version. It only makes git faster, so turning it off changes no answer.
 */
export const GIT_NO_HOOKS = ["-c", `core.hooksPath=${devNull}`, "-c", "core.fsmonitor="];

type GitOptions = {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** The repo the call works for, when `cwd` is a scratch folder outside it. */
  repo?: string;
};

/**
 * Runs git in `opts.cwd` and returns what execFileSync returns. git starts by the full path
 * {@link programFile} finds outside the repo that folder is in, and outside `opts.repo`. It gets a PATH
 * without those folders, node_modules folders, or relative entries, so a program git starts by name,
 * such as ssh, a git-lfs filter, or gpg, does not come from the repo either. It throws as execFileSync
 * does, with code ENOENT when no git is found.
 */
export function execGit(args: string[], opts: GitOptions & Omit<ExecFileSyncOptionsWithStringEncoding, "cwd" | "env">): string;
export function execGit(args: string[], opts: GitOptions & Omit<ExecFileSyncOptionsWithBufferEncoding, "cwd" | "env">): Buffer;
export function execGit(args: string[], opts: GitOptions & Omit<ExecFileSyncOptions, "cwd" | "env">): string | Buffer {
  const { repo, ...rest } = opts;
  const avoid = [repoFolder(opts.cwd), ...(repo === undefined ? [] : [repo])];
  const l = launch("git", [...GIT_NO_HOOKS, ...args], avoid);
  const options: ExecFileSyncOptions & { windowsVerbatimArguments?: boolean } = {
    ...rest,
    env: trustedPathEnv(opts.env ?? process.env, avoid),
    windowsVerbatimArguments: l.windowsVerbatimArguments,
  };
  // Default stdin to "ignore" when no input or stdio was given: Node's default "pipe" opens an AF_UNIX
  // stdin pipe that network-disabled Linux sandboxes (such as Codex workspace-write) reject with EPERM.
  if (options.input === undefined && options.stdio === undefined) {
    options.stdio = ["ignore", "pipe", "pipe"];
  }
  // Inside network-disabled Linux sandboxes (e.g. Codex workspace-write), Node's synchronous stdin pipe
  // hangs when `input` is passed to execFileSync. Feed `input` via a private file descriptor instead.
  if (options.input !== undefined && shouldUseSandboxPipeWorkaround()) {
    const dir = mkdtempSync(join(tmpdir(), "va-stdin-"));
    const inPath = join(dir, "stdin");
    let inFd: number | undefined;
    try {
      const data = typeof options.input === "string"
        ? options.input
        : ArrayBuffer.isView(options.input)
          ? Buffer.from(options.input.buffer, options.input.byteOffset, options.input.byteLength)
          : Buffer.from(String(options.input));
      writeFileSync(inPath, data, { mode: 0o600 });
      inFd = openSync(inPath, "r");
      // Unlink immediately once open so even SIGKILL during execFileSync leaves no temp folder behind.
      rmSync(dir, { recursive: true, force: true });
      const prevStdio = options.stdio;
      const outStdio = Array.isArray(prevStdio) ? prevStdio[1] : prevStdio ?? "pipe";
      const errStdio = Array.isArray(prevStdio) ? prevStdio[2] : prevStdio ?? "pipe";
      const fileOpts: ExecFileSyncOptions & { windowsVerbatimArguments?: boolean } = {
        ...options,
        input: undefined,
        stdio: [inFd, outStdio ?? "pipe", errStdio ?? "pipe"],
      };
      delete fileOpts.input;
      return execFileSync(l.file, l.args, fileOpts);
    } finally {
      if (inFd !== undefined) {
        try { closeSync(inFd); } catch {}
      }
      rmSync(dir, { recursive: true, force: true });
    }
  }
  return execFileSync(l.file, l.args, options);
}

// Probes ask whether a tool is installed. They must run nothing from the repo a person is looking at:
// Python puts its working folder first on sys.path, cargo reads aliases from .cargo/config.toml in its
// working folder and the ones above it, and a repo can hold programs in node_modules/.bin that npx puts
// on PATH. So a probe runs in an empty folder of its own, finds the program on PATH by full path while
// skipping relative entries, node_modules, and the folders to avoid, and drops variables that make a
// program load code, such as PYTHONPATH or JAVA_TOOL_OPTIONS.

/**
 * Runs fn in an empty folder made for it and removed as soon as fn returns, so no folder is left behind
 * even when this process is killed later.
 */
export function inProbeFolder<T>(fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "va-probe-"));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const CODE_LOADING_VARS = /^(?:PYTHON\w*|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_\w+|GIT_\w+|BASH_ENV|ENV|NODE_OPTIONS|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|CARGO_\w+|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTFLAGS|PSModulePath)$/i;

/**
 * The git repo the current folder is in, or none. A probe skips its folders as it skips those of the
 * repo it checks. The current folder itself is skipped anyway; the folders under it only when they are
 * a repo's. Run from / or the home folder, everything is under the current folder, the person's own
 * tool folders such as /usr/bin or ~/.local/bin included. A home folder that is a git repo, for
 * dotfiles, is still the person's, as setup and doctor's own repo check treat it.
 */
function cwdRepo(): string[] {
  const cwd = process.cwd();
  const top = repoFolder(cwd);
  const path = process.platform === "win32" ? win32 : posix;
  const home = path.resolve(homedir());
  if (home === top || home.startsWith(top + path.sep)) return [];
  return top !== path.resolve(cwd) || existsSync(join(cwd, ".git")) ? [top] : [];
}

/** The environment a probe runs with: no variables that load code, and only the PATH entries a probe may use. */
export function probeEnv(avoid: string[] = []): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!CODE_LOADING_VARS.test(k)) env[k] = v;
  return trustedPathEnv(env, [...cwdRepo(), ...avoid]);
}

/**
 * The full path of a program a probe may run, from a PATH folder outside the current folder's repo and
 * `avoid`, or undefined. A full path, such as one a repo's config names, must lie outside them too.
 */
export function probeProgram(name: string, avoid: string[] = []): string | undefined {
  const refused = [...cwdRepo(), ...avoid];
  const windows = process.platform === "win32";
  if (isAbsolute(name) || (windows && fullWindowsPath(name))) {
    const dir = (windows ? win32 : posix).dirname(name);
    return nodeModulesFolder(dir) || refused.some((a) => inside(name, a, windows)) ? undefined : name;
  }
  return programFile(name, refused);
}

/**
 * Runs a program to see whether it is installed, from the probe folder with the probe environment, so
 * nothing in the current folder or in `avoid` (the repo) runs. Output is stdout, or stderr if stdout is empty.
 */
export function probe(name: string, args: string[], opts: { timeoutMs?: number; avoid?: string[] } = {}): { ok: boolean; output: string } {
  const file = probeProgram(name, opts.avoid);
  if (!file) return { ok: false, output: `${name} not found` };
  try {
    const out = inProbeFolder((cwd) =>
      execFileSync(file, args, {
        cwd,
        env: probeEnv(opts.avoid),
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: opts.timeoutMs ?? 8000,
      }),
    );
    return { ok: true, output: out.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: (err.stderr || err.stdout || err.message || "").toString().trim() };
  }
}

/**
 * Joins an argv list passed after `--` into one shell command string suitable for `runCommand`.
 * A single argument is returned as-is (the caller already passed a full shell command string);
 * multiple arguments are quoted for `/bin/sh` on POSIX or `cmd.exe` on Windows.
 */
export function shellJoin(args: string[], platform: NodeJS.Platform = process.platform): string {
  if (args.length === 1) return args[0]!;
  if (platform === "win32") {
    const broken = args.find((a) => /[\r\n]/.test(a));
    if (broken !== undefined) throw new Error(`cmd.exe cannot pass on a line break in a command argument on Windows: ${JSON.stringify(broken)}`);
    return args
      .map((a, i) => {
        // On cmd.exe, a leading token with `/` (e.g. `./run.sh`) is parsed as command `.` with switch `/run.sh` unless quoted.
        const safe = i === 0 ? /^[A-Za-z0-9_.:=@+,-]+$/ : /^[A-Za-z0-9_./:=@+,-]+$/;
        if (a !== "" && safe.test(a)) return a;
        return cmdArgument(a);
      })
      .join(" ");
  }
  return args.map((a) => (/^[A-Za-z0-9_./:=@%+,-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(" ");
}

/** Whether `shellJoin(args, "win32")` produced quoting that behaves differently under POSIX `sh` (embedded quotes, `%`, `$`, or backticks). */
export function hasWindowsOnlyQuoting(args: string[], joined: string): boolean {
  return args.length > 1 && (joined.includes("%%cd:~,%") || args.some((a) => /["%$`]/.test(a)));
}
