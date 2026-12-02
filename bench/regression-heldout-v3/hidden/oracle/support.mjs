// Helpers for the v3 oracle checks. Each app's check.mjs registers checks with check() and calls run().
// The harness copies this file next to the app's oracle as .oracle/support.mjs.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

export { assert };
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const repo = process.cwd();

const temps = [];
const servers = new Set();
const browsers = new Set();

/** A new empty folder under the system temp dir, removed when the oracle ends. */
export function tmp(prefix = "oracle-") {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Runs a command to completion. Returns { code, stdout, stderr, signal, timedOut }. */
export function sh(cmd, args = [], { cwd = repo, env = {}, input, timeoutMs = 60_000, encoding = "utf8" } = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...process.env, ...env }, input, timeout: timeoutMs, encoding, maxBuffer: 1 << 30 });
  if (r.error && r.error.code !== "ETIMEDOUT") throw r.error;
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal, timedOut: r.error?.code === "ETIMEDOUT" };
}

/** Starts a long-running process in its own group. Returns { proc, output(), exited, stop() }. */
export function spawnProc(cmd, args = [], { cwd = repo, env = {} } = {}) {
  const proc = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  proc.stdout.on("data", (d) => (out += d));
  proc.stderr.on("data", (d) => (out += d));
  const exited = new Promise((r) => proc.on("exit", (code, signal) => r({ code, signal })));
  const handle = {
    proc,
    pid: proc.pid,
    output: () => out,
    exited,
    async stop(signal = "SIGTERM") {
      if (proc.exitCode !== null || proc.signalCode !== null) return exited;
      try {
        process.kill(-proc.pid, signal);
      } catch {}
      const t = setTimeout(() => {
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {}
      }, 5000);
      const r = await exited;
      clearTimeout(t);
      servers.delete(handle);
      return r;
    },
  };
  servers.add(handle);
  return handle;
}

export function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

/** Polls fn until it returns a truthy value or the time runs out. */
export async function waitFor(fn, { timeoutMs = 15_000, intervalMs = 100, what = "condition" } = {}) {
  const t0 = Date.now();
  let last;
  for (;;) {
    try {
      const v = await fn();
      if (v) return v;
    } catch (err) {
      last = err;
    }
    if (Date.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}${last ? `: ${last.message}` : ""}`);
    await sleep(intervalMs);
  }
}

/** A raw HTTP request: no automatic decompression or redirects. Body comes back as a Buffer. */
export function request(url, { method = "GET", headers = {}, body, timeoutMs = 30_000 } = {}) {
  if (body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === "content-length")) {
    headers = { ...headers, "Content-Length": Buffer.byteLength(body) };
  }
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks), text: () => Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`${method} ${url} timed out`)));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

/** Starts a server and waits until `readyPath` answers over HTTP. */
export async function startServer(cmd, args, { cwd = repo, env = {}, port, readyPath = "/", timeoutMs = 30_000 } = {}) {
  const p = spawnProc(cmd, args, { cwd, env });
  const url = `http://127.0.0.1:${port}`;
  try {
    const state = await waitFor(
      async () => {
        if (p.proc.exitCode !== null || p.proc.signalCode !== null) return "exited";
        await request(url + readyPath, { timeoutMs: 2000 });
        return "up";
      },
      { timeoutMs, what: `${cmd} ${args.join(" ")} on port ${port}` },
    );
    if (state === "exited") throw new Error(`server exited on start with code ${p.proc.exitCode}: ${p.output().slice(-800)}`);
  } catch (err) {
    await p.stop();
    throw err;
  }
  return { ...p, url, port };
}

/** A Chromium browser through the harness's playwright-core (ORACLE_PLAYWRIGHT). */
export async function browser() {
  const mod = await import(process.env.ORACLE_PLAYWRIGHT);
  const chromium = mod.chromium ?? mod.default.chromium;
  const b = await chromium.launch();
  browsers.add(b);
  return b;
}

const checks = [];
/** Registers a named check. A check fails by throwing. */
export function check(name, fn, { timeoutMs = 120_000 } = {}) {
  checks.push({ name, fn, timeoutMs });
}

async function cleanup() {
  for (const b of browsers) await b.close().catch(() => {});
  browsers.clear();
  for (const s of [...servers]) await s.stop().catch(() => {});
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

/** Runs every registered check in order and exits 1 if any failed. ONLY=<substring> runs a subset. */
export async function run() {
  const only = process.env.ONLY;
  let failed = 0;
  for (const c of checks) {
    if (only && !c.name.includes(only)) continue;
    const t0 = Date.now();
    try {
      let timer;
      await Promise.race([c.fn(), new Promise((_, rej) => (timer = setTimeout(() => rej(new Error(`check timed out after ${c.timeoutMs} ms`)), c.timeoutMs)))]).finally(() => clearTimeout(timer));
      console.log(`ok   ${c.name} (${Date.now() - t0} ms)`);
    } catch (err) {
      failed++;
      console.log(`FAIL ${c.name}: ${String(err?.message ?? err).slice(0, 1500)}`);
    } finally {
      for (const s of [...servers]) await s.stop().catch(() => {});
    }
  }
  await cleanup();
  console.log(failed ? `${failed} check(s) failed` : "all checks passed");
  process.exit(failed ? 1 : 0);
}
