import { spawn, execFileSync } from "node:child_process";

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
}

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

/** Runs a shell command in its own process group and kills the whole group on timeout. */
export function runCommand(command: string, opts: RunOptions): Promise<CommandResult> {
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  const startedAt = new Date();
  return new Promise((resolve) => {
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let outTruncated = false;
    let errTruncated = false;
    let timedOut = false;
    let settled = false;

    const child = spawn(command, {
      cwd: opts.cwd,
      env: { ...process.env, CI: process.env.CI ?? "1", ...opts.env },
      shell: true,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    const finish = (exitCode: number | null, signal: string | null, spawnError?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        command,
        cwd: opts.cwd,
        startedAt: startedAt.toISOString(),
        durationMs: Date.now() - startedAt.getTime(),
        exitCode,
        signal,
        timedOut,
        spawnError,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
        stdoutTruncated: outTruncated,
        stderrTruncated: errTruncated,
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) killTree(child.pid);
    }, opts.timeoutMs ?? 10 * 60 * 1000);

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
    child.on("error", (e) => finish(null, null, e.message));
    child.on("close", (code, signal) => {
      // Children that outlive the shell would keep pipes open; clean up the group.
      if (child.pid && process.platform !== "win32") {
        try {
          process.kill(-child.pid, 0);
          killTree(child.pid);
        } catch {
          // Group already exited.
        }
      }
      finish(code, signal);
    });
  });
}

export function tail(text: string, lines = 40): string {
  const all = text.replace(/\s+$/, "").split("\n");
  if (all.length <= lines) return all.join("\n");
  return [`... (${all.length - lines} earlier lines)`, ...all.slice(-lines)].join("\n");
}

export function which(bin: string): string | undefined {
  try {
    const cmd = process.platform === "win32" ? "where" : "which";
    const out = execFileSync(cmd, [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n")[0]?.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function probe(file: string, args: string[], timeoutMs = 8000): { ok: boolean; output: string } {
  try {
    const out = execFileSync(file, args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
    });
    return { ok: true, output: out.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, output: (err.stderr || err.stdout || err.message || "").toString().trim() };
  }
}
