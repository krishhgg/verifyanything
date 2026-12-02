// Helpers for the held-out oracle suites. The harness copies this file into each fixture's .oracle/ folder and
// runs the suite from the fixture's root, so paths here are relative to the repo under test.
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const ROOT = process.cwd();

export function tempDir(prefix = "oracle-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function removeDir(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** A port nothing listens on right now. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Starts a server process and waits until `ready` (a path) answers over HTTP. The process gets its own process
 * group, so stop() also ends anything it started.
 */
export async function startServer(cmd, args, { env = {}, port, ready = "/", cwd = ROOT, timeoutMs = 15_000 } = {}) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env, PORT: String(port) }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  let exited = null;
  const exitedP = new Promise((r) => child.on("exit", (code, signal) => r((exited = { code, signal }))));
  const t0 = Date.now();
  for (;;) {
    if (exited) throw new Error(`server exited before it was ready (${JSON.stringify(exited)}):\n${output}`);
    try {
      await request(port, "GET", ready, undefined, { timeoutMs: 1000 });
      break;
    } catch {}
    if (Date.now() - t0 > timeoutMs) {
      stopGroup(child.pid, "SIGKILL");
      throw new Error(`server not ready after ${timeoutMs} ms:\n${output}`);
    }
    await sleep(100);
  }
  return {
    port,
    child,
    get output() {
      return output;
    },
    get exited() {
      return exited;
    },
    /** Sends `signal` and waits for the process to exit, killing it after 5 s. */
    async stop(signal = "SIGTERM") {
      if (exited) return exited;
      stopGroup(child.pid, signal);
      const timer = setTimeout(() => stopGroup(child.pid, "SIGKILL"), 5000);
      const r = await exitedP;
      clearTimeout(timer);
      return r;
    },
  };
}

function stopGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {}
}

/** One HTTP request. Returns status, headers, raw text, and parsed JSON when the body is JSON. */
export async function request(port, method, path, body, { headers = {}, timeoutMs = 10_000, raw = false } = {}) {
  const init = { method, headers: { ...headers }, signal: AbortSignal.timeout(timeoutMs) };
  if (body !== undefined) {
    init.body = raw ? body : JSON.stringify(body);
    if (!raw) init.headers["content-type"] = "application/json";
  }
  const res = await fetch(`http://127.0.0.1:${port}${path}`, init);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, headers: res.headers, text, json };
}

/** Runs a command to completion. */
export function run(cmd, args, { cwd = ROOT, env = {}, input, timeoutMs = 60_000, shell = false } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, input, shell, encoding: "utf8", timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024 });
  return { code: r.status, signal: r.signal, stdout: r.stdout ?? "", stderr: r.stderr ?? "", error: r.error };
}

/** Runs npm. On Windows npm is a .cmd script, which Node starts only through a shell. */
export function npm(args, opts = {}) {
  const windows = process.platform === "win32";
  return run(windows ? "npm.cmd" : "npm", args, { ...opts, shell: windows });
}

/** Starts Chromium through the playwright-core install the harness points at. */
export async function launchBrowser() {
  const path = process.env.ORACLE_PLAYWRIGHT;
  if (!path) throw new Error("ORACLE_PLAYWRIGHT is not set: run the oracle through harness.mjs check");
  const mod = await import(new URL(`file://${path}`).href);
  return (mod.chromium ?? mod.default.chromium).launch();
}
