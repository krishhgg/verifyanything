import { AsyncLocalStorage } from "node:async_hooks";
import { spawn, execFileSync, type ExecFileSyncOptions } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join, posix, relative, resolve as resolvePath, sep, win32 } from "node:path";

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

/** Bytes runCommand keeps per stream unless told otherwise. */
export const OUTPUT_LIMIT = 16 * 1024 * 1024;

export function passed(result: CommandResult): boolean {
  return result.exitCode === 0 && !result.timedOut && !result.spawnError;
}

function killTree(pid: number): void {
  try {
    if (process.platform === "win32") {
      execFileSync("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    // The group may already be gone.
  }
}

// Process groups of commands still running. Each is detached from our own group, so a signal that kills
// this process does not reach them; we kill them ourselves on the way out.
const running = new Set<number>();
const signals = (): NodeJS.Signals[] => (process.platform === "win32" ? [] : ["SIGINT", "SIGTERM", "SIGHUP"]);

function killRunning(): void {
  for (const pid of running) killTree(pid);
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
  return start({ file: command, args: [], shell: true, shown: command, env: { CI: process.env.CI ?? "1" } }, opts);
}

/**
 * Runs a program with arguments, no shell, the way runCommand runs a command: in its own process group,
 * stopped on timeout, on cancel, and when this process is killed. For git push and the like, which a
 * person must be able to cancel.
 */
export function runProgram(file: string, args: string[], opts: RunOptions): Promise<CommandResult> {
  return start({ file, args, shell: false, shown: [file, ...args].join(" "), env: {} }, opts);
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

function start(what: { file: string; args: string[]; shell: boolean; shown: string; env: NodeJS.ProcessEnv }, opts: RunOptions): Promise<CommandResult> {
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

    arm();
    const child = spawn(what.file, what.args, {
      cwd: opts.cwd,
      env: { ...process.env, ...what.env, ...opts.env },
      shell: what.shell,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (exitCode: number | null, exitSignal: string | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener("abort", onAbort);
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

    if (child.pid) running.add(child.pid);
    let exited = false;
    let drain: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      // The shell has exited, so the command did not time out: only a helper it started still holds the output.
      if (exited) return;
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, timerMs(opts.timeoutMs));
    const onAbort = (): void => {
      cancelled = true;
      if (child.pid) killTree(child.pid);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    let outEnded = false;
    let errEnded = false;
    child.stdout.on("end", () => (outEnded = true));
    child.stderr.on("end", () => (errEnded = true));
    child.stdout.on("data", (chunk: Buffer) => {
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
    child.stderr.on("data", (chunk: Buffer) => {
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
      if (child.pid && process.platform !== "win32") killTree(child.pid);
      // A helper started in its own session (detached: true, as test harnesses start servers) is out of
      // reach of that kill and holds the output open for as long as it runs. Read what arrives for a
      // moment, then stop waiting for it.
      drain = setTimeout(() => {
        // Output still open now is cut off: say so, as when it passes maxBuffer.
        if (!outEnded) outTruncated = true;
        if (!errEnded) errTruncated = true;
        child.stdout.destroy();
        child.stderr.destroy();
        release(child.pid);
        finish(code, exitSignal);
      }, DRAIN_MS);
    });
    child.on("close", (code, signal) => {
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
  const all = text
    .replace(/\s+$/, "")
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

/**
 * The file Windows starts for `name` from a folder on PATH: the first folder that has the name with a
 * PATHEXT extension, such as claude.cmd. cmd.exe and `where` look in the current folder first, so a
 * repo could put its own claude.cmd or npx.cmd in front. This never does: it skips the current folder,
 * PATH entries that are relative or name the current folder, and files Windows cannot start by name,
 * such as the shell script npm puts next to claude.cmd. It also skips node_modules folders: npx puts the
 * node_modules\.bin of the repo it runs in, and of each folder above it, on PATH by full path.
 */
export function findWindowsProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | undefined {
  const exts = (envValue(env, "PATHEXT") || ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.trim()).filter(Boolean);
  const ext = win32.extname(name).toUpperCase();
  const names = exts.some((e) => e.toUpperCase() === ext) ? [name] : exts.map((e) => `${name}${e.toLowerCase()}`);
  const folder = (dir: string): string => win32.normalize(dir).replace(/[\\/]+$/, "").toLowerCase();
  const here = folder(cwd);
  for (const entry of (envValue(env, "PATH") ?? "").split(";")) {
    const dir = entry.trim().replace(/^"(.*)"$/, "$1");
    if (!fullWindowsPath(dir) || folder(dir) === here || nodeModulesFolder(dir)) continue;
    for (const n of names) {
      const file = win32.join(dir, n);
      if (isFile(file)) return file;
    }
  }
  return undefined;
}

/**
 * The program a shell would start for `name` on Linux or macOS: the first PATH folder that has it as an
 * executable file. Like {@link findWindowsProgram}, it skips the folders a repo can put there: an empty
 * or relative entry, which means the current folder, the current folder itself, and node_modules folders.
 */
export function findPosixProgram(name: string, env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): string | undefined {
  for (const dir of (env.PATH ?? "").split(":")) {
    if (!posix.isAbsolute(dir) || posix.resolve(dir) === posix.resolve(cwd) || nodeModulesFolder(dir)) continue;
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

/**
 * The file a shell would start for `bin`, from a folder on PATH, never from the current folder or a
 * node_modules folder. See {@link findWindowsProgram} and {@link findPosixProgram}.
 */
export function which(bin: string): string | undefined {
  return process.platform === "win32" ? findWindowsProgram(bin) : findPosixProgram(bin);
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
 * How to start a program found on PATH, such as claude, codex, or npm: by the full path {@link which}
 * finds, so a repo's node_modules/.bin, or on Windows its current folder, never supplies it. Windows
 * starts only .exe and .com files by name, and npm installs CLIs as .cmd scripts, so there an .exe or
 * .com starts directly, and anything else runs through cmd.exe with the path and every argument quoted
 * to arrive unchanged. It throws for a name it cannot find. It looks the name up on this process's PATH,
 * not on a PATH passed to spawn. A line break in an argument throws on Windows: cmd.exe ends the command
 * there, and nothing escapes it.
 */
export function launch(name: string, args: string[]): Launch {
  const windows = process.platform === "win32";
  const file = (windows ? /[\\/]/ : /\//).test(name) ? name : which(name);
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

const CODE_LOADING_VARS = /^(?:PYTHON\w*|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CLASSPATH|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|DYLD_\w+|GIT_\w+|BASH_ENV|ENV|NODE_OPTIONS|RUBYOPT|RUBYLIB|PERL5OPT|PERL5LIB|CARGO_\w+|RUSTC_WRAPPER|RUSTC_WORKSPACE_WRAPPER|RUSTFLAGS)$/i;

/** Whether `path` is `folder` or inside it. */
function inside(path: string, folder: string): boolean {
  const rel = relative(resolvePath(folder), resolvePath(path));
  // Only a whole ".." segment leaves the folder; a folder named "..tools" is inside it.
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** The PATH entries a probe may use: full paths, outside node_modules and the folders to avoid. */
function probePath(env: NodeJS.ProcessEnv, avoid: string[]): string[] {
  const windows = process.platform === "win32";
  const full = (dir: string): boolean => (windows ? fullWindowsPath(dir) : isAbsolute(dir));
  return (envValue(env, "PATH") ?? "")
    .split(windows ? ";" : delimiter)
    .map((d) => d.trim().replace(/^"(.*)"$/, "$1"))
    .filter((d) => d && full(d) && !/(^|[\\/])node_modules([\\/]|$)/i.test(d) && !avoid.some((a) => inside(d, a)));
}

/** The environment a probe runs with: no variables that load code, and only the PATH entries a probe may use. */
export function probeEnv(avoid: string[] = []): NodeJS.ProcessEnv {
  const all = [process.cwd(), ...avoid];
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!CODE_LOADING_VARS.test(k) && k.toUpperCase() !== "PATH") env[k] = v;
  env.PATH = probePath(process.env, all).join(process.platform === "win32" ? ";" : delimiter);
  return env;
}

/** The full path of a program a probe may run, found on the probe's PATH, or undefined. */
export function probeProgram(name: string, avoid: string[] = []): string | undefined {
  // A full path is the caller's own choice, not a lookup.
  if (isAbsolute(name) || (process.platform === "win32" && fullWindowsPath(name))) return name;
  const env = probeEnv(avoid);
  return process.platform === "win32" ? findWindowsProgram(name, env, process.cwd()) : findPosixProgram(name, env, process.cwd());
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
