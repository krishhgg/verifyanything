// Helpers for the oracle checks. The harness copies this file next to each fixture's oracle tests, into <repo>/.oracle/.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { pathToFileURL } from "node:url";

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const repo = new URL("..", import.meta.url).pathname;

export async function freePort() {
  const s = createServer();
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const { port } = s.address();
  await new Promise((resolve) => s.close(resolve));
  return port;
}

/** Starts `node <script>` from the repo on a free port and waits until it answers HTTP. */
export async function startServer(script, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [script], { cwd: repo, env: { ...process.env, ...env, PORT: String(port) }, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  child.stdout.on("data", (d) => (output += d));
  child.stderr.on("data", (d) => (output += d));
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      await fetch(base + "/");
      break;
    } catch {}
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`server exited before it answered:\n${output}`);
    if (Date.now() > deadline) throw new Error(`server did not answer within 15 s:\n${output}`);
    await sleep(50);
  }
  return {
    base,
    output: () => output,
    alive: () => child.exitCode === null && child.signalCode === null,
    async json(path, options = {}) {
      const res = await fetch(base + path, { ...options, headers: { "content-type": "application/json", ...(options.headers ?? {}) } });
      const text = await res.text();
      let body;
      try {
        body = JSON.parse(text);
      } catch {
        body = text;
      }
      return { status: res.status, body, type: res.headers.get("content-type") };
    },
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill();
      await once(child, "exit");
    },
  };
}

/** Chromium through playwright-core, from the bench's own install (ORACLE_PLAYWRIGHT). */
export async function launchBrowser() {
  const mod = await import(pathToFileURL(process.env.ORACLE_PLAYWRIGHT).href);
  const chromium = mod.chromium ?? mod.default.chromium;
  return chromium.launch();
}

/** A page that counts its own fetch calls, so `settle` can wait until every request the page made has answered. */
export async function trackedPage(browser, options = {}) {
  const page = await browser.newPage(options);
  page.setDefaultTimeout(15_000);
  await page.addInitScript(() => {
    let pending = 0;
    const original = window.fetch.bind(window);
    window.fetch = (...args) => {
      pending++;
      return original(...args).then(
        async (res) => {
          // Count the request done only once its body has been read, after a tick for the page's own handler.
          const copy = res.clone();
          copy.arrayBuffer().finally(() => setTimeout(() => pending--, 50));
          return res;
        },
        (err) => {
          pending--;
          throw err;
        },
      );
    };
    Object.defineProperty(window, "__pendingFetches", { get: () => pending });
  });
  return page;
}

/** Waits until the page has no fetch in flight. */
export async function settle(page) {
  await page.waitForFunction(() => window.__pendingFetches === 0, null, { timeout: 15_000 });
}

/**
 * True when a person could see and click `selector` where it is: it is in the viewport after scrolling the window
 * only, and the element at its center is the element itself. Scrolling inner boxes into view does not count,
 * because a person cannot scroll a box whose overflow is hidden.
 */
export async function reachable(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    let r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return false;
    window.scrollTo(0, Math.max(0, window.scrollY + r.top - innerHeight / 2));
    r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    if (x < 0 || y < 0 || x > innerWidth || y > innerHeight) return false;
    const hit = document.elementFromPoint(x, y);
    return hit === el || el.contains(hit);
  }, selector);
}
