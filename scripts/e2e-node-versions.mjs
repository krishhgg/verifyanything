#!/usr/bin/env node
// Proves survey, plan, and report print the same bytes on every Node line the package supports.
// For each fixture repo, it runs the built CLI under each Node version and compares the outputs with `va same`.
// Exit 0 when every comparison is deterministic, 1 when any differs or fails, 2 when it cannot start.
//
// Usage: npm run build && node scripts/e2e-node-versions.mjs [--node 20.12 --node 22 --node 24] [--keep]
//
// The running Node serves its own line. Other lines are official builds from nodejs.org, checked against
// SHASUMS256.txt and kept in $VA_NODE_CACHE (default ~/.cache/verifyanything/node). It runs on Node 20.12,
// so it uses nothing newer. `npx node@<v>` does not work for this: npm 11 rejects the --allow-scripts call
// the `node` package's installer makes.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "dist", "cli.js");
const { values } = parseArgs({ options: { node: { type: "string", multiple: true }, keep: { type: "boolean" } } });
const LINES = values.node ?? ["20.12", "22", "24"];
const CACHE = process.env.VA_NODE_CACHE ?? join(homedir(), ".cache", "verifyanything", "node");
const made = [];

function die(msg) {
  process.stderr.write(`error ${msg}\n`);
  process.exit(2);
}

if (!existsSync(CLI)) die(`No build at ${CLI}. Run npm run build first.`);

// ---- Node binaries -------------------------------------------------------------------------------

const matches = (version, line) => version === line || version.startsWith(`${line}.`);

async function nodeFor(line) {
  if (matches(process.versions.node, line)) return { line, version: process.versions.node, bin: process.execPath };
  const platform = { linux: "linux", darwin: "darwin" }[process.platform];
  const arch = { x64: "x64", arm64: "arm64" }[process.arch];
  if (!platform || !arch) die(`No official Node build for ${process.platform}-${process.arch}.`);
  const index = await (await fetch("https://nodejs.org/dist/index.json")).json();
  const version = index.map((r) => r.version.slice(1)).find((v) => matches(v, line));
  if (!version) die(`nodejs.org lists no release for Node ${line}.`);
  const name = `node-v${version}-${platform}-${arch}`;
  const bin = join(CACHE, name, "bin", "node");
  if (!existsSync(bin)) {
    mkdirSync(CACHE, { recursive: true });
    const file = `${name}.tar.xz`;
    process.stdout.write(`Downloading ${file}\n`);
    const sums = await (await fetch(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`)).text();
    const want = sums.split("\n").find((l) => l.endsWith(`  ${file}`))?.split(" ")[0];
    if (!want) die(`SHASUMS256.txt for v${version} has no ${file}.`);
    const res = await fetch(`https://nodejs.org/dist/v${version}/${file}`);
    if (!res.ok) die(`Download of ${file} failed: HTTP ${res.status}.`);
    const data = Buffer.from(await res.arrayBuffer());
    const got = createHash("sha256").update(data).digest("hex");
    if (got !== want) die(`${file} has sha256 ${got}, but SHASUMS256.txt says ${want}.`);
    const archive = join(CACHE, file);
    writeFileSync(archive, data);
    execFileSync("tar", ["-xJf", archive, "-C", CACHE]);
    rmSync(archive);
  }
  return { line, version, bin };
}

// ---- Fixture repos -------------------------------------------------------------------------------

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Fixture",
      GIT_AUTHOR_EMAIL: "fixture@example.com",
      GIT_COMMITTER_NAME: "Fixture",
      GIT_COMMITTER_EMAIL: "fixture@example.com",
      GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
      GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function repo(name, files) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `va-nodever-${name}-`)));
  made.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "fixture");
  return dir;
}

const json = (v) => JSON.stringify(v, null, 2) + "\n";

const FIXTURES = {
  // A library with pure date logic and node:test.
  library: {
    "package.json": json({ name: "calendar", version: "1.0.0", type: "module", exports: "./src/calendar.js", scripts: { test: "node --test" } }),
    "src/calendar.js": "export function isLeapYear(year) {\n  if (year % 400 === 0) return true;\n  if (year % 100 === 0) return false;\n  return year % 4 === 0;\n}\n",
    "src/format-date.js": "export function formatDate(d) {\n  return d.toISOString().slice(0, 10);\n}\n",
    "test/calendar.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { isLeapYear } from '../src/calendar.js';\n\ntest('century years', () => {\n  assert.equal(isLeapYear(1900), false);\n  assert.equal(isLeapYear(2000), true);\n});\n",
    "README.md": "# calendar\n\nDate rules.\n",
  },
  // A browser game with a loop, randomness, a retrying API client, Playwright, CI, and agent rules.
  web: {
    "package.json": json({
      name: "arena",
      private: true,
      type: "module",
      scripts: { dev: "vite", build: "vite build", preview: "vite preview", test: "vitest run", "test:e2e": "playwright test" },
      dependencies: { react: "^19.0.0", "react-dom": "^19.0.0" },
      devDependencies: { vite: "^7.0.0", vitest: "^4.0.0", "@playwright/test": "^1.50.0", "fast-check": "^4.0.0" },
    }),
    "index.html": '<!doctype html><div id="root"></div><script type="module" src="/src/main.tsx"></script>\n',
    "src/main.tsx": "import { createRoot } from 'react-dom/client';\nimport { App } from './App';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
    "src/App.tsx": "export function App() {\n  return <button aria-label=\"Start\">Start</button>;\n}\n",
    "src/game/loop.ts": "export function tick(state: { x: number }, dt: number) {\n  state.x += Math.random() * dt;\n  requestAnimationFrame(() => tick(state, performance.now()));\n}\n",
    "src/api/retry.ts": "export async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {\n  let lastError: unknown;\n  for (let i = 0; i < attempts; i++) {\n    try {\n      return await fn();\n    } catch (e) {\n      lastError = e;\n      await new Promise((r) => setTimeout(r, 2 ** i * 100));\n    }\n  }\n  throw lastError;\n}\n",
    "src/money/price.ts": "export function priceInCents(amount: number, taxRate: number): number {\n  return Math.round(amount * 100 * (1 + taxRate));\n}\n",
    "tests/e2e/start.spec.ts": "import { test, expect } from '@playwright/test';\ntest('start', async ({ page }) => {\n  await page.goto('/');\n  await expect(page.getByRole('button', { name: 'Start' })).toBeVisible();\n});\n",
    "src/money/price.test.ts": "import { test, expect } from 'vitest';\nimport { priceInCents } from './price';\ntest('tax', () => expect(priceInCents(10, 0.2)).toBe(1200));\n",
    "playwright.config.ts": "export default { webServer: { command: 'npm run preview', port: 4173 } };\n",
    "AGENTS.md": "# Agents\n\nRun npm test before a PR.\n",
    ".github/workflows/ci.yml": "on: [push]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: npm test\n",
  },
  // A Python CLI with a parser and Hypothesis tests.
  python: {
    "pyproject.toml": '[project]\nname = "tally"\nversion = "0.1.0"\ndependencies = ["click"]\n\n[project.scripts]\ntally = "tally.cli:main"\n\n[project.optional-dependencies]\ntest = ["pytest", "hypothesis"]\n',
    "src/tally/__init__.py": "",
    "src/tally/cli.py": "import click\n\n@click.command()\n@click.argument('path')\ndef main(path):\n    print(path)\n",
    "src/tally/parser.py": "import random\n\ndef parse_line(line: str) -> list[str]:\n    return [p.strip() for p in line.split(',')]\n\ndef sample(items):\n    return random.choice(items)\n",
    "tests/test_parser.py": "from hypothesis import given, strategies as st\nfrom tally.parser import parse_line\n\n@given(st.lists(st.text(alphabet='abc', min_size=1), min_size=1))\ndef test_round_trip(parts):\n    assert parse_line(','.join(parts)) == parts\n",
    "README.md": "# tally\n\n```\npip install -e .\ntally data.csv\n```\n",
  },
};

// ---- Main ----------------------------------------------------------------------------------------

const nodes = [];
for (const line of LINES) nodes.push(await nodeFor(line));
for (const n of nodes) {
  const printed = execFileSync(n.bin, ["-p", "process.versions.node"], { encoding: "utf8" }).trim();
  if (printed !== n.version) die(`${n.bin} printed ${printed}, expected ${n.version}.`);
  process.stdout.write(`Node ${n.line}: ${n.version} (${n.bin})\n`);
}

const repos = Object.fromEntries(Object.entries(FIXTURES).map(([name, files]) => [name, repo(name, files)]));
// This repo's own committed tree, as a larger real fixture.
const self = realpathSync(mkdtempSync(join(tmpdir(), "va-nodever-self-")));
made.push(self);
execFileSync("git", ["clone", "-q", "--no-local", ROOT, self]);
repos.self = self;

// One evidence run in the library fixture, recorded once with the running Node, so report has every kind of entry to render.
const lib = repos.library;
const va = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: lib, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  if (r.status !== 0 && !args.includes("can-fail")) die(`va ${args.join(" ")} failed: ${r.stdout}${r.stderr}`);
  return r.stdout;
};
va("checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--sync", "--", "npm", "test");
va("run", "--check", "unit");
va("can-fail", "--check", "unit", "--edit", "src/calendar.js", "--find", "if (year % 100 === 0) return false;", "--replace", "", "--describe", "the century rule is removed");
va("can-fail", "--check", "unit", "--edit", "README.md", "--find", "Date rules.", "--replace", "Date rulez.", "--describe", "the README has a typo");
va("same", "--", "node", "-e", "console.log(42)");
const shots = realpathSync(mkdtempSync(join(tmpdir(), "va-nodever-shots-")));
made.push(shots);
writeFileSync(join(shots, "start.png"), Buffer.from("89504e470d0a1a0a", "hex"));
va("attach", join(shots, "start.png"), "--label", "Start screen", "--feature", "start", "--proves", "the start button shows");
va("note", "Safari was not tested");
va("note", "--kind", "finding", "isLeapYear accepts negative years");
const runId = readFileSync(join(lib, ".verify", "runs", "CURRENT"), "utf8").trim();

const q = (s) => (/^[\w./:=@%+,-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const commandsFor = (name, dir) => [
  ["survey --json", ["survey", "--json", "--repo", dir]],
  ["plan --json", ["plan", "--json", "--repo", dir]],
  ["survey", ["survey", "--repo", dir]],
  ["plan", ["plan", "--repo", dir]],
  ...(name === "library" ? [["report", ["report", "--run", runId, "--repo", dir]], ["report --json", ["report", "--json", "--run", runId, "--repo", dir]]] : []),
];

let failed = 0;
const evidence = realpathSync(mkdtempSync(join(tmpdir(), "va-nodever-evidence-")));
made.push(evidence);
git(evidence, "init", "-q", "-b", "main");
for (const [name, dir] of Object.entries(repos)) {
  for (const [label, args] of commandsFor(name, dir)) {
    const cmds = nodes.map((n) => [n.bin, CLI, ...args].map(q).join(" "));
    const r = spawnSync(process.execPath, [CLI, "same", "--json", "--repo", evidence, "--name", `${name} ${label}`, ...cmds.slice(1).flatMap((c) => ["--also", c]), "--", cmds[0]], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    let entry;
    try {
      entry = JSON.parse(r.stdout);
    } catch {
      die(`va same did not print JSON for ${name} ${label}: ${r.stdout}${r.stderr}`);
    }
    // va same compares lines after dropping trailing spaces and blank lines. Compare the raw bytes too.
    const raw = nodes.map((n) => {
      const out = spawnSync(n.bin, [CLI, ...args], { env: { ...process.env, NO_COLOR: "1" } }).stdout;
      return createHash("sha256").update(out).digest("hex").slice(0, 16);
    });
    const bytesSame = raw.every((h) => h === raw[0]);
    const ok = entry.verdict === "deterministic" && bytesSame;
    if (!ok) failed++;
    const detail = ok
      ? `${entry.runs.length} runtimes, ${entry.runs[0].lines} lines, sha256 ${raw[0]}`
      : entry.verdict === "deterministic"
        ? `the lines match but the bytes differ (whitespace): ${nodes.map((n, i) => `Node ${n.line} ${raw[i]}`).join(", ")}`
        : entry.divergence
        ? `Node ${nodes[0].line} printed ${JSON.stringify(entry.divergence.aText)}, Node ${nodes[Number(entry.divergence.b.split(" ")[1]) - 1]?.line} printed ${JSON.stringify(entry.divergence.bText)} at line ${entry.divergence.line}`
        : entry.reason;
    process.stdout.write(`${ok ? "same     " : "DIFFERENT"} ${name.padEnd(8)} ${label.padEnd(14)} ${detail}\n`);
  }
}

if (values.keep) process.stdout.write(`Kept fixtures: ${made.join(" ")}\n`);
else for (const d of made) rmSync(d, { recursive: true, force: true });
process.stdout.write(failed ? `${failed} output(s) differ across Node ${LINES.join(", ")}.\n` : `Every output is byte-identical across Node ${nodes.map((n) => n.version).join(", ")}.\n`);
process.exitCode = failed ? 1 : 0;
