import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DRIVER = fileURLToPath(new URL("./pty-driver.py", import.meta.url));

export const KEY = { enter: "\r", space: " ", down: "\x1b[B", up: "\x1b[A", right: "\x1b[C", left: "\x1b[D", ctrlC: "\x03" } as const;

export type PtyStep = { expect: string; timeout?: number } | { send: string; pause?: number } | { sleep: number };

export interface PtyResult {
  exitCode: number | null;
  signal: number | null;
  /** Set when an expected text never showed up or the program did not exit. */
  error: string | null;
  /** Everything the program printed, with escape codes removed. */
  screen: string;
}

/** Runs argv in a real pseudo-terminal through pty-driver.py, typing and waiting as the steps say. */
export function runInPty(opts: {
  argv: string[];
  env: NodeJS.ProcessEnv;
  cwd?: string;
  cols?: number;
  rows?: number;
  steps: PtyStep[];
  cast?: string;
}): PtyResult {
  const env = Object.fromEntries(Object.entries(opts.env).filter((e): e is [string, string] => e[1] !== undefined));
  const plan = { argv: opts.argv, env, cwd: opts.cwd, cols: opts.cols ?? 120, rows: opts.rows ?? 40, steps: opts.steps, cast: opts.cast, exitTimeout: 30 };
  const r = spawnSync("python3", [DRIVER], { input: JSON.stringify(plan), encoding: "utf8", timeout: 170_000 });
  if (r.status !== 0 || !r.stdout) throw new Error(`pty driver failed (exit ${r.status}): ${r.stderr || r.error?.message}`);
  return JSON.parse(r.stdout) as PtyResult;
}
