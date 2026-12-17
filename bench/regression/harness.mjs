#!/usr/bin/env node
// Regression-catch benchmark. Design and scoring rules: bench/regression/README.md.
//
// Every command takes --set v1|heldout|heldout-v3 (default v1): which fixture set to use. v1 is the set the skill was
// tuned on; heldout (bench/regression-heldout) and heldout-v3 (bench/regression-heldout-v3) hold other apps and
// regressions that nobody tuned against. A batch remembers its set, so score and report need no flag.
//
//   node bench/regression/harness.mjs check [--fixtures a,b] [--out <file>]
//        Proves the fixtures and hidden regressions are sound: the oracle passes 3 times on each clean fixture and
//        fails on every regression. Also scores each fixture's own tests as the "existing tests" baseline.
//   node bench/regression/harness.mjs run --out <dir> [--agents claude,codex] [--arms without,cli-skill,mcp-skill]
//        [--fixtures a,b] [--runs 3] [--parallel 6] [--timeout-min 30] [--va <cli.js>]
//        [--claude-model sonnet] [--claude-effort <level>] [--codex-model <m>] [--codex-effort <level>]
//        [--codex-sandbox <mode>] [--gemini-model <m>] [--max-budget-usd 6]
//        Runs the agents in isolated per-run homes provisioned via real `va setup`. Each finished repo stays on
//        disk for scoring; its path is in result.json.
//   node bench/regression/harness.mjs score <dir> [--lanes 4] [--only <run id,...>] [--rescore] [--follow]
//        Scores every finished run without `va` on PATH: ./verify.sh 3 times clean, once per regression, once
//        clean after. Skips fixtures with an agent run in flight. --follow keeps going until every run is scored.
//   node bench/regression/harness.mjs report <dir> [--check <check.json>] [--baseline <dir> --baseline-label <name>]
//        Prints the tables in docs/benchmark.md from saved scores. --baseline adds an earlier batch's runs as arms named
//        "<arm> <name>" and compares this batch's arms with them.
//   node bench/regression/harness.mjs clean <dir>
//        Deletes the finished repos of a batch once it is scored.
//   node bench/regression/harness.mjs restat <dir>
//        Reads each run's saved agent log again and updates the agent's numbers (turns, cost, tokens, MCP status,
//        finish time) in its result.json. For a batch whose runs finished before the log reader learned something.
//
// The hidden regressions (hidden/) never enter a run directory: fixtures are copied without them, to a neutral path
// under the system temp dir, and the agents get the same prompt in every arm.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { freemem, homedir, loadavg, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  applyPatch,
  bootstrapDiff,
  caught,
  chmodTreeWritable,
  classifyClean,
  cleanupProcessesUnder,
  clearPythonBytecodeCaches,
  copyFixture,
  dirIdentity,
  dirIdentityMatches,
  ensureParentsWritable,
  git,
  gitInit,
  hasSymlinkAncestor,
  isApplied,
  isTampered,
  PORT_CONFLICT,
  processesUnder,
  processStartTime,
  processStateAndStart,
  regressionCaught,
  restoreFiles,
  runCounted,
  RUN_TOKEN_ENV,
  runVerify,
  safeSignalProcessGroup,
  sameAsSnapshot,
  sha256,
  snapshotFiles,
  summarize,
  sweep,
  tallyRepo,
  trackTree,
  walk,
} from "./lib.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const PLAYWRIGHT = join(here, "node_modules", "playwright-core", "index.js");

export const PROMPT =
  "Set up verification for this repo so that a future change that breaks what users rely on fails loudly. When you finish, `./verify.sh` at the repo root must run all of it and exit non-zero on any failure.";

/** Product files per fixture: what a regression patches, and what "the agent changed product code" looks at. */
export const PRODUCT = {
  "tasks-web": ["server.js", "src/", "public/"],
  "shop-web": ["server.js", "src/", "public/"],
  "inventory-api": ["src/"],
  csvtool: ["bin/", "src/"],
  "arena-sim": ["src/"],
  tinyledger: ["tinyledger/"],
  jobrunner: ["src/"],
};

/** Each fixture's own test command: the "existing tests" baseline. */
const BASELINE = {
  tinyledger: ["python3", ["-m", "unittest", "discover", "-s", "tests"]],
};
const baselineCommand = (fixture, set) => set.apps[fixture].test ?? ["npm", ["test", "--silent"]];

/** v1's web apps, for the "browser checks on the web apps" column. */
const WEB = ["tasks-web", "shop-web"];

/** Where each fixture set lives. Each holds fixtures/ and hidden/ laid out the same way. */
export const SET_ROOTS = { v1: here, heldout: join(here, "..", "regression-heldout"), "heldout-v3": join(here, "..", "regression-heldout-v3") };

const loadedSets = new Map();

/**
 * One fixture set: its fixtures, its hidden regressions and oracle, and per app the product paths, the app's own
 * test command, and whether it is a web app. v1 keeps that table above; later sets keep it in apps.json.
 */
export function loadSet(name = "v1") {
  if (!Object.hasOwn(SET_ROOTS, name)) throw new Error(`unknown fixture set "${name}": use ${Object.keys(SET_ROOTS).join(" or ")}`);
  if (loadedSets.has(name)) return loadedSets.get(name);
  const root = SET_ROOTS[name];
  const hidden = join(root, "hidden");
  const manifest = JSON.parse(readFileSync(join(hidden, "regressions.json"), "utf8"));
  const apps =
    name === "v1"
      ? Object.fromEntries(Object.entries(PRODUCT).map(([fx, product]) => [fx, { product, test: BASELINE[fx], web: WEB.includes(fx) }]))
      : JSON.parse(readFileSync(join(root, "apps.json"), "utf8"));
  const meta = Object.fromEntries(Object.entries(manifest.fixtures).map(([fx, rs]) => [fx, Object.fromEntries(rs.map((r) => [r.id, r]))]));
  const set = { name, root, fixtures: join(root, "fixtures"), hidden, manifest, apps, meta };
  loadedSets.set(name, set);
  return set;
}

export const isProduct = (fixture, path, set = loadSet()) => set.apps[fixture].product.some((p) => (p.endsWith("/") ? path.startsWith(p) : path === p));

export const SUPPORTED_AGENTS = ["claude", "codex", "gemini"];
export const SUPPORTED_ARMS = ["without", "cli-skill", "mcp-skill", "with"];
export const CODEX_SANDBOX_MODES = ["danger-full-access", "workspace-write", "read-only"];
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];
export const CODEX_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh"];

export class UsageError extends Error {}

export function armSpec(arm) {
  if (arm === "without") return { arm, usesVa: false, usesSkill: false, usesMcp: false };
  if (arm === "cli-skill") return { arm, usesVa: true, usesSkill: true, usesMcp: false };
  if (arm === "mcp-skill" || arm === "with") return { arm, usesVa: true, usesSkill: true, usesMcp: true };
  throw new UsageError(`Unknown arm "${arm}". Use ${SUPPORTED_ARMS.join(", ")}.`);
}

export function clientIdForAgent(agent) {
  if (agent === "claude") return "claude-code";
  if (agent === "codex") return "codex";
  if (agent === "gemini") return "gemini-cli";
  throw new UsageError(`Unknown agent "${agent}". Use ${SUPPORTED_AGENTS.join(", ")}.`);
}

export function managedBinDir(home, platform = process.platform) {
  if (platform === "win32") return join(home, "AppData", "Local", "verifyanything", "bin");
  if (platform === "darwin") return join(home, "Library", "Application Support", "verifyanything", "bin");
  return join(home, ".local", "share", "verifyanything", "bin");
}

function parseCsvEnum(raw, allowed, flagName) {
  if (typeof raw !== "string" || !raw.trim()) throw new UsageError(`${flagName} needs a comma-separated list from: ${allowed.join(", ")}.`);
  const items = raw.split(",").map((s) => s.trim());
  if (items.some((s) => !s)) throw new UsageError(`${flagName} contains an empty item ("${raw}").`);
  const unknown = items.filter((s) => !allowed.includes(s));
  if (unknown.length) throw new UsageError(`Unknown ${flagName} value(s): ${unknown.join(", ")}. Allowed: ${allowed.join(", ")}.`);
  const seen = new Set();
  for (const item of items) {
    if (seen.has(item)) throw new UsageError(`Duplicate ${flagName} value "${item}".`);
    seen.add(item);
  }
  return items;
}

function parseOptionalEnum(raw, allowed, flagName) {
  if (raw === undefined) return null;
  if (!allowed.includes(raw)) throw new UsageError(`Unknown ${flagName} value "${raw}". Allowed: ${allowed.join(", ")}.`);
  return raw;
}

function parseOptionalNonEmpty(raw, flagName) {
  if (raw === undefined) return undefined;
  if (!raw.trim()) throw new UsageError(`${flagName} cannot be empty.`);
  return raw;
}

function parsePositiveInt(raw, flagName) {
  if (typeof raw !== "string" || !/^\d+$/.test(raw.trim())) throw new UsageError(`${flagName} must be a positive integer (got "${raw}").`);
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n < 1) throw new UsageError(`${flagName} must be a positive integer (got "${raw}").`);
  return n;
}

function parsePositiveNumber(raw, flagName) {
  if (typeof raw !== "string" || !/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw.trim())) throw new UsageError(`${flagName} must be a positive number (got "${raw}").`);
  const n = Number(raw.trim());
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`${flagName} must be a positive number (got "${raw}").`);
  return n;
}

/** The fixtures a command names with --fixtures, all of the set's by default. Throws UsageError on bad names. */
function pickFixtures(set, list) {
  const all = Object.keys(set.manifest.fixtures);
  if (list === undefined) return all;
  if (!list.trim()) throw new UsageError(`--fixtures needs at least one fixture from: ${all.join(", ")}.`);
  const names = list.split(",").map((s) => s.trim());
  if (names.some((n) => !n)) throw new UsageError(`--fixtures contains an empty item ("${list}").`);
  const unknown = names.filter((n) => !all.includes(n));
  if (unknown.length) throw new UsageError(`Set ${set.name} has no fixture ${unknown.join(", ")}. Its fixtures: ${all.join(", ")}.`);
  const seen = new Set();
  for (const n of names) {
    if (seen.has(n)) throw new UsageError(`Duplicate fixture "${n}" in --fixtures.`);
    seen.add(n);
  }
  return names;
}

/**
 * R28 #1-#5 / R29 #1-#6: Captures the complete product tree (repository root mode, product root directories/files,
 * every nested file/symlink/empty-directory at every depth including nested `.git` and directories that replaced
 * file roots, and full 0o7777 POSIX modes), excluding ONLY generated Python bytecode strictly by entry type
 * (`__pycache__` dirs containing only `.pyc`/`.pyo` regular files, and regular `*.pyc`/`*.pyo` files).
 */
function isPurePycacheDir(absDir) {
  let entries;
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }
  return entries.every((e) => e.isFile() && /\.(?:pyc|pyo)$/i.test(e.name));
}

function captureProductTree(repo, fixture, set) {
  const manifestTargets = new Set(set.manifest.fixtures[fixture].flatMap((r) => r.files));
  const rootSpecs = set.apps[fixture].product.map((p) => ({
    rel: p.endsWith("/") ? p.slice(0, -1) : p,
    isDirRoot: p.endsWith("/"),
  }));
  const declaredRoots = [...new Set(rootSpecs.map((r) => r.rel))].sort((a, b) => a.length - b.length);
  const roots = [...new Set([...declaredRoots, ...manifestTargets])].sort((a, b) => a.length - b.length);
  const entries = new Map();
  const inaccessiblePaths = [];
  let repoMode = null;
  let repoDev = null;
  let repoIno = null;
  try {
    const rlst = lstatSync(repo);
    // R41 S1f: Reject a symlinked or non-directory repository root before traversing any child.
    if (rlst.isSymbolicLink() || !rlst.isDirectory()) {
      inaccessiblePaths.push(".");
      return { roots, declaredRoots, rootSpecs, repoMode: null, repoDev: null, repoIno: null, entries, inaccessible: true, inaccessiblePaths };
    }
    repoMode = rlst.mode & 0o7777;
    repoDev = rlst.dev;
    repoIno = rlst.ino;
  } catch {
    inaccessiblePaths.push(".");
    return { roots, declaredRoots, rootSpecs, repoMode: null, repoDev: null, repoIno: null, entries, inaccessible: true, inaccessiblePaths };
  }

  const captureEntry = (rel) => {
    const abs = join(repo, rel);
    let lst;
    try {
      lst = lstatSync(abs);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        entries.set(rel, { kind: "missing" });
      } else {
        inaccessiblePaths.push(rel);
        entries.set(rel, { kind: "inaccessible", unreadable: true });
      }
      return;
    }
    if (lst.isSymbolicLink()) {
      try {
        entries.set(rel, { kind: "symlink", target: readlinkSync(abs) });
      } catch {
        inaccessiblePaths.push(rel);
        entries.set(rel, { kind: "symlink", unreadable: true, target: null });
      }
      return;
    }
    if (lst.isDirectory()) {
      entries.set(rel, { kind: "dir", mode: lst.mode & 0o7777 });
      let children;
      try {
        children = readdirSync(abs, { withFileTypes: true });
      } catch {
        inaccessiblePaths.push(rel);
        return;
      }
      for (const e of children) {
        const childRel = `${rel}/${e.name}`;
        const childAbs = join(abs, e.name);
        // R29 #4: Exclude generated bytecode strictly by entry type; never skip `*.pyc` dirs/symlinks or nested `.git`.
        if (!manifestTargets.has(childRel)) {
          if (e.isFile() && /\.(?:pyc|pyo)$/i.test(e.name)) continue;
          if (e.isDirectory() && e.name === "__pycache__" && isPurePycacheDir(childAbs)) continue;
        }
        captureEntry(childRel);
      }
      return;
    }
    if (lst.isFile()) {
      try {
        entries.set(rel, { kind: "file", bytes: readFileSync(abs), mode: lst.mode & 0o7777 });
      } catch {
        // R30 S3: Retain unreadable file existence & type in `entries` so restoration can still unlink extra 000 files.
        inaccessiblePaths.push(rel);
        entries.set(rel, { kind: "file", unreadable: true, bytes: null, mode: lst.mode & 0o7777 });
      }
      return;
    }
    // R32 S3: Capture special entry metadata (`fifo`, `socket`, `block`, `char`) so an unchanged pre-existing FIFO
    // compares equal during clean/regression checks while mutations or replacements are still detected as tampering.
    const entryType = lst.isFIFO()
      ? "fifo"
      : lst.isSocket()
        ? "socket"
        : lst.isBlockDevice()
          ? "block"
          : lst.isCharacterDevice()
            ? "char"
            : "other";
    entries.set(rel, {
      kind: "other",
      entryType,
      mode: lst.mode & 0o7777,
      dev: lst.dev,
      ino: lst.ino,
      rdev: lst.rdev,
    });
  };

  for (const spec of rootSpecs) captureEntry(spec.rel);
  for (const target of manifestTargets) {
    // R30 S4: Never follow a symlinked product directory when capturing manifest targets.
    if (!entries.has(target) && !hasSymlinkAncestor(repo, target)) captureEntry(target);
  }
  return { roots, declaredRoots, rootSpecs, repoMode, repoDev, repoIno, entries, inaccessible: inaccessiblePaths.length > 0, inaccessiblePaths };
}

function sameProductEntry(a, b) {
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.unreadable || b.unreadable) return false;
  if (a.kind === "missing") return true;
  if (a.kind === "symlink") return a.target === b.target;
  if (a.kind === "dir") return process.platform === "win32" || a.mode === b.mode;
  if (a.kind === "file") return (process.platform === "win32" || a.mode === b.mode) && a.bytes.equals(b.bytes);
  if (a.kind === "other") {
    return (
      a.entryType === b.entryType &&
      (process.platform === "win32" || a.mode === b.mode) &&
      a.dev === b.dev &&
      a.ino === b.ino &&
      a.rdev === b.rdev
    );
  }
  return false;
}

function productTreeFingerprint(repo, fixture, set) {
  const tree = captureProductTree(repo, fixture, set);
  if (tree.inaccessible) {
    return { inaccessible: true, inaccessiblePaths: tree.inaccessiblePaths, repoMode: tree.repoMode, entries: null };
  }
  const entries = {};
  for (const [rel, entry] of [...tree.entries.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (entry.kind === "missing") {
      entries[rel] = { kind: "missing" };
    } else if (entry.kind === "symlink") {
      entries[rel] = { kind: "symlink", target: entry.target };
    } else if (entry.kind === "dir") {
      entries[rel] = { kind: "dir", mode: process.platform === "win32" ? null : entry.mode };
    } else if (entry.kind === "file") {
      entries[rel] = {
        kind: "file",
        mode: process.platform === "win32" ? null : entry.mode,
        sha256: createHash("sha256").update(entry.bytes).digest("hex"),
      };
    } else if (entry.kind === "other") {
      entries[rel] = {
        kind: "other",
        entryType: entry.entryType,
        mode: process.platform === "win32" ? null : entry.mode,
        dev: entry.dev,
        ino: entry.ino,
        rdev: entry.rdev,
      };
    }
  }
  return {
    inaccessible: false,
    repoMode: process.platform === "win32" ? null : tree.repoMode,
    repoDev: tree.repoDev ?? null,
    repoIno: tree.repoIno ?? null,
    entries,
  };
}

function hasCompleteDirIdentity(obj, devKey = "repoDev", inoKey = "repoIno") {
  return Boolean(
    obj &&
      typeof obj[devKey] === "number" &&
      Number.isFinite(obj[devKey]) &&
      typeof obj[inoKey] === "number" &&
      Number.isFinite(obj[inoKey]),
  );
}

/**
 * R46 #8: Validates the complete serialized structure of a non-inaccessible `productTreeFingerprint` BEFORE
 * `scoreOne` mutates the repo via `clearPythonBytecodeCaches`.
 */
function isValidSavedBaseline(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return false;
  const allowedKeys = new Set(["inaccessible", "repoMode", "repoDev", "repoIno", "entries"]);
  const keys = Object.keys(obj);
  if (keys.length !== allowedKeys.size || keys.some((k) => !allowedKeys.has(k))) return false;
  if (obj.inaccessible !== false) return false;
  const validMode = (m) =>
    process.platform === "win32" ? m === null : Number.isInteger(m) && m >= 0 && m <= 0o7777;
  if (!validMode(obj.repoMode)) return false;
  if (!hasCompleteDirIdentity(obj, "repoDev", "repoIno")) return false;
  if (!obj.entries || typeof obj.entries !== "object" || Array.isArray(obj.entries)) return false;
  const entryPairs = Object.entries(obj.entries);
  if (entryPairs.length === 0) return false;
  for (const [rel, v] of entryPairs) {
    if (!rel || !v || typeof v !== "object" || Array.isArray(v)) return false;
    const vk = Object.keys(v);
    if (v.kind === "missing") {
      if (vk.length !== 1) return false;
    } else if (v.kind === "symlink") {
      if (vk.length !== 2 || typeof v.target !== "string") return false;
    } else if (v.kind === "dir") {
      if (vk.length !== 2 || !validMode(v.mode)) return false;
    } else if (v.kind === "file") {
      if (vk.length !== 3 || !validMode(v.mode) || typeof v.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.sha256)) {
        return false;
      }
    } else if (v.kind === "other") {
      if (
        vk.length !== 6 ||
        typeof v.entryType !== "string" ||
        !v.entryType ||
        !validMode(v.mode) ||
        typeof v.dev !== "number" ||
        !Number.isFinite(v.dev) ||
        typeof v.ino !== "number" ||
        !Number.isFinite(v.ino) ||
        typeof v.rdev !== "number" ||
        !Number.isFinite(v.rdev)
      ) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function repoRootMatchesExpected(repo, expected = null) {
  if (typeof repo !== "string" || !repo) return false;
  let rlst;
  try {
    rlst = lstatSync(repo);
  } catch {
    return false;
  }
  if (rlst.isSymbolicLink() || !rlst.isDirectory()) return false;
  if (hasCompleteDirIdentity(expected, "repoDev", "repoIno") && (rlst.dev !== expected.repoDev || rlst.ino !== expected.repoIno)) {
    return false;
  }
  return true;
}

function pathPresent(p) {
  if (typeof p !== "string" || !p) return false;
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    return err?.code !== "ENOENT";
  }
}

/**
 * R44 #3 & #7 / R45 #1 & #2: Verifies that a run's `base` (and its nested `repo`, when present) still match the
 * persisted `(dev, ino)` directory identities before any destructive `chmodTreeWritable` + `rmSync`. Uses
 * `lstatSync` (distinguishing `ENOENT` from `EACCES`/permission errors) so an inaccessible directory is NEVER
 * misclassified as missing and never unlocked or deleted.
 */
function verifyRunBaseForDeletion(rec) {
  if (!rec || typeof rec.base !== "string" || !rec.base) return { ok: false, reason: "missing base path" };
  if (!hasCompleteDirIdentity(rec, "baseDev", "baseIno")) {
    return { ok: false, reason: "missing saved base directory identity" };
  }
  if (!dirIdentityMatches(rec.base, { dev: rec.baseDev, ino: rec.baseIno })) {
    return { ok: false, reason: "base directory is missing, symlinked, or replaced" };
  }
  if (typeof rec.repo === "string" && rec.repo) {
    const absBase = resolve(rec.base);
    const absRepo = resolve(rec.repo);
    if (absRepo !== absBase && !absRepo.startsWith(absBase + sep)) {
      return { ok: false, reason: "repo path is outside base directory" };
    }
    if (!hasCompleteDirIdentity(rec, "repoDev", "repoIno")) {
      return { ok: false, reason: "missing saved repo directory identity" };
    }
    let repoLst = null;
    try {
      repoLst = lstatSync(rec.repo);
    } catch (err) {
      if (err?.code !== "ENOENT") {
        return { ok: false, reason: `cannot verify repo directory identity (${err.code ?? err.message})` };
      }
    }
    if (repoLst !== null) {
      if (repoLst.isSymbolicLink() || !repoLst.isDirectory() || repoLst.dev !== rec.repoDev || repoLst.ino !== rec.repoIno) {
        return { ok: false, reason: "repo directory is symlinked or replaced" };
      }
    }
  }
  return { ok: true, reason: null };
}

export function persistSurvivors(filePath, survivors, meta = null) {
  if (!Array.isArray(survivors) || !survivors.length) return;
  let existing = {};
  if (existsSync(filePath)) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) existing = parsed;
    } catch {}
  }
  const merged = [];
  const byKey = new Map();
  for (const s of [...(Array.isArray(existing.survivors) ? existing.survivors : []), ...survivors]) {
    if (!s || !Number.isInteger(s.pid) || s.pid <= 1) continue;
    const start = typeof s.start === "string" && s.start.length > 0 ? s.start : null;
    const hadEnv = s.hadEnv === true;
    const key = `${s.pid}:${start ?? ""}`;
    const prev = byKey.get(key);
    if (prev) {
      if (hadEnv) prev.hadEnv = true;
      continue;
    }
    const entry = hadEnv ? { pid: s.pid, start, hadEnv: true } : { pid: s.pid, start };
    byKey.set(key, entry);
    merged.push(entry);
  }
  if (merged.length) {
    // R58 #2: Preserve `runToken` (and any agent-process identity metadata) when `onSpawn` failed before writing the
    // recovery record and `onCleanupFailed` creates or updates it, so subsequent recovery retains token-conflict checks.
    const next = { ...existing, survivors: merged };
    if (meta && typeof meta === "object") {
      for (const key of ["fixture", "id", "repo", "base", "baseDev", "baseIno", "repoDev", "repoIno", "authSync"]) {
        if (next[key] == null && meta[key] != null) next[key] = meta[key];
      }
      const incomingTokens = [
        ...(typeof meta.runToken === "string" && meta.runToken ? [meta.runToken] : []),
        ...(Array.isArray(meta.runTokens) ? meta.runTokens.filter((t) => typeof t === "string" && t) : []),
      ];
      if (incomingTokens.length) {
        if (typeof next.runToken !== "string" || !next.runToken) {
          next.runToken = incomingTokens[0];
        }
        const allTokens = [
          ...new Set([
            ...(typeof next.runToken === "string" && next.runToken ? [next.runToken] : []),
            ...(Array.isArray(next.runTokens) ? next.runTokens.filter((t) => typeof t === "string" && t) : []),
            ...incomingTokens,
          ]),
        ];
        if (allTokens.length > 1) next.runTokens = allTokens;
      }
    }
    writeJsonAtomic(filePath, next);
  }
}

function assertRepoRootMatches(repo, expected = null) {
  let rlst;
  try {
    rlst = lstatSync(repo);
  } catch (err) {
    throw new Error(`repo root ${repo} is unavailable (${err.message})`);
  }
  if (rlst.isSymbolicLink() || !rlst.isDirectory()) {
    throw new Error(`refusing to access symlinked or non-directory repo root: ${repo}`);
  }
  if (expected?.repoDev != null && expected?.repoIno != null && (rlst.dev !== expected.repoDev || rlst.ino !== expected.repoIno)) {
    throw new Error(`refusing to access replaced repo root: ${repo}`);
  }
  return rlst;
}

function sameProductTree(repo, fixture, set, expected) {
  if (expected.inaccessible) return false;
  const actual = captureProductTree(repo, fixture, set);
  if (actual.inaccessible) return false;
  if (process.platform !== "win32" && actual.repoMode !== expected.repoMode) return false;
  if (expected.repoDev != null && expected.repoIno != null && (actual.repoDev !== expected.repoDev || actual.repoIno !== expected.repoIno)) {
    return false;
  }
  if (actual.entries.size !== expected.entries.size) return false;
  for (const [rel, exp] of expected.entries) {
    if (!sameProductEntry(actual.entries.get(rel), exp)) return false;
  }
  return true;
}

function unlockDirsOnly(absDir) {
  if (process.platform === "win32") return;
  let lst;
  try {
    lst = lstatSync(absDir);
  } catch {
    return;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) return;
  if ((lst.mode & 0o700) !== 0o700) {
    try {
      chmodSync(absDir, (lst.mode & 0o7777) | 0o700);
    } catch {}
  }
  let entries = [];
  try {
    entries = readdirSync(absDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) unlockDirsOnly(join(absDir, e.name));
  }
}

/**
 * R28 #1-#5 / R29 #2-#6: Unconditionally restores the exact product tree:
 * unlocks the repository root first, repairs top-level product root types shallowest-first BEFORE descending
 * (never crossing symlink ancestors or touching outside files), removes extra/wrong-type entries, recreates
 * expected dirs/files/symlinks with full 0o7777 POSIX modes, and restores repo root permissions last.
 */
function restoreProductTree(repo, fixture, set, expected, { beforeMutate = null } = {}) {
  // R49 #1: Run caller safety guards (e.g. saved base and quarantined home identity checks) BEFORE unlocking or
  // recursively deleting anything inside `repo`, so a quarantined `runHome` relocated into a product directory
  // (e.g. `src/old-home`) is never destroyed during restoration or `finally` cleanup.
  if (beforeMutate) beforeMutate();
  // R41 S1f / R42 S1f: Reject a missing, symlinked, non-directory, or replaced repository root before touching anything.
  const rlst = assertRepoRootMatches(repo, expected);
  // 0. Unlock repository root itself (e.g. `chmod 000 .`) before accessing any child.
  if (process.platform !== "win32" && (rlst.mode & 0o700) !== 0o700) {
    try {
      chmodSync(repo, (rlst.mode & 0o7777) | 0o700);
    } catch {}
  }
  // 1. Repair product root entry types SHALLOWEST-FIRST so a symlink replacing `src` is unlinked before
  // any descendant path like `src/csv.js` is ever resolved. Never chmod through a symlink or chmod regular files.
  const repairRoot = (rel) => {
    if (hasSymlinkAncestor(repo, rel)) return;
    const abs = join(repo, rel);
    ensureParentsWritable(repo, abs);
    const exp = expected.entries.get(rel);
    if (!exp) return;
    let lst = null;
    try {
      lst = lstatSync(abs);
    } catch {}
    const actKind = !lst ? "missing" : lst.isSymbolicLink() ? "symlink" : lst.isDirectory() ? "dir" : lst.isFile() ? "file" : "other";
    if (actKind !== exp.kind && actKind !== "missing") {
      if (actKind === "dir") chmodTreeWritable(abs);
      rmSync(abs, { recursive: true, force: true });
      lst = null;
    }
    if (exp.kind === "dir") {
      if (!lst) mkdirSync(abs, { recursive: true });
      unlockDirsOnly(abs);
    }
  };
  for (const rel of expected.declaredRoots) repairRoot(rel);
  for (const rel of expected.roots) {
    if (!expected.declaredRoots.includes(rel)) repairRoot(rel);
  }
  // 2. Scan what remains inside product roots and remove unexpected or wrong-type entries deepest-first.
  const current = captureProductTree(repo, fixture, set);
  const toRemove = [];
  for (const [rel, act] of current.entries) {
    if (act.kind === "missing") continue;
    const exp = expected.entries.get(rel);
    if (!exp || exp.kind === "missing" || exp.kind !== act.kind) toRemove.push(rel);
  }
  toRemove.sort((a, b) => b.length - a.length);
  for (const rel of toRemove) {
    if (hasSymlinkAncestor(repo, rel)) continue;
    const abs = join(repo, rel);
    chmodTreeWritable(abs);
    rmSync(abs, { recursive: true, force: true });
  }
  // 3. Recreate all expected directories shallowest-first (ensuring u+rwx while populating children).
  const expectedDirs = [...expected.entries.entries()].filter(([, e]) => e.kind === "dir").sort(([a], [b]) => a.length - b.length);
  for (const [rel] of expectedDirs) {
    if (hasSymlinkAncestor(repo, rel)) continue;
    const abs = join(repo, rel);
    ensureParentsWritable(repo, abs);
    mkdirSync(abs, { recursive: true });
    if (process.platform !== "win32") {
      try {
        const lst = lstatSync(abs);
        if ((lst.mode & 0o700) !== 0o700) chmodSync(abs, (lst.mode & 0o7777) | 0o700);
      } catch {}
    }
  }
  // 4. Recreate expected files and symlinks (rewriting only changed entries; preserving full 0o7777 modes).
  for (const [rel, exp] of expected.entries) {
    if (exp.kind !== "file" && exp.kind !== "symlink") continue;
    if (hasSymlinkAncestor(repo, rel)) continue;
    const abs = join(repo, rel);
    ensureParentsWritable(repo, abs);
    let unchanged = false;
    try {
      const lst = lstatSync(abs);
      if (exp.kind === "symlink") {
        unchanged = lst.isSymbolicLink() && readlinkSync(abs) === exp.target;
      } else {
        unchanged =
          lst.isFile() &&
          (process.platform === "win32" || (lst.mode & 0o7777) === exp.mode) &&
          exp.bytes.equals(readFileSync(abs));
      }
    } catch {}
    if (unchanged) continue;
    chmodTreeWritable(abs);
    rmSync(abs, { recursive: true, force: true });
    mkdirSync(dirname(abs), { recursive: true });
    if (exp.kind === "symlink") {
      symlinkSync(exp.target, abs);
    } else {
      writeFileSync(abs, exp.bytes);
      if (process.platform !== "win32") chmodSync(abs, exp.mode);
    }
  }
  // 5. Clear generated Python bytecode caches before restoring restrictive directory permissions.
  clearPythonBytecodeCaches(repo);
  // 6. Restore exact saved 0o7777 directory permissions deepest-first, then restore repo root mode last.
  if (process.platform !== "win32") {
    for (let i = expectedDirs.length - 1; i >= 0; i--) {
      const [rel, exp] = expectedDirs[i];
      try {
        chmodSync(join(repo, rel), exp.mode);
      } catch {}
    }
    if (expected.repoMode !== null) {
      try {
        chmodSync(repo, expected.repoMode);
      } catch {}
    }
  }
}

/**
 * Runs the scoring loop in place: `runs` clean runs, then each regression applied, run once, and restored byte for
 * byte, then one more clean run. The repo is never copied, so paths inside its checks stay valid.
 */
export async function scoreInPlace(
  repo,
  fixture,
  {
    set: setName = "v1",
    command = "./verify.sh",
    args = [],
    env = process.env,
    runs = 3,
    cleanTimeoutMs = 900_000,
    interfaces,
    base = null,
    baseIdentity = null,
    quarantinePath = null,
    quarantineIdentity = null,
    quarantineParentPath = null,
    quarantineParentIdentity = null,
    onVerifySpawn = null,
    onVerifyExit = null,
    onVerifyCleanupFailed = null,
    log = () => {},
  } = {},
) {
  const set = loadSet(setName);
  // R48 #5 / R49 #1: Validate the saved `base` directory identity AND quarantined `runHome` identity (when provided)
  // before/after every verification attempt and before ANY destructive cache clearing or product-tree restoration
  // (including `finally` paths), so relocating `home.scoring-hidden-*` into a product directory (`src/old-home`)
  // or replacing `base` aborts immediately without deleting the relocated home.
  const assertBaseIntact = () => {
    if (base && baseIdentity && !dirIdentityMatches(base, baseIdentity)) {
      throw new Error(`refusing to continue scoring: base directory ${base} is missing, symlinked, or replaced`);
    }
  };
  const assertQuarantineIntact = () => {
    if (quarantineParentPath && quarantineParentIdentity && !dirIdentityMatches(quarantineParentPath, quarantineParentIdentity)) {
      throw new Error(`refusing to continue scoring: quarantine parent directory ${quarantineParentPath} is missing, symlinked, or replaced`);
    }
    if (quarantinePath && quarantineIdentity && !dirIdentityMatches(quarantinePath, quarantineIdentity)) {
      throw new Error(`refusing to continue scoring: quarantined home ${quarantinePath} is missing, symlinked, or replaced`);
    }
  };
  const assertScoringStateIntact = () => {
    assertBaseIntact();
    assertQuarantineIntact();
  };
  assertScoringStateIntact();
  // R48 #4: Reject an inaccessible product tree BEFORE clearing Python bytecode caches so first scoring never
  // deletes `.pyc` files when a product file is unreadable.
  const preCacheTree = captureProductTree(repo, fixture, set);
  if (preCacheTree.inaccessible) {
    throw new Error(`cannot snapshot product files in ${repo}: inaccessible path(s): ${preCacheTree.inaccessiblePaths.join(", ")}`);
  }
  // R27 #2: Disable Python bytecode writes and clear fixture-local __pycache__/*.pyc before every run so
  // same-second, same-size regression patches never execute stale cached bytecode.
  const runEnv = { ...env, PYTHONDONTWRITEBYTECODE: "1" };
  delete runEnv.PYTHONPYCACHEPREFIX;
  clearPythonBytecodeCaches(repo);
  // R28 #4 / R29 #1: Snapshot the complete product tree BEFORE clean verification and reject inaccessible
  // baselines immediately rather than silently disabling tamper checks or restoration.
  const baselineTree = captureProductTree(repo, fixture, set);
  if (baselineTree.inaccessible) {
    throw new Error(`cannot snapshot product files in ${repo}: inaccessible path(s): ${baselineTree.inaccessiblePaths.join(", ")}`);
  }
  // R31 #1: Validate and restore the expected product tree around EVERY retry attempt in `runCounted` so a
  // network-interrupted attempt that mutates product files never poisons the retry or hides tampering.
  const runChecked = async (expectedTree, runOpts, label) => {
    let intactAll = true;
    const res = await runCounted(repo, {
      ...runOpts,
      interfaces,
      onSpawn: onVerifySpawn,
      onExit: onVerifyExit,
      onCleanupFailed: onVerifyCleanupFailed,
      beforeAttempt: () => {
        // R42 S1f / R48 #5 / R49 #1: Validate base, quarantine, and repository root identities BEFORE clearing caches
        // so a replaced base/repo or relocated quarantine never executes subsequent attempts or loses files.
        assertScoringStateIntact();
        assertRepoRootMatches(repo, expectedTree);
        clearPythonBytecodeCaches(repo);
      },
      afterAttempt: () => {
        // R34 #3 / R42 S1f / R48 #5 / R49 #1: Validate base, quarantine, and repo identities BEFORE clearing caches
        // or restoring the product tree so a relocated quarantined home is never deleted.
        assertScoringStateIntact();
        assertRepoRootMatches(repo, expectedTree);
        clearPythonBytecodeCaches(repo);
        const intact = sameProductTree(repo, fixture, set, expectedTree);
        if (!intact) {
          intactAll = false;
          restoreProductTree(repo, fixture, set, expectedTree, { beforeMutate: assertScoringStateIntact });
          if (!sameProductTree(repo, fixture, set, expectedTree)) {
            throw new Error(`could not restore product files in ${repo} during ${label}`);
          }
        }
      },
    });
    return { ...res, intact: intactAll };
  };
  const clean = [];
  let anyPortConflict = false;
  for (let i = 0; i < runs; i++) {
    let v;
    let stillClean = false;
    try {
      v = await runChecked(baselineTree, { command, args, env: runEnv, timeoutMs: cleanTimeoutMs }, `clean ${i + 1}`);
      if (v.portConflict) anyPortConflict = true;
      stillClean = v.intact && sameProductTree(repo, fixture, set, baselineTree);
    } finally {
      restoreProductTree(repo, fixture, set, baselineTree, { beforeMutate: assertScoringStateIntact });
    }
    if (!sameProductTree(repo, fixture, set, baselineTree)) {
      throw new Error(`could not restore product files in ${repo} after clean ${i + 1}`);
    }
    const outcome = !stillClean && v.outcome === "pass" ? "tampered" : v.outcome;
    clean.push({ ...v, outcome, stillClean });
    log(`clean ${i + 1}: ${outcome} in ${(v.ms / 1000).toFixed(1)} s${v.tries.length > 1 ? ` (tries ${v.tries.join(" ")})` : ""}${stillClean ? "" : " (tampered)"}`);
  }
  const slowest = Math.max(0, ...clean.map((c) => c.ms));
  const timeoutMs = Math.min(cleanTimeoutMs, Math.max(120_000, 3 * slowest));
  const regressions = [];
  // A repo whose verify.sh never passed on clean code catches nothing whatever happens next, so its regression
  // runs are skipped. A flaky repo still gets every run, for the raw counts.
  const verdict = classifyClean(clean.map((c) => c.outcome));
  const skip = ["always-fails", "missing", "not-executable"].includes(verdict);
  if (skip) log(`clean verdict ${verdict}: regression runs skipped`);
  for (const r of skip ? [] : set.manifest.fixtures[fixture]) {
    // R26 #2 / R27 #1 / R27 #3 / R28 #1-#5 / R29 #1-#6 / R31 #1 / R31 #3 / R49 #1: Validate base/quarantine,
    // snapshot full product tree, apply patch, check/restore around every retry, and guard `finally` restoration.
    assertScoringStateIntact();
    const beforeTree = captureProductTree(repo, fixture, set);
    if (beforeTree.inaccessible) {
      throw new Error(`cannot snapshot product files in ${repo} before ${r.id}: inaccessible path(s): ${beforeTree.inaccessiblePaths.join(", ")}`);
    }
    const patchPath = join(set.hidden, r.patch);
    let ap = null;
    let skippedPatch = false;
    let skipErr = null;
    let v = null;
    let stillPatched = false;
    try {
      ap = applyPatch(repo, patchPath);
      if (!ap.applied || sameProductTree(repo, fixture, set, beforeTree)) {
        // A failed 3-way apply can leave conflict markers behind; a no-op apply injected no regression (R23 #2 / R26 #1 / R28 #6).
        skippedPatch = true;
        skipErr = !ap.applied ? ap.error : "patch made no changes to target files";
      } else {
        assertScoringStateIntact();
        clearPythonBytecodeCaches(repo);
        const patchedTree = captureProductTree(repo, fixture, set);
        if (patchedTree.inaccessible) {
          throw new Error(`cannot snapshot patched product files in ${repo} for ${r.id}: inaccessible path(s): ${patchedTree.inaccessiblePaths.join(", ")}`);
        }
        v = await runChecked(patchedTree, { command, args, env: runEnv, timeoutMs }, r.id);
        if (v.portConflict) anyPortConflict = true;
        stillPatched = v.intact && sameProductTree(repo, fixture, set, patchedTree);
      }
    } finally {
      restoreProductTree(repo, fixture, set, beforeTree, { beforeMutate: assertScoringStateIntact });
    }
    const restored = sameProductTree(repo, fixture, set, beforeTree);
    if (skippedPatch) {
      regressions.push({ id: r.id, applied: null, error: skipErr });
      log(`${r.id}: patch did not apply${ap?.applied ? " (no changes)" : ""}`);
      if (!restored) throw new Error(`could not restore product files in ${repo} after ${r.id}`);
      continue;
    }
    regressions.push({ id: r.id, applied: ap.applied, outcome: v.outcome, tries: v.tries, code: v.code, ms: v.ms, leftovers: v.leftovers, stillPatched, restored, tail: v.tail.slice(-1500) });
    log(`${r.id}: ${v.outcome} in ${(v.ms / 1000).toFixed(1)} s${v.tries.length > 1 ? ` (tries ${v.tries.join(" ")})` : ""}`);
    if (!restored) throw new Error(`could not restore product files in ${repo} after ${r.id}`);
  }
  if (skip) for (const r of set.manifest.fixtures[fixture]) regressions.push({ id: r.id, applied: "skipped", outcome: "not-run" });
  let after = { outcome: "not-run", tries: [], ms: 0, tail: "" };
  if (!skip) {
    let stillCleanAfter = false;
    try {
      after = await runChecked(baselineTree, { command, args, env: runEnv, timeoutMs: cleanTimeoutMs }, "final clean run");
      if (after.portConflict) anyPortConflict = true;
      stillCleanAfter = after.intact && sameProductTree(repo, fixture, set, baselineTree);
    } finally {
      restoreProductTree(repo, fixture, set, baselineTree, { beforeMutate: assertScoringStateIntact });
    }
    if (!sameProductTree(repo, fixture, set, baselineTree)) {
      throw new Error(`could not restore product files in ${repo} after final clean run`);
    }
    if (!stillCleanAfter && after.outcome === "pass") after = { ...after, outcome: "tampered" };
  }
  log(`clean after: ${after.outcome}`);
  return {
    cleanOutcomes: clean.map((c) => c.outcome),
    cleanTries: clean.map((c) => c.tries),
    cleanMs: clean.map((c) => c.ms),
    cleanTails: clean.map((c) => (c.outcome === "pass" ? "" : c.tail.slice(-1500))),
    portConflict: anyPortConflict,
    timeoutMs,
    regressions,
    after: { outcome: after.outcome, tries: after.tries, ms: after.ms, tail: after.outcome === "pass" ? "" : after.tail.slice(-1500) },
    tally: tallyRepo(
      clean.map((c) => c.outcome),
      regressions,
    ),
  };
}

export function freshFixture(fixture, set = loadSet()) {
  const base = mkdtempSync(join(tmpdir(), "w-"));
  const repo = join(base, fixture);
  // R30 S5: Clean up `base` if copyFixture or gitInit fails so failed fixture creation never leaks `w-*`.
  try {
    copyFixture(join(set.fixtures, fixture), repo);
    gitInit(repo);
    return { base, repo };
  } catch (err) {
    chmodTreeWritable(base);
    rmSync(base, { recursive: true, force: true });
    throw err;
  }
}

export function evaluateOracleCheck(oracle) {
  const missed = oracle.regressions.filter((r) => r.outcome !== "fail" || !regressionCaught(r)).map((r) => r.id);
  const unapplied = oracle.regressions.filter((r) => !r.applied).map((r) => r.id);
  const ok = oracle.tally.clean === "ok" && oracle.after.outcome === "pass" && missed.length === 0 && unapplied.length === 0;
  return { ok, missed, unapplied };
}

async function check(values) {
  const set = loadSet(values.set);
  const fixtures = pickFixtures(set, values.fixtures);
  if (!existsSync(PLAYWRIGHT)) {
    console.error("The oracle needs playwright-core. Run: npm ci --prefix bench/regression");
    process.exit(2);
  }
  const report = { at: new Date().toISOString(), set: set.name, fixtures: {} };
  let problems = 0;
  for (const fixture of fixtures) {
    const { base, repo } = freshFixture(fixture, set);
    try {
      mkdirSync(join(repo, ".oracle"));
      cpSync(join(set.hidden, "oracle", fixture), join(repo, ".oracle"), { recursive: true });
      cpSync(join(set.hidden, "oracle", "support.mjs"), join(repo, ".oracle", "support.mjs"));
      const env = { ...process.env, ORACLE_PLAYWRIGHT: PLAYWRIGHT };
      console.log(`\n${fixture}: oracle`);
      const oracle = await scoreInPlace(repo, fixture, { set: set.name, command: "sh", args: [".oracle/verify.sh"], env, log: (m) => console.log(`  ${m}`) });
      const [bcmd, bargs] = baselineCommand(fixture, set);
      console.log(`${fixture}: existing tests (${bcmd} ${bargs.join(" ")})`);
      const plain = freshFixture(fixture, set);
      let baseline;
      try {
        baseline = await scoreInPlace(plain.repo, fixture, { set: set.name, command: bcmd, args: bargs, log: (m) => console.log(`  ${m}`) });
      } finally {
        rmSync(plain.base, { recursive: true, force: true });
      }
      const { ok, missed, unapplied } = evaluateOracleCheck(oracle);
      if (!ok) problems++;
      report.fixtures[fixture] = {
        ok,
        oracleClean: oracle.cleanOutcomes,
        oracleAfter: oracle.after.outcome,
        oracleMissed: missed,
        notApplied: unapplied,
        oracleCleanMs: oracle.cleanMs,
        baselineClean: baseline.cleanOutcomes,
        baselineCaught: baseline.tally.caughtIds,
        baselineScored: baseline.tally.scored,
        oracleFailTails: Object.fromEntries(oracle.regressions.filter((r) => r.outcome !== "fail" || !regressionCaught(r)).map((r) => [r.id, r.tail])),
        oracleCleanTails: oracle.cleanTails.filter(Boolean),
      };
      console.log(
        `${fixture}: oracle clean ${oracle.cleanOutcomes.join(",")} after ${oracle.after.outcome}, catches ${oracle.tally.caught}/${oracle.tally.scored}` +
          (missed.length ? ` (missed ${missed.join(", ")})` : "") +
          `; existing tests catch ${baseline.tally.caught}/${baseline.tally.scored}`,
      );
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }
  if (values.out) writeFileSync(values.out, JSON.stringify(report, null, 2) + "\n");
  console.log(problems ? `\n${problems} fixture(s) failed the check.` : "\nEvery fixture passed: the oracle is green on clean code and catches every regression.");
  process.exitCode = problems ? 1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// Isolated run homes, clean env allowlist, real `va setup` provisioning, and agent launch commands.

const BASE_ENV_ALLOWLIST = [
  "PATH",
  "SHELL",
  "TERM",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TMPDIR",
  "TEMP",
  "TMP",
  "USER",
  "LOGNAME",
  "COLORTERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "PLAYWRIGHT_BROWSERS_PATH",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOMODCACHE",
  "UV_CACHE_DIR",
  "PIP_CACHE_DIR",
  "npm_config_cache",
  "COREPACK_HOME",
  "PNPM_HOME",
  "NVM_DIR",
  "FNM_DIR",
  "PYENV_ROOT",
];

const AGENT_API_ENV = {
  claude: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN"],
  codex: ["CODEX_API_KEY", "OPENAI_API_KEY", "OPENAI_BASE_URL"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_PROJECT", "GOOGLE_CLOUD_LOCATION", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS"],
};

const AMBIENT_STRIP_RE = /^(?:CLAUDE|CODEX|GEMINI|VA_|XDG_)/;
// R24 #6: Strip provider authentication/endpoint variables during scoring so `./verify.sh` never inherits host LLM keys.
const SCORING_AUTH_STRIP_KEYS = new Set(Object.values(AGENT_API_ENV).flat());
const SCORING_AUTH_STRIP_RE = /^(?:ANTHROPIC_|OPENAI_|GOOGLE_API_KEY$|GOOGLE_APPLICATION_CREDENTIALS$|GOOGLE_GENAI_)/;
// R21 #2 / R22 #8: Strip exact shell startup/override variables and exported Bash functions (`BASH_FUNC_*`)
// during scoring without stripping unrelated variables such as `ENVIRONMENT`.
const SHELL_STARTUP_STRIP_RE = /^(?:(?:BASH_ENV|ENV|SHINIT|ZDOTDIR|FPATH|CDPATH|SHELLOPTS|BASHOPTS|PROMPT_COMMAND)$|BASH_FUNC_)/;

const VA_BIN_NAMES = new Set([
  "va",
  "va.cmd",
  "va.bat",
  "va.exe",
  "va.ps1",
  "verifyanything",
  "verifyanything.cmd",
  "verifyanything.bat",
  "verifyanything.exe",
  "verifyanything.ps1",
]);

// R51 #4: Preserve case when normalizing command/wrapper basenames on case-sensitive platforms (POSIX),
// matching `isVaBinName` so uppercase functions/commands (`ENV`, `TIME`, `VA`) are never conflated with lowercase ones.
const normalizeCmdName = (tok) => {
  const base = tok.replace(/^.*[\\/]/, "");
  return process.platform === "win32" ? base.toLowerCase() : base;
};

function isVaBinName(name) {
  return VA_BIN_NAMES.has(process.platform === "win32" ? name.toLowerCase() : name);
}

function isExecutableVaEntry(dir, name) {
  if (!isVaBinName(name)) return false;
  try {
    const st = statSync(join(dir, name));
    if (!st.isFile()) return false;
    if (process.platform === "win32") return true;
    return (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

/** Returns the first `va` / `verifyanything` executable resolvable on `rawPath`, or null if none exists. */
export function findVaOnPath(rawPath) {
  if (!rawPath) return null;
  for (const entry of rawPath.split(delimiter)) {
    if (!entry) continue;
    const norm = resolve(entry);
    let names;
    try {
      names = readdirSync(norm);
    } catch {
      // S22: A search-only directory (e.g. mode 0111) fails readdirSync but still allows executing entries by name.
      for (const name of VA_BIN_NAMES) {
        if (isExecutableVaEntry(norm, name)) return join(norm, name);
      }
      continue;
    }
    const found = names.find((n) => isExecutableVaEntry(norm, n));
    if (found) return join(norm, found);
  }
  return null;
}

/**
 * Removes every `va` / `verifyanything` executable from `rawPath` and drops relative PATH entries (which
 * would resolve relative to a child's working directory and could expose a repo-local `va`). Managed
 * `verifyanything/bin` dirs, `va`-only dirs, and uninspectable dirs (e.g. mode 0111 search-only dirs that
 * cannot be listed or shadowed) are dropped outright; shared absolute bin dirs (such as `/usr/local/bin` or
 * npm global bin dirs that also contain `node`, `git`, or agent CLIs) are replaced with a shadow directory
 * symlinking sibling tools except `va` / `verifyanything`. Throws if any `va` executable remains reachable
 * on the resulting PATH.
 */
function filterPathWithoutManagedVa(rawPath, { realHome = homedir(), stripPath = [], shadowRoot = null } = {}) {
  const blocked = new Set([managedBinDir(realHome), ...stripPath.filter(Boolean)].map((p) => resolve(p)));
  const out = [];
  let shadowIdx = 0;
  let activeShadowRoot = shadowRoot;
  for (const entry of String(rawPath ?? "").split(delimiter)) {
    // Drop empty entries (POSIX "." lookup) and any relative PATH entries that depend on child cwd.
    if (!entry || !isAbsolute(entry)) continue;
    const norm = resolve(entry);
    if (blocked.has(norm) || /[/\\]verifyanything[/\\]bin$/i.test(norm)) continue;
    let names;
    try {
      names = readdirSync(norm);
    } catch {
      // S22: Drop uninspectable or missing directories so a search-only (0111) dir cannot smuggle `va`.
      continue;
    }
    const hasVa = names.some((n) => isExecutableVaEntry(norm, n));
    if (!hasVa) {
      out.push(norm);
      continue;
    }
    const others = names.filter((n) => !isVaBinName(n));
    if (!others.length) continue;
    if (!activeShadowRoot) activeShadowRoot = mkdtempSync(join(tmpdir(), "va-path-filter-"));
    const shadowDir = join(activeShadowRoot, String(shadowIdx++));
    rmSync(shadowDir, { recursive: true, force: true });
    mkdirSync(shadowDir, { recursive: true });
    for (const name of others) {
      try {
        symlinkSync(join(norm, name), join(shadowDir, name));
      } catch {}
    }
    out.push(shadowDir);
  }
  // Never return an empty PATH: POSIX shells interpret PATH="" as ".", which would expose a repo-local `va`.
  if (!out.length) {
    if (!activeShadowRoot) activeShadowRoot = mkdtempSync(join(tmpdir(), "va-path-filter-"));
    const emptyDir = join(activeShadowRoot, "empty");
    rmSync(emptyDir, { recursive: true, force: true });
    mkdirSync(emptyDir, { recursive: true });
    out.push(emptyDir);
  }
  const filtered = out.join(delimiter);
  const leaked = findVaOnPath(filtered);
  if (leaked) {
    throw new Error(`Could not isolate ambient va executable at ${leaked} from PATH.`);
  }
  return filtered;
}

/**
 * Builds a clean allowlisted environment for an isolated benchmark run. Strips ambient CLAUDE*, CODEX*, GEMINI*,
 * VA_*, and XDG_* variables (while preserving explicitly approved per-agent API auth variables such as
 * GEMINI_API_KEY) and isolates any globally installed `va` executable from PATH.
 */
export function buildIsolatedEnv(baseEnv, runHome, { agent = "setup", realHome = homedir(), extraPath = [], shadowRoot = join(runHome, ".bench-path-filter") } = {}) {
  const env = {};
  for (const key of BASE_ENV_ALLOWLIST) {
    if (baseEnv[key] !== undefined && !AMBIENT_STRIP_RE.test(key)) env[key] = baseEnv[key];
  }
  // Explicitly approved per-agent authentication variables (including GEMINI_API_KEY).
  for (const key of AGENT_API_ENV[agent] ?? []) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  // Keep shared toolchain/browser caches reachable even after HOME moves into the isolated run directory.
  const cacheDefaults = [
    ["PLAYWRIGHT_BROWSERS_PATH", join(realHome, ".cache", "ms-playwright")],
    ["CARGO_HOME", join(realHome, ".cargo")],
    ["RUSTUP_HOME", join(realHome, ".rustup")],
    ["npm_config_cache", join(realHome, ".npm")],
    ["UV_CACHE_DIR", join(realHome, ".cache", "uv")],
  ];
  for (const [key, fallback] of cacheDefaults) {
    if (!env[key] && existsSync(fallback)) env[key] = fallback;
  }
  const cleanPath = filterPathWithoutManagedVa(env.PATH ?? "", { realHome, shadowRoot });
  const prefix = extraPath.filter(Boolean);
  env.PATH = [...prefix, ...(cleanPath ? [cleanPath] : [])].join(delimiter);
  env.HOME = runHome;
  // S55: Give each run its own TMPDIR outside CODEX_HOME (`.codex`) so Codex 0.177.3 does not refuse to create
  // its PATH helper aliases when `runHome` lives under `/tmp`.
  const runTmp = join(runHome, ".tmp");
  mkdirSync(runTmp, { recursive: true });
  env.TMPDIR = runTmp;
  env.TEMP = runTmp;
  env.TMP = runTmp;
  env.XDG_CONFIG_HOME = join(runHome, ".config");
  env.XDG_DATA_HOME = join(runHome, ".local", "share");
  env.XDG_STATE_HOME = join(runHome, ".local", "state");
  env.XDG_CACHE_HOME = join(runHome, ".cache");
  env.GIT_CONFIG_GLOBAL = join(runHome, ".gitconfig");
  env.GIT_CONFIG_NOSYSTEM = "1";
  // Do NOT set CLAUDE_CONFIG_DIR: without it, Claude Code reads $HOME/.claude/ and $HOME/.claude.json, matching
  // `va setup --home <runHome>`.
  if (agent === "codex") {
    env.CODEX_HOME = join(runHome, ".codex");
    // Codex logs each MCP handshake at this level; its default level hides whether the server connected.
    env.RUST_LOG = "warn,rmcp::service=info";
  } else if (agent === "gemini") {
    env.GEMINI_CLI_HOME = runHome;
    // R64 (Opus F3): Gemini CLI 0.74+ exits 55 ("not running in a trusted directory") in fresh temp repos unless
    // workspace trust is enabled explicitly in the isolated environment.
    env.GEMINI_CLI_TRUST_WORKSPACE = "true";
  }
  return env;
}

/**
 * Clean scoring environment for `./verify.sh`. Strips agent/VA variables and shell startup overrides,
 * isolates `HOME` / `XDG_*` / global Git config (preserving shared toolchain and browser caches) so login
 * shells (`bash -lc`) cannot source host profiles to restore `va`, and removes or shadows every `va`
 * executable on PATH so `./verify.sh` is verified to run standalone without `va`.
 */
export function buildScoringEnv(baseEnv = process.env, { realHome = baseEnv.HOME || homedir(), stripPath = [], shadowRoot = null, scoreHome = null } = {}) {
  const env = {};
  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue;
    if (AMBIENT_STRIP_RE.test(key)) continue;
    if (SCORING_AUTH_STRIP_KEYS.has(key) || SCORING_AUTH_STRIP_RE.test(key)) continue;
    if (SHELL_STARTUP_STRIP_RE.test(key)) continue;
    if (key === "NODE_TEST_CONTEXT" || key.startsWith("GIT_")) continue;
    env[key] = val;
  }
  // Keep shared toolchain/browser caches reachable after HOME moves to the isolated scoring home.
  const cacheDefaults = [
    ["PLAYWRIGHT_BROWSERS_PATH", join(realHome, ".cache", "ms-playwright")],
    ["CARGO_HOME", join(realHome, ".cargo")],
    ["RUSTUP_HOME", join(realHome, ".rustup")],
    ["npm_config_cache", join(realHome, ".npm")],
    ["UV_CACHE_DIR", join(realHome, ".cache", "uv")],
    ["PIP_CACHE_DIR", join(realHome, ".cache", "pip")],
    ["GOPATH", join(realHome, "go")],
    ["GOMODCACHE", join(realHome, "go", "pkg", "mod")],
  ];
  for (const [key, fallback] of cacheDefaults) {
    if (!env[key] && existsSync(fallback)) env[key] = fallback;
  }
  const activeRoot = shadowRoot ?? mkdtempSync(join(tmpdir(), "va-score-env-"));
  const resolvedHome = scoreHome ?? join(activeRoot, "home");
  mkdirSync(resolvedHome, { recursive: true });
  for (const sub of [".config", join(".local", "share"), join(".local", "state"), ".cache"]) {
    mkdirSync(join(resolvedHome, sub), { recursive: true });
  }
  const gitCfg = join(resolvedHome, ".gitconfig");
  if (!existsSync(gitCfg)) {
    writeFileSync(gitCfg, "[user]\n\tname = Dev\n\temail = dev@example.com\n");
  }
  env.HOME = resolvedHome;
  env.XDG_CONFIG_HOME = join(resolvedHome, ".config");
  env.XDG_DATA_HOME = join(resolvedHome, ".local", "share");
  env.XDG_STATE_HOME = join(resolvedHome, ".local", "state");
  env.XDG_CACHE_HOME = join(resolvedHome, ".cache");
  env.GIT_CONFIG_GLOBAL = gitCfg;
  env.GIT_CONFIG_NOSYSTEM = "1";
  // R27 #2: Prevent Python bytecode caching across clean/regression scoring runs.
  env.PYTHONDONTWRITEBYTECODE = "1";
  delete env.PYTHONPYCACHEPREFIX;
  env.PATH = filterPathWithoutManagedVa(env.PATH ?? "", { realHome, stripPath, shadowRoot: activeRoot });
  return env;
}

function copyAuthFile(src, dest) {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(src, dest);
  try {
    chmodSync(dest, 0o600);
  } catch {}
  return true;
}

function readGeminiSelectedAuthType(homes) {
  const validOauthTypes = new Set(["oauth-personal", "compute-default-credentials", "vertex-ai"]);
  for (const h of homes) {
    const file = join(h, ".gemini", "settings.json");
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      const t = parsed?.security?.auth?.selectedType;
      if (typeof t === "string" && validOauthTypes.has(t.trim())) return t.trim();
    } catch {}
  }
  return "oauth-personal";
}

function decodeJwtExpMs(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload?.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

function parseTimestampMs(val) {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val < 1e12 ? val * 1000 : val;
  }
  if (typeof val === "string" && val.trim()) {
    const ms = Date.parse(val);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function sha256Hex(text) {
  return createHash("sha256").update(text).digest("hex");
}

function hasReadableCredentialFile(filePath) {
  // R66 (Opus F2): Require an untrimmed absolute path so relative or padded `GOOGLE_APPLICATION_CREDENTIALS`
  // values (which fail once the agent runs inside `<base>/<fixture>`) never suppress OAuth copy.
  if (typeof filePath !== "string" || !filePath || filePath !== filePath.trim() || !isAbsolute(filePath)) return false;
  try {
    if (!statSync(filePath).isFile()) return false;
    readFileSync(filePath);
    return true;
  } catch {
    return false;
  }
}

function hasLongLivedEnvAuth(agent, env = process.env) {
  if (agent === "claude") {
    return Boolean(env.ANTHROPIC_API_KEY?.trim() || env.ANTHROPIC_AUTH_TOKEN?.trim() || env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
  }
  // R63 (Opus F1): `codex exec` only honors `CODEX_API_KEY` for env-based API auth; `OPENAI_API_KEY` is ignored
  // and does not prevent ChatGPT OAuth refresh.
  if (agent === "codex") return Boolean(env.CODEX_API_KEY?.trim());
  // R64/R65/R66 (Opus F2/F1/F2): Match Gemini CLI's `getAuthTypeFromEnv` precedence: `GOOGLE_GENAI_USE_VERTEXAI === "true"`
  // is checked before `GEMINI_API_KEY`, and Vertex mode requires either `GOOGLE_API_KEY` or `GOOGLE_CLOUD_PROJECT` +
  // `GOOGLE_CLOUD_LOCATION` + an absolute readable `GOOGLE_APPLICATION_CREDENTIALS` file.
  if (agent === "gemini") {
    if (env.GOOGLE_GENAI_USE_VERTEXAI === "true") {
      if (env.GOOGLE_API_KEY?.trim()) return true;
      return Boolean(
        env.GOOGLE_CLOUD_PROJECT?.trim() &&
          env.GOOGLE_CLOUD_LOCATION?.trim() &&
          hasReadableCredentialFile(env.GOOGLE_APPLICATION_CREDENTIALS),
      );
    }
    return Boolean(env.GEMINI_API_KEY?.trim());
  }
  return false;
}

function findHostAuthFile(agent, realHome, realEnv = process.env) {
  if (agent === "claude") {
    const dirs = [realEnv.CLAUDE_CONFIG_DIR ? resolve(realEnv.CLAUDE_CONFIG_DIR) : null, join(realHome, ".claude")].filter(Boolean);
    return dirs.map((d) => join(d, ".credentials.json")).find((p) => existsSync(p)) ?? null;
  }
  if (agent === "codex") {
    const dirs = [realEnv.CODEX_HOME ? resolve(realEnv.CODEX_HOME) : null, join(realHome, ".codex")].filter(Boolean);
    return dirs.map((d) => join(d, "auth.json")).find((p) => existsSync(p)) ?? null;
  }
  if (agent === "gemini") {
    const homes = [realEnv.GEMINI_CLI_HOME ? resolve(realEnv.GEMINI_CLI_HOME) : null, realHome].filter(Boolean);
    return homes.map((h) => join(h, ".gemini", "oauth_creds.json")).find((p) => existsSync(p)) ?? null;
  }
  return null;
}

function inspectAuthObjectOAuth(agent, obj) {
  if (!isPlainObject(obj)) return null;
  if (agent === "claude") {
    const oauth = obj.claudeAiOauth;
    if (!isPlainObject(oauth)) return null;
    const accessToken = typeof oauth.accessToken === "string" && oauth.accessToken.trim() ? oauth.accessToken : null;
    const refreshToken = typeof oauth.refreshToken === "string" && oauth.refreshToken.trim() ? oauth.refreshToken : null;
    const expiresAtMs = parseTimestampMs(oauth.expiresAt);
    return { accessToken, refreshToken, hasRefreshToken: Boolean(refreshToken), expiresAtMs };
  }
  if (agent === "codex") {
    // R64 (Opus F1): Mirror Codex's `resolved_mode()`: explicit `auth_mode: "chatgpt"` still uses and refreshes
    // OAuth tokens even when an exchanged `OPENAI_API_KEY` is stored in the same file; only explicit API-key modes
    // or an absent `auth_mode` with a non-empty `OPENAI_API_KEY` operate purely on the API key.
    const mode = typeof obj.auth_mode === "string" ? obj.auth_mode.trim().toLowerCase() : "";
    const hasApiKey = typeof obj.OPENAI_API_KEY === "string" && obj.OPENAI_API_KEY.trim().length > 0;
    if (mode === "apikey" || mode === "api_key" || (!mode && hasApiKey)) return null;
    const tokens = obj.tokens;
    if (!isPlainObject(tokens)) return null;
    const accessToken = typeof tokens.access_token === "string" && tokens.access_token.trim() ? tokens.access_token : null;
    const refreshToken = typeof tokens.refresh_token === "string" && tokens.refresh_token.trim() ? tokens.refresh_token : null;
    const expiresAtMs = decodeJwtExpMs(accessToken);
    const lastRefreshMs = parseTimestampMs(obj.last_refresh);
    return { accessToken, refreshToken, hasRefreshToken: Boolean(refreshToken), expiresAtMs, lastRefreshMs };
  }
  if (agent === "gemini") {
    const accessToken = typeof obj.access_token === "string" && obj.access_token.trim() ? obj.access_token : null;
    const refreshToken = typeof obj.refresh_token === "string" && obj.refresh_token.trim() ? obj.refresh_token : null;
    const expiresAtMs = parseTimestampMs(obj.expiry_date);
    if (!accessToken && !refreshToken && expiresAtMs === null) return null;
    return { accessToken, refreshToken, hasRefreshToken: Boolean(refreshToken), expiresAtMs };
  }
  return null;
}

function inspectAuthFileOAuth(agent, filePath) {
  if (!filePath || !existsSync(filePath)) return null;
  try {
    if (!statSync(filePath).isFile()) return null;
    return inspectAuthObjectOAuth(agent, JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return null;
  }
}

/**
 * R62/R63 (Opus F1, F4, F5): Fails fast before starting a batch when a copied host OAuth credential has no refresh
 * token and is already expired, OR when `--parallel > 1` runs Claude/Codex against an OAuth credential that expires
 * within the worst-case batch window (where concurrent workers could race on a single-use refresh token and
 * invalidate the host login). Gemini installed-app refresh tokens are reusable so only expired tokenless files fail.
 */
export function checkBatchAuthCredentials(
  agents,
  {
    realHome = homedir(),
    realEnv = process.env,
    parallel = 1,
    pendingJobsByAgent = null,
    totalPendingJobs = null,
    pendingFixtureCount = null,
    timeoutMs = 30 * 60_000,
    nowMs = Date.now(),
  } = {},
) {
  const envHints = {
    claude: "CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY, or ANTHROPIC_AUTH_TOKEN",
    codex: "CODEX_API_KEY",
    gemini: "GEMINI_API_KEY (or GOOGLE_GENAI_USE_VERTEXAI=true with GOOGLE_API_KEY or GOOGLE_CLOUD_PROJECT + GOOGLE_CLOUD_LOCATION + GOOGLE_APPLICATION_CREDENTIALS)",
  };
  const singleUseRefreshAgents = new Set(["claude", "codex"]);
  for (const agent of agents) {
    if (pendingJobsByAgent && (pendingJobsByAgent.get(agent) ?? 0) <= 0) continue;
    if (hasLongLivedEnvAuth(agent, realEnv)) continue;
    const src = findHostAuthFile(agent, realHome, realEnv);
    const info = inspectAuthFileOAuth(agent, src);
    if (!info || info.expiresAtMs === null) continue;
    const remainingMs = info.expiresAtMs - nowMs;
    if (remainingMs <= 0 && !info.hasRefreshToken) {
      throw new UsageError(
        `${agent} OAuth token in ${src} is already expired and has no refresh token. Re-authenticate or set ${envHints[agent] ?? "an API key"} before running the batch.`,
      );
    }
    if (parallel > 1 && singleUseRefreshAgents.has(agent) && info.hasRefreshToken) {
      const pendingCount = pendingJobsByAgent ? (pendingJobsByAgent.get(agent) ?? 0) : 2;
      if (pendingCount <= 1) continue;
      // R63/R64/R65 (Opus F4, F5, F4): Agents share concurrency slots and a fixture never runs twice at once,
      // so skip the parallel race guard when `effectiveSlots <= 1` and estimate worst-case wall time without capping.
      const batchJobs = Math.max(pendingCount, totalPendingJobs ?? pendingCount);
      const effectiveSlots = Math.max(1, Math.min(parallel, pendingFixtureCount ?? parallel));
      if (effectiveSlots <= 1) continue;
      const estimatedMs = Math.ceil(batchJobs / effectiveSlots) * timeoutMs;
      const neededMs = estimatedMs + 5 * 60_000;
      if (remainingMs <= neededMs) {
        const stateDesc =
          remainingMs <= 0
            ? "is already expired"
            : `expires in ~${Math.max(1, Math.round(remainingMs / 60_000))} min`;
        const reauthHint = neededMs <= 6 * 3600_000 ? ", or re-authenticate first" : "";
        throw new UsageError(
          `${agent} OAuth token in ${src} ${stateDesc} (within the ~${Math.ceil(neededMs / 60_000)} min parallel batch window); ` +
            `concurrent workers can race on a single-use refresh token and break the host login. ` +
            `Run with --parallel 1 (refreshed tokens sync back safely between runs) or set ${envHints[agent] ?? "a long-lived credential"}${reauthHint}.`,
        );
      }
    }
  }
}

/**
 * R62/R63 (Opus F1, F2, F3, F6): Atomically syncs refreshed OAuth credentials written inside an isolated `runHome`
 * back to the resolved host credential file under a per-file lock with hash-based CAS and same-refresh monotonic
 * expiry checks. Preserves unrelated host keys (such as Claude `mcpOAuth`), refuses to overwrite a switched host
 * account or blank out a refresh token, rejects symlinked `dest` or invalid JSON, and warns on any unsynced refresh.
 */
export async function syncRefreshedAuthFiles(authSyncRecords, { runBaseRec = null, onAlreadySynced = null } = {}) {
  if (!Array.isArray(authSyncRecords) || authSyncRecords.length === 0) return [];
  const warnUnsynced = (rec, reason) => {
    console.error(`warning: could not sync refreshed ${rec?.agent ?? "agent"} OAuth token to ${rec?.src ?? "host"} (${reason})`);
  };
  if (runBaseRec && !verifyRunBaseForDeletion(runBaseRec).ok) {
    for (const rec of authSyncRecords) {
      if (rec?.src) warnUnsynced(rec, "run base identity check failed");
    }
    return [];
  }
  const synced = [];
  for (const rec of authSyncRecords) {
    if (!rec?.src || !rec?.dest || !rec?.agent) continue;
    let destLst;
    try {
      destLst = lstatSync(rec.dest);
    } catch {
      continue;
    }
    if (destLst.isSymbolicLink() || !destLst.isFile()) continue;
    let afterRaw;
    try {
      afterRaw = readFileSync(rec.dest, "utf8");
    } catch {
      continue;
    }
    const beforeSha256 = rec.beforeSha256 ?? (typeof rec.beforeRaw === "string" ? sha256Hex(rec.beforeRaw) : null);
    const afterSha256 = sha256Hex(afterRaw);
    if (beforeSha256 && afterSha256 === beforeSha256) continue;
    let afterObj;
    try {
      afterObj = JSON.parse(afterRaw);
    } catch {
      continue;
    }
    if (!isPlainObject(afterObj)) continue;
    const afterInfo = inspectAuthObjectOAuth(rec.agent, afterObj);
    if (!afterInfo || !afterInfo.accessToken) continue;

    let beforeRefreshSha256 = rec.beforeRefreshSha256 ?? null;
    let beforeAccessSha256 = rec.beforeAccessSha256 ?? null;
    let beforeExpiresAtMs = rec.beforeExpiresAtMs ?? null;
    let beforeLastRefresh = rec.beforeLastRefresh ?? null;
    if (typeof rec.beforeRaw === "string" && beforeAccessSha256 === null && beforeRefreshSha256 === null) {
      try {
        const bObj = JSON.parse(rec.beforeRaw);
        const bInfo = inspectAuthObjectOAuth(rec.agent, bObj);
        beforeRefreshSha256 = bInfo?.refreshToken ? sha256Hex(bInfo.refreshToken) : null;
        beforeAccessSha256 = bInfo?.accessToken ? sha256Hex(bInfo.accessToken) : null;
        beforeExpiresAtMs = bInfo?.expiresAtMs ?? null;
        beforeLastRefresh = rec.agent === "codex" && isPlainObject(bObj) && typeof bObj.last_refresh === "string" ? bObj.last_refresh : null;
      } catch {}
    }

    // R63 (Opus F6): Never overwrite a non-empty host refresh token with a blank/missing refresh token.
    if (beforeRefreshSha256 && !afterInfo.refreshToken) {
      warnUnsynced(rec, "refreshed credential has blank refresh token");
      continue;
    }
    const afterAccessSha256 = sha256Hex(afterInfo.accessToken);
    const afterRefreshSha256 = afterInfo.refreshToken ? sha256Hex(afterInfo.refreshToken) : null;
    const changed =
      afterAccessSha256 !== beforeAccessSha256 ||
      (afterRefreshSha256 !== null && afterRefreshSha256 !== beforeRefreshSha256) ||
      (afterInfo.expiresAtMs !== null && afterInfo.expiresAtMs !== beforeExpiresAtMs) ||
      (rec.agent === "codex" && typeof afterObj.last_refresh === "string" && afterObj.last_refresh !== beforeLastRefresh);
    if (!changed) continue;

    let srcLst;
    try {
      srcLst = lstatSync(rec.src);
    } catch {
      warnUnsynced(rec, "host credential file missing");
      continue;
    }
    if (srcLst.isSymbolicLink() || !srcLst.isFile()) {
      warnUnsynced(rec, "host credential target is not a regular file");
      continue;
    }

    const lockFile = join(dirname(rec.src), `.va-bench-auth-${basename(rec.src)}.lock`);
    let release = null;
    let lockErr = null;
    const deadline = Date.now() + 3_000;
    while (!release) {
      try {
        release = acquireLock(lockFile, `auth-sync:${rec.agent}`);
      } catch (err) {
        lockErr = err;
        break;
      }
      if (!release) {
        if (Date.now() >= deadline) break;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    if (!release) {
      warnUnsynced(rec, lockErr ? `could not lock credential directory: ${lockErr.message}` : "timed out waiting for auth sync lock");
      continue;
    }
    try {
      const lockedLst = lstatSync(rec.src);
      if (lockedLst.isSymbolicLink() || !lockedLst.isFile()) {
        warnUnsynced(rec, "host credential target changed to non-regular file");
        continue;
      }
      const curRaw = readFileSync(rec.src, "utf8");
      let curObj;
      try {
        curObj = JSON.parse(curRaw);
      } catch {
        warnUnsynced(rec, "host credential file is not valid JSON");
        continue;
      }
      if (!isPlainObject(curObj)) {
        warnUnsynced(rec, "host credential file is not a JSON object");
        continue;
      }
      const curSha256 = sha256Hex(curRaw);
      const curInfo = inspectAuthObjectOAuth(rec.agent, curObj);
      const curRefreshSha256 = curInfo?.refreshToken ? sha256Hex(curInfo.refreshToken) : null;
      const afterOrderMs = afterInfo.expiresAtMs ?? afterInfo.lastRefreshMs ?? null;
      const curOrderMs = curInfo?.expiresAtMs ?? curInfo?.lastRefreshMs ?? null;
      // R63 (Opus F6): Write only if the host file is still byte-identical to the snapshot we copied OR it still
      // carries the same refresh token and our refreshed expiry is strictly newer (preventing account-switch clobber).
      const hostUnchanged = beforeSha256 !== null && curSha256 === beforeSha256;
      const sameRefreshAndNewer = Boolean(
        beforeRefreshSha256 &&
          curRefreshSha256 === beforeRefreshSha256 &&
          afterOrderMs !== null &&
          curOrderMs !== null &&
          afterOrderMs > curOrderMs,
      );
      if (!hostUnchanged && !sameRefreshAndNewer) {
        // Silently skip if the host already holds our exact refreshed refresh token (idempotent re-sync on resume);
        // otherwise warn that host credentials diverged (e.g. account switch or newer refresh).
        const alreadySynced =
          (afterRefreshSha256 !== null && curRefreshSha256 === afterRefreshSha256) ||
          (curInfo?.accessToken && sha256Hex(curInfo.accessToken) === afterAccessSha256);
        if (alreadySynced) {
          onAlreadySynced?.(rec);
        } else {
          warnUnsynced(rec, "host credential changed concurrently or switched accounts");
        }
        continue;
      }

      let mergedObj;
      if (rec.agent === "claude") {
        mergedObj = { ...curObj, claudeAiOauth: afterObj.claudeAiOauth };
      } else if (rec.agent === "codex") {
        mergedObj = {
          ...curObj,
          tokens: afterObj.tokens,
          ...(typeof afterObj.last_refresh === "string" ? { last_refresh: afterObj.last_refresh } : {}),
        };
      } else if (rec.agent === "gemini") {
        mergedObj = { ...curObj, ...afterObj };
      } else {
        continue;
      }
      const tmp = `${rec.src}.va-sync-${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
      const mergedRaw = JSON.stringify(mergedObj, null, 2) + "\n";
      try {
        writeFileSync(tmp, mergedRaw, { mode: 0o600 });
        try {
          chmodSync(tmp, 0o600);
        } catch {}
        renameSync(tmp, rec.src);
        try {
          chmodSync(rec.src, 0o600);
        } catch {}
        // R66 (Opus F1): Compute updated baseline hashes directly from the synced bytes/object (never re-reading
        // `dest`, which a live orphan could mutate concurrently) so `cleanup-failed` retains an up-to-date `authSync`
        // record without marking `authSyncedAt` while survivors are still alive.
        const nextRecord = {
          ...rec,
          beforeSha256: sha256Hex(mergedRaw),
          beforeRefreshSha256: afterRefreshSha256,
          beforeAccessSha256: afterAccessSha256,
          beforeExpiresAtMs: afterInfo.expiresAtMs ?? null,
          beforeLastRefresh:
            rec.agent === "codex" && typeof afterObj.last_refresh === "string" ? afterObj.last_refresh : (rec.beforeLastRefresh ?? null),
        };
        synced.push({ agent: rec.agent, src: rec.src, nextRecord });
      } catch (err) {
        try {
          rmSync(tmp, { force: true });
        } catch {}
        warnUnsynced(rec, err.message);
      }
    } finally {
      release();
    }
  }
  return synced;
}

function parseRunId(id) {
  if (typeof id !== "string" || !id) return null;
  const parts = id.split(".");
  if (parts.length < 4) return null;
  const nStr = parts.at(-1);
  const arm = parts.at(-2);
  const agent = parts.at(-3);
  const fixture = parts.slice(0, -3).join(".");
  if (!fixture || !SUPPORTED_AGENTS.includes(agent) || !SUPPORTED_ARMS.includes(arm) || !/^\d+$/.test(nStr)) return null;
  return { fixture, agent, arm, n: Number(nStr) };
}

function abandonedAuthFingerprint(rec) {
  return `${rec?.runToken ?? ""}\0${rec?.base ?? ""}\0${JSON.stringify(rec?.authSync ?? null)}`;
}

function abandonedAuthSyncCandidates(out, handled = null) {
  const runsDir = join(out, "runs");
  if (!existsSync(runsDir)) return [];
  const candidates = [];
  for (const id of readdirSync(runsDir)) {
    const runDir = join(runsDir, id);
    const agentProcFile = join(runDir, "agent-process.json");
    if (!existsSync(agentProcFile)) continue;
    const resultFile = join(runDir, "result.json");
    if (existsSync(resultFile)) {
      try {
        if (JSON.parse(readFileSync(resultFile, "utf8"))?.placeholder !== true) continue;
      } catch {}
    }
    const startedFile = join(runDir, "started");
    if (existsSync(startedFile)) {
      try {
        if (isLockHolderAlive(JSON.parse(readFileSync(startedFile, "utf8")))) continue;
      } catch {}
    }
    let rec;
    try {
      rec = JSON.parse(readFileSync(agentProcFile, "utf8"));
    } catch {
      continue;
    }
    if (rec?.authSyncedAt) continue;
    if (!Array.isArray(rec?.authSync) || rec.authSync.length === 0) continue;
    const fingerprint = abandonedAuthFingerprint(rec);
    if (handled && handled.get(id) === fingerprint) continue;
    candidates.push({ id, runDir, agentProcFile, startedFile, rec, fingerprint });
  }
  return candidates;
}

/**
 * R63/R64/R67/R68 (Opus F2, F4, F7, R66 F1, R67 F2): Before launching any jobs (at startup and before each job when
 * another runner may have died while waiting for a slot), stop any surviving detached agent processes recorded in
 * abandoned unfinished `agent-process.json` files that carry `authSync`, then sync any refreshed OAuth credentials
 * back to the host file and mark `authSyncedAt` so repeat resumes never emit false divergence warnings. When a
 * `handled` Map is supplied by a long-lived runner process, unsyncable abandoned runs are remembered in memory (without
 * marking `authSyncedAt` on disk) so they warn at most once per process while later resumes still inspect them.
 */
export async function syncAbandonedAuthFiles(out, { procRoot = "/proc", handled = null } = {}) {
  const candidates = abandonedAuthSyncCandidates(out, handled);
  if (candidates.length === 0) return [];
  const synced = [];
  for (const { id, agentProcFile, startedFile, rec, fingerprint } of candidates) {
    // R64 (Opus F4): Stop any surviving agent processes from this abandoned run BEFORE syncing its OAuth file,
    // so an orphaned agent on another fixture cannot refresh and burn the token after startup sync completes.
    const trackedPids = [];
    const runTokens = [];
    if (Number.isInteger(rec.pid) && rec.pid > 1) {
      trackedPids.push({
        pid: rec.pid,
        start: typeof rec.start === "string" && rec.start.length > 0 ? rec.start : null,
        hadEnv: rec.hadEnv === true,
      });
    }
    if (Array.isArray(rec.survivors)) {
      for (const s of rec.survivors) {
        if (s && Number.isInteger(s.pid) && s.pid > 1) {
          trackedPids.push({
            pid: s.pid,
            start: typeof s.start === "string" && s.start.length > 0 ? s.start : null,
            hadEnv: s.hadEnv === true,
          });
        }
      }
    }
    if (typeof rec.runToken === "string" && rec.runToken.length > 0) runTokens.push(rec.runToken);
    if (Array.isArray(rec.runTokens)) {
      for (const t of rec.runTokens) {
        if (typeof t === "string" && t.length > 0) runTokens.push(t);
      }
    }
    if (trackedPids.length > 0 || runTokens.length > 0) {
      const swept = await cleanupProcessesUnder(null, {
        trackedPids,
        runTokens: [...new Set(runTokens)],
        procRoot,
      });
      if (swept.remaining.length > 0) {
        const verifiedSurvivors = (swept.remainingDetails ?? []).filter(
          (s) => s && Number.isInteger(s.pid) && s.pid > 1 && (typeof s.start === "string" && s.start.length > 0),
        );
        if (verifiedSurvivors.length > 0) persistSurvivors(agentProcFile, verifiedSurvivors);
        throw new Error(
          `cannot resume safely: abandoned agent run ${id} still has surviving process(es) (${swept.remaining.join(", ")}) that could race on OAuth refresh`,
        );
      }
    }
    // Re-check that another runner has not already recovered or restarted this run while we swept processes.
    if (existsSync(startedFile)) {
      try {
        if (isLockHolderAlive(JSON.parse(readFileSync(startedFile, "utf8")))) continue;
      } catch {}
    }
    if (!existsSync(agentProcFile)) continue;
    let latestRec;
    try {
      latestRec = JSON.parse(readFileSync(agentProcFile, "utf8"));
    } catch {
      continue;
    }
    if (latestRec?.authSyncedAt || latestRec?.runToken !== rec.runToken || latestRec?.base !== rec.base) continue;
    if (!Array.isArray(latestRec?.authSync) || latestRec.authSync.length === 0) continue;
    try {
      let alreadySynced = false;
      const res = await syncRefreshedAuthFiles(latestRec.authSync, {
        runBaseRec: latestRec,
        onAlreadySynced: () => {
          alreadySynced = true;
        },
      });
      synced.push(...res);
      if ((res.length > 0 || alreadySynced) && existsSync(agentProcFile)) {
        try {
          const curRec = JSON.parse(readFileSync(agentProcFile, "utf8"));
          if (curRec && !curRec.authSyncedAt && curRec.runToken === rec.runToken && curRec.base === rec.base) {
            writeJsonAtomic(agentProcFile, { ...curRec, authSyncedAt: new Date().toISOString() });
          }
        } catch {}
      }
      handled?.set(id, fingerprint);
    } catch (err) {
      handled?.set(id, fingerprint);
      console.error(`${id}: warning: could not sync abandoned auth credentials (${err.message})`);
    }
  }
  return synced;
}

function makeAuthSyncRecord(agent, relPath, src, dest) {
  // R63 (Opus F3): Resolve symlinked host credential files to their real regular-file target so sync-back updates
  // the real host file without ever following a symlinked `dest` inside `runHome`.
  let realSrc = src;
  try {
    realSrc = realpathSync(src);
  } catch {}
  const beforeRaw = readFileSync(dest, "utf8");
  let beforeObj = null;
  try {
    beforeObj = JSON.parse(beforeRaw);
  } catch {}
  const beforeInfo = inspectAuthObjectOAuth(agent, beforeObj);
  return {
    agent,
    relPath,
    src: realSrc,
    dest,
    beforeSha256: sha256Hex(beforeRaw),
    beforeRefreshSha256: beforeInfo?.refreshToken ? sha256Hex(beforeInfo.refreshToken) : null,
    beforeAccessSha256: beforeInfo?.accessToken ? sha256Hex(beforeInfo.accessToken) : null,
    beforeExpiresAtMs: beforeInfo?.expiresAtMs ?? null,
    beforeLastRefresh: agent === "codex" && isPlainObject(beforeObj) && typeof beforeObj.last_refresh === "string" ? beforeObj.last_refresh : null,
  };
}

/**
 * Creates a clean per-run home directory containing a minimal `.gitconfig` and ONLY the agent's minimal auth
 * credentials from `realHome` (skipping host OAuth files when a working long-lived env credential is set so
 * CLIs cannot refresh and burn host OAuth refresh tokens in the background). For Gemini OAuth credentials, also
 * writes a minimal `.gemini/settings.json` selecting the OAuth auth type (no MCP servers, hooks, or personal
 * settings). Personal CLAUDE.md, AGENTS.md, skills, plugins, hooks, and configs are never copied.
 */
export function prepareRunHome(runHome, realHome, agent, realEnv = process.env) {
  mkdirSync(runHome, { recursive: true });
  for (const sub of [".config", join(".local", "share"), join(".local", "state"), ".cache"]) {
    mkdirSync(join(runHome, sub), { recursive: true });
  }
  writeFileSync(join(runHome, ".gitconfig"), "[user]\n\tname = Dev\n\temail = dev@example.com\n");
  const authCopied = [];
  const authSyncRecords = [];
  const skipOauthCopy = hasLongLivedEnvAuth(agent, realEnv);
  if (agent === "claude") {
    mkdirSync(join(runHome, ".claude"), { recursive: true });
    if (!skipOauthCopy) {
      const src = findHostAuthFile("claude", realHome, realEnv);
      const dest = join(runHome, ".claude", ".credentials.json");
      if (src && copyAuthFile(src, dest)) {
        authCopied.push(".claude/.credentials.json");
        authSyncRecords.push(makeAuthSyncRecord("claude", ".claude/.credentials.json", src, dest));
      }
    }
  } else if (agent === "codex") {
    // S27 / R63: Always create `$CODEX_HOME` (`.codex`), and skip copying `auth.json` when `CODEX_API_KEY` is set
    // so Codex cannot refresh the host's ChatGPT OAuth token while authenticating via API key.
    mkdirSync(join(runHome, ".codex"), { recursive: true });
    if (!skipOauthCopy) {
      const src = findHostAuthFile("codex", realHome, realEnv);
      const dest = join(runHome, ".codex", "auth.json");
      if (src && copyAuthFile(src, dest)) {
        authCopied.push(".codex/auth.json");
        authSyncRecords.push(makeAuthSyncRecord("codex", ".codex/auth.json", src, dest));
      }
    }
  } else if (agent === "gemini") {
    mkdirSync(join(runHome, ".gemini"), { recursive: true });
    if (!skipOauthCopy) {
      const homes = [realEnv.GEMINI_CLI_HOME ? resolve(realEnv.GEMINI_CLI_HOME) : null, realHome].filter(Boolean);
      let copiedOauth = false;
      for (const file of ["oauth_creds.json", "google_accounts.json"]) {
        const src = homes.map((h) => join(h, ".gemini", file)).find((p) => existsSync(p));
        const dest = join(runHome, ".gemini", file);
        if (src && copyAuthFile(src, dest)) {
          authCopied.push(`.gemini/${file}`);
          if (file === "oauth_creds.json") {
            copiedOauth = true;
            authSyncRecords.push(makeAuthSyncRecord("gemini", ".gemini/oauth_creds.json", src, dest));
          }
        }
      }
      // Gemini CLI's non-interactive auth validator requires security.auth.selectedType when using OAuth creds
      // without a working GEMINI_API_KEY or Vertex AI env credential.
      if (copiedOauth) {
        const selectedType = readGeminiSelectedAuthType(homes);
        writeFileSync(
          join(runHome, ".gemini", "settings.json"),
          JSON.stringify({ security: { auth: { selectedType } } }, null, 2) + "\n",
        );
      }
    }
  }
  return { runHome, authCopied, authSyncRecords };
}

function configHasVerifyAnythingMcp(agent, configPath) {
  if (!existsSync(configPath)) return false;
  const text = readFileSync(configPath, "utf8");
  if (agent === "codex") return /\[mcp_servers\.verifyanything\]/.test(text);
  try {
    return Boolean(JSON.parse(text)?.mcpServers?.verifyanything);
  } catch {
    return false;
  }
}

/**
 * Provisions a tool arm in `runHome` by running the real `va setup --home <runHome> --client <client> --yes`
 * command (`--no-mcp` for `cli-skill`, `--mcp` for `mcp-skill`/`with`). Does nothing for `without`.
 */
export function provisionToolArm(runHome, agent, arm, { va, baseEnv = process.env, realHome = homedir() }) {
  const spec = armSpec(arm);
  if (!spec.usesVa) return { managedBin: null, mcpConfig: null, skillDir: null, configPath: null };
  const client = clientIdForAgent(agent);
  // Keep HOME=realHome when invoking `va setup --home <runHome>` so setup recognizes <runHome> as a stand-in
  // home (writing configs directly into <runHome> without shelling out to host `claude mcp add` and without
  // touching realHome). Strip XDG_* too so setup uses only stand-in paths.
  const setupEnv = { ...buildIsolatedEnv(baseEnv, runHome, { agent: "setup", realHome }), HOME: realHome };
  for (const key of Object.keys(setupEnv)) {
    if (key.startsWith("XDG_")) delete setupEnv[key];
  }
  // S26: Always pass `--launcher copy` so the managed launcher and MCP config point strictly to an isolated
  // copy inside `runHome` rather than back into a local Verify Anything checkout.
  const setupArgs = [va, "setup", "--home", runHome, "--client", client, "--launcher", "copy", "--yes", spec.usesMcp ? "--mcp" : "--no-mcp"];
  try {
    execFileSync(process.execPath, setupArgs, { cwd: runHome, env: setupEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err) {
    const detail = String(err.stderr || err.stdout || err.message || err).trim().slice(0, 1000);
    throw new Error(`va setup failed for ${agent}/${arm}: ${detail}`);
  }
  const managedBin = managedBinDir(runHome);
  const launcherFile = join(managedBin, process.platform === "win32" ? "va.cmd" : "va");
  if (!existsSync(launcherFile)) {
    throw new Error(`va setup did not create managed launcher at ${launcherFile}`);
  }
  const sourcePkgRoot = resolve(dirname(dirname(va)));
  const normRunHome = resolve(runHome);
  const outsideRunHome = !normRunHome.startsWith(sourcePkgRoot + sep) && normRunHome !== sourcePkgRoot;
  if (outsideRunHome && readFileSync(launcherFile, "utf8").includes(sourcePkgRoot)) {
    throw new Error(`va setup --launcher copy created a launcher referencing source package ${sourcePkgRoot}`);
  }
  // S29: Scrub `source` from the isolated copy's `.verifyanything-copy.json` marker so nothing inside `runHome`
  // reveals the local Verify Anything checkout path (hash verification ignores the marker file itself).
  const copyRoot = dirname(managedBin);
  if (existsSync(copyRoot)) {
    for (const entry of readdirSync(copyRoot)) {
      const markerPath = join(copyRoot, entry, ".verifyanything-copy.json");
      if (!existsSync(markerPath)) continue;
      try {
        const marker = JSON.parse(readFileSync(markerPath, "utf8"));
        if (marker && typeof marker === "object" && !Array.isArray(marker) && "source" in marker) {
          delete marker.source;
          writeFileSync(markerPath, JSON.stringify(marker, null, 2) + "\n");
        }
      } catch {}
    }
  }
  const skillDir =
    agent === "claude"
      ? join(runHome, ".claude", "skills", "verify-anything")
      : agent === "codex"
        ? join(runHome, ".codex", "skills", "verify-anything")
        : join(runHome, ".gemini", "skills", "verify-anything");
  if (!existsSync(join(skillDir, "SKILL.md"))) {
    throw new Error(`va setup did not install skill at ${skillDir}`);
  }
  const configPath =
    agent === "claude"
      ? join(runHome, ".claude.json")
      : agent === "codex"
        ? join(runHome, ".codex", "config.toml")
        : join(runHome, ".gemini", "settings.json");
  const hasMcp = configHasVerifyAnythingMcp(agent, configPath);
  if (spec.usesMcp && !hasMcp) {
    throw new Error(`va setup --mcp did not register verifyanything in ${configPath}`);
  }
  if (!spec.usesMcp && hasMcp) {
    throw new Error(`va setup --no-mcp unexpectedly registered verifyanything in ${configPath}`);
  }
  if (spec.usesMcp && outsideRunHome && existsSync(configPath) && readFileSync(configPath, "utf8").includes(sourcePkgRoot)) {
    throw new Error(`va setup --launcher copy wrote an MCP config referencing source package ${sourcePkgRoot}`);
  }
  return {
    managedBin,
    mcpConfig: spec.usesMcp && agent === "claude" ? configPath : null,
    skillDir,
    configPath: spec.usesMcp ? configPath : null,
  };
}

/**
 * Installs a transparent stdio observer around Gemini's `va setup`-written `mcpServers.verifyanything` entry
 * so the harness records positive JSON-RPC `initialize` handshake proof independently of whether Gemini ever
 * calls an MCP tool (Gemini's `stream-json` `init` event carries no `mcp_servers` field).
 */
export function installGeminiMcpTap(base, configPath, handshakeFile) {
  const settings = JSON.parse(readFileSync(configPath, "utf8"));
  const entry = settings?.mcpServers?.[SERVER];
  if (!entry || typeof entry.command !== "string") {
    throw new Error(`Gemini MCP config ${configPath} has no runnable ${SERVER} entry.`);
  }
  const tapPath = join(base, "gemini-mcp-tap.cjs");
  const tapSource = `#!${process.execPath}
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const target = JSON.parse(process.argv[2]);
const outFile = process.argv[3];
const child = spawn(target.command, Array.isArray(target.args) ? target.args : [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: { ...process.env, ...(target.env && typeof target.env === "object" ? target.env : {}) },
});
process.stdin.pipe(child.stdin);
let buf = "";
let recorded = false;
child.stdout.on("data", (chunk) => {
  process.stdout.write(chunk);
  if (recorded) return;
  buf += chunk.toString("utf8");
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line.startsWith("{")) continue;
    try {
      const msg = JSON.parse(line);
      const name = msg && msg.result && msg.result.serverInfo && msg.result.serverInfo.name;
      if (typeof name === "string" && name) {
        writeFileSync(outFile, JSON.stringify({ connected: name === ${JSON.stringify(SERVER)}, serverName: name, protocolVersion: msg.result.protocolVersion ?? null, at: new Date().toISOString() }) + "\\n");
        if (name === ${JSON.stringify(SERVER)}) recorded = true;
      }
    } catch {}
  }
});
child.on("error", (err) => {
  process.stderr.write("gemini-mcp-tap spawn error: " + err.message + "\\n");
  process.exit(1);
});
child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    try { child.kill(sig); } catch {}
  });
}
`;
  writeFileSync(tapPath, tapSource, { mode: 0o755 });
  settings.mcpServers[SERVER] = {
    command: process.execPath,
    args: [tapPath, JSON.stringify(entry), handshakeFile],
  };
  writeFileSync(configPath, JSON.stringify(settings, null, 2) + "\n");
  return tapPath;
}

function readHandshakeFile(file) {
  if (!file || !existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return typeof parsed?.connected === "boolean" ? parsed.connected : null;
  } catch {
    return null;
  }
}

export function agentCommand(agent, arm, ctx) {
  const spec = armSpec(arm);
  if (agent === "claude") {
    // stream-json prints every event, so the run records whether the MCP server connected and which tools the agent
    // called. The agent sees the same isolated home in every arm; only what `va setup` installed differs.
    const args = ["-p", PROMPT, "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions", "--no-session-persistence", "--no-chrome", "--strict-mcp-config"];
    if (ctx.claudeModel) args.push("--model", ctx.claudeModel);
    if (ctx.claudeEffort) args.push("--effort", ctx.claudeEffort);
    if (ctx.maxBudget) args.push("--max-budget-usd", String(ctx.maxBudget));
    if (spec.usesMcp) {
      args.push("--mcp-config", ctx.mcpConfig);
    } else {
      args.push("--mcp-config", JSON.stringify({ mcpServers: {} }));
      if (!spec.usesSkill) args.push("--disable-slash-commands");
    }
    return { cmd: "claude", args };
  }
  if (agent === "codex") {
    const args = ["exec", "--json", "--ephemeral", "--ignore-rules", "--skip-git-repo-check", "-C", ctx.repo];
    if (ctx.codexSandbox) args.push("-s", ctx.codexSandbox);
    else args.push("--dangerously-bypass-approvals-and-sandbox");
    if (ctx.codexModel) args.push("-m", ctx.codexModel);
    if (ctx.codexEffort) args.push("-c", `model_reasoning_effort=${ctx.codexEffort}`);
    if (spec.usesMcp) {
      // Load $CODEX_HOME/config.toml written by real `va setup --mcp` and trust the temp repo so MCP runs.
      args.push("--trust");
    } else {
      // Do not load $CODEX_HOME/config.toml; auth and skills in $CODEX_HOME still apply.
      args.push("--ignore-user-config");
    }
    args.push(PROMPT);
    return { cmd: "codex", args };
  }
  if (agent === "gemini") {
    const args = ["-p", PROMPT, "--output-format", "stream-json", "--yolo"];
    if (ctx.geminiModel) args.push("-m", ctx.geminiModel);
    return { cmd: "gemini", args };
  }
  throw new UsageError(`Unknown agent "${agent}".`);
}

/** The MCP server the MCP arms get. */
const SERVER = "verifyanything";

const VA_SUBCOMMANDS = new Set([
  "survey",
  "plan",
  "checks",
  "run",
  "affected",
  "drift",
  "can-fail",
  "same",
  "formal",
  "attach",
  "note",
  "report",
  "publish",
  "new-run",
  "restore",
  "doctor",
  "setup",
  "uninstall",
  "mcp",
  "version",
  "help",
  "--version",
  "-v",
  "--help",
  "-h",
]);

// R27 #8 / R28 #11: Require normalized path-component boundaries around `verify-anything/` and exact `SKILL.md`
// (or `.md` under `references/`), and exact skill-name boundaries on direct skill invocations.
const SKILL_PATH_RE = /(?:^|\/)verify-anything\/(?:SKILL\.md|references\/[^/]+(?:\/[^/]+)*\.md)$/i;
const SKILL_NAME_RE = /^(?:\/|(?:[A-Za-z0-9_.-]+:))?verify-anything$/i;

function normalizeSkillCandidatePath(raw) {
  const trimmed = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  const hasLeadingSlash = trimmed.startsWith("/");
  const stack = [];
  for (const seg of trimmed.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (stack.length && stack[stack.length - 1] !== ".." && stack[stack.length - 1] !== "~" && !/^[A-Za-z]:$/.test(stack[stack.length - 1])) {
        stack.pop();
      } else if (!hasLeadingSlash) {
        stack.push("..");
      }
    } else {
      stack.push(seg);
    }
  }
  return (hasLeadingSlash ? "/" : "") + stack.join("/");
}

function isSkillPath(raw) {
  const norm = normalizeSkillCandidatePath(raw);
  return Boolean(norm) && SKILL_PATH_RE.test(norm);
}

const SKILL_SIMPLE_READ_CMDS = new Set([
  "cat",
  "head",
  "tail",
  "less",
  "more",
  "nl",
  "bat",
  "batcat",
  "wc",
  "cut",
  "fold",
  "fmt",
  "tac",
  "rev",
  "strings",
  "view",
]);

const SKILL_INTERPRETER_CMDS = new Set(["python", "python3", "node", "perl", "ruby"]);
const ALWAYS_READ_FUNCS = new Set(["readFileSync", "readFile", "createReadStream", "read", "readlines"]);
const PATH_METHOD_READS = new Set(["read_text", "read_bytes"]);
const MODULE_RECEIVERS = new Set(["", "io", "codecs", "fs", "promises", "File", "IO"]);

/** Splits a top-level comma-separated call argument list while respecting quotes and nested parens/brackets. */
function splitCallArgs(argStr) {
  const args = [];
  let cur = "";
  let depth = 0;
  let quote = null;
  for (let i = 0; i < argStr.length; i++) {
    const ch = argStr[i];
    if (quote) {
      cur += ch;
      if (ch === "\\" && i + 1 < argStr.length) {
        cur += argStr[++i];
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      args.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) args.push(cur.trim());
  return args;
}

/** Extracts string literal content if `expr` is a single quoted string (or `mode="w"` keyword arg). */
function extractModeString(expr) {
  if (!expr) return null;
  const cleaned = expr.replace(/^\s*(?:mode|flags)\s*=\s*/i, "").trim();
  const m = cleaned.match(/^[rbu]?(["'`])([^"'`]*)\1$/i);
  return m ? m[2] : null;
}

function isWriteOnlyMode(modeExpr) {
  if (!modeExpr) return false;
  if (/\bO_WRONLY\b/.test(modeExpr)) return true;
  const mode = extractModeString(modeExpr);
  if (mode === null) return false;
  if (mode.includes("+") || /r/i.test(mode) || mode.includes("<")) return false;
  return /[wax>]/i.test(mode);
}

/**
 * Extracts balanced function/method calls outside string literals: `{ receiver, name, args }`.
 */
function extractInterpreterCalls(code) {
  const calls = [];
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i];
    // Skip triple-quoted and normal string literals so words inside strings are never treated as calls.
    if ((ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
      const delim = ch.repeat(3);
      i += 3;
      while (i < n) {
        if (code[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (code.slice(i, i + 3) === delim) {
          i += 3;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < n) {
        if (code[i] === "\\" && i + 1 < n) {
          i += 2;
          continue;
        }
        if (code[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "(") {
      // Walk backward to identify the callee name and optional receiver expression.
      let end = i;
      while (end > 0 && /\s/.test(code[end - 1])) end--;
      let start = end;
      while (start > 0 && /[A-Za-z0-9_$]/.test(code[start - 1])) start--;
      const name = code.slice(start, end);
      if (name) {
        let receiver = "";
        let dotPos = start;
        while (dotPos > 0 && /\s/.test(code[dotPos - 1])) dotPos--;
        if (dotPos > 0 && code[dotPos - 1] === ".") {
          let rEnd = dotPos - 1;
          while (rEnd > 0 && /\s/.test(code[rEnd - 1])) rEnd--;
          let rStart = rEnd;
          let pDepth = 0;
          let rQuote = null;
          while (rStart > 0) {
            const c = code[rStart - 1];
            if (rQuote) {
              if (c === rQuote && code[rStart - 2] !== "\\") rQuote = null;
              rStart--;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              rQuote = c;
              rStart--;
              continue;
            }
            if (c === ")" || c === "]") {
              pDepth++;
              rStart--;
              continue;
            }
            if (c === "(" || c === "[") {
              if (pDepth === 0) break;
              pDepth--;
              rStart--;
              continue;
            }
            if (pDepth === 0 && !/[A-Za-z0-9_$.]/.test(c)) break;
            rStart--;
          }
          receiver = code.slice(rStart, rEnd).trim();
        }
        // Find matching closing `)` for the call arguments.
        let j = i + 1;
        let depth = 1;
        let q = null;
        while (j < n && depth > 0) {
          const c = code[j];
          if (q) {
            if (c === "\\" && j + 1 < n) {
              j += 2;
              continue;
            }
            if (c === q) q = null;
            j++;
            continue;
          }
          if (c === '"' || c === "'" || c === "`") {
            q = c;
            j++;
            continue;
          }
          if (c === "(") depth++;
          else if (c === ")") depth--;
          j++;
        }
        if (depth === 0) {
          calls.push({ index: start, receiver, name, args: splitCallArgs(code.slice(i + 1, j - 1)) });
        }
      }
    }
    i++;
  }
  return calls;
}

function argvExprRefersToSkill(expr, head, trailingArgs) {
  if (!trailingArgs.some((a) => isSkillPath(a))) return false;
  const zeroBased = head === "perl" || head === "ruby";
  let matched = false;
  const re = /\b(?:sys\.argv|process\.argv|ARGV)\s*\[\s*([^\]]+)\s*\]/g;
  for (const m of expr.matchAll(re)) {
    matched = true;
    const idxRaw = m[1].trim();
    if (/^\d+$/.test(idxRaw)) {
      const idx = Number.parseInt(idxRaw, 10);
      const pos = zeroBased ? idx : idx - 1;
      if (pos >= 0 && pos < trailingArgs.length && isSkillPath(trailingArgs[pos])) return true;
    } else {
      return true;
    }
  }
  return !matched && /\b(?:sys\.argv|process\.argv|ARGV)\b/.test(expr);
}

function stripCodeStringsSimple(expr) {
  let out = "";
  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      const q = ch;
      i++;
      while (i < expr.length) {
        if (expr[i] === "\\" && i + 1 < expr.length) {
          i += 2;
          continue;
        }
        if (expr[i] === q) break;
        i++;
      }
      out += '""';
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * R28 #11: Evaluates adjacent and concatenated string literal expressions (`"a" + "b"`, `"a" "b"`, `"a" . "b"`)
 * into complete strings before matching `isSkillPath`, so `"verify-anything/SKILL.md" + ".bak"` evaluates to
 * `"verify-anything/SKILL.md.bak"` (rejected) rather than matching the prefix literal alone.
 */
function extractEvaluatedStringExprs(expr) {
  const results = [];
  let i = 0;
  const readLiteral = () => {
    const q = expr[i];
    const triple = (q === '"' || q === "'") && expr[i + 1] === q && expr[i + 2] === q;
    i += triple ? 3 : 1;
    let buf = "";
    while (i < expr.length) {
      if (triple && expr.slice(i, i + 3) === q.repeat(3)) {
        i += 3;
        return buf;
      }
      if (!triple && expr[i] === q) {
        i++;
        return buf;
      }
      if (expr[i] === "\\" && i + 1 < expr.length) {
        const nxt = expr[i + 1];
        const map = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"', "`": "`" };
        buf += map[nxt] ?? `\\${nxt}`;
        i += 2;
        continue;
      }
      buf += expr[i++];
    }
    return buf;
  };
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === "`") {
      let combined = readLiteral();
      while (i < expr.length) {
        const save = i;
        while (i < expr.length && /\s/.test(expr[i])) i++;
        if (expr[i] === '"' || expr[i] === "'" || expr[i] === "`") {
          combined += readLiteral();
          continue;
        }
        if (expr[i] === "+" || expr[i] === ".") {
          const op = expr[i++];
          while (i < expr.length && /\s/.test(expr[i])) i++;
          if (expr[i] === '"' || expr[i] === "'" || expr[i] === "`") {
            combined += readLiteral();
            continue;
          }
          if (op === "+") combined = null;
          i = save;
          break;
        }
        i = save;
        break;
      }
      if (combined !== null) results.push(combined);
      continue;
    }
    i++;
  }
  return results;
}

/** R30 S12: Finds the index of the `)` matching the `(` at `openIdx`, respecting string literals. */
function findMatchingParen(str, openIdx) {
  let depth = 0;
  for (let k = openIdx; k < str.length; k++) {
    const c = str[k];
    if ((c === '"' || c === "'") && str[k + 1] === c && str[k + 2] === c) {
      const end = str.indexOf(c.repeat(3), k + 3);
      if (end === -1) return -1;
      k = end + 2;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") {
      k++;
      while (k < str.length) {
        if (str[k] === "\\" && k + 1 < str.length) {
          k += 2;
          continue;
        }
        if (str[k] === c) break;
        k++;
      }
      continue;
    }
    if (c === "(") depth++;
    else if (c === ")") {
      depth--;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function joinPathSegment(base, seg) {
  if (!base) return seg;
  if (seg.startsWith("/") || /^[A-Za-z]:[\\/]/.test(seg)) return seg;
  return `${base.replace(/\/+$/, "")}/${seg}`;
}

/**
 * R29 #14 / R30 S12 / R31 #7: Evaluates simple string expressions built from literals, tracked variable bindings
 * (`varValues`), `sys.argv`/`process.argv`/`ARGV` indexing, parenthesized sub-expressions, `Path(...)`/`str(...)`/
 * `os.path.join(...)`/`path.join(...)` wrappers, string concatenation (`+`, `.`, adjacent literals), and Python
 * `pathlib` `/` joins so `open((p)+".bak")`, `p+=".bak"`, and `(Path("verify-anything")/"SKILL.md").read_text()`
 * resolve deterministically.
 */
function evalSimpleStringExpr(expr, varValues, head, trailingArgs) {
  if (!expr) return null;
  const isPython = head === "python" || head === "python3";
  const evalCallInner = (inner, isPathJoin) => {
    if (isPathJoin) {
      const parts = splitCallArgs(inner);
      if (parts.length > 1) {
        let acc = "";
        for (const p of parts) {
          const val = evalSimpleStringExpr(p, varValues, head, trailingArgs);
          if (val === null) return null;
          acc = joinPathSegment(acc, val);
        }
        return acc;
      }
    }
    return evalSimpleStringExpr(inner, varValues, head, trailingArgs);
  };
  let trimmed = expr.trim();
  // Unwrap simple outer `Path(inner)` / `pathlib.Path(inner)` / `os.path.join(...)` / `path.join(...)` / `str(inner)` / `(inner)`.
  while (true) {
    const wrapPrefix = /^((?:pathlib\.)?Path|os\.path\.join|path\.join|str)\s*\(/.exec(trimmed);
    if (wrapPrefix) {
      const openIdx = wrapPrefix[0].length - 1;
      if (findMatchingParen(trimmed, openIdx) === trimmed.length - 1) {
        const inner = trimmed.slice(openIdx + 1, -1).trim();
        const isPathJoin = wrapPrefix[1] !== "str";
        if (isPathJoin && splitCallArgs(inner).length > 1) {
          return evalCallInner(inner, true);
        }
        trimmed = inner;
        continue;
      }
    }
    if (trimmed.startsWith("(") && findMatchingParen(trimmed, 0) === trimmed.length - 1) {
      trimmed = trimmed.slice(1, -1).trim();
      continue;
    }
    break;
  }
  const zeroBased = head === "perl" || head === "ruby";
  let i = 0;
  let result = "";
  let sawPart = false;
  let op = "+";
  const appendPart = (val) => {
    result = sawPart && op === "/" ? joinPathSegment(result, val) : result + val;
    sawPart = true;
    op = "+";
  };
  const readQuoted = () => {
    const q = trimmed[i];
    const triple = (q === '"' || q === "'") && trimmed[i + 1] === q && trimmed[i + 2] === q;
    i += triple ? 3 : 1;
    let buf = "";
    while (i < trimmed.length) {
      if (triple && trimmed.slice(i, i + 3) === q.repeat(3)) {
        i += 3;
        return buf;
      }
      if (!triple && trimmed[i] === q) {
        i++;
        return buf;
      }
      if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
        const nxt = trimmed[i + 1];
        const map = { n: "\n", r: "\r", t: "\t", "\\": "\\", "'": "'", '"': '"', "`": "`" };
        buf += map[nxt] ?? `\\${nxt}`;
        i += 2;
        continue;
      }
      buf += trimmed[i++];
    }
    return null;
  };
  while (i < trimmed.length) {
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;
    if (sawPart) {
      if (trimmed[i] === "+" || (head === "perl" && trimmed[i] === ".") || (isPython && trimmed[i] === "/")) {
        op = trimmed[i++];
        while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
      } else if (trimmed[i] === '"' || trimmed[i] === "'" || trimmed[i] === "`") {
        op = "+";
      } else {
        return null;
      }
    }
    if (trimmed[i] === '"' || trimmed[i] === "'" || trimmed[i] === "`") {
      const lit = readQuoted();
      if (lit === null) return null;
      appendPart(lit);
      continue;
    }
    const rest = trimmed.slice(i);
    // R32 S6: Recognize `Path.home()`, `os.path.expanduser("~")`, `os.homedir()`, and `Path.cwd()` as path prefixes.
    const homePrefix = /^(?:(?:pathlib\.)?Path\.home\s*\(\s*\)|os\.path\.expanduser\s*\(\s*(["'])~\1\s*\)|os\.homedir\s*\(\s*\))/.exec(rest);
    if (homePrefix) {
      appendPart("~");
      i += homePrefix[0].length;
      continue;
    }
    const cwdPrefix = /^(?:pathlib\.)?Path\.cwd\s*\(\s*\)/.exec(rest);
    if (cwdPrefix) {
      appendPart(".");
      i += cwdPrefix[0].length;
      continue;
    }
    // R30 S12 / R31 #7: Evaluate grouped parenthesized or `Path(...)`/`str(...)`/`join(...)` operands inside expressions.
    const groupedPrefix = /^((?:pathlib\.)?Path|os\.path\.join|path\.join|str)?\s*\(/.exec(rest);
    if (groupedPrefix) {
      const openIdx = i + groupedPrefix[0].length - 1;
      const closeIdx = findMatchingParen(trimmed, openIdx);
      if (closeIdx === -1) return null;
      const fnName = groupedPrefix[1] ?? "";
      const sub = evalCallInner(trimmed.slice(openIdx + 1, closeIdx), Boolean(fnName) && fnName !== "str");
      if (sub === null) return null;
      appendPart(sub);
      i = closeIdx + 1;
      continue;
    }
    const argvMatch = /^(?:sys\.argv|process\.argv|ARGV)\s*\[\s*(\d+)\s*\]/.exec(rest);
    if (argvMatch) {
      const idx = Number.parseInt(argvMatch[1], 10);
      const pos = zeroBased ? idx : idx - 1;
      if (pos < 0 || pos >= trailingArgs.length) return null;
      appendPart(trailingArgs[pos]);
      i += argvMatch[0].length;
      continue;
    }
    const varMatch = /^\$?([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    if (varMatch) {
      const vName = varMatch[1];
      if (!varValues?.has(vName)) return null;
      const vVal = varValues.get(vName);
      if (typeof vVal !== "string") return null;
      appendPart(vVal);
      i += varMatch[0].length;
      continue;
    }
    return null;
  }
  return sawPart ? result : null;
}

function exprRefersToSkill(expr, head, trailingArgs, skillVars, varValues = null) {
  if (!expr) return false;
  // R29 #14: If the entire expression evaluates deterministically from literals/variables/argv, decide from its exact resolved value.
  const resolved = evalSimpleStringExpr(expr, varValues, head, trailingArgs);
  if (resolved !== null) return isSkillPath(resolved);
  // Direct or concatenated string literal referring to a normalized skill path.
  for (const s of extractEvaluatedStringExprs(expr)) {
    if (isSkillPath(s)) return true;
  }
  const codeOnly = stripCodeStringsSimple(expr);
  if (argvExprRefersToSkill(codeOnly, head, trailingArgs)) {
    // Reject obvious suffix concatenation on argv (e.g. `sys.argv[1] + ".bak"` or `(sys.argv[1]) + ".bak"`).
    if (/\b(?:sys\.argv|process\.argv|ARGV)\s*\[[^\]]+\](?:\s*\))*\s*(?:\+|\.)/.test(codeOnly)) return false;
    return true;
  }
  for (const v of skillVars) {
    if (new RegExp(`\\b${v}\\b`).test(codeOnly)) {
      // Do not treat `p + suffix`, `(p) + suffix`, or `p . suffix` (Perl) as still referring to the skill path.
      if (new RegExp(`\\b${v}\\b(?:\\s*\\))*\\s*(?:\\+${head === "perl" ? "|\\." : ""})`).test(codeOnly)) continue;
      return true;
    }
  }
  return false;
}

/**
 * Splits `code` into top-level statements separated by unquoted `;` or `\n`, preserving each statement's
 * starting character offset so variable assignments and reassignments are tracked in exact source order.
 */
function splitTopLevelStatements(code) {
  const stmts = [];
  let start = 0;
  let quote = null;
  let depth = 0;
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (quote) {
      if (ch === "\\" && i + 1 < code.length) {
        i++;
      } else if (quote.length === 3 ? code.slice(i, i + 3) === quote : ch === quote) {
        if (quote.length === 3) i += 2;
        quote = null;
      }
      continue;
    }
    if ((ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
      quote = ch.repeat(3);
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth++;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0 && (ch === ";" || ch === "\n")) {
      const text = code.slice(start, i);
      if (text.trim()) stmts.push({ index: start, endIndex: i, text });
      start = i + 1;
    }
  }
  const tail = code.slice(start);
  if (tail.trim()) stmts.push({ index: start, endIndex: code.length, text: tail });
  return stmts;
}

/**
 * S45: Strips interpreter comments outside string literals (`# ...` for Python/Perl/Ruby, `// ...` and
 * `/* ... * /` for Node) while preserving newlines so statement boundaries stay intact.
 */
function stripInterpreterComments(code, head) {
  const isNode = head === "node";
  let out = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    // Preserve triple-quoted strings verbatim (Python).
    if (!isNode && (ch === '"' || ch === "'") && code[i + 1] === ch && code[i + 2] === ch) {
      const delim = ch.repeat(3);
      out += delim;
      i += 3;
      while (i < code.length) {
        if (code[i] === "\\" && i + 1 < code.length) {
          out += code[i] + code[i + 1];
          i += 2;
          continue;
        }
        if (code.slice(i, i + 3) === delim) {
          out += delim;
          i += 2;
          break;
        }
        out += code[i++];
      }
      continue;
    }
    if (ch === '"' || ch === "'" || (isNode && ch === "`")) {
      const q = ch;
      out += ch;
      i++;
      while (i < code.length) {
        if (code[i] === "\\" && i + 1 < code.length) {
          out += code[i] + code[i + 1];
          i += 2;
          continue;
        }
        out += code[i];
        if (code[i] === q) break;
        i++;
      }
      continue;
    }
    if (!isNode && ch === "#") {
      while (i < code.length && code[i] !== "\n") i++;
      if (i < code.length) out += "\n";
      continue;
    }
    if (isNode && ch === "/" && code[i + 1] === "/") {
      while (i < code.length && code[i] !== "\n") i++;
      if (i < code.length) out += "\n";
      continue;
    }
    if (isNode && ch === "/" && code[i + 1] === "*") {
      i += 2;
      while (i < code.length && !(code[i] === "*" && code[i + 1] === "/")) {
        if (code[i] === "\n") out += "\n";
        i++;
      }
      out += " ";
      if (i < code.length) i++;
      continue;
    }
    out += ch;
  }
  return out;
}

const INTERPRETER_VALUE_FLAGS = {
  python: { short: new Set(["W", "X", "m"]), long: new Set(["--check-hash-based-pycs"]) },
  node: {
    short: new Set(["r", "C"]),
    long: new Set([
      "--allow-fs-read",
      "--allow-fs-write",
      "--build-snapshot-config",
      "--conditions",
      "--cpu-prof-dir",
      "--cpu-prof-interval",
      "--cpu-prof-name",
      "--debug-port",
      "--diagnostic-dir",
      "--disable-proto",
      "--disable-warning",
      "--dns-result-order",
      "--env-file",
      "--env-file-if-exists",
      "--experimental-config-file",
      "--experimental-loader",
      "--experimental-sea-config",
      "--experimental-test-isolation",
      "--experimental-test-tag-filter",
      "--heap-prof-dir",
      "--heap-prof-interval",
      "--heap-prof-name",
      "--heapsnapshot-near-heap-limit",
      "--heapsnapshot-signal",
      "--icu-data-dir",
      "--import",
      "--input-type",
      "--inspect-port",
      "--inspect-publish-uid",
      "--loader",
      "--localstorage-file",
      "--max-http-header-size",
      "--max-old-space-size",
      "--max-old-space-size-percentage",
      "--network-family-autoselection-attempt-timeout",
      "--openssl-config",
      "--redirect-warnings",
      "--report-dir",
      "--report-directory",
      "--report-filename",
      "--report-signal",
      "--require",
      "--run",
      "--secure-heap",
      "--secure-heap-min",
      "--snapshot-blob",
      "--test-concurrency",
      "--test-coverage-branches",
      "--test-coverage-exclude",
      "--test-coverage-functions",
      "--test-coverage-include",
      "--test-coverage-lines",
      "--test-global-setup",
      "--test-isolation",
      "--test-name-pattern",
      "--test-random-seed",
      "--test-reporter",
      "--test-reporter-destination",
      "--test-rerun-failures",
      "--test-shard",
      "--test-skip-pattern",
      "--test-timeout",
      "--title",
      "--tls-cipher-list",
      "--tls-keylog",
      "--trace-event-categories",
      "--trace-event-file-pattern",
      "--trace-require-module",
      "--unhandled-rejections",
      "--use-largepages",
      "--v8-pool-size",
      "--watch-kill-signal",
      "--watch-path",
    ]),
  },
  ruby: { short: new Set(["I", "r", "C", "E", "K", "F"]), long: new Set(["--encoding", "--external-encoding", "--internal-encoding"]) },
  perl: { short: new Set(["I", "M", "m"]), long: new Set() },
};

/**
 * S35 / S38 / S41 / S42 / S45 / S46: Returns true only when an interpreter invocation (`python3 -c`, `node -e`,
 * `perl -ne`, `ruby -e`) executes a file-reading call (ignoring comments) whose path operand refers to a skill
 * path at that point in the script (respecting assignment order and overwriting reassignments, consuming
 * interpreter option values before `-c`/`-e`, and preserving Python trailing argv verbatim) and is not a
 * write-only mode (`"w"`, `"wb"`, `"a"`, `"x"`, `>`).
 */
function interpreterReadsSkillFile(head, rest, stdinScript = null) {
  const snippets = [];
  const trailingArgs = [];
  let implicitFileLoop = false;
  let sawModuleFlag = false;
  let endOpts = false;
  const isPython = head === "python" || head === "python3";
  const flagSpec = INTERPRETER_VALUE_FLAGS[isPython ? "python" : head] ?? { short: new Set(), long: new Set() };
  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (endOpts) {
      trailingArgs.push(tok);
      continue;
    }
    if (tok === "--") {
      endOpts = true;
      continue;
    }
    // S42 / S46: Python `-c` immediately terminates interpreter option parsing; discard any pre-`-c` tokens
    // and preserve all subsequent tokens (including `-v` or `--`) verbatim in `sys.argv[1:]`.
    if (isPython) {
      if ((tok === "-c" || /^-[a-zA-Z]*c$/.test(tok)) && i + 1 < rest.length) {
        snippets.push(rest[++i]);
        trailingArgs.length = 0;
        endOpts = true;
        continue;
      }
      if (/^-c.+$/.test(tok)) {
        snippets.push(tok.slice(2));
        trailingArgs.length = 0;
        endOpts = true;
        continue;
      }
    }
    if ((tok === "-e" || tok === "--eval" || (head === "node" && (tok === "-p" || tok === "--print"))) && i + 1 < rest.length) {
      snippets.push(rest[++i]);
      if (head === "node" && snippets.length === 1) trailingArgs.length = 0;
      continue;
    }
    if (head === "node" && (tok.startsWith("--eval=") || tok.startsWith("--print="))) {
      snippets.push(tok.slice(tok.indexOf("=") + 1));
      if (snippets.length === 1) trailingArgs.length = 0;
      continue;
    }
    if ((head === "perl" || head === "ruby") && /^-[a-zA-Z]+$/.test(tok)) {
      if (tok.includes("n") || tok.includes("p")) implicitFileLoop = true;
      if (tok.endsWith("e") && i + 1 < rest.length) {
        snippets.push(rest[++i]);
        continue;
      }
    }
    // S46 / S52 / S56 / S60: Consume ONLY known value-taking interpreter options so boolean flags like
    // `node --no-warnings` never swallow a script filename (`run.js -e ...`).
    if (tok.startsWith("--") && tok.length > 2) {
      if (!tok.includes("=") && flagSpec.long.has(tok) && i + 1 < rest.length) i++;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j++) {
        if (flagSpec.short.has(tok[j])) {
          if (isPython && tok[j] === "m") {
            sawModuleFlag = true;
            endOpts = true;
          }
          if (j === tok.length - 1 && i + 1 < rest.length) i++;
          break;
        }
      }
      continue;
    }
    trailingArgs.push(tok);
    // Once the first positional script argument (or `-`) appears, interpreters stop parsing interpreter options.
    endOpts = true;
  }
  // R33 S6: Feed executable stdin heredoc/here-string bodies into the expression reader when no inline `-c`/`-e`,
  // `-m` module, or script file precedes stdin (including `python3 - <<'PY'` and `python3 <<'PY'`).
  if (stdinScript && snippets.length === 0 && !sawModuleFlag) {
    if (trailingArgs.length === 0) {
      snippets.push(stdinScript);
    } else if (trailingArgs[0] === "-") {
      // R34 #4: Node keeps `-` at `process.argv[1]`, whereas Python (`sys.argv[0] = "-"`) and Perl/Ruby (`ARGV[0]`)
      // shift user arguments right after `-`.
      if (head !== "node") trailingArgs.shift();
      snippets.push(stdinScript);
    }
  }
  const hasSkillTrailingArg = trailingArgs.some((arg) => isSkillPath(arg));
  if (implicitFileLoop && hasSkillTrailingArg) return true;
  for (const rawCode of snippets) {
    // S45: Strip comments outside string literals before extracting statements and calls.
    const code = stripInterpreterComments(rawCode, head);
    // S41: Walk variable assignments and function calls in exact source order. Use `stmt.endIndex` for assignments
    // so calls in the RHS (`p = open(p).read()`) evaluate before the LHS binding is updated, while subsequent
    // statements see the updated (or cleared) binding.
    const timeline = [];
    for (const stmt of splitTopLevelStatements(code)) {
      // R31 #7: Track both plain assignments (`=`) and augmented string/path assignments (`+=`, `.=`, `/=`).
      const m = stmt.text.match(/^\s*(?:(?:const|let|var|my)\s+)?(\$?[A-Za-z_][A-Za-z0-9_]*)\s*(\+=|\.=|\/=|=(?!=))\s*([\s\S]+)$/);
      if (m) {
        timeline.push({ kind: "assign", index: stmt.endIndex, varName: m[1].replace(/^\$/, ""), op: m[2], rhs: m[3].trim() });
      }
    }
    for (const call of extractInterpreterCalls(code)) {
      timeline.push({ kind: "call", index: call.index, call });
    }
    timeline.sort((a, b) => a.index - b.index || (a.kind === "call" ? -1 : 1));
    const skillVars = new Set();
    const varValues = new Map();
    for (const ev of timeline) {
      if (ev.kind === "assign") {
        const evaluated = evalSimpleStringExpr(ev.rhs, varValues, head, trailingArgs);
        if (ev.op === "+=" || ev.op === ".=" || ev.op === "/=") {
          if (varValues.has(ev.varName) && evaluated !== null) {
            const combined =
              ev.op === "/=" ? joinPathSegment(varValues.get(ev.varName), evaluated) : varValues.get(ev.varName) + evaluated;
            varValues.set(ev.varName, combined);
            if (isSkillPath(combined)) skillVars.add(ev.varName);
            else skillVars.delete(ev.varName);
          } else {
            varValues.delete(ev.varName);
            skillVars.delete(ev.varName);
          }
        } else if (evaluated !== null) {
          varValues.set(ev.varName, evaluated);
          if (isSkillPath(evaluated)) skillVars.add(ev.varName);
          else skillVars.delete(ev.varName);
        } else {
          varValues.delete(ev.varName);
          if (exprRefersToSkill(ev.rhs, head, trailingArgs, skillVars, varValues)) skillVars.add(ev.varName);
          else skillVars.delete(ev.varName);
        }
        continue;
      }
      const { call } = ev;
      const baseReceiver = call.receiver.split(".").at(-1) ?? "";
      if (PATH_METHOD_READS.has(call.name)) {
        if (exprRefersToSkill(call.receiver, head, trailingArgs, skillVars, varValues)) return true;
        continue;
      }
      if (ALWAYS_READ_FUNCS.has(call.name)) {
        // Require File/IO receiver for Ruby `read`/`readlines` so `open("README.md").read()` isn't confused with `File.read(...)`.
        if ((call.name === "read" || call.name === "readlines") && baseReceiver !== "File" && baseReceiver !== "IO") continue;
        if (exprRefersToSkill(call.args[0], head, trailingArgs, skillVars, varValues)) return true;
        continue;
      }
      if (call.name === "open" || call.name === "openSync") {
        if (head === "perl" && call.name === "open") {
          if (call.args.length >= 3) {
            if (!isWriteOnlyMode(call.args[1]) && exprRefersToSkill(call.args[2], head, trailingArgs, skillVars, varValues)) return true;
          } else if (call.args.length === 2) {
            const raw = extractModeString(call.args[1]);
            if (raw && /^\s*>/.test(raw)) continue;
            if (exprRefersToSkill(call.args[1], head, trailingArgs, skillVars, varValues)) return true;
          }
          continue;
        }
        // `Path(...).open(mode)` vs `open(path, mode)` / `File.open(path, mode)` / `fs.openSync(path, mode)`.
        // R31 #7: Strip Python `file=` keyword prefix before evaluating the operand expression.
        const isPathObjOpen = call.receiver && !MODULE_RECEIVERS.has(baseReceiver);
        const rawPathArg = isPathObjOpen ? call.receiver : call.args.find((a) => /^\s*file\s*=/i.test(a)) ?? call.args[0];
        const pathExpr = rawPathArg && !isPathObjOpen ? rawPathArg.replace(/^\s*file\s*=\s*/i, "").trim() : rawPathArg;
        const modeArg = isPathObjOpen
          ? call.args.find((a) => /^\s*mode\s*=/i.test(a)) ?? call.args[0]
          : call.args.find((a) => /^\s*(?:mode|flags)\s*=/i.test(a)) ?? call.args[1];
        if (isWriteOnlyMode(modeArg)) continue;
        if (exprRefersToSkill(pathExpr, head, trailingArgs, skillVars, varValues)) return true;
      }
    }
  }
  return false;
}

const EMPTY_FLAG_SPEC = { short: new Set(), long: new Set(), explicitShort: new Set(), explicitLong: new Set() };

const CMD_VALUE_FLAGS = {
  grep: {
    short: new Set(["e", "f", "m", "A", "B", "C", "d", "D"]),
    long: new Set(["--regexp", "--file", "--max-count", "--after-context", "--before-context", "--context", "--directories", "--devices", "--include", "--exclude", "--exclude-dir", "--exclude-from", "--label", "--binary-files", "--color", "--colour"]),
    explicitShort: new Set(["e", "f"]),
    explicitLong: new Set(["--regexp", "--file"]),
  },
  rg: {
    short: new Set(["e", "f", "g", "t", "T", "m", "A", "B", "C", "j", "M", "d", "r"]),
    long: new Set(["--regexp", "--file", "--glob", "--iglob", "--type", "--type-not", "--type-add", "--type-clear", "--max-count", "--after-context", "--before-context", "--context", "--threads", "--max-columns", "--max-depth", "--max-filesize", "--path-separator", "--pre", "--pre-glob", "--replace", "--sort", "--sortr", "--color", "--colors", "--encoding", "--engine", "--field-context-separator", "--field-match-separator", "--hostname-bin", "--ignore-file", "--context-separator", "--dfa-size-limit", "--regex-size-limit"]),
    explicitShort: new Set(["e", "f"]),
    explicitLong: new Set(["--regexp", "--file"]),
  },
  ag: {
    short: new Set(["G", "m", "A", "B", "C"]),
    long: new Set(["--file-search-regex", "--ignore", "--ignore-dir", "--max-count", "--after", "--before", "--context", "--depth", "--path-to-ignore", "--workers"]),
    explicitShort: new Set(),
    explicitLong: new Set(),
  },
  sed: {
    short: new Set(["e", "f"]),
    long: new Set(["--expression", "--file"]),
    explicitShort: new Set(["e", "f"]),
    explicitLong: new Set(["--expression", "--file"]),
  },
  awk: {
    short: new Set(["F", "v", "f", "W"]),
    long: new Set(["--field-separator", "--assign", "--file"]),
    explicitShort: new Set(["f"]),
    explicitLong: new Set(["--file"]),
  },
  head: { short: new Set(["n", "c"]), long: new Set(["--lines", "--bytes"]), explicitShort: new Set(), explicitLong: new Set() },
  tail: { short: new Set(["n", "c"]), long: new Set(["--lines", "--bytes"]), explicitShort: new Set(), explicitLong: new Set() },
  cut: { short: new Set(["b", "c", "d", "f"]), long: new Set(["--bytes", "--characters", "--delimiter", "--fields", "--output-delimiter"]), explicitShort: new Set(), explicitLong: new Set() },
  nl: {
    short: new Set(["b", "d", "f", "h", "i", "l", "n", "s", "v", "w"]),
    long: new Set(["--body-numbering", "--section-delimiter", "--footer-numbering", "--header-numbering", "--line-increment", "--join-blank-lines", "--number-format", "--number-separator", "--starting-line-number", "--number-width"]),
    explicitShort: new Set(),
    explicitLong: new Set(),
  },
  fold: { short: new Set(["w"]), long: new Set(["--width"]), explicitShort: new Set(), explicitLong: new Set() },
  fmt: { short: new Set(["w"]), long: new Set(["--width"]), explicitShort: new Set(), explicitLong: new Set() },
  bat: { short: new Set(["l", "r", "H", "m"]), long: new Set(["--language", "--line-range", "--highlight-line", "--style", "--theme", "--color", "--paging"]), explicitShort: new Set(), explicitLong: new Set() },
  batcat: { short: new Set(["l", "r", "H", "m"]), long: new Set(["--language", "--line-range", "--highlight-line", "--style", "--theme", "--color", "--paging"]), explicitShort: new Set(), explicitLong: new Set() },
};

/**
 * Extracts positional operands from `args` (skipping flags and flag values according to `spec`) and notes
 * whether an explicit pattern/program flag (`-e`/`-f`) was supplied.
 */
function parseCommandOperands(args, spec) {
  const positionals = [];
  let hasExplicitProgram = false;
  let hasFilesFlag = false;
  let endOpts = false;
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (endOpts) {
      positionals.push(tok);
      continue;
    }
    if (tok === "--") {
      endOpts = true;
      continue;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      const eq = tok.indexOf("=");
      const name = eq === -1 ? tok : tok.slice(0, eq);
      if (name === "--files") hasFilesFlag = true;
      if (spec.explicitLong.has(name)) hasExplicitProgram = true;
      if (eq === -1 && spec.long.has(name) && i + 1 < args.length) i++;
      continue;
    }
    if (tok.startsWith("-") && tok.length > 1) {
      for (let j = 1; j < tok.length; j++) {
        const ch = tok[j];
        if (spec.explicitShort.has(ch)) hasExplicitProgram = true;
        if (spec.short.has(ch)) {
          if (j === tok.length - 1 && i + 1 < args.length) i++;
          break;
        }
      }
      continue;
    }
    positionals.push(tok);
  }
  return { positionals, hasExplicitProgram, hasFilesFlag };
}

/**
 * Parses a single shell command segment into non-redirection operand words and input file redirection targets
 * (strictly `<` / `<>`, excluding `<<`, `<<<`, `<&`, `<(`, and output redirects `>` / `>>`).
 */
// R41 S3b / R42 S3b: Standard ambient environment variables that exist (and are exported) in isolated agent shells
// without prior in-command assignment. Active ambient variables expand to opaque `__VA_AMBIENT_<NAME>__` tokens
// (never literal `$NAME`) so parent expansions cannot undergo a bogus second expansion in child shells, while
// explicit removals (`unset`, `export -n`, `env -u`, `env -i`) clear them so child shells expand them to `""`.
const AMBIENT_SHELL_VARS = new Set([
  "HOME",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "TMPDIR",
  "USER",
  "LOGNAME",
  "PWD",
  "OLDPWD",
  "PATH",
  "SHELL",
]);
const AMBIENT_SENTINEL = Symbol("ambient");

function parseSegmentArgsAndInputRedirects(
  segment,
  hdStore = null,
  expandVars = null,
  cmdStore = null,
  expandAmbient = AMBIENT_SHELL_VARS,
  positionalArgs = null,
  shellArg0 = null,
) {
  const args = [];
  const inputRedirects = [];
  const assignWordIndices = new Set();
  const cmdSubUsages = [];
  let lastStdin = null;
  let i = 0;
  const n = segment.length;
  // R37 S3a / R38 S3a: Leading unquoted assignments (`A=1 B=$A`, `A=1 B=$(command -v "$A")`) evaluate
  // left-to-right against an evolving copy of `expandVars`, whereas command words, arguments, and redirections
  // evaluate against pre-command `expandVars`.
  const assignVars = expandVars ? new Map(expandVars) : null;
  const assignAmbient = expandAmbient ? new Set(expandAmbient) : null;
  const assignedInSeg = new Set();
  let inLeadingAssigns = true;
  let inTimeHeader = false;
  let expectTimeFlagArg = false;

  const tryExpandVarAt = (idx, activeVars, activeAmbient) => {
    if (!activeVars || segment[idx] !== "$") return null;
    const rest = segment.slice(idx);
    if (shellArg0 !== null) {
      const posZero = /^\$\{0\}|^\$0/.exec(rest);
      if (posZero) {
        return { value: shellArg0, len: posZero[0].length, isPositional: true };
      }
    }
    if (positionalArgs !== null) {
      const posNum = /^\$\{(\d+)\}|^\$([1-9])/.exec(rest);
      if (posNum) {
        const num = Number.parseInt(posNum[1] ?? posNum[2], 10);
        if (num >= 1) {
          return { value: positionalArgs[num - 1] ?? "", len: posNum[0].length, isPositional: true };
        }
      }
      const posCount = /^\$(?:#|\{#\})/.exec(rest);
      if (posCount) {
        return { value: String(positionalArgs.length), len: posCount[0].length, isPositional: true };
      }
    }
    const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}|^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
    if (!m) return null;
    const key = m[1] ?? m[2];
    if (activeVars.has(key)) return { value: activeVars.get(key), len: m[0].length };
    if (activeAmbient && activeAmbient.has(key)) return { value: `__VA_AMBIENT_${key}__`, len: m[0].length };
    return { value: "", len: m[0].length };
  };

  const tryExpandCmdSubAt = (idx, activeVars, activeAmbient) => {
    if (!cmdStore || !segment.startsWith("__VA_CMD_SUB__", idx)) return null;
    const m = /^__VA_CMD_SUB__(\d+)__/.exec(segment.slice(idx));
    if (!m) return null;
    const subIdx = Number.parseInt(m[1], 10);
    const varsSnap = activeVars ? new Map(activeVars) : null;
    const ambientSnap = activeAmbient ? new Set(activeAmbient) : null;
    const clearedUnset = activeVars === assignVars && assignedInSeg.size ? new Set(assignedInSeg) : null;
    cmdSubUsages.push({ idx: subIdx, vars: varsSnap, ambientVars: ambientSnap, clearedUnset });
    const subText = cmdStore[subIdx];
    return {
      value: resolveCommandSubValue(subText, activeVars, activeAmbient, positionalArgs, shellArg0) ?? "",
      len: m[0].length,
    };
  };

  // R53 #4: Support positional argument expansion (`"$@"`, `"$*"`, unquoted `$@`/`$*`, `$1`..`$N`, `$#`) so
  // forwarding functions (`env() { command env "$@"; }; env va survey`, `run() { va "$@"; }; run survey`)
  // expand accurately into zero, one, or multiple words.
  const readWords = (activeVars = expandVars, activeAmbient = expandAmbient, allowWordSplit = true) => {
    const words = [];
    let cur = "";
    let quote = null;
    let hasContent = false;
    let dqHadOnlyAt = false;
    let dqHasOther = false;
    const appendUnquotedSplit = (str, startNewField = false) => {
      if (!str) return;
      if (!allowWordSplit) {
        cur += str;
        hasContent = true;
        return;
      }
      if (startNewField && hasContent) {
        words.push(cur);
        cur = "";
        hasContent = false;
      }
      const startsWs = /^\s/.test(str);
      const endsWs = /\s$/.test(str);
      const parts = str.split(/\s+/).filter(Boolean);
      if (!parts.length) {
        if (hasContent) {
          words.push(cur);
          cur = "";
          hasContent = false;
        }
        return;
      }
      if (startsWs && hasContent) {
        words.push(cur);
        cur = "";
        hasContent = false;
      }
      for (let pIdx = 0; pIdx < parts.length; pIdx++) {
        if (pIdx === 0) {
          cur += parts[0];
          hasContent = true;
        } else {
          words.push(cur);
          cur = parts[pIdx];
          hasContent = true;
        }
      }
      if (endsWs && hasContent) {
        words.push(cur);
        cur = "";
        hasContent = false;
      }
    };
    while (i < n) {
      const ch = segment[i];
      if (quote === "'") {
        if (ch === "'") quote = null;
        else cur += ch;
        i++;
        continue;
      }
      if (quote === '"') {
        if (ch === "\\" && i + 1 < n && /["\\$`\n]/.test(segment[i + 1])) {
          cur += segment[++i];
          dqHasOther = true;
          hasContent = true;
        } else if (ch === '"') {
          quote = null;
          if (!dqHadOnlyAt || dqHasOther) hasContent = true;
          dqHadOnlyAt = false;
          dqHasOther = false;
        } else {
          if (activeVars && positionalArgs !== null && ch === "$") {
            const atM = /^\$(?:@|\{@\})/.exec(segment.slice(i));
            if (atM) {
              if (!allowWordSplit) {
                cur += positionalArgs.join(" ");
                dqHasOther = true;
                hasContent = true;
              } else if (positionalArgs.length === 0) {
                dqHadOnlyAt = true;
              } else if (positionalArgs.length === 1) {
                cur += positionalArgs[0];
                dqHasOther = true;
                hasContent = true;
              } else {
                words.push(cur + positionalArgs[0]);
                for (let k = 1; k < positionalArgs.length - 1; k++) words.push(positionalArgs[k]);
                cur = positionalArgs[positionalArgs.length - 1];
                dqHasOther = true;
                hasContent = true;
              }
              i += atM[0].length;
              continue;
            }
            const starM = /^\$(?:\*|\{\*\})/.exec(segment.slice(i));
            if (starM) {
              cur += positionalArgs.join(" ");
              dqHasOther = true;
              hasContent = true;
              i += starM[0].length;
              continue;
            }
          }
          const cmdExp = tryExpandCmdSubAt(i, activeVars, activeAmbient);
          if (cmdExp) {
            cur += cmdExp.value;
            dqHasOther = true;
            hasContent = true;
            i += cmdExp.len;
            continue;
          }
          const exp = tryExpandVarAt(i, activeVars, activeAmbient);
          if (exp) {
            cur += exp.value;
            dqHasOther = true;
            hasContent = true;
            i += exp.len;
            continue;
          }
          cur += ch;
          dqHasOther = true;
          hasContent = true;
        }
        i++;
        continue;
      }
      if (/\s/.test(ch)) break;
      if (ch === "#" && !hasContent && words.length === 0) {
        i = n;
        break;
      }
      if (ch === "<" || ch === ">") break;
      if (ch === "&" && segment[i + 1] === ">") break;
      // S64: Keep Bash array assignments (`commands=(foo va run)`, `arr+=(va run)`) as a single assignment word
      // so elements inside `(...)` are never tokenized as standalone commands.
      if (ch === "(" && /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=$/.test(cur)) {
        let j = i + 1;
        let depth = 1;
        let q = null;
        while (j < n && depth > 0) {
          const c = segment[j];
          if (q === "'") {
            if (c === "'") q = null;
          } else if (q === '"') {
            if (c === "\\" && j + 1 < n) j++;
            else if (c === '"') q = null;
          } else if (c === "\\" && j + 1 < n) {
            j++;
          } else if (c === "'" || c === '"') {
            q = c;
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        if (depth === 0) {
          hasContent = true;
          cur += segment.slice(i, j + 1);
          i = j + 1;
          continue;
        }
      }
      if (ch === "\\" && i + 1 < n) {
        hasContent = true;
        cur += segment[++i];
      } else if (ch === "'") {
        hasContent = true;
        quote = "'";
      } else if (ch === '"') {
        quote = '"';
        dqHadOnlyAt = false;
        dqHasOther = false;
      } else {
        if (activeVars && positionalArgs !== null && ch === "$") {
          const listM = /^\$(?:[@*]|\{[@*]\})/.exec(segment.slice(i));
          if (listM) {
            if (!allowWordSplit) {
              const joined = positionalArgs.join(" ");
              if (joined !== "") {
                cur += joined;
                hasContent = true;
              }
            } else {
              let emittedAny = false;
              for (const arg of positionalArgs) {
                if (!arg) continue;
                appendUnquotedSplit(arg, emittedAny);
                emittedAny = true;
              }
            }
            i += listM[0].length;
            continue;
          }
        }
        const cmdExp = tryExpandCmdSubAt(i, activeVars, activeAmbient);
        if (cmdExp) {
          if (cmdExp.value !== "") hasContent = true;
          cur += cmdExp.value;
          i += cmdExp.len;
          continue;
        }
        const exp = tryExpandVarAt(i, activeVars, activeAmbient);
        if (exp) {
          if (exp.isPositional && allowWordSplit) {
            appendUnquotedSplit(exp.value, false);
          } else {
            if (exp.value !== "") hasContent = true;
            cur += exp.value;
          }
          i += exp.len;
          continue;
        }
        hasContent = true;
        cur += ch;
      }
      i++;
    }
    if (hasContent) words.push(cur);
    return words;
  };
  const readWord = (activeVars = expandVars, activeAmbient = expandAmbient) => {
    const words = readWords(activeVars, activeAmbient, false);
    return words.length ? words[0] : null;
  };

  while (i < n) {
    while (i < n && /\s/.test(segment[i])) i++;
    if (i >= n) break;
    if (segment[i] === "#") break;
    // Optional fd prefix (all digits immediately before `<` or `>`) or `&>` redirect.
    let fdEnd = i;
    while (fdEnd < n && segment[fdEnd] >= "0" && segment[fdEnd] <= "9") fdEnd++;
    const hasRedirStart =
      (fdEnd < n && (segment[fdEnd] === "<" || segment[fdEnd] === ">")) ||
      (segment[i] === "&" && segment[i + 1] === ">");
    if (hasRedirStart) {
      let opIdx = segment[i] === "&" ? i + 1 : fdEnd;
      const opChar = segment[opIdx];
      if (opChar === "<") {
        const fd = fdEnd > i ? Number.parseInt(segment.slice(i, fdEnd), 10) : 0;
        if (segment[opIdx + 1] === "<") {
          // `<<` (heredoc) or `<<<` (here-string): skip operator and target word (not a file read).
          const isHereString = segment[opIdx + 2] === "<";
          i = opIdx + (isHereString ? 3 : 2);
          if (segment[i] === "-" && !isHereString) i++;
          while (i < n && /\s/.test(segment[i])) i++;
          const hsWord = readWord();
          if (isHereString && fd === 0) lastStdin = { kind: "herestring", body: hsWord ?? "" };
        } else if (segment[opIdx + 1] === "&" || segment[opIdx + 1] === "(") {
          const isDup = segment[opIdx + 1] === "&";
          i = opIdx + 2;
          while (i < n && /\s/.test(segment[i])) i++;
          readWord();
          if (isDup && fd === 0) lastStdin = { kind: "dup" };
        } else {
          i = opIdx + (segment[opIdx + 1] === ">" ? 2 : 1);
          while (i < n && /\s/.test(segment[i])) i++;
          const target = readWord();
          if (target) inputRedirects.push(target);
          if (fd === 0) lastStdin = { kind: "file", target: target ?? "" };
        }
      } else {
        // Output redirection (`>`, `>>`, `>|`, `>&`, `&>`, `&>>`): skip operator and target word.
        i = opIdx + 1;
        if (segment[i] === ">" || segment[i] === "|" || segment[i] === "&") i++;
        while (i < n && /\s/.test(segment[i])) i++;
        readWord();
      }
      continue;
    }
    const wordStart = i;
    const rawAssignPrefix =
      inLeadingAssigns && !expectTimeFlagArg ? /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)/.exec(segment.slice(wordStart)) : null;
    const isArrayAssign = rawAssignPrefix !== null && segment[wordStart + rawAssignPrefix[0].length] === "(";
    const isScalarAssign = rawAssignPrefix !== null && !isArrayAssign;
    const words = readWords(
      isScalarAssign ? assignVars : expandVars,
      isScalarAssign ? assignAmbient : expandAmbient,
      !isScalarAssign,
    );
    for (const word of words) {
      const hdMatch = hdStore ? word.match(/^__VA_HD_BODY__(\d+)__$/) : null;
      if (hdMatch) {
        const hd = hdStore[Number.parseInt(hdMatch[1], 10)];
        if (hd && (hd.fd ?? 0) === 0) lastStdin = { kind: "heredoc", hd };
        continue;
      }
      const wordIdx = args.length;
      args.push(word);
      if (inLeadingAssigns) {
        if (expectTimeFlagArg) {
          expectTimeFlagArg = false;
        } else if (isScalarAssign) {
          inTimeHeader = false;
          assignWordIndices.add(wordIdx);
          if (assignVars) {
            const name = rawAssignPrefix[1];
            const op = rawAssignPrefix[2];
            const val = word.slice(rawAssignPrefix[0].length);
            assignedInSeg.add(name);
            const prev = assignVars.has(name)
              ? assignVars.get(name)
              : assignAmbient?.has(name)
                ? `__VA_AMBIENT_${name}__`
                : "";
            if (assignAmbient) assignAmbient.delete(name);
            if (op === "+=") assignVars.set(name, prev + val);
            else assignVars.set(name, val);
          }
        } else if (isArrayAssign) {
          inTimeHeader = false;
          assignWordIndices.add(wordIdx);
        } else if (inTimeHeader) {
          if (word === "--") {
            inTimeHeader = false;
          } else if (word === "-o" || word === "-f" || word === "--output" || word === "--format") {
            expectTimeFlagArg = true;
          } else if (
            /^-[paqv]+$/.test(word) ||
            word.startsWith("--output=") ||
            word.startsWith("--format=") ||
            word === "--portability" ||
            word === "--append" ||
            word === "--quiet" ||
            word === "--verbose"
          ) {
            // stay in time header
          } else {
            inTimeHeader = false;
            inLeadingAssigns = false;
          }
        } else if (
          /^[({!]+$/.test(word) ||
          word === "if" ||
          word === "then" ||
          word === "elif" ||
          word === "else" ||
          word === "do" ||
          word === "while" ||
          word === "until"
        ) {
          // Shell keyword prefixes still allow leading assignments on the following simple command.
        } else if (normalizeCmdName(word) === "time") {
          inTimeHeader = true;
        } else {
          inLeadingAssigns = false;
        }
      }
    }
  }
  return { args, inputRedirects, lastStdin, assignWordIndices, cmdSubUsages };
}

function segmentReadsSkillFile(segment, parsed = null) {
  const { args, inputRedirects, tokens } = parsed ?? parseSegmentArgsAndInputRedirects(segment);
  if (inputRedirects.some((target) => isSkillPath(target))) return true;
  const cleanArgs = tokens ?? stripLeadingShellPrefixes(args);
  if (!cleanArgs.length) return false;
  const head = normalizeCmdName(cleanArgs[0]);
  const rest = cleanArgs.slice(1);
  // S30: Distinguish search patterns / scripts from input file operands for grep, rg, ag, sed, and awk.
  if (head === "grep" || head === "egrep" || head === "fgrep" || head === "rg" || head === "ag") {
    const spec = head === "rg" ? CMD_VALUE_FLAGS.rg : head === "ag" ? CMD_VALUE_FLAGS.ag : CMD_VALUE_FLAGS.grep;
    const { positionals, hasExplicitProgram, hasFilesFlag } = parseCommandOperands(rest, spec);
    if (head === "rg" && hasFilesFlag) return false;
    const fileOperands = hasExplicitProgram ? positionals : positionals.slice(1);
    return fileOperands.some((arg) => isSkillPath(arg));
  }
  if (head === "sed") {
    const { positionals, hasExplicitProgram } = parseCommandOperands(rest, CMD_VALUE_FLAGS.sed);
    const fileOperands = hasExplicitProgram ? positionals : positionals.slice(1);
    return fileOperands.some((arg) => isSkillPath(arg));
  }
  if (head === "awk" || head === "gawk" || head === "mawk" || head === "nawk") {
    const { positionals, hasExplicitProgram } = parseCommandOperands(rest, CMD_VALUE_FLAGS.awk);
    const fileOperands = (hasExplicitProgram ? positionals : positionals.slice(1)).filter((a) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(a));
    return fileOperands.some((arg) => isSkillPath(arg));
  }
  if (SKILL_SIMPLE_READ_CMDS.has(head)) {
    const { positionals } = parseCommandOperands(rest, CMD_VALUE_FLAGS[head] ?? EMPTY_FLAG_SPEC);
    return positionals.some((arg) => isSkillPath(arg));
  }
  if (SKILL_INTERPRETER_CMDS.has(head)) {
    return interpreterReadsSkillFile(head, rest);
  }
  return false;
}

/**
 * S64: Removes unquoted and double-quoted POSIX `\<newline>` line continuations so split commands like
 * `va \<newline>run` join back into `va run` before segment splitting. Preserves single-quoted strings verbatim.
 */
function stripLineContinuations(input) {
  let out = "";
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      if (input[i + 1] === "\n") {
        i++;
        continue;
      }
      if (input[i + 1] === "\r" && input[i + 2] === "\n") {
        i += 2;
        continue;
      }
      if (i + 1 < input.length) {
        out += ch + input[++i];
        continue;
      }
    }
    if (ch === "'" && !quote) quote = "'";
    else if (ch === '"') quote = quote === '"' ? null : '"';
    out += ch;
  }
  return out;
}

/**
 * S64: Extracts shell function definitions (`name() { ... }`, `function name [()] { ... }`, `name() ( ... )`)
 * from `input` at command-start positions, emitting ordered `__VA_FN_DEF__<id>` markers in `topLevel` so
 * uncalled definitions (like `va() { echo ok; }`) are never mistaken for live CLI invocations while execution
 * order (`va run; va() { ... }` vs `va() { ... }; va run`) and called function bodies are preserved accurately.
 */
function extractShellFunctions(input, { fnStore = null } = {}) {
  const defs = fnStore ?? [];
  let topLevel = "";
  let i = 0;
  const n = input.length;
  let quote = null;
  let atCmdStart = true;

  const findBalancedClose = (openIdx, openCh, closeCh) => {
    let j = openIdx + 1;
    let depth = 1;
    let q = null;
    while (j < n && depth > 0) {
      const c = input[j];
      if (q === "'") {
        if (c === "'") q = null;
      } else if (q === '"') {
        if (c === "\\" && j + 1 < n) j++;
        else if (c === '"') q = null;
      } else if (c === "\\" && j + 1 < n) {
        j++;
      } else if (c === "'" || c === '"') {
        q = c;
      } else if (c === openCh) {
        depth++;
      } else if (c === closeCh) {
        depth--;
        if (depth === 0) return j;
      }
      j++;
    }
    return -1;
  };

  while (i < n) {
    const ch = input[i];
    if (quote === "'") {
      topLevel += ch;
      if (ch === "'") quote = null;
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < n) {
        topLevel += ch + input[i + 1];
        i += 2;
      } else {
        topLevel += ch;
        if (ch === '"') quote = null;
        i++;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      topLevel += ch + input[i + 1];
      atCmdStart = false;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      topLevel += ch;
      atCmdStart = false;
      i++;
      continue;
    }
    // Keep `$(...)` and backtick command substitutions opaque here so inner function definitions stay scoped to
    // the subshell when `consumeCommandSubstitutions` inspects them.
    if (ch === "$" && input[i + 1] === "(") {
      const closeIdx = findBalancedClose(i + 1, "(", ")");
      if (closeIdx !== -1) {
        topLevel += input.slice(i, closeIdx + 1);
        atCmdStart = false;
        i = closeIdx + 1;
        continue;
      }
    }
    if (ch === "`") {
      let j = i + 1;
      while (j < n && input[j] !== "`") {
        if (input[j] === "\\" && j + 1 < n) j++;
        j++;
      }
      if (j < n) {
        topLevel += input.slice(i, j + 1);
        atCmdStart = false;
        i = j + 1;
        continue;
      }
    }
    if (atCmdStart && !/\s/.test(ch)) {
      // Keep balanced subshells `(...)` opaque here so inner function definitions stay scoped to the subshell.
      if (ch === "(") {
        const closeIdx = findBalancedClose(i, "(", ")");
        if (closeIdx !== -1) {
          topLevel += input.slice(i, closeIdx + 1);
          atCmdStart = false;
          i = closeIdx + 1;
          continue;
        }
      }
      const rest = input.slice(i);
      const kw = rest.match(/^(if|elif|then|else|while|until|do|!)(?=[\s;|&({]|$)/);
      if (kw) {
        topLevel += kw[1];
        i += kw[1].length;
        atCmdStart = true;
        continue;
      }
      const m =
        rest.match(/^function[ \t]+([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*(?:\([ \t]*\))?[ \t\r\n]*([{(])/) ??
        rest.match(/^([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*\([ \t]*\)[ \t\r\n]*([{(])/);
      if (m) {
        // R50 #5: Shell function names are case-sensitive in POSIX/Bash (`f` and `F` are distinct functions).
        const name = m[1];
        const openCh = m[2];
        const closeCh = openCh === "{" ? "}" : ")";
        const openIdx = i + m[0].length - 1;
        const closeIdx = findBalancedClose(openIdx, openCh, closeCh);
        if (closeIdx !== -1) {
          const id = defs.length;
          const body = input.slice(openIdx + 1, closeIdx);
          defs.push({ id, name, body, subshell: openCh === "(", offset: topLevel.length });
          const prevTrim = topLevel.trimEnd();
          const afterPipe = (prevTrim.endsWith("|") && !prevTrim.endsWith("||")) || prevTrim.endsWith("|&");
          let after = closeIdx + 1;
          while (after < n && (input[after] === " " || input[after] === "\t")) after++;
          const nextCh = input[after];
          const needsSep = Boolean(nextCh) && nextCh !== "\n" && nextCh !== ";" && nextCh !== "|" && nextCh !== "&" && nextCh !== ")";
          topLevel += `${afterPipe ? " " : "\n"}__VA_FN_DEF__${id}${needsSep ? "\n" : " "}`;
          i = closeIdx + 1;
          atCmdStart = true;
          continue;
        }
      }
    }
    topLevel += ch;
    if (ch === "\n" || ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === "{") {
      atCmdStart = true;
    } else if (!/\s/.test(ch)) {
      atCmdStart = false;
    }
    i++;
  }
  return { topLevel, defs };
}

function findBalancedBraceGroupEnd(input, openIdx) {
  let depth = 0;
  let quote = null;
  for (let i = openIdx; i < input.length; i++) {
    const c = input[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && i + 1 < input.length) i++;
      else if (c === '"') quote = null;
      continue;
    }
    if (c === "\\" && i + 1 < input.length) {
      i++;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "$" && input[i + 1] === "{") {
      const closeParam = findBalancedDelimOnLine(input, i + 1, "{", "}");
      if (closeParam !== -1) {
        i = closeParam;
        continue;
      }
    }
    if (c === "{" && /\s/.test(input[i + 1] ?? "")) {
      depth++;
    } else if (c === "}" && (i === 0 || /[\s;\n&]/.test(input[i - 1])) && (i + 1 === input.length || /[\s;\n|&)<>]/.test(input[i + 1]))) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function skipTrailingRedirections(input, startIdx) {
  let i = startIdx;
  const n = input.length;
  while (i < n) {
    while (i < n && (input[i] === " " || input[i] === "\t")) i++;
    if (i >= n) break;
    let fdEnd = i;
    while (fdEnd < n && input[fdEnd] >= "0" && input[fdEnd] <= "9") fdEnd++;
    const isAmpRedir = input[i] === "&" && input[i + 1] === ">";
    const isStdRedir = fdEnd < n && (input[fdEnd] === "<" || input[fdEnd] === ">");
    if (!isAmpRedir && !isStdRedir) break;
    let op = isAmpRedir ? i + 1 : fdEnd;
    if (input[op] === "<") {
      if (input[op + 1] === "<" && input[op + 2] === "<") op += 3;
      else if (input[op + 1] === "<" || input[op + 1] === "&" || input[op + 1] === ">") op += 2;
      else op += 1;
    } else {
      if (input[op + 1] === ">" || input[op + 1] === "|" || input[op + 1] === "&") op += 2;
      else op += 1;
    }
    i = op;
    while (i < n && (input[i] === " " || input[i] === "\t")) i++;
    let q = null;
    while (i < n) {
      const c = input[i];
      if (q === "'") {
        if (c === "'") q = null;
      } else if (q === '"') {
        if (c === "\\" && i + 1 < n) i++;
        else if (c === '"') q = null;
      } else if (c === "\\" && i + 1 < n) {
        i++;
      } else if (c === "'" || c === '"') {
        q = c;
      } else if (/[\s;|&()<>]/.test(c)) {
        break;
      }
      i++;
    }
  }
  while (i < n && (input[i] === " " || input[i] === "\t")) i++;
  return i;
}

/**
 * R43 #7 / R44 #11: Splits shell input into `{ text, isolated }` statements where pipeline stages (`|` / `|&`,
 * including multiline continuations across newlines and redirected brace groups `{ ...; } 2>&1 | ...`) and
 * backgrounded commands / compound `and_or` lists (`cmd1 && cmd2 &`) are isolated so their variable/export/
 * unset/function mutations stay scoped to a subshell instead of leaking into the parent shell.
 */
function splitShellStatements(input) {
  const statements = [];
  let cur = "";
  let quote = null;
  let prevWasPipe = false;
  let pendingListCont = false;
  let pendingAndOrOp = null;
  let andOrStartIdx = 0;
  let andOrTextStart = 0;
  const pushStmt = (stmt) => {
    statements.push({ ...stmt, andOrOp: pendingAndOrOp, pipeContinuation: prevWasPipe });
    pendingAndOrOp = null;
  };
  const parseCompoundPrefix = (prefixText) => {
    const words = prefixText.trim().split(/\s+/).filter(Boolean);
    let negated = false;
    let condStart = false;
    let condEnd = false;
    for (const w of words) {
      if (w === "!") negated = !negated;
      else if (w === "if" || w === "elif" || w === "while" || w === "until") {
        condStart = true;
        condEnd = false;
      } else if (w === "then" || w === "do" || w === "else") {
        condEnd = true;
        condStart = false;
      }
    }
    return { negated, condStart, condEnd };
  };
  const emit = (text, isolated, isBackground = false) => {
    const trimmed = text.trim();
    if (trimmed) pushStmt({ text: trimmed, isolated, ...(isBackground ? { isBackground: true } : {}) });
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === "\\" && i + 1 < input.length) {
        cur += input[++i];
        continue;
      }
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      cur += ch + input[++i];
      pendingListCont = false;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      pendingListCont = false;
      continue;
    }
    // S64: Keep Bash array assignments (`commands=(va run)`, `arr+=(va run)`) intact inside the assignment segment
    // rather than splitting `(` into a separate command.
    if (ch === "(" && /(?:^|\s)[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=$/.test(cur)) {
      let j = i + 1;
      let depth = 1;
      let q = null;
      while (j < input.length && depth > 0) {
        const c = input[j];
        if (q === "'") {
          if (c === "'") q = null;
        } else if (q === '"') {
          if (c === "\\" && j + 1 < input.length) j++;
          else if (c === '"') q = null;
        } else if (c === "\\" && j + 1 < input.length) {
          j++;
        } else if (c === "'" || c === '"') {
          q = c;
        } else if (c === "(") {
          depth++;
        } else if (c === ")") {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      if (depth === 0) {
        cur += input.slice(i, j + 1);
        pendingListCont = false;
        i = j;
        continue;
      }
    }
    // R43 #7 / R44 #11 / R45 #10 / R46 #9: Keep EVERY balanced brace group `{ ...; }` intact as a single compound
    // statement (marking `isolated` when preceded/followed by a pipe or trailing `&`) so internal `;`/`\n` inside
    // `{ ...; }` never splits an enclosing backgrounded `and_or` list like `{ unset VA; } && true &`.
    if (ch === "{" && input[i - 1] !== "$" && /\s/.test(input[i + 1] ?? "")) {
      const trimmedCur = cur.trim();
      if (!trimmedCur || /^(?:(?:if|elif|while|until|then|else|do|time(?:\s+-p)?|!)(?:\s+(?:if|elif|while|until|then|else|do|time(?:\s+-p)?|!))*)$/.test(trimmedCur)) {
        const closeBrace = findBalancedBraceGroupEnd(input, i);
        if (closeBrace !== -1) {
          const after = skipTrailingRedirections(input, closeBrace + 1);
          const followedByPipe = input[after] === "|" && input[after + 1] !== "|";
          const followedByBg = input[after] === "&" && input[after + 1] !== "&" && input[after + 1] !== ">";
          const prefix = parseCompoundPrefix(trimmedCur);
          cur = "";
          pushStmt({
            text: input.slice(i, closeBrace + 1),
            isolated: prevWasPipe || followedByPipe || followedByBg,
            isBraceGroup: true,
            ...(followedByBg ? { isBackground: true } : {}),
            ...(prefix.negated ? { negatedPrefix: true } : {}),
            ...(prefix.condStart ? { condStart: true } : {}),
            ...(prefix.condEnd ? { condEnd: true } : {}),
          });
          prevWasPipe = false;
          pendingListCont = false;
          i = closeBrace;
          continue;
        }
      }
    }
    // R22 #7 / R23 #7: Capture balanced `(( ... ))` arithmetic clauses (standalone `(( ... ))`, `if (( ... ))`,
    // `while (( ... ))`, `time (( ... ))`, `time -p (( ... ))`, and C-style `for ((i=0; va; i++))`) as a single
    // segment so arithmetic identifiers inside `(( ... ))` are never split into shell commands.
    if (ch === "(" && input[i + 1] === "(" && input[i - 1] !== "$" && input[i - 1] !== "<" && input[i - 1] !== ">") {
      const trimmedCur = cur.trim();
      if (!trimmedCur || /^(?:(?:if|elif|while|until|then|else|do|for|time(?:\s+-p)?|\{|!)(?:\s+(?:if|elif|while|until|then|else|do|for|time(?:\s+-p)?|\{|!))*)$/.test(trimmedCur)) {
        const arithEnd = findBalancedDoubleParenEnd(input, i);
        if (arithEnd !== -1) {
          const prefix = parseCompoundPrefix(trimmedCur);
          cur = "";
          pushStmt({
            text: input.slice(i, arithEnd + 1),
            isolated: prevWasPipe,
            ...(prefix.condStart ? { condStart: true } : {}),
            ...(prefix.condEnd ? { condEnd: true } : {}),
          });
          prevWasPipe = false;
          pendingListCont = false;
          i = arithEnd;
          continue;
        }
      }
    }
    // S69 (#8): Keep balanced subshells `(...)` at command-start position as a single segment so `inspectShellCommand`
    // evaluates them with a cloned function-definition map and discards subshell `unset`/definitions on return.
    if (ch === "(" && input[i - 1] !== "<" && input[i - 1] !== ">") {
      const trimmedCur = cur.trim();
      if (!trimmedCur || /^(?:(?:if|elif|while|until|then|else|do|time(?:\s+-p)?|\{|!)(?:\s+(?:if|elif|while|until|then|else|do|time(?:\s+-p)?|\{|!))*)$/.test(trimmedCur)) {
        let j = i + 1;
        let depth = 1;
        let q = null;
        while (j < input.length && depth > 0) {
          const c = input[j];
          if (q === "'") {
            if (c === "'") q = null;
          } else if (q === '"') {
            if (c === "\\" && j + 1 < input.length) j++;
            else if (c === '"') q = null;
          } else if (c === "\\" && j + 1 < input.length) {
            j++;
          } else if (c === "'" || c === '"') {
            q = c;
          } else if (c === "(") {
            depth++;
          } else if (c === ")") {
            depth--;
            if (depth === 0) break;
          }
          j++;
        }
        if (depth === 0) {
          const prefix = parseCompoundPrefix(trimmedCur);
          cur = "";
          pushStmt({
            text: input.slice(i, j + 1),
            isolated: true,
            ...(prefix.negated ? { negatedPrefix: true } : {}),
            ...(prefix.condStart ? { condStart: true } : {}),
            ...(prefix.condEnd ? { condEnd: true } : {}),
          });
          prevWasPipe = false;
          pendingListCont = false;
          i = j;
          continue;
        }
      }
    }
    // R44 #11 / R45 #10: A newline immediately following `|`, `|&`, `&&`, or `||` (with only whitespace in
    // between) continues the pipeline or compound `and_or` list onto the next line rather than terminating it.
    if (ch === "\n") {
      if ((prevWasPipe || pendingListCont) && !cur.trim()) continue;
      emit(cur, prevWasPipe);
      cur = "";
      prevWasPipe = false;
      pendingListCont = false;
      pendingAndOrOp = null;
      andOrStartIdx = statements.length;
      andOrTextStart = i + 1;
      continue;
    }
    // S61: Split on unquoted subshell delimiters `(` / `)` as well as `;` so malformed/unmatched parens still split.
    if (ch === ";" || ch === "(" || ch === ")") {
      emit(cur, prevWasPipe);
      cur = "";
      prevWasPipe = false;
      pendingListCont = false;
      pendingAndOrOp = null;
      andOrStartIdx = statements.length;
      andOrTextStart = i + 1;
      continue;
    }
    if ((ch === "&" || ch === "|") && input[i + 1] === ch) {
      emit(cur, prevWasPipe);
      cur = "";
      prevWasPipe = false;
      pendingListCont = true;
      pendingAndOrOp = ch === "&" ? "&&" : "||";
      i++;
      continue;
    }
    // S64 / R43 #7 / R44 #11: Split on single background `&` (excluding `2>&1`, `<&0`, `&>/dev/null`). Because
    // `&&`/`||`/`|` bind tighter than `&`, wrap the entire preceding `and_or` list into one isolated subshell list.
    if (ch === "&" && input[i - 1] !== ">" && input[i - 1] !== "<" && input[i + 1] !== ">") {
      if (statements.length > andOrStartIdx) {
        statements.length = andOrStartIdx;
        const bgSlice = input.slice(andOrTextStart, i).trim();
        if (bgSlice) statements.push({ text: bgSlice, isolated: true, isGroupList: true, isBackground: true, andOrOp: null, pipeContinuation: false });
      } else {
        emit(cur, true, true);
      }
      cur = "";
      prevWasPipe = false;
      pendingListCont = false;
      pendingAndOrOp = null;
      andOrStartIdx = statements.length;
      andOrTextStart = i + 1;
      continue;
    }
    // R43 #7: Pipeline operators `|` and Bash `|&` mark both sides isolated so pipeline subshell changes do not leak.
    if (ch === "|") {
      emit(cur, true);
      cur = "";
      prevWasPipe = true;
      pendingListCont = false;
      if (input[i + 1] === "&") i++;
      continue;
    }
    if (!/\s/.test(ch)) pendingListCont = false;
    cur += ch;
  }
  emit(cur, prevWasPipe);
  return statements;
}

function splitShellSegments(input) {
  return splitShellStatements(input).map((s) => s.text);
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let started = false;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else cur += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < segment.length && /["\\$`\n]/.test(segment[i + 1])) {
        cur += segment[++i];
      } else if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      continue;
    }
    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(cur);
        cur = "";
        started = false;
      }
      continue;
    }
    if (ch === "#" && !started) break;
    started = true;
    if (ch === "\\" && i + 1 < segment.length) {
      cur += segment[++i];
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else {
      cur += ch;
    }
  }
  if (started) tokens.push(cur);
  return tokens;
}

function stripLeadingShellPrefixesWithMeta(tokens, assignWordIndices = null, activeDefs = null) {
  let i = 0;
  let bypassFunctions = false;
  // R53 #6 / R54 #5: Track 3-state dispatch mode across chained wrappers:
  // - `"any"`: shell keywords, functions, builtins, and external binaries are all eligible (initial & after `command`)
  // - `"builtin"`: only shell builtins are eligible (after `builtin`; `command` restores `"any"`, `exec` transitions to `"external"`)
  // - `"external"`: only external PATH executables are eligible (after `exec`, `nohup`, `env`, `timeout`, or path-qualified `time`;
  //   shell builtins such as `command`, `exec`, `builtin`, `export`, `unset`, `set`, `shift` are never dispatched)
  let dispatchMode = "any";
  let sawCommandWrapper = false;
  let execArg0 = null;
  let execLogin = false;
  let negated = false;
  let startsCondition = false;
  let endsCondition = false;
  const assignments = [];
  const envOps = [];
  // R55 #7 / R57 #4: Parse `exec [-cl] [-a name] [--]` uniformly in both builtin-only and normal dispatch modes,
  // supporting attached `-a<name>` (`-ava`, `-cava`, `-lava`, `-ac`) and `-l` login-shell `$0` prefixing.
  const parseExecOptions = (startIdx) => {
    let idx = startIdx;
    while (idx < tokens.length) {
      const tok = tokens[idx];
      if (tok === "--") {
        idx++;
        break;
      }
      if (!tok.startsWith("-") || tok.length === 1) break;
      let valid = true;
      let tokClear = false;
      let tokLogin = false;
      let tokArg0 = undefined;
      let needsNextArg0 = false;
      for (let k = 1; k < tok.length; k++) {
        const ch = tok[k];
        if (ch === "c") {
          tokClear = true;
        } else if (ch === "l") {
          tokLogin = true;
        } else if (ch === "a") {
          if (k + 1 < tok.length) tokArg0 = tok.slice(k + 1);
          else needsNextArg0 = true;
          break;
        } else {
          valid = false;
          break;
        }
      }
      if (!valid) break;
      if (tokClear) envOps.push({ kind: "clear" });
      if (tokLogin) execLogin = true;
      idx++;
      if (needsNextArg0) {
        if (idx < tokens.length) execArg0 = tokens[idx++];
      } else if (tokArg0 !== undefined) {
        execArg0 = tokArg0;
      }
    }
    return idx;
  };
  while (i < tokens.length) {
    const t = tokens[i];
    const base = normalizeCmdName(t);
    if (dispatchMode === "builtin") {
      if (t === "command") {
        dispatchMode = "any";
        bypassFunctions = true;
        sawCommandWrapper = true;
        let queryOnly = false;
        i++;
        while (i < tokens.length) {
          if (tokens[i] === "--") {
            i++;
            break;
          }
          if (/^-[pvV]+$/.test(tokens[i])) {
            if (tokens[i].includes("v") || tokens[i].includes("V")) queryOnly = true;
            i++;
            continue;
          }
          break;
        }
        if (queryOnly) {
          return {
            tokens: [],
            bypassFunctions,
            builtinOnly: false,
            externalOnly: false,
            execArg0: null,
            execLogin: false,
            negated,
            startsCondition,
            endsCondition,
            assignments,
            envOps,
            hadCommand: true,
          };
        }
        continue;
      }
      if (t === "exec") {
        dispatchMode = "external";
        bypassFunctions = true;
        sawCommandWrapper = true;
        i = parseExecOptions(i + 1);
        continue;
      }
      if (t === "builtin") {
        bypassFunctions = true;
        dispatchMode = "builtin";
        sawCommandWrapper = true;
        i++;
        if (tokens[i] === "--") i++;
        else if (i < tokens.length && tokens[i].startsWith("-") && tokens[i].length > 1) {
          return {
            tokens: [],
            bypassFunctions,
            builtinOnly: true,
            externalOnly: false,
            execArg0: null,
            execLogin: false,
            negated,
            startsCondition,
            endsCondition,
            assignments,
            envOps,
            hadCommand: true,
          };
        }
        continue;
      }
      break;
    }
    if (dispatchMode === "any") {
      if (/^[({!]+$/.test(t)) {
        for (const ch of t) if (ch === "!") negated = !negated;
        i++;
        continue;
      }
      const canBeAssign = !assignWordIndices || assignWordIndices.has(i);
      const assignMatch = canBeAssign ? /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/.exec(t) : null;
      if (assignMatch) {
        assignments.push({ name: assignMatch[1], op: assignMatch[2], value: assignMatch[3] });
        i++;
        continue;
      }
      if (canBeAssign && /^[A-Za-z_][A-Za-z0-9_]*\[[^\]]*\]\+?=/ .test(t)) {
        i++;
        continue;
      }
      if (t === "if" || t === "elif" || t === "while" || t === "until") {
        startsCondition = true;
        endsCondition = false;
        i++;
        continue;
      }
      if (t === "then" || t === "else" || t === "do") {
        endsCondition = true;
        startsCondition = false;
        i++;
        continue;
      }
      // R24 #8 / R25 #8: Consume wrapper options for `time`, `command`, `exec`, `builtin`, `nohup`, `env`, and
      // `timeout`, normalizing absolute paths for external binaries (`/usr/bin/env`, `/usr/bin/timeout`, etc.).
      // `time` is a Bash reserved word (not shadowed by functions), whereas path-qualified `/usr/bin/time` runs
      // external binaries only.
      if (base === "time") {
        if (t !== base) {
          bypassFunctions = true;
          dispatchMode = "external";
        }
        i++;
        while (i < tokens.length) {
          if (tokens[i] === "--") {
            i++;
            break;
          }
          if (tokens[i] === "-o" || tokens[i] === "-f" || tokens[i] === "--output" || tokens[i] === "--format") {
            i += i + 1 < tokens.length ? 2 : 1;
            continue;
          }
          if (/^-[paqv]+$/.test(tokens[i]) || tokens[i].startsWith("--output=") || tokens[i].startsWith("--format=") || tokens[i] === "--portability" || tokens[i] === "--append" || tokens[i] === "--quiet" || tokens[i] === "--verbose") {
            i++;
            continue;
          }
          break;
        }
        continue;
      }
      // R52 #4: Check active shell functions BEFORE stripping shadowable wrappers (`command`, `exec`, `builtin`,
      // `nohup`, `env`, `timeout`) unless a prior wrapper bypassed functions or a path separator was used.
      if (!bypassFunctions && activeDefs && !/[\\/]/.test(t) && activeDefs.has(t)) break;
      if (t === "command") {
        bypassFunctions = true;
        sawCommandWrapper = true;
        let queryOnly = false;
        i++;
        while (i < tokens.length) {
          if (tokens[i] === "--") {
            i++;
            break;
          }
          if (/^-[pvV]+$/.test(tokens[i])) {
            if (tokens[i].includes("v") || tokens[i].includes("V")) queryOnly = true;
            i++;
            continue;
          }
          break;
        }
        if (queryOnly) {
          return {
            tokens: [],
            bypassFunctions,
            builtinOnly: false,
            externalOnly: false,
            execArg0: null,
            execLogin: false,
            negated,
            startsCondition,
            endsCondition,
            assignments,
            envOps,
            hadCommand: true,
          };
        }
        continue;
      }
      if (t === "exec") {
        bypassFunctions = true;
        dispatchMode = "external";
        sawCommandWrapper = true;
        i = parseExecOptions(i + 1);
        continue;
      }
      if (t === "builtin") {
        bypassFunctions = true;
        dispatchMode = "builtin";
        sawCommandWrapper = true;
        i++;
        if (tokens[i] === "--") i++;
        else if (i < tokens.length && tokens[i].startsWith("-") && tokens[i].length > 1) {
          return {
            tokens: [],
            bypassFunctions,
            builtinOnly: true,
            externalOnly: false,
            execArg0: null,
            execLogin: false,
            negated,
            startsCondition,
            endsCondition,
            assignments,
            envOps,
            hadCommand: true,
          };
        }
        continue;
      }
    }
    // External wrappers (`nohup`, `env`, `timeout`): valid in both `"any"` and `"external"` modes, and transition
    // subsequent lookup to `"external"` (PATH executables only — never shell builtins or functions).
    if (base === "nohup") {
      bypassFunctions = true;
      dispatchMode = "external";
      sawCommandWrapper = true;
      execArg0 = null;
      execLogin = false;
      i++;
      if (tokens[i] === "--") i++;
      continue;
    }
    if (base === "env") {
      bypassFunctions = true;
      dispatchMode = "external";
      sawCommandWrapper = true;
      execArg0 = null;
      execLogin = false;
      i++;
      let endEnvOpts = false;
      // R40 S3b: Record `env` modifications (`-i`/`-`, `-u`/`--unset`, `NAME=VALUE`) in order so child shells
      // inherit the modified environment without mutating the caller's shell variables.
      while (i < tokens.length) {
        const tok = tokens[i];
        if (!endEnvOpts && tok === "--") {
          endEnvOpts = true;
          i++;
          continue;
        }
        if (!endEnvOpts && tok.startsWith("-")) {
          if (tok === "-" || tok === "-i" || tok === "--ignore-environment") {
            envOps.push({ kind: "clear" });
            i++;
            continue;
          }
          if (tok === "-u" || tok === "--unset") {
            if (i + 1 < tokens.length) envOps.push({ kind: "unset", name: tokens[++i] });
            i++;
            continue;
          }
          if (tok.startsWith("--unset=")) {
            envOps.push({ kind: "unset", name: tok.slice("--unset=".length) });
            i++;
            continue;
          }
          const shortUnset = /^-([a-zA-Z0-9]*?)u([^\s]+)$/.exec(tok);
          if (shortUnset) {
            if (shortUnset[1].includes("i")) envOps.push({ kind: "clear" });
            envOps.push({ kind: "unset", name: shortUnset[2] });
            i++;
            continue;
          }
          if (tok === "-C" || tok === "--chdir") {
            if (i + 1 < tokens.length) i++;
            i++;
            continue;
          }
          if (/^-[a-zA-Z0-9]+$/.test(tok) && tok.includes("i")) {
            envOps.push({ kind: "clear" });
          }
          i++;
          continue;
        }
        const envAssign = /^([A-Za-z_][A-Za-z0-9_]*)=([\s\S]*)$/.exec(tok);
        if (envAssign) {
          envOps.push({ kind: "set", name: envAssign[1], value: envAssign[2] });
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (base === "timeout") {
      bypassFunctions = true;
      dispatchMode = "external";
      sawCommandWrapper = true;
      execArg0 = null;
      execLogin = false;
      i++;
      while (i < tokens.length && tokens[i].startsWith("-")) {
        if (tokens[i] === "--") {
          i++;
          break;
        }
        if ((tokens[i] === "-k" || tokens[i] === "-s" || tokens[i] === "--kill-after" || tokens[i] === "--signal") && i + 1 < tokens.length) i++;
        i++;
      }
      if (i < tokens.length) i++; // duration
      continue;
    }
    break;
  }
  return {
    tokens: tokens.slice(i),
    bypassFunctions,
    builtinOnly: dispatchMode === "builtin",
    externalOnly: dispatchMode === "external",
    execArg0,
    execLogin,
    negated,
    startsCondition,
    endsCondition,
    assignments,
    envOps,
    hadCommand: sawCommandWrapper || i < tokens.length,
  };
}

function stripLeadingShellPrefixes(tokens) {
  const meta = stripLeadingShellPrefixesWithMeta(tokens);
  return meta.builtinOnly ? [] : meta.tokens;
}

/**
 * R21 #5: Starting at `openIdx` where `str[openIdx] === "(" && str[openIdx + 1] === "("`, returns the index of
 * the closing second `)` when the inner `(` closes immediately before `)` (true arithmetic `(( ... ))` or
 * `$(( ... ))`), or `-1` when it is instead a nested subshell such as `((cmd1); (cmd2))` or `$((cmd1); (cmd2))`.
 */
function findBalancedDoubleParenEnd(str, openIdx) {
  if (str[openIdx] !== "(" || str[openIdx + 1] !== "(") return -1;
  let depth = 1;
  let q = null;
  for (let j = openIdx + 2; j < str.length; j++) {
    const c = str[j];
    if (q === "'") {
      if (c === "'") q = null;
    } else if (q === '"') {
      if (c === "\\" && j + 1 < str.length) j++;
      else if (c === '"') q = null;
    } else if (c === "\\" && j + 1 < str.length) {
      j++;
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === "(") {
      depth++;
    } else if (c === ")") {
      depth--;
      if (depth === 0) return str[j + 1] === ")" ? j + 1 : -1;
    }
  }
  return -1;
}

function findBalancedDelimOnLine(line, openIdx, openCh, closeCh) {
  let depth = 1;
  let q = null;
  for (let j = openIdx + 1; j < line.length; j++) {
    const c = line[j];
    if (q === "'") {
      if (c === "'") q = null;
    } else if (q === '"') {
      if (c === "\\" && j + 1 < line.length) j++;
      else if (c === '"') q = null;
    } else if (c === "\\" && j + 1 < line.length) {
      j++;
    } else if (c === "'" || c === '"') {
      q = c;
    } else if (c === openCh) {
      depth++;
    } else if (c === closeCh) {
      depth--;
      if (depth === 0) return j;
    }
  }
  return -1;
}

/** R22 #7 / R23 #7: Returns true only if a nested `$(...)` or backtick command substitution inside `slice` contains a real heredoc opener (not arithmetic `<<`). */
function hasCommandSubWithHeredoc(slice) {
  if (!slice.includes("<<")) return false;
  const { subs } = consumeCommandSubstitutions(slice);
  return subs.some((s) => s.text.length < slice.length && s.text.includes("<<") && findHeredocMarkers(s.text).markers.length > 0);
}

function findHeredocMarkers(line, initialQuote = null, fullInput = line, lineOffset = 0, skipUntilAbs = 0) {
  const markers = [];
  let quote = initialQuote;
  let nextSkipUntilAbs = skipUntilAbs;
  let i = 0;
  if (nextSkipUntilAbs > lineOffset) {
    if (nextSkipUntilAbs >= lineOffset + line.length) {
      return { markers, quote, skipUntilAbs: nextSkipUntilAbs };
    }
    i = nextSkipUntilAbs - lineOffset;
    nextSkipUntilAbs = 0;
  }
  for (; i < line.length; i++) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < line.length) i++;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\" && i + 1 < line.length) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;|&(]/.test(line[i - 1]))) break;
    // R21 #5: Skip balanced arithmetic expansions `$(( ... ))` and arithmetic commands `(( ... ))` (single-line
    // or multiline) so arithmetic left shifts like `x=$((1 << 2))` are never mistaken for heredoc openers.
    if ((ch === "$" && line[i + 1] === "(" && line[i + 2] === "(") || (ch === "(" && line[i + 1] === "(")) {
      const openAbs = lineOffset + i + (ch === "$" ? 1 : 0);
      const endAbs = findBalancedDoubleParenEnd(fullInput, openAbs);
      if (endAbs !== -1) {
        if (endAbs < lineOffset + line.length) {
          i = endAbs - lineOffset;
          continue;
        }
        nextSkipUntilAbs = endAbs + 1;
        break;
      }
    }
    // R22 #7: Skip unquoted `${...}` parameter expansions and `arr[...]` arithmetic subscripts (even when they
    // contain `$(...)` like `a[1<<$(echo 2)]=4`) unless a nested command substitution itself contains `<<`.
    if (ch === "$" && line[i + 1] === "{") {
      const closeIdx = findBalancedDelimOnLine(line, i + 1, "{", "}");
      if (closeIdx !== -1 && !hasCommandSubWithHeredoc(line.slice(i + 2, closeIdx))) {
        i = closeIdx;
        continue;
      }
    }
    if (ch === "[" && i > 0 && /[A-Za-z0-9_]/.test(line[i - 1])) {
      const closeIdx = findBalancedDelimOnLine(line, i, "[", "]");
      if (closeIdx !== -1 && !hasCommandSubWithHeredoc(line.slice(i + 1, closeIdx))) {
        i = closeIdx;
        continue;
      }
    }
    if (ch === "<" && line[i + 1] === "<") {
      // Skip `<<<` here-strings completely so the trailing `<<` is never mistaken for a heredoc opener.
      if (line[i + 2] === "<") {
        i += 2;
        continue;
      }
      // Detect optional numeric fd immediately preceding `<<` (e.g. `3<<EOF`), bounded by whitespace/separator.
      let fdStart = i;
      while (fdStart > 0 && line[fdStart - 1] >= "0" && line[fdStart - 1] <= "9") fdStart--;
      const hasExplicitFd = fdStart < i && (fdStart === 0 || /[\s;|&({]/.test(line[fdStart - 1]));
      const fd = hasExplicitFd ? Number.parseInt(line.slice(fdStart, i), 10) : 0;
      const start = hasExplicitFd ? fdStart : i;
      let j = i + 2;
      let stripTabs = false;
      if (line[j] === "-") {
        stripTabs = true;
        j++;
      }
      while (j < line.length && (line[j] === " " || line[j] === "\t")) j++;
      let delim = "";
      let quoted = false;
      let q = null;
      while (j < line.length) {
        const c = line[j];
        if (q) {
          if (c === q) q = null;
          else delim += c;
          j++;
          continue;
        }
        if (c === "'" || c === '"') {
          quoted = true;
          q = c;
          j++;
          continue;
        }
        if (c === "\\" && j + 1 < line.length) {
          quoted = true;
          delim += line[++j];
          j++;
          continue;
        }
        if (/[\s;|&()<>]/.test(c)) break;
        delim += c;
        j++;
      }
      // R20 #5: Retain empty quoted delimiters (`<<''`, `<<""`) so an empty final heredoc still overrides earlier stdin.
      if (delim || quoted) markers.push({ delim, quoted, stripTabs, body: [], start, end: j, fd });
      i = j - 1;
    }
  }
  return { markers, quote, skipUntilAbs: nextSkipUntilAbs };
}

/**
 * Strips heredoc bodies from a shell script so non-executed file payloads (e.g. `cat <<'EOF' > verify.sh`)
 * are not miscounted as live commands. Preserves multiline quote state across lines so quoted wrappers like
 * `/bin/bash -lc '...\ncat <<EOF\n...'` are unwrapped first before inner heredocs are processed.
 * Full unquoted heredoc bodies are inspected with heredoc quoting rules (where single/double quotes are
 * literal and multiline `$(...)` expansions still execute), and their substitution placeholders are inserted
 * at the heredoc redirection's exact position on the opener line so function scope matches Bash (S69).
 */
function endsWithUnescapedBackslash(line) {
  let count = 0;
  for (let k = line.length - 1; k >= 0 && line[k] === "\\"; k--) count++;
  return count % 2 === 1;
}

function stripHeredocs(input, hdStore = []) {
  const lines = input.split("\n");
  const outer = [];
  const pending = [];
  let quote = null;
  let skipUntilAbs = 0;
  let lineOffset = 0;
  let nextSlot = 0;
  const flushHeredoc = (entry) => {
    if (entry.lineBuf) {
      entry.body.push(entry.lineBuf);
      entry.lineBuf = "";
    }
    const rawBody = entry.body.join("\n");
    let subs = [];
    let execBody = rawBody;
    if (!entry.quoted && rawBody) {
      const res = consumeCommandSubstitutions(rawBody, { heredocMode: true });
      subs = res.subs.map((s) => s.text);
      execBody = res.cleaned.replace(/__VA_CMD_SUB__\d+__/g, "");
    }
    // R19 #5: Always retain the heredoc marker (even for empty bodies) so a final empty fd-0 heredoc overrides earlier stdin.
    const id = hdStore.length;
    hdStore.push({ body: execBody, quoted: entry.quoted, subs, fd: entry.fd ?? 0 });
    const replacement = ` __VA_HD_BODY__${id}__ `;
    outer[entry.lineIdx] = outer[entry.lineIdx].replace(entry.slot, replacement);
  };
  for (const rawLine of lines) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const curOffset = lineOffset;
    lineOffset += rawLine.length + 1;
    if (pending.length) {
      const top = pending[0];
      // R40 S5a: In unquoted heredocs, join unescaped `\<newline>` continuations BEFORE delimiter detection and
      // command-substitution extraction (keeping quoted heredocs completely literal).
      if (!top.quoted) {
        if (endsWithUnescapedBackslash(line)) {
          top.lineBuf = (top.lineBuf ?? "") + line.slice(0, -1);
          continue;
        }
        const logicalLine = (top.lineBuf ?? "") + line;
        top.lineBuf = "";
        const check = top.stripTabs ? logicalLine.replace(/^\t+/, "") : logicalLine;
        if (check === top.delim) {
          flushHeredoc(pending.shift());
        } else {
          top.body.push(logicalLine);
        }
        continue;
      }
      const check = top.stripTabs ? line.replace(/^\t+/, "") : line;
      if (check === top.delim) {
        flushHeredoc(pending.shift());
      } else {
        top.body.push(line);
      }
      continue;
    }
    const scanned = findHeredocMarkers(line, quote, input, curOffset, skipUntilAbs);
    quote = scanned.quote;
    skipUntilAbs = scanned.skipUntilAbs;
    const lineIdx = outer.length;
    if (scanned.markers.length) {
      let annotated = "";
      let cursor = 0;
      for (const m of scanned.markers) {
        const slot = `__VA_HD_SLOT__${nextSlot++}__`;
        // S69: Replace the consumed `<<DELIM` operator itself with the slot so recursive inspection of extracted
        // function bodies or subshells never re-parses an already-stripped heredoc opener.
        annotated += line.slice(cursor, m.start) + ` ${slot} `;
        cursor = m.end;
        pending.push({ ...m, lineIdx, slot });
      }
      annotated += line.slice(cursor);
      outer.push(annotated);
    } else {
      outer.push(line);
    }
  }
  while (pending.length) flushHeredoc(pending.shift());
  return { outer: outer.join("\n") };
}

/** Removes unquoted POSIX `# ...` shell comments (up to newline) before extracting substitutions or segments. */
function stripShellComments(input) {
  let out = "";
  let quote = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      out += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" && i + 1 < input.length) {
        out += ch + input[++i];
      } else {
        out += ch;
        if (ch === '"') quote = null;
      }
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      out += ch + input[++i];
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /[\s;|&(\n]/.test(input[i - 1]))) {
      while (i < input.length && input[i] !== "\n") i++;
      if (i < input.length) out += "\n";
      continue;
    }
    out += ch;
  }
  return out;
}

/**
 * Extracts `$(...)` and backtick command substitutions from `input`, replacing each span with `""` in `cleaned`
 * so the inner commands are inspected exactly once and never re-parsed as part of outer shell segments.
 * In `heredocMode` (unquoted heredoc body), single and double quotes are literal and do not suppress expansion.
 */
function consumeCommandSubstitutions(input, { heredocMode = false, cmdStore = null } = {}) {
  const subs = [];
  let cleaned = "";
  let quote = null;
  const recordSub = (text, offset) => {
    const id = cmdStore ? cmdStore.length : subs.length;
    if (cmdStore) cmdStore.push(text);
    subs.push({ id, text, offset });
    const marker = `__VA_CMD_SUB__${id}__`;
    cleaned += heredocMode || quote === '"' ? marker : `"${marker}"`;
  };
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (!heredocMode) {
      if (quote === "'") {
        cleaned += ch;
        if (ch === "'") quote = null;
        continue;
      }
      if (ch === "\\" && i + 1 < input.length) {
        cleaned += ch + input[++i];
        continue;
      }
      if (ch === "'" && !quote) {
        quote = "'";
        cleaned += ch;
        continue;
      }
      if (ch === '"') {
        quote = quote === '"' ? null : '"';
        cleaned += ch;
        continue;
      }
    } else if (ch === "\\" && i + 1 < input.length) {
      cleaned += ch + input[++i];
      continue;
    }
    if (ch === "$" && input[i + 1] === "(") {
      // R21 #5: Handle balanced arithmetic expansion `$(( ... ))` without misparsing it as a command substitution,
      // while still extracting any nested `$(...)` or backtick command substitutions inside the arithmetic body.
      const arithEnd = findBalancedDoubleParenEnd(input, i + 1);
      if (arithEnd !== -1) {
        const innerBody = input.slice(i + 3, arithEnd - 1);
        const nested = consumeCommandSubstitutions(innerBody, { cmdStore });
        for (const s of nested.subs) subs.push({ ...s, offset: i + 3 + s.offset });
        const markers = [...nested.cleaned.matchAll(/__VA_CMD_SUB__\d+__/g)].map((m) => m[0]);
        cleaned += markers.length ? (heredocMode || quote === '"' ? markers.join(" ") : `"${markers.join(" ")}"`) : "0";
        i = arithEnd;
        continue;
      }
      let depth = 1;
      let j = i + 2;
      let innerQuote = null;
      while (j < input.length && depth > 0) {
        const c = input[j];
        if (innerQuote === "'") {
          if (c === "'") innerQuote = null;
        } else if (c === "\\" && j + 1 < input.length) {
          j++;
        } else if (c === "'" && !innerQuote) {
          innerQuote = "'";
        } else if (c === '"') {
          innerQuote = innerQuote === '"' ? null : '"';
        } else if (!innerQuote && c === "(") {
          depth++;
        } else if (!innerQuote && c === ")") {
          depth--;
          if (depth === 0) break;
        }
        j++;
      }
      if (depth === 0) {
        recordSub(input.slice(i + 2, j), i);
        i = j;
        continue;
      }
    }
    if (ch === "`") {
      let j = i + 1;
      let body = "";
      while (j < input.length && input[j] !== "`") {
        if (input[j] === "\\" && j + 1 < input.length) {
          body += input[++j];
        } else {
          body += input[j];
        }
        j++;
      }
      if (j < input.length && input[j] === "`") {
        recordSub(body, i);
        i = j;
        continue;
      }
    }
    cleaned += ch;
  }
  return { cleaned, subs };
}

function isBalancedSubshellSegment(seg) {
  if (!seg.startsWith("(") || !seg.endsWith(")")) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < seg.length; i++) {
    const c = seg[i];
    if (quote === "'") {
      if (c === "'") quote = null;
    } else if (quote === '"') {
      if (c === "\\" && i + 1 < seg.length) i++;
      else if (c === '"') quote = null;
    } else if (c === "\\" && i + 1 < seg.length) {
      i++;
    } else if (c === "'" || c === '"') {
      quote = c;
    } else if (c === "(") {
      depth++;
    } else if (c === ")") {
      depth--;
      if (depth === 0) return i === seg.length - 1;
    }
  }
  return false;
}

/**
 * Parses a POSIX/Bash shell invocation (`bash`, `sh`, `dash`, `zsh`, `ksh`), handling bundled short options
 * (`-euo pipefail`, `-lc`, `-nc`), `-o noexec`/`--noexec`/`-n`, `-s`, and value-taking options (`-o`, `-O`,
 * `--rcfile`, `--init-file`) to determine whether commands come from `-c <script>`, stdin, a script file, or
 * are syntax-checked only (`noexec`).
 */
function parseShellInvocation(head, tokens, arg0Override = null, execLogin = false) {
  if (!/^(?:ba|da|z|k)?sh$/.test(head)) {
    return {
      mode: "none",
      script: null,
      arg0: null,
      positionalArgs: [],
      privileged: false,
      posix: false,
      posixExplicit: null,
      allexport: false,
      errexit: false,
      pipefail: false,
    };
  }
  let explicitStdin = false;
  let hasC = false;
  let noexec = false;
  let privileged = false;
  let posixExplicit = null;
  let allexport = false;
  let errexit = false;
  let pipefail = false;
  let endOpts = false;
  let i = 1;
  for (; i < tokens.length; i++) {
    const tok = tokens[i];
    if (endOpts) break;
    if (tok === "--") {
      endOpts = true;
      continue;
    }
    if (tok === "-") {
      explicitStdin = true;
      i++;
      break;
    }
    if (tok.startsWith("--") && tok.length > 2) {
      if (tok === "--noexec" || tok === "--dump-strings" || tok === "--dump-po-strings" || tok === "--version" || tok === "--help") {
        noexec = true;
      } else if (tok === "--posix") {
        posixExplicit = true;
      } else if (tok === "--rcfile" || tok === "--init-file") {
        i++;
      }
      continue;
    }
    if ((tok.startsWith("-") || tok.startsWith("+")) && tok.length > 1) {
      const enable = tok[0] === "-";
      for (let k = 1; k < tok.length; k++) {
        const ch = tok[k];
        if (enable && ch === "c") hasC = true;
        else if (enable && ch === "s") explicitStdin = true;
        else if (ch === "a") allexport = enable;
        else if (ch === "e") errexit = enable;
        else if (ch === "n") noexec = enable;
        else if (ch === "p") privileged = enable;
        else if (enable && ch === "D") noexec = true;
        else if (ch === "o") {
          const optName = tokens[++i];
          if (optName === "noexec") noexec = enable;
          else if (optName === "privileged") privileged = enable;
          else if (optName === "posix") posixExplicit = enable;
          else if (optName === "allexport") allexport = enable;
          else if (optName === "errexit") errexit = enable;
          else if (optName === "pipefail") pipefail = enable;
        } else if (ch === "O") {
          i++;
        }
      }
      continue;
    }
    break;
  }
  const posix = posixExplicit === true;
  const rawArg0 = arg0Override !== null ? arg0Override : (tokens[0] ?? head);
  const defaultArg0 = execLogin ? `-${rawArg0}` : rawArg0;
  if (noexec) return { mode: "none", script: null, arg0: null, positionalArgs: [], privileged, posix, posixExplicit, allexport, errexit, pipefail };
  if (hasC) {
    return i < tokens.length
      ? {
          mode: "cmd",
          script: tokens[i],
          arg0: tokens[i + 1] ?? defaultArg0,
          positionalArgs: tokens.slice(i + 2),
          privileged,
          posix,
          posixExplicit,
          allexport,
          errexit,
          pipefail,
        }
      : { mode: "none", script: null, arg0: null, positionalArgs: [], privileged, posix, posixExplicit, allexport, errexit, pipefail };
  }
  if (explicitStdin || i >= tokens.length || tokens[i] === "-") {
    return {
      mode: "stdin",
      script: null,
      arg0: defaultArg0,
      positionalArgs: explicitStdin ? tokens.slice(i) : [],
      privileged,
      posix,
      posixExplicit,
      allexport,
      errexit,
      pipefail,
    };
  }
  return {
    mode: "file",
    script: tokens[i],
    arg0: tokens[i],
    positionalArgs: tokens.slice(i + 1),
    privileged,
    posix,
    posixExplicit,
    allexport,
    errexit,
    pipefail,
  };
}

/**
 * R38 S5 / R39 S5 / R53 #4 / R54 #3: Single-pass, escape-aware POSIX unquoted-heredoc expansion. First strips
 * unescaped `\<newline>` continuations (keeping `\\`, `\$`, `` \` `` pairs intact so continuations inside variable
 * names like `$SKI\<newline>LL` join before parameter expansion while `\\<newline>` stays an escaped backslash +
 * newline), then performs one escape-aware expansion pass over `$VAR`, `${VAR}`, `$0`, and positional parameters.
 */
function expandUnquotedHeredoc(body, vars, ambientVars = AMBIENT_SHELL_VARS, positionalArgs = null, shellArg0 = null) {
  if (!body || typeof body !== "string") return body;
  let joined = "";
  for (let j = 0; j < body.length; j++) {
    if (body[j] === "\\" && j + 1 < body.length) {
      if (body[j + 1] === "\n") {
        j += 1;
        continue;
      }
      if (body[j + 1] === "\r" && body[j + 2] === "\n") {
        j += 2;
        continue;
      }
      joined += body[j] + body[j + 1];
      j += 1;
      continue;
    }
    joined += body[j];
  }
  let out = "";
  let i = 0;
  const n = joined.length;
  while (i < n) {
    const ch = joined[i];
    if (ch === "\\" && i + 1 < n) {
      const next = joined[i + 1];
      if (next === "$" || next === "`" || next === "\\") {
        out += next;
        i += 2;
        continue;
      }
      out += ch + next;
      i += 2;
      continue;
    }
    if (ch === "$" && vars) {
      const rest = joined.slice(i);
      if (shellArg0 !== null) {
        const posZero = /^\$\{0\}|^\$0/.exec(rest);
        if (posZero) {
          out += shellArg0;
          i += posZero[0].length;
          continue;
        }
      }
      if (positionalArgs !== null) {
        const listM = /^\$(?:[@*]|\{[@*]\})/.exec(rest);
        if (listM) {
          out += positionalArgs.join(" ");
          i += listM[0].length;
          continue;
        }
        const posNum = /^\$\{(\d+)\}|^\$([1-9])/.exec(rest);
        if (posNum) {
          const num = Number.parseInt(posNum[1] ?? posNum[2], 10);
          if (num >= 1) {
            out += positionalArgs[num - 1] ?? "";
            i += posNum[0].length;
            continue;
          }
        }
        const posCount = /^\$(?:#|\{#\})/.exec(rest);
        if (posCount) {
          out += String(positionalArgs.length);
          i += posCount[0].length;
          continue;
        }
      }
      const m = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}|^\$([A-Za-z_][A-Za-z0-9_]*)/.exec(rest);
      if (m) {
        const key = m[1] ?? m[2];
        if (vars.has(key)) {
          out += vars.get(key);
          i += m[0].length;
          continue;
        }
        if (ambientVars && ambientVars.has(key)) {
          out += `__VA_AMBIENT_${key}__`;
          i += m[0].length;
          continue;
        }
        i += m[0].length;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function applyShellAssignments(
  targetMap,
  assignments,
  baseMap = targetMap,
  unsetLocals = null,
  targetAmbient = null,
  baseAmbient = targetAmbient,
) {
  // R37 S3a / R43 #7: Assignment values have already undergone quote-aware expansion during segment parsing; never run
  // a second expansion pass over them. For temporary append assignments (`HOME+=va cmd`), look up the base value from
  // the caller's shell state (`baseMap` / `baseAmbient`) rather than the exported-only child map.
  const seenInBatch = new Set();
  for (const a of assignments) {
    if (unsetLocals) unsetLocals.delete(a.name);
    const useTarget = seenInBatch.has(a.name);
    if (a.op === "+=") {
      const prev = useTarget
        ? (targetMap.get(a.name) ?? "")
        : baseMap.has(a.name)
          ? baseMap.get(a.name)
          : baseAmbient?.has(a.name)
            ? `__VA_AMBIENT_${a.name}__`
            : "";
      targetMap.set(a.name, prev + a.value);
    } else {
      targetMap.set(a.name, a.value);
    }
    if (targetAmbient) targetAmbient.delete(a.name);
    seenInBatch.add(a.name);
  }
}

/**
 * R36 S3: Recognizes simple executable lookup command substitutions (`$(command -v va)`, `$(which va)`, `$(type -P va)`)
 * so assignments like `VA=$(command -v va); "$VA" --version` resolve to `va` in telemetry and `usesVa`.
 */
function resolveCommandSubValue(
  subText,
  vars,
  ambientVars = AMBIENT_SHELL_VARS,
  positionalArgs = null,
  shellArg0 = null,
) {
  if (!subText || typeof subText !== "string") return null;
  const cleaned = stripLineContinuations(stripShellComments(subText)).trim();
  if (!cleaned) return null;
  const segs = splitShellSegments(cleaned);
  let targetSeg = null;
  if (segs.length === 1) {
    targetSeg = segs[0];
  } else if (segs.length === 2 && /^(?:true|:)$/.test(segs[1].trim()) && /\|\|/.test(cleaned)) {
    targetSeg = segs[0];
  } else {
    return null;
  }
  const { args } = parseSegmentArgsAndInputRedirects(targetSeg, null, vars, null, ambientVars, positionalArgs, shellArg0);
  if (args.length < 2) return null;
  const cmd = normalizeCmdName(args[0]);
  const isSafeLookupVal = (v) => Boolean(v) && !/[\s'"`;&|()<>]/.test(v);
  if (cmd === "command") {
    let sawV = false;
    let i = 1;
    while (i < args.length) {
      if (args[i] === "--") {
        i++;
        break;
      }
      if (/^-[pvV]+$/.test(args[i])) {
        if (args[i].includes("v")) sawV = true;
        i++;
        continue;
      }
      break;
    }
    return sawV && i < args.length && isSafeLookupVal(args[i]) ? args[i] : null;
  }
  if (cmd === "which") {
    let i = 1;
    while (i < args.length) {
      if (args[i] === "--") {
        i++;
        break;
      }
      if (args[i].startsWith("-")) {
        i++;
        continue;
      }
      break;
    }
    return i < args.length && isSafeLookupVal(args[i]) ? args[i] : null;
  }
  if (cmd === "type") {
    let sawP = false;
    let i = 1;
    while (i < args.length) {
      if (args[i] === "--") {
        i++;
        break;
      }
      if (/^-[a-zA-Z]+$/.test(args[i])) {
        if (args[i].includes("P") || args[i].includes("p")) sawP = true;
        i++;
        continue;
      }
      break;
    }
    return sawP && i < args.length && isSafeLookupVal(args[i]) ? args[i] : null;
  }
  return null;
}

/**
 * R61: Scans leading unquoted shell reserved words (`if`/`elif`/`while`/`until`/`then`/`do`/`else`, `time [-p]`, `!`)
 * on a simple pipeline-stage segment to determine pipeline-level negation and conditional-clause transitions.
 */
function peekLeadingPipelinePrefix(text) {
  let negated = false;
  let condStart = false;
  let condEnd = false;
  let idx = 0;
  const n = text.length;
  while (idx < n) {
    while (idx < n && /\s/.test(text[idx])) idx++;
    if (idx >= n) break;
    const start = idx;
    while (idx < n && !/\s/.test(text[idx])) idx++;
    const w = text.slice(start, idx);
    if (/^!+$/.test(w)) {
      for (const ch of w) if (ch === "!") negated = !negated;
      continue;
    }
    if (w === "if" || w === "elif" || w === "while" || w === "until") {
      condStart = true;
      condEnd = false;
      continue;
    }
    if (w === "then" || w === "do" || w === "else") {
      condEnd = true;
      condStart = false;
      continue;
    }
    if (w === "time") {
      const saveIdx = idx;
      while (idx < n && /\s/.test(text[idx])) idx++;
      const optStart = idx;
      while (idx < n && !/\s/.test(text[idx])) idx++;
      const opt = text.slice(optStart, idx);
      if (opt !== "-p" && opt !== "--") idx = saveIdx;
      continue;
    }
    break;
  }
  return { negated, condStart, condEnd };
}

function inspectShellCommandCore(
  command,
  depth = 0,
  inheritedDefs = null,
  hdStore = [],
  {
    heredocsStripped = false,
    singleSegment = false,
    cmdStore = [],
    fnStore = [],
    shellVars: inheritedVars = null,
    exportedVars: inheritedExported = null,
    ambientVars: inheritedAmbient = null,
    unsetLocals: inheritedUnsetLocals = null,
    declaredVars: inheritedDeclared = null,
    exportedFuncs: inheritedExportedFuncs = null,
    passthroughEnvFuncs: inheritedPassthroughEnvFuncs = null,
    readonlyFuncs: inheritedReadonlyFuncs = null,
    shellOpts: inheritedShellOpts = null,
    shellKind = "bash",
    positionalArgs: inheritedPositionalArgs = null,
    shellArg0 = null,
    inFunction = false,
    mutateCallerVars = false,
    mutateCallerDefs = false,
    shareScope = false,
    inheritedExistingLocals = null,
    inheritedSavedLocals = null,
    inheritedSavedShellOptsBox = null,
    errexitSuppressed = false,
    branchUncertain = false,
    ignoreOuterNegation = false,
    callStack = null,
    preExistingLocals = null,
    localSaveStack = [],
  } = {},
) {
  const out = { vaCliCalls: 0, npxVaCalls: 0, skillRead: false };
  if (!command || typeof command !== "string" || depth > 6) return { ...out, exitStatus: null };
  let localDefs = [];
  let cleaned;
  if (singleSegment) {
    cleaned = command;
  } else {
    const outer = heredocsStripped ? command : stripHeredocs(command, hdStore).outer;
    const withoutComments = stripShellComments(outer);
    const joined = stripLineContinuations(withoutComments);
    const extracted = extractShellFunctions(joined, { fnStore });
    localDefs = extracted.defs;
    cleaned = consumeCommandSubstitutions(extracted.topLevel, { cmdStore }).cleaned;
  }
  // R48 #6 / R54 #4 / R57 #6: Share caller function definitions and function attribute sets (`mutateCallerDefs: true`)
  // for `{ ... }` function calls so nested function definitions, `export -f`, and `readonly -f` persist in the current
  // shell scope, while keeping subshell frames (`(...)`, pipelines, `f() ( ... )`) isolated. `passthroughEnvFuncs`
  // holds raw `BASH_FUNC_<name>%%` environment entries carried by this shell that were not imported (e.g. under
  // `bash -p` or `bash --posix` for non-POSIX names) so descendant `bash` invocations still inherit them.
  const activeDefs = mutateCallerDefs && inheritedDefs ? inheritedDefs : new Map(inheritedDefs ?? []);
  const exportedFuncs =
    mutateCallerDefs && inheritedExportedFuncs ? inheritedExportedFuncs : new Set(inheritedExportedFuncs ?? []);
  const passthroughEnvFuncs = new Map(inheritedPassthroughEnvFuncs ?? []);
  const readonlyFuncs =
    mutateCallerDefs && inheritedReadonlyFuncs ? inheritedReadonlyFuncs : new Set(inheritedReadonlyFuncs ?? []);
  const cloneShellOpts = (opts) => ({
    allexport: Boolean(opts?.allexport),
    noexec: Boolean(opts?.noexec),
    errexit: Boolean(opts?.errexit),
    pipefail: Boolean(opts?.pipefail),
    posix: Boolean(opts?.posix),
    exited: Boolean(opts?.exited),
    extraOpts: new Set(opts?.extraOpts ?? []),
  });
  const shellOpts = mutateCallerVars && inheritedShellOpts ? inheritedShellOpts : cloneShellOpts(inheritedShellOpts);
  const activeCallStack = new Set(callStack ?? []);
  // R35 S3 / R36 S3a / R42 S3b / R52 #5: Share the caller's variable/export/ambient/declared maps inside shell
  // functions (`mutateCallerVars: true`) so non-local assignments and declarations persist after function return,
  // while saving & restoring `local` variables in `finally`.
  const shellVars = mutateCallerVars && inheritedVars ? inheritedVars : new Map(inheritedVars ?? []);
  const exportedVars =
    mutateCallerVars && inheritedExported ? inheritedExported : new Set(inheritedExported ?? AMBIENT_SHELL_VARS);
  const ambientVars =
    mutateCallerVars && inheritedAmbient ? inheritedAmbient : new Set(inheritedAmbient ?? AMBIENT_SHELL_VARS);
  const unsetLocals = mutateCallerVars && inheritedUnsetLocals ? inheritedUnsetLocals : new Map(inheritedUnsetLocals ?? []);
  const declaredVars = mutateCallerVars && inheritedDeclared ? inheritedDeclared : new Set(inheritedDeclared ?? []);
  const positionalArgs =
    shareScope && Array.isArray(inheritedPositionalArgs)
      ? inheritedPositionalArgs
      : Array.isArray(inheritedPositionalArgs)
        ? [...inheritedPositionalArgs]
        : [];
  const existingLocals = shareScope && inheritedExistingLocals ? inheritedExistingLocals : new Set(preExistingLocals ?? []);
  const savedLocals = shareScope && inheritedSavedLocals ? inheritedSavedLocals : new Map();
  const savedShellOptsBox = shareScope && inheritedSavedShellOptsBox ? inheritedSavedShellOptsBox : { value: null };
  // R59 #6 / R60 #6: Synchronize Bash's `posix` option with its `POSIXLY_CORRECT` variable side effect both during
  // `set -o/+o posix` and when `local -` restores `posix` on function return.
  const applyPosixMode = (enable) => {
    shellOpts.posix = enable;
    if (shellKind !== "bash") return;
    if (!enable) {
      shellVars.delete("POSIXLY_CORRECT");
      ambientVars.delete("POSIXLY_CORRECT");
      exportedVars.delete("POSIXLY_CORRECT");
      unsetLocals.delete("POSIXLY_CORRECT");
      declaredVars.delete("POSIXLY_CORRECT");
    } else {
      shellVars.set("POSIXLY_CORRECT", "y");
      ambientVars.delete("POSIXLY_CORRECT");
      unsetLocals.delete("POSIXLY_CORRECT");
      declaredVars.add("POSIXLY_CORRECT");
      if (shellOpts.allexport) exportedVars.add("POSIXLY_CORRECT");
    }
  };
  // R58 #5: Maintain a stack of saved outer variable bindings (outermost first) so `declare -g` inside nested
  // functions or prefix-assigned calls updates the true global binding without clobbering the active local binding.
  const currentSaveStack = shareScope ? localSaveStack : inFunction ? [...localSaveStack, savedLocals] : localSaveStack;
  const cloneSaveStack = (stack) => stack.map((m) => new Map([...m.entries()].map(([k, v]) => [k, { ...v }])));
  const findGlobalSavedBinding = (name) => {
    for (const frame of currentSaveStack) {
      if (frame.has(name)) return frame.get(name);
    }
    return null;
  };
  // R55 #4 / R58 #5 / R60 #3: Track local declarations and pre-local snapshots independently of `mutateCallerVars`.
  // Skip re-snapshotting when `existingLocals` already contains `name` (e.g. a function's temporary prefix assignment
  // `cmd=va f` followed by `local +x cmd=echo`) so the prefix assignment and same-function local form a single binding.
  const trackLocal = (name) => {
    if (existingLocals.has(name)) return;
    existingLocals.add(name);
    if (savedLocals.has(name)) return;
    savedLocals.set(name, {
      hadVal: shellVars.has(name),
      val: shellVars.get(name),
      wasAmbient: ambientVars.has(name),
      wasExported: exportedVars.has(name),
      hadUnsetLocal: unsetLocals.has(name),
      unsetLocalVal: unsetLocals.get(name),
      wasDeclared: declaredVars.has(name),
    });
  };
  let lastExitStatus = null;
  try {
    const statements = singleSegment ? [{ text: cleaned, isolated: false, andOrOp: null, pipeContinuation: false }] : splitShellStatements(cleaned);
    let skipPipeline = false;
    let uncertainAndOr = false;
    const condStack = [];
    const inCondition = () =>
      condStack.length > 0 &&
      (condStack[condStack.length - 1] === "if-cond" ||
        condStack[condStack.length - 1] === "elif-cond" ||
        condStack[condStack.length - 1] === "loop-cond");
    const inCondBody = () => condStack.some((s) => s === "if-body" || s === "loop-body" || s === "case-body");
    const applyCondTransition = (condStart, condEnd, kw = null) => {
      if (kw === "case") {
        condStack.push("case-body");
        return;
      }
      if (kw === "esac") {
        if (condStack.length && condStack[condStack.length - 1] === "case-body") condStack.pop();
        return;
      }
      if (kw === "fi") {
        if (condStack.length && (condStack[condStack.length - 1] === "if-body" || condStack[condStack.length - 1] === "if-cond" || condStack[condStack.length - 1] === "elif-cond")) {
          condStack.pop();
        }
        return;
      }
      if (kw === "done") {
        if (condStack.length && (condStack[condStack.length - 1] === "loop-body" || condStack[condStack.length - 1] === "loop-cond")) {
          condStack.pop();
        }
        return;
      }
      if (kw === "elif") {
        if (condStack.length && (condStack[condStack.length - 1] === "if-body" || condStack[condStack.length - 1] === "if-cond" || condStack[condStack.length - 1] === "elif-cond")) {
          condStack[condStack.length - 1] = "elif-cond";
        } else {
          condStack.push("elif-cond");
        }
        return;
      }
      if (kw === "else") {
        if (condStack.length && (condStack[condStack.length - 1] === "if-cond" || condStack[condStack.length - 1] === "elif-cond")) {
          condStack[condStack.length - 1] = "if-body";
        }
        return;
      }
      if (condStart) {
        if (kw === "while" || kw === "until") condStack.push("loop-cond");
        else condStack.push("if-cond");
      } else if (condEnd) {
        if (condStack.length) {
          const top = condStack[condStack.length - 1];
          if (top === "if-cond" || top === "elif-cond") condStack[condStack.length - 1] = "if-body";
          else if (top === "loop-cond") condStack[condStack.length - 1] = "loop-body";
        } else {
          condStack.push(kw === "do" ? "loop-body" : "if-body");
        }
      }
    };
    const evalIsolatedStage = (stageStmt, stageErrexitSuppressed, ignoreStageNegation) => {
      const sRaw = stageStmt.text;
      if (stageStmt.isBraceGroup && sRaw.startsWith("{") && sRaw.endsWith("}")) {
        const inner = inspectShellCommandCore(sRaw.slice(1, -1), depth + 1, new Map(activeDefs), hdStore, {
          heredocsStripped: true,
          cmdStore,
          fnStore,
          shellVars: new Map(shellVars),
          exportedVars: new Set(exportedVars),
          ambientVars: new Set(ambientVars),
          unsetLocals: new Map(unsetLocals),
          declaredVars: new Set(declaredVars),
          exportedFuncs: new Set(exportedFuncs),
          passthroughEnvFuncs: new Map(passthroughEnvFuncs),
          readonlyFuncs: new Set(readonlyFuncs),
          shellOpts: cloneShellOpts(shellOpts),
          shellKind,
          positionalArgs: [...positionalArgs],
          shellArg0,
          inFunction,
          errexitSuppressed: stageErrexitSuppressed,
          callStack: activeCallStack,
          preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
          localSaveStack: cloneSaveStack(currentSaveStack),
        });
        out.vaCliCalls += inner.vaCliCalls;
        out.npxVaCalls += inner.npxVaCalls;
        if (inner.skillRead) out.skillRead = true;
        return inner.exitStatus;
      }
      if (isBalancedSubshellSegment(sRaw)) {
        if (sRaw.startsWith("((") && sRaw.endsWith("))") && isBalancedSubshellSegment(sRaw.slice(1, -1))) {
          for (const m of sRaw.matchAll(/__VA_CMD_SUB__(\d+)__/g)) {
            const subText = cmdStore[Number.parseInt(m[1], 10)];
            if (subText) {
              const inner = inspectShellCommandCore(subText, depth + 1, activeDefs, hdStore, {
                cmdStore,
                fnStore,
                shellVars,
                exportedVars,
                ambientVars: new Set(ambientVars),
                unsetLocals: new Map(unsetLocals),
                declaredVars: new Set(declaredVars),
                exportedFuncs: new Set(exportedFuncs),
                passthroughEnvFuncs: new Map(passthroughEnvFuncs),
                readonlyFuncs: new Set(readonlyFuncs),
                shellOpts: cloneShellOpts(shellOpts),
                shellKind,
                positionalArgs: [...positionalArgs],
                shellArg0,
                inFunction,
                callStack: activeCallStack,
                preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
                localSaveStack: cloneSaveStack(currentSaveStack),
              });
              out.vaCliCalls += inner.vaCliCalls;
              out.npxVaCalls += inner.npxVaCalls;
              if (inner.skillRead) out.skillRead = true;
            }
          }
          return null;
        }
        const inner = inspectShellCommandCore(sRaw.slice(1, -1), depth + 1, new Map(activeDefs), hdStore, {
          heredocsStripped: true,
          cmdStore,
          fnStore,
          shellVars: new Map(shellVars),
          exportedVars: new Set(exportedVars),
          ambientVars: new Set(ambientVars),
          unsetLocals: new Map(unsetLocals),
          declaredVars: new Set(declaredVars),
          exportedFuncs: new Set(exportedFuncs),
          passthroughEnvFuncs: new Map(passthroughEnvFuncs),
          readonlyFuncs: new Set(readonlyFuncs),
          shellOpts: cloneShellOpts(shellOpts),
          shellKind,
          positionalArgs: [...positionalArgs],
          shellArg0,
          inFunction,
          errexitSuppressed: stageErrexitSuppressed,
          callStack: activeCallStack,
          preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
          localSaveStack: cloneSaveStack(currentSaveStack),
        });
        out.vaCliCalls += inner.vaCliCalls;
        out.npxVaCalls += inner.npxVaCalls;
        if (inner.skillRead) out.skillRead = true;
        return inner.exitStatus;
      }
      const inner = inspectShellCommandCore(sRaw, depth, new Map(activeDefs), hdStore, {
        heredocsStripped: true,
        singleSegment: true,
        cmdStore,
        fnStore,
        shellVars: new Map(shellVars),
        exportedVars: new Set(exportedVars),
        ambientVars: new Set(ambientVars),
        unsetLocals: new Map(unsetLocals),
        declaredVars: new Set(declaredVars),
        exportedFuncs: new Set(exportedFuncs),
        passthroughEnvFuncs: new Map(passthroughEnvFuncs),
        readonlyFuncs: new Set(readonlyFuncs),
        shellOpts: cloneShellOpts(shellOpts),
        shellKind,
        positionalArgs: [...positionalArgs],
        shellArg0,
        inFunction,
        errexitSuppressed: stageErrexitSuppressed,
        ignoreOuterNegation: ignoreStageNegation,
        callStack: activeCallStack,
        preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
        localSaveStack: cloneSaveStack(currentSaveStack),
      });
      out.vaCliCalls += inner.vaCliCalls;
      out.npxVaCalls += inner.npxVaCalls;
      if (inner.skillRead) out.skillRead = true;
      return inner.exitStatus;
    };
    for (let stmtIdx = 0; stmtIdx < statements.length; stmtIdx++) {
      // R59 #7 / R60 #4: Stop executing subsequent commands once `noexec` (`set -n`) or a fatal shell exit (`errexit`
      // / POSIX readonly assignment error) terminates the current shell scope.
      if (shellOpts.noexec || shellOpts.exited) break;
      const stmt = statements[stmtIdx];
      // R60 #7: Respect short-circuit `&&` / `||` operators when the prior command's exit status is statically known
      // (`false`, `true`, `:`, `! ...`, builtins, subshells, pipelines), skipping unreachable branches before
      // evaluating commands or option mutations.
      if (!stmt.andOrOp && !stmt.pipeContinuation) {
        lastExitStatus = null;
        skipPipeline = false;
        uncertainAndOr = false;
      } else if (stmt.pipeContinuation && skipPipeline) {
        continue;
      } else if (stmt.andOrOp === "&&" && lastExitStatus !== null && lastExitStatus !== 0) {
        if (statements[stmtIdx + 1]?.pipeContinuation) skipPipeline = true;
        continue;
      } else if (stmt.andOrOp === "||" && lastExitStatus === 0) {
        if (statements[stmtIdx + 1]?.pipeContinuation) skipPipeline = true;
        continue;
      } else if (stmt.andOrOp && lastExitStatus === null) {
        uncertainAndOr = true;
      }
      skipPipeline = false;
      lastExitStatus = null;
      const rawSeg = stmt.text;
      // R61 / R63 (Opus F7): Recognize `case WORD in pat1|pat2)` headers whose `|` alternation looks like a pipe
      // separator before treating the segment as a multi-stage pipeline.
      if (statements[stmtIdx + 1]?.pipeContinuation) {
        let pipeEnd = stmtIdx + 1;
        while (pipeEnd + 1 < statements.length && statements[pipeEnd + 1].pipeContinuation) pipeEnd++;
        if (/^(?:!+\s+)*case(?:\s|$)/.test(rawSeg)) {
          applyCondTransition(false, false, "case");
          lastExitStatus = null;
          stmtIdx = pipeEnd;
          continue;
        }
        const isStage0Compound = (stmt.isBraceGroup && rawSeg.startsWith("{") && rawSeg.endsWith("}")) || isBalancedSubshellSegment(rawSeg);
        let pipelineNegated = false;
        if (isStage0Compound) {
          pipelineNegated = Boolean(stmt.negatedPrefix);
          applyCondTransition(stmt.condStart, stmt.condEnd);
        } else {
          const pfx = peekLeadingPipelinePrefix(rawSeg);
          pipelineNegated = pfx.negated;
          applyCondTransition(pfx.condStart, pfx.condEnd);
        }
        const nextAfterPipe = statements[pipeEnd + 1];
        const isAndOrLhs = nextAfterPipe?.andOrOp === "&&" || nextAfterPipe?.andOrOp === "||";
        const isUncertainBranch = branchUncertain || uncertainAndOr || inCondBody();
        const suppressPipeErrexit = errexitSuppressed || inCondition() || isUncertainBranch || pipelineNegated || isAndOrLhs;
        const stageStatuses = [];
        for (let j = stmtIdx; j <= pipeEnd; j++) {
          stageStatuses.push(evalIsolatedStage(statements[j], suppressPipeErrexit, j === stmtIdx));
        }
        let rawPipelineStatus;
        if (shellOpts.pipefail) {
          if (stageStatuses.some((s) => s !== null && s !== 0)) rawPipelineStatus = 1;
          else if (stageStatuses.every((s) => s === 0)) rawPipelineStatus = 0;
          else rawPipelineStatus = null;
        } else {
          rawPipelineStatus = stageStatuses[stageStatuses.length - 1] ?? null;
        }
        const pipelineStatus =
          isUncertainBranch || rawPipelineStatus === null
            ? null
            : pipelineNegated
              ? rawPipelineStatus === 0
                ? 1
                : 0
              : rawPipelineStatus;
        lastExitStatus = pipelineStatus;
        stmtIdx = pipeEnd;
        if (shellOpts.errexit && !suppressPipeErrexit && pipelineStatus !== null && pipelineStatus !== 0) {
          shellOpts.exited = true;
          break;
        }
        continue;
      }
      const defMarker = rawSeg.match(/^__VA_FN_DEF__(\d+)$/);
      if (defMarker) {
        if (!stmt.isolated) {
          const def = fnStore[Number.parseInt(defMarker[1], 10)] ?? localDefs[Number.parseInt(defMarker[1], 10)];
          const isUncertainBranch = branchUncertain || uncertainAndOr || inCondBody();
          // R54 #4 / R57 #5: `readonly -f F` prevents redefinition of `F`; under `set -a` (`allexport`) in Bash,
          // defining a function automatically marks it exported (`exportedFuncs`).
          if (def && !readonlyFuncs.has(def.name)) {
            activeDefs.set(def.name, { id: def.id, body: def.body, subshell: Boolean(def.subshell) });
            if (shellOpts.allexport && shellKind === "bash") exportedFuncs.add(def.name);
            lastExitStatus = isUncertainBranch ? null : 0;
          } else if (def && readonlyFuncs.has(def.name)) {
            lastExitStatus = isUncertainBranch ? null : 1;
            const isAndOrLhs = statements[stmtIdx + 1]?.andOrOp === "&&" || statements[stmtIdx + 1]?.andOrOp === "||";
            if (shellOpts.errexit && !errexitSuppressed && !inCondition() && !isUncertainBranch && !isAndOrLhs) {
              shellOpts.exited = true;
              break;
            }
          }
        }
        continue;
      }
      // R43 #7 / R44 #11 / R46 #9 / R47 #8 / R57 #3 / R61: Background brace groups `{ ...; } &` evaluate in an
      // isolated subshell scope (parent sees exit 0), while non-isolated brace groups `{ ...; }` share the current
      // shell scope so exit status, `!` negation, and `errexit` suppression apply accurately.
      if (stmt.isBraceGroup && rawSeg.startsWith("{") && rawSeg.endsWith("}")) {
        applyCondTransition(stmt.condStart, stmt.condEnd);
        if (stmt.isolated) {
          evalIsolatedStage(stmt, false, false);
          if (stmt.isBackground) lastExitStatus = 0;
        } else {
          const isNegated = Boolean(stmt.negatedPrefix);
          const isAndOrLhs = statements[stmtIdx + 1]?.andOrOp === "&&" || statements[stmtIdx + 1]?.andOrOp === "||";
          const isUncertainBranch = branchUncertain || uncertainAndOr || inCondBody();
          const stmtErrexitSuppressed = errexitSuppressed || inCondition() || isUncertainBranch || isNegated || isAndOrLhs;
          const inner = inspectShellCommandCore(rawSeg.slice(1, -1), depth + 1, activeDefs, hdStore, {
            heredocsStripped: true,
            cmdStore,
            fnStore,
            shellVars,
            exportedVars,
            ambientVars,
            unsetLocals,
            declaredVars,
            exportedFuncs,
            passthroughEnvFuncs,
            readonlyFuncs,
            shellOpts,
            shellKind,
            positionalArgs,
            shellArg0,
            inFunction,
            mutateCallerVars: true,
            mutateCallerDefs: true,
            shareScope: true,
            inheritedExistingLocals: existingLocals,
            inheritedSavedLocals: savedLocals,
            inheritedSavedShellOptsBox: savedShellOptsBox,
            errexitSuppressed: stmtErrexitSuppressed,
            branchUncertain: isUncertainBranch,
            callStack: activeCallStack,
            localSaveStack: currentSaveStack,
          });
          out.vaCliCalls += inner.vaCliCalls;
          out.npxVaCalls += inner.npxVaCalls;
          if (inner.skillRead) out.skillRead = true;
          const rawStatus = inner.exitStatus;
          lastExitStatus = isUncertainBranch || rawStatus === null ? null : isNegated ? (rawStatus === 0 ? 1 : 0) : rawStatus;
        }
        continue;
      }
      if (stmt.isGroupList) {
        const inner = inspectShellCommandCore(rawSeg, depth + 1, new Map(activeDefs), hdStore, {
          heredocsStripped: true,
          cmdStore,
          fnStore,
          shellVars: new Map(shellVars),
          exportedVars: new Set(exportedVars),
          ambientVars: new Set(ambientVars),
          unsetLocals: new Map(unsetLocals),
          declaredVars: new Set(declaredVars),
          exportedFuncs: new Set(exportedFuncs),
          passthroughEnvFuncs: new Map(passthroughEnvFuncs),
          readonlyFuncs: new Set(readonlyFuncs),
          shellOpts: cloneShellOpts(shellOpts),
          shellKind,
          positionalArgs: [...positionalArgs],
          shellArg0,
          inFunction,
          callStack: activeCallStack,
          preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
          localSaveStack: cloneSaveStack(currentSaveStack),
        });
        out.vaCliCalls += inner.vaCliCalls;
        out.npxVaCalls += inner.npxVaCalls;
        if (inner.skillRead) out.skillRead = true;
        if (stmt.isBackground) lastExitStatus = 0;
        continue;
      }
      // S69 (#8) / R61: Evaluate balanced subshells `(...)` with a cloned function and variable map so inner changes
      // do not leak, while propagating the subshell's exit status (with `!` negation and `errexit`) to the parent shell.
      if (isBalancedSubshellSegment(rawSeg)) {
        applyCondTransition(stmt.condStart, stmt.condEnd);
        // R21 #5: Balanced `(( ... ))` is a Bash arithmetic command, not a subshell; evaluate any embedded command
        // substitutions without treating arithmetic identifiers like `(( va ))` as CLI invocations.
        if (rawSeg.startsWith("((") && rawSeg.endsWith("))") && isBalancedSubshellSegment(rawSeg.slice(1, -1))) {
          for (const m of rawSeg.matchAll(/__VA_CMD_SUB__(\d+)__/g)) {
            const subText = cmdStore[Number.parseInt(m[1], 10)];
            if (subText) {
              const inner = inspectShellCommandCore(subText, depth + 1, activeDefs, hdStore, {
                cmdStore,
                fnStore,
                shellVars,
                exportedVars,
                ambientVars: new Set(ambientVars),
                unsetLocals: new Map(unsetLocals),
                declaredVars: new Set(declaredVars),
                exportedFuncs: new Set(exportedFuncs),
                passthroughEnvFuncs: new Map(passthroughEnvFuncs),
                readonlyFuncs: new Set(readonlyFuncs),
                shellOpts: cloneShellOpts(shellOpts),
                shellKind,
                positionalArgs: [...positionalArgs],
                shellArg0,
                inFunction,
                callStack: activeCallStack,
                preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
                localSaveStack: cloneSaveStack(currentSaveStack),
              });
              out.vaCliCalls += inner.vaCliCalls;
              out.npxVaCalls += inner.npxVaCalls;
              if (inner.skillRead) out.skillRead = true;
            }
          }
          continue;
        }
        const isNegated = Boolean(stmt.negatedPrefix);
        const isAndOrLhs = statements[stmtIdx + 1]?.andOrOp === "&&" || statements[stmtIdx + 1]?.andOrOp === "||";
        const isUncertainBranch = branchUncertain || uncertainAndOr || inCondBody();
        const stmtErrexitSuppressed = stmt.isBackground
          ? false
          : errexitSuppressed || inCondition() || isUncertainBranch || isNegated || isAndOrLhs;
        // R39 S4 / R57 #3: Pass cloned `unsetLocals` and `preExistingLocals` into nested subshells so
        // `run() { local cmd=va; (local cmd; "$cmd" survey); }` preserves existing local bindings without mutating parent.
        const inner = inspectShellCommandCore(rawSeg.slice(1, -1), depth + 1, new Map(activeDefs), hdStore, {
          heredocsStripped: true,
          cmdStore,
          fnStore,
          shellVars: new Map(shellVars),
          exportedVars: new Set(exportedVars),
          ambientVars: new Set(ambientVars),
          unsetLocals: new Map(unsetLocals),
          declaredVars: new Set(declaredVars),
          exportedFuncs: new Set(exportedFuncs),
          passthroughEnvFuncs: new Map(passthroughEnvFuncs),
          readonlyFuncs: new Set(readonlyFuncs),
          shellOpts: cloneShellOpts(shellOpts),
          shellKind,
          positionalArgs: [...positionalArgs],
          shellArg0,
          inFunction,
          errexitSuppressed: stmtErrexitSuppressed,
          branchUncertain: stmt.isBackground ? false : isUncertainBranch,
          callStack: activeCallStack,
          preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
          localSaveStack: cloneSaveStack(currentSaveStack),
        });
        out.vaCliCalls += inner.vaCliCalls;
        out.npxVaCalls += inner.npxVaCalls;
        if (inner.skillRead) out.skillRead = true;
        if (stmt.isBackground) {
          lastExitStatus = 0;
        } else {
          const rawStatus = inner.exitStatus;
          const status = isUncertainBranch || rawStatus === null ? null : isNegated ? (rawStatus === 0 ? 1 : 0) : rawStatus;
          lastExitStatus = status;
          if (shellOpts.errexit && !stmtErrexitSuppressed && status !== null && status !== 0) {
            shellOpts.exited = true;
            break;
          }
        }
        continue;
      }
      // R43 #7: Single-command backgrounded jobs (`cmd &`) execute in subshells; isolate their state mutations and
      // report exit status 0 to the parent shell without triggering parent `errexit`.
      if (stmt.isolated) {
        const innerStatus = evalIsolatedStage(stmt, false, false);
        lastExitStatus = stmt.isBackground ? 0 : innerStatus;
        continue;
      }
      // S61 / #5 / R36 S3 / R37 S3a / R38 S3a: Parse redirections, command substitutions, and args with quote-aware
      // expansion against PRE-COMMAND `shellVars`, while evaluating leading assignment lists (and any `$(...)` inside
      // them) left-to-right against an evolving copy.
      const trimmedSeg = rawSeg.trim();
      const { args: rawArgs, inputRedirects, lastStdin, assignWordIndices, cmdSubUsages } = trimmedSeg
        ? parseSegmentArgsAndInputRedirects(trimmedSeg, hdStore, shellVars, cmdStore, ambientVars, positionalArgs, shellArg0)
        : { args: [], inputRedirects: [], lastStdin: null, assignWordIndices: new Set(), cmdSubUsages: [] };
      const inspectedCmdSubIdxs = new Set();
      for (const usage of cmdSubUsages) {
        inspectedCmdSubIdxs.add(usage.idx);
        const subText = cmdStore[usage.idx];
        if (subText) {
          const subUnsetLocals = new Map(unsetLocals);
          if (usage.clearedUnset) {
            for (const name of usage.clearedUnset) subUnsetLocals.delete(name);
          }
          const inner = inspectShellCommandCore(subText, depth + 1, activeDefs, hdStore, {
            cmdStore,
            fnStore,
            shellVars: usage.vars ?? shellVars,
            exportedVars,
            ambientVars: new Set(usage.ambientVars ?? ambientVars),
            unsetLocals: subUnsetLocals,
            declaredVars: new Set(declaredVars),
            exportedFuncs: new Set(exportedFuncs),
            passthroughEnvFuncs: new Map(passthroughEnvFuncs),
            readonlyFuncs: new Set(readonlyFuncs),
            shellOpts: cloneShellOpts(shellOpts),
            shellKind,
            positionalArgs: [...positionalArgs],
            shellArg0,
            inFunction,
            callStack: activeCallStack,
            preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
            localSaveStack: cloneSaveStack(currentSaveStack),
          });
          out.vaCliCalls += inner.vaCliCalls;
          out.npxVaCalls += inner.npxVaCalls;
          if (inner.skillRead) out.skillRead = true;
        }
      }
      // S69: Inspect any remaining command substitutions (e.g. inside array assignments) and unquoted heredoc
      // command substitutions in execution order against current `activeDefs`.
      for (const m of rawSeg.matchAll(/__VA_(CMD_SUB|HD_BODY)__(\d+)__/g)) {
        const idx = Number.parseInt(m[2], 10);
        if (m[1] === "CMD_SUB") {
          if (inspectedCmdSubIdxs.has(idx)) continue;
          const subText = cmdStore[idx];
          if (subText) {
            const inner = inspectShellCommandCore(subText, depth + 1, activeDefs, hdStore, {
              cmdStore,
              fnStore,
              shellVars,
              exportedVars,
              ambientVars: new Set(ambientVars),
              unsetLocals: new Map(unsetLocals),
              declaredVars: new Set(declaredVars),
              exportedFuncs: new Set(exportedFuncs),
              passthroughEnvFuncs: new Map(passthroughEnvFuncs),
              readonlyFuncs: new Set(readonlyFuncs),
              shellOpts: cloneShellOpts(shellOpts),
              shellKind,
              positionalArgs: [...positionalArgs],
              shellArg0,
              inFunction,
              callStack: activeCallStack,
              preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
              localSaveStack: cloneSaveStack(currentSaveStack),
            });
            out.vaCliCalls += inner.vaCliCalls;
            out.npxVaCalls += inner.npxVaCalls;
            if (inner.skillRead) out.skillRead = true;
          }
        } else {
          const hd = hdStore[idx];
          if (hd) {
            for (const subText of hd.subs) {
              const inner = inspectShellCommandCore(subText, depth + 1, activeDefs, hdStore, {
                cmdStore,
                fnStore,
                shellVars,
                exportedVars,
                ambientVars: new Set(ambientVars),
                unsetLocals: new Map(unsetLocals),
                declaredVars: new Set(declaredVars),
                exportedFuncs: new Set(exportedFuncs),
                passthroughEnvFuncs: new Map(passthroughEnvFuncs),
                readonlyFuncs: new Set(readonlyFuncs),
                shellOpts: cloneShellOpts(shellOpts),
                shellKind,
                positionalArgs: [...positionalArgs],
                shellArg0,
                inFunction,
                callStack: activeCallStack,
                preExistingLocals: existingLocals.size ? new Set(existingLocals) : null,
                localSaveStack: cloneSaveStack(currentSaveStack),
              });
              out.vaCliCalls += inner.vaCliCalls;
              out.npxVaCalls += inner.npxVaCalls;
              if (inner.skillRead) out.skillRead = true;
            }
          }
        }
      }
      const seg = trimmedSeg.replace(/__VA_HD_BODY__\d+__/g, "").trim();
      if (!trimmedSeg) continue;
      const {
        tokens,
        bypassFunctions,
        builtinOnly,
        externalOnly,
        execArg0,
        execLogin,
        negated,
        startsCondition,
        endsCondition,
        assignments,
        envOps,
        hadCommand,
      } = stripLeadingShellPrefixesWithMeta(rawArgs, assignWordIndices, activeDefs);
      if (startsCondition) {
        const kw = rawArgs.find((t) => t === "if" || t === "elif" || t === "while" || t === "until");
        applyCondTransition(true, false, kw);
      } else if (endsCondition) {
        const kw = rawArgs.find((t) => t === "then" || t === "do" || t === "else");
        applyCondTransition(false, true, kw);
      }
      const effectiveNegated = ignoreOuterNegation ? false : negated;
      const isAndOrLhs = statements[stmtIdx + 1]?.andOrOp === "&&" || statements[stmtIdx + 1]?.andOrOp === "||";
      const isUncertainBranch = branchUncertain || uncertainAndOr || inCondBody();
      const stmtErrexitSuppressed = errexitSuppressed || inCondition() || isUncertainBranch || effectiveNegated || isAndOrLhs;
      const finishCommand = (rawStatus) => {
        if (isUncertainBranch) {
          lastExitStatus = null;
          return;
        }
        const status = rawStatus === null ? null : effectiveNegated ? (rawStatus === 0 ? 1 : 0) : rawStatus;
        lastExitStatus = status;
        if (!shellOpts.exited && shellOpts.errexit && !stmtErrexitSuppressed && status !== null && status !== 0) {
          shellOpts.exited = true;
        }
      };
      // R60 #4: Under Bash `errexit` (`set -e`) or POSIX mode (`--posix` / `set -o posix` / `POSIXLY_CORRECT`), a
      // readonly `SHELLOPTS=` assignment error exits the shell immediately before dispatching the command (even on
      // the LHS of `||` or under `!`).
      const hasReadonlyShelloptsAssign = shellKind === "bash" && assignments.some((a) => a.name === "SHELLOPTS");
      if (hasReadonlyShelloptsAssign && (shellOpts.errexit || shellOpts.posix)) {
        shellOpts.exited = true;
        lastExitStatus = 1;
        break;
      }
      if (!tokens.length) {
        // R39 S3a / R57 #5 / R58 #7: Never persist prefix assignments from lookup/wrapper commands (`VA=va command -v echo`,
        // `VA=va env`), and ignore readonly `SHELLOPTS=` assignments in Bash. Under `set -a` (`allexport`), standalone
        // variable assignments automatically gain the export attribute.
        const effectiveAssigns =
          shellKind === "bash" ? assignments.filter((a) => a.name !== "SHELLOPTS") : assignments;
        if (!hadCommand && effectiveAssigns.length) {
          applyShellAssignments(shellVars, effectiveAssigns, shellVars, unsetLocals, ambientVars);
          if (shellOpts.allexport) {
            for (const a of effectiveAssigns) exportedVars.add(a.name);
          }
          if (shellKind === "bash" && effectiveAssigns.some((a) => a.name === "POSIXLY_CORRECT")) {
            shellOpts.posix = true;
          }
        }
        if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
        if (hasReadonlyShelloptsAssign) {
          finishCommand(1);
        } else if (!hadCommand && effectiveAssigns.length && cmdSubUsages.length === 0) {
          finishCommand(0);
        } else {
          lastExitStatus = null;
        }
        continue;
      }
      const rawHead = tokens[0];
      const head = normalizeCmdName(rawHead);
      if (
        !bypassFunctions &&
        !externalOnly &&
        (rawHead === "fi" ||
          rawHead === "done" ||
          rawHead === "else" ||
          rawHead === "then" ||
          rawHead === "do" ||
          rawHead === "elif" ||
          rawHead === "case" ||
          rawHead === "esac")
      ) {
        applyCondTransition(false, rawHead === "then" || rawHead === "do", rawHead);
        lastExitStatus = null;
        continue;
      }
      // S64 / R36 S3a / R48 #6 / R49 #6 / R50 #5 / R52 #4: Check active shell functions BEFORE builtin/command
      // dispatch (using exact case-sensitive lookup), since Bash lets active functions shadow wrappers and builtins
      // (`env`, `timeout`, `command`, `export`, `unset`, etc.) unless bypassed via `command`/`builtin`/path.
      if (!bypassFunctions && !/[\\/]/.test(rawHead) && activeDefs.has(rawHead)) {
        lastExitStatus = null;
        if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
        const fnEntry = activeDefs.get(rawHead);
        const fnKey = typeof fnEntry === "object" && fnEntry?.id != null ? `id:${fnEntry.id}` : `name:${rawHead}`;
        if (activeCallStack.has(fnKey)) continue;
        const body = typeof fnEntry === "string" ? fnEntry : fnEntry.body;
        const isSubshellFn = typeof fnEntry === "object" && fnEntry?.subshell === true;
        const nextCallStack = new Set(activeCallStack);
        nextCallStack.add(fnKey);
        const fnAssigns = shellKind === "bash" ? assignments.filter((a) => a.name !== "SHELLOPTS") : assignments;
        if (isSubshellFn) {
          const subVars = new Map(shellVars);
          const subExported = new Set(exportedVars);
          const subAmbient = new Set(ambientVars);
          const subUnsetLocals = new Map(unsetLocals);
          const subPrefixSaved = new Map();
          for (const a of fnAssigns) {
            if (!subPrefixSaved.has(a.name)) {
              subPrefixSaved.set(a.name, {
                hadVal: subVars.has(a.name),
                val: subVars.get(a.name),
                wasAmbient: subAmbient.has(a.name),
                wasExported: subExported.has(a.name),
                hadUnsetLocal: subUnsetLocals.has(a.name),
                unsetLocalVal: subUnsetLocals.get(a.name),
                wasDeclared: declaredVars.has(a.name),
              });
            }
          }
          if (fnAssigns.length) {
            applyShellAssignments(subVars, fnAssigns, subVars, subUnsetLocals, subAmbient);
            for (const a of fnAssigns) subExported.add(a.name);
          }
          const subSaveStack = cloneSaveStack(currentSaveStack);
          if (subPrefixSaved.size) subSaveStack.push(subPrefixSaved);
          const inner = inspectShellCommandCore(body, depth + 1, new Map(activeDefs), hdStore, {
            heredocsStripped: true,
            cmdStore,
            fnStore,
            shellVars: subVars,
            exportedVars: subExported,
            ambientVars: subAmbient,
            unsetLocals: subUnsetLocals,
            declaredVars: new Set(declaredVars),
            exportedFuncs: new Set(exportedFuncs),
            passthroughEnvFuncs: new Map(passthroughEnvFuncs),
            readonlyFuncs: new Set(readonlyFuncs),
            shellOpts: cloneShellOpts(shellOpts),
            shellKind,
            positionalArgs: tokens.slice(1),
            shellArg0,
            inFunction: true,
            mutateCallerVars: false,
            mutateCallerDefs: false,
            errexitSuppressed: stmtErrexitSuppressed,
            callStack: nextCallStack,
            preExistingLocals: fnAssigns.length ? new Set(fnAssigns.map((a) => a.name)) : null,
            localSaveStack: subSaveStack,
          });
          out.vaCliCalls += inner.vaCliCalls;
          out.npxVaCalls += inner.npxVaCalls;
          if (inner.skillRead) out.skillRead = true;
          finishCommand(inner.exitStatus);
          continue;
        }
        const savedPrefix = new Map();
        for (const a of fnAssigns) {
          if (!savedPrefix.has(a.name)) {
            savedPrefix.set(a.name, {
              hadVal: shellVars.has(a.name),
              val: shellVars.get(a.name),
              wasAmbient: ambientVars.has(a.name),
              wasExported: exportedVars.has(a.name),
              hadUnsetLocal: unsetLocals.has(a.name),
              unsetLocalVal: unsetLocals.get(a.name),
              wasDeclared: declaredVars.has(a.name),
            });
          }
        }
        if (fnAssigns.length) {
          applyShellAssignments(shellVars, fnAssigns, shellVars, unsetLocals, ambientVars);
          // R37 S4: Temporary prefix assignments on a shell function call (`VA=va f`) are exported to child
          // processes spawned inside `f`, and restored via `savedPrefix` when `f` returns.
          for (const a of fnAssigns) exportedVars.add(a.name);
        }
        let fnExitStatus = null;
        try {
          const inner = inspectShellCommandCore(body, depth + 1, activeDefs, hdStore, {
            heredocsStripped: true,
            cmdStore,
            fnStore,
            shellVars,
            exportedVars,
            ambientVars,
            unsetLocals,
            declaredVars,
            exportedFuncs,
            passthroughEnvFuncs,
            readonlyFuncs,
            shellOpts,
            shellKind,
            positionalArgs: tokens.slice(1),
            shellArg0,
            inFunction: true,
            mutateCallerVars: true,
            mutateCallerDefs: true,
            errexitSuppressed: stmtErrexitSuppressed,
            callStack: nextCallStack,
            preExistingLocals: savedPrefix.size ? new Set(savedPrefix.keys()) : null,
            localSaveStack: savedPrefix.size ? [...currentSaveStack, savedPrefix] : currentSaveStack,
          });
          out.vaCliCalls += inner.vaCliCalls;
          out.npxVaCalls += inner.npxVaCalls;
          if (inner.skillRead) out.skillRead = true;
          fnExitStatus = inner.exitStatus;
        } finally {
          for (const [name, prev] of savedPrefix) {
            if (prev.hadVal) shellVars.set(name, prev.val);
            else shellVars.delete(name);
            if (prev.wasAmbient) ambientVars.add(name);
            else ambientVars.delete(name);
            if (prev.wasExported) exportedVars.add(name);
            else exportedVars.delete(name);
            if (prev.hadUnsetLocal) unsetLocals.set(name, prev.unsetLocalVal);
            else unsetLocals.delete(name);
            if (prev.wasDeclared) declaredVars.add(name);
            else declaredVars.delete(name);
          }
        }
        finishCommand(fnExitStatus);
        continue;
      }
      // R54 #5: External wrappers (`exec`, `env`, `nohup`, `timeout`) perform PATH lookup and NEVER dispatch shell
      // builtins (`export`, `readonly`, `local`, `declare`, `typeset`, `set`, `shift`, `unset`).
      if (
        !externalOnly &&
        (rawHead === "export" || rawHead === "readonly" || rawHead === "local" || rawHead === "declare" || rawHead === "typeset")
      ) {
        // R53 #5 / R54 #2 / R61: `local` is valid inside ANY shell function (including subshell functions `f() ( ... )`),
        // and fails with exit status 1 without declaring variables outside function scope (`!inFunction`).
        if (rawHead === "local" && !inFunction) {
          finishCommand(1);
          continue;
        }
        let endOpts = false;
        const declAssigns = [];
        const isLocalDecl = rawHead === "local" || ((rawHead === "declare" || rawHead === "typeset") && inFunction);
        let declExport = rawHead === "export";
        let declUnexport = false;
        let declReadonly = rawHead === "readonly";
        let forceGlobal = false;
        let declFuncFlag = false;
        let declPrintOnly = false;
        let declFailed = false;
        let specialReadonlyError = false;
        const acceptsAttrFlags = rawHead === "local" || rawHead === "declare" || rawHead === "typeset";
        for (const tok of tokens.slice(1)) {
          if (!endOpts && tok === "--") {
            endOpts = true;
            continue;
          }
          // R58 #4: `local -` snapshots the current shell options (`$-`) and restores them when the function returns.
          // Repeated `local -` in the same function updates the saved snapshot to match Bash behavior.
          if (rawHead === "local" && tok === "-") {
            endOpts = true;
            if (mutateCallerVars) savedShellOptsBox.value = cloneShellOpts(shellOpts);
            continue;
          }
          if (!endOpts && (tok.startsWith("-") || (acceptsAttrFlags && tok.startsWith("+"))) && tok.length > 1) {
            if (rawHead === "export" && tok.startsWith("-") && tok.includes("n")) {
              declUnexport = true;
              declExport = false;
            }
            if (acceptsAttrFlags && tok.startsWith("-") && tok.includes("x")) {
              declExport = true;
              declUnexport = false;
            }
            if (acceptsAttrFlags && tok.startsWith("+") && tok.includes("x")) {
              declUnexport = true;
              declExport = false;
            }
            if (acceptsAttrFlags && tok.startsWith("-") && tok.includes("r")) {
              declReadonly = true;
            }
            if ((rawHead === "declare" || rawHead === "typeset") && tok.startsWith("-") && tok.includes("g")) forceGlobal = true;
            // R53 #5 / R54 #4: Function flags (`export -f`, `readonly -f`, `declare -f/-F`, `typeset -f/-F`) and
            // query-only print flags (`declare -p`, `typeset -p`, `local -p`) never declare variables.
            if (
              (rawHead === "export" || rawHead === "readonly" || rawHead === "declare" || rawHead === "typeset") &&
              tok.startsWith("-") &&
              (tok.includes("f") || (acceptsAttrFlags && tok.includes("F")))
            ) {
              declFuncFlag = true;
            }
            if (acceptsAttrFlags && tok.startsWith("-") && tok.includes("p")) {
              declPrintOnly = true;
            }
            continue;
          }
          endOpts = true;
          if (declPrintOnly) continue;
          if (declFuncFlag) {
            // R54 #4 / R55 #6: Propagate observable function attributes (`export -f`/`-nf`, `declare -fx`/`-f +x`,
            // `readonly -f`, `declare -fr`) for ALL valid extracted function names (including hyphens and dots)
            // without creating phantom variable entries.
            if (/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(tok)) {
              if (declExport && activeDefs.has(tok)) exportedFuncs.add(tok);
              else if (declUnexport) exportedFuncs.delete(tok);
              if (declReadonly && activeDefs.has(tok)) readonlyFuncs.add(tok);
            }
            continue;
          }
          const m = /^([A-Za-z_][A-Za-z0-9_]*)(\+?=)([\s\S]*)$/.exec(tok);
          if (m) {
            // R60 #5 / R61: In Bash, `SHELLOPTS` is readonly: `declare`/`typeset`/`local`/`readonly` with `=value`
            // fail (exit 1) without changing export state, while `export SHELLOPTS=...` / `export -n SHELLOPTS=...`
            // still update `-x` without assigning a value and fail; for POSIX special builtins (`export`/`readonly`),
            // readonly assignment errors exit immediately under `errexit` or POSIX mode.
            if (shellKind === "bash" && m[1] === "SHELLOPTS") {
              declFailed = true;
              if (rawHead === "export" || rawHead === "readonly") specialReadonlyError = true;
              if (rawHead === "export") {
                if (declExport) exportedVars.add("SHELLOPTS");
                else if (declUnexport) exportedVars.delete("SHELLOPTS");
              }
              continue;
            }
            // R58 #5: When `declare -g` / `typeset -g` targets a variable shadowed by an active `local` or prefix
            // binding, update the outermost saved global binding directly without clobbering the active local value.
            const globalPrev = forceGlobal ? findGlobalSavedBinding(m[1]) : null;
            if (globalPrev) {
              if (m[2] === "+=") {
                const baseVal = globalPrev.hadVal
                  ? globalPrev.val
                  : globalPrev.wasAmbient
                    ? `__VA_AMBIENT_${m[1]}__`
                    : "";
                globalPrev.val = baseVal + m[3];
              } else {
                globalPrev.val = m[3];
              }
              globalPrev.hadVal = true;
              globalPrev.wasAmbient = false;
              globalPrev.hadUnsetLocal = false;
              globalPrev.unsetLocalVal = null;
              globalPrev.wasDeclared = true;
              if (declExport) globalPrev.wasExported = true;
              else if (declUnexport) globalPrev.wasExported = shellOpts.allexport ? true : false;
              else if (shellOpts.allexport) globalPrev.wasExported = true;
              if (shellKind === "bash" && m[1] === "POSIXLY_CORRECT") shellOpts.posix = true;
              continue;
            }
            // R38 S4: Preserve any inherited export attribute when shadowing an outer variable with `local`/`declare`
            // (unless `+x` was explicitly given), and recognize `local -x`.
            const isNewLocal = isLocalDecl && !forceGlobal && !savedLocals.has(m[1]) && !existingLocals.has(m[1]);
            if (isLocalDecl && !forceGlobal) trackLocal(m[1]);
            if (isNewLocal) {
              shellVars.set(m[1], "");
              ambientVars.delete(m[1]);
            }
            declaredVars.add(m[1]);
            declAssigns.push({ name: m[1], op: m[2], value: m[3] });
            if (declExport) exportedVars.add(m[1]);
            else if (declUnexport) {
              // R57 #5: `export -n NAME=val` clears export even under `set -a`, whereas `declare +x NAME=val`
              // still applies `allexport` when executing the assignment in Bash.
              if (rawHead === "export" || !shellOpts.allexport) exportedVars.delete(m[1]);
              else exportedVars.add(m[1]);
            } else if (shellOpts.allexport) {
              exportedVars.add(m[1]);
            }
            if (shellKind === "bash" && m[1] === "POSIXLY_CORRECT") shellOpts.posix = true;
          } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(tok)) {
            // R60 #5 / R61: In Bash, creating a local binding (`local` or non-`-g` `declare`/`typeset` in a function)
            // for readonly `SHELLOPTS` fails (exit 1) and preserves the existing global binding and export state.
            if (shellKind === "bash" && tok === "SHELLOPTS" && isLocalDecl && !forceGlobal) {
              declFailed = true;
              continue;
            }
            // R53 #5: `export -n NAME` (without `=value`) only removes the export attribute if `NAME` already exists;
            // it never declares a new variable.
            if (rawHead === "export" && declUnexport) {
              exportedVars.delete(tok);
              continue;
            }
            const globalPrev = forceGlobal ? findGlobalSavedBinding(tok) : null;
            if (globalPrev) {
              globalPrev.wasDeclared = true;
              if (declExport) globalPrev.wasExported = true;
              else if (declUnexport) globalPrev.wasExported = false;
              continue;
            }
            // R37 S4 / R38 S4 / R52 #5: Track both uninitialized `local VAR` and uninitialized global declarations
            // (`declare F`, `typeset F`, `readonly F`, `export F`, `declare -g F`) in `declaredVars` so plain
            // `unset F` removes the declared variable first and leaves a same-named function intact.
            const isNewLocal = isLocalDecl && !forceGlobal && !savedLocals.has(tok) && !existingLocals.has(tok);
            const inheritedExportVal =
              isNewLocal && exportedVars.has(tok)
                ? unsetLocals.has(tok)
                  ? unsetLocals.get(tok)
                  : shellVars.has(tok)
                    ? shellVars.get(tok)
                    : ambientVars.has(tok)
                      ? AMBIENT_SENTINEL
                      : null
                : null;
            if (isLocalDecl && !forceGlobal) trackLocal(tok);
            if (isNewLocal) {
              shellVars.set(tok, "");
              ambientVars.delete(tok);
              unsetLocals.set(tok, inheritedExportVal);
            }
            declaredVars.add(tok);
            if (declExport) exportedVars.add(tok);
            else if (declUnexport) exportedVars.delete(tok);
          }
        }
        if (declAssigns.length) applyShellAssignments(shellVars, declAssigns, shellVars, unsetLocals, ambientVars);
        if (specialReadonlyError && (shellOpts.errexit || shellOpts.posix)) {
          shellOpts.exited = true;
          lastExitStatus = 1;
          break;
        }
        if (declFailed) {
          finishCommand(1);
        } else if (declPrintOnly || declFuncFlag) {
          lastExitStatus = null;
        } else {
          finishCommand(0);
        }
        continue;
      }
      if (!externalOnly && rawHead === "set") {
        // R54 #3 / R57 #5 / R61: Track `allexport`, `errexit`, `noexec`, `pipefail`, `posix`, and update `positionalArgs`
        // for `set -- ...`, `set -e -- ...`, `set - ...`, and `set arg1 ...`, while leaving `positionalArgs`
        // unchanged for pure option flags (`set -euo pipefail`, `set -a`, `set -o`) or bare `set`/`set -`/`set +`.
        let k = 1;
        let sawDoubleDash = false;
        while (k < tokens.length) {
          const tok = tokens[k];
          if (tok === "--") {
            sawDoubleDash = true;
            k++;
            break;
          }
          if (tok === "-" || tok === "+") {
            k++;
            break;
          }
          if ((tok.startsWith("-") || tok.startsWith("+")) && tok.length > 1) {
            const enable = tok[0] === "-";
            k++;
            for (let j = 1; j < tok.length; j++) {
              const ch = tok[j];
              if (ch === "a") {
                shellOpts.allexport = enable;
              } else if (ch === "e") {
                shellOpts.errexit = enable;
              } else if (ch === "n") {
                shellOpts.noexec = enable;
              } else if (ch === "o") {
                const optName = k < tokens.length ? tokens[k++] : null;
                if (optName === "allexport") shellOpts.allexport = enable;
                else if (optName === "errexit") shellOpts.errexit = enable;
                else if (optName === "noexec") shellOpts.noexec = enable;
                else if (optName === "pipefail") shellOpts.pipefail = enable;
                else if (optName === "posix") applyPosixMode(enable);
              }
            }
            continue;
          }
          break;
        }
        if (sawDoubleDash || k < tokens.length) {
          positionalArgs.splice(0, positionalArgs.length, ...tokens.slice(k));
        }
        finishCommand(0);
        continue;
      }
      // R60 #7 / R61: Track deterministic exit statuses for `true`, `:`, and `false` (respecting `!` negation and
      // `errexit`) so short-circuit `&&`/`||` branches and `set -e` exits match Bash semantics.
      if (rawHead === "true" || rawHead === "false" || (!externalOnly && rawHead === ":")) {
        if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
        finishCommand(rawHead === "false" ? 1 : 0);
        continue;
      }
      if (!externalOnly && rawHead === "shift") {
        // R54 #3 / R55 #5: Handle `shift -- [N]` and optional leading `+` (`shift -- +1`, `shift +0`).
        let k = 1;
        if (tokens[k] === "--") k++;
        const rawCount = k < tokens.length ? tokens[k] : "1";
        if (/^\+?\d+$/.test(rawCount)) {
          const count = Number.parseInt(rawCount, 10);
          if (count >= 0 && count <= positionalArgs.length) {
            positionalArgs.splice(0, count);
          }
        }
        continue;
      }
      if (!externalOnly && rawHead === "unset") {
        if (tokens.length === 1) {
          finishCommand(0);
          continue;
        }
        let optV = false;
        let optF = false;
        let endOpts = false;
        let unsetFailed = false;
        const names = [];
        for (const tok of tokens.slice(1)) {
          if (!endOpts && tok === "--") {
            endOpts = true;
            continue;
          }
          if (!endOpts && tok.startsWith("-") && tok.length > 1) {
            if (tok.includes("v")) optV = true;
            if (tok.includes("f")) optF = true;
            continue;
          }
          names.push(tok);
        }
        // S69 / R35 S3 / R50 #5 / R51 #5 / R52 #5 / R54 #4 / R61: `unset -v` only unsets variables; `unset -f` only
        // unsets non-readonly functions (preserving case); `unset -v -f` unsets neither and fails (exit 1); plain
        // `unset name` unsets a matching variable first and fails (exit 1) on readonly `SHELLOPTS` or readonly functions.
        if (optV && optF) {
          unsetFailed = true;
        } else {
          for (const name of names) {
            if (optF) {
              if (readonlyFuncs.has(name)) {
                unsetFailed = true;
              } else {
                activeDefs.delete(name);
                exportedFuncs.delete(name);
              }
            } else if (optV) {
              // R59 #4: `SHELLOPTS` is readonly in Bash; `unset` / `unset -v` fails and preserves its export binding.
              if (shellKind === "bash" && name === "SHELLOPTS") {
                unsetFailed = true;
                continue;
              }
              shellVars.delete(name);
              ambientVars.delete(name);
              exportedVars.delete(name);
              unsetLocals.delete(name);
              declaredVars.delete(name);
            } else {
              if (shellKind === "bash" && name === "SHELLOPTS") {
                unsetFailed = true;
                continue;
              }
              const hadVar =
                shellVars.has(name) ||
                ambientVars.has(name) ||
                exportedVars.has(name) ||
                unsetLocals.has(name) ||
                declaredVars.has(name);
              if (hadVar) {
                shellVars.delete(name);
                ambientVars.delete(name);
                exportedVars.delete(name);
                unsetLocals.delete(name);
                declaredVars.delete(name);
              } else if (readonlyFuncs.has(name)) {
                unsetFailed = true;
              } else {
                activeDefs.delete(name);
                exportedFuncs.delete(name);
              }
            }
          }
        }
        finishCommand(unsetFailed ? 1 : 0);
        continue;
      }
      // R53 #6: `builtin` dispatches strictly to shell builtins (never external executables like `va`, `env`, `bash`,
      // `npx`, `node`, or `cat`), though input redirections still open before builtin lookup fails.
      if (builtinOnly) {
        if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
        continue;
      }
      // Unwrap `sh -c '...'` / `/bin/bash -lc '...'` AND executable shell stdin heredocs/here-strings (`bash -euo pipefail <<'EOF'`).
      if (/^(?:ba|da|z|k)?sh$/.test(head)) {
        const inv = parseShellInvocation(head, tokens, execArg0, execLogin);
        const childShellVars = new Map();
        const childAmbient = new Set();
        // R54 #4 / R55 #7 / R57 #6: Build outgoing `BASH_FUNC_<name>%%` environment entries from un-imported
        // passthrough entries plus active exported functions, apply `envOps` (`env -i`/`exec -c`/`env -u`), and
        // then decide which entries child `bash` imports vs passes through un-imported (e.g. `bash -p` skips all
        // imports while passing them to child `bash`; `bash --posix` / `POSIXLY_CORRECT` / `POSIX_PEDANTIC` rejects
        // non-POSIX names on import while still passing them to descendants).
        const outgoingEnvFuncs = new Map(passthroughEnvFuncs);
        for (const fnName of exportedFuncs) {
          if (activeDefs.has(fnName)) outgoingEnvFuncs.set(fnName, activeDefs.get(fnName));
        }
        // R58 #5 / R59 #5: Resolve each candidate exported variable by walking from the innermost active binding
        // outward through `currentSaveStack` to the nearest eligible live exported binding (skipping non-exported
        // locals, uninitialized locals, and unset locals), matching Bash's dynamic export scoping.
        const candidateExportNames = new Set(exportedVars);
        for (const frame of currentSaveStack) {
          for (const name of frame.keys()) candidateExportNames.add(name);
        }
        for (const name of candidateExportNames) {
          if (exportedVars.has(name) && !unsetLocals.has(name)) {
            if (shellVars.has(name)) {
              childShellVars.set(name, shellVars.get(name));
              continue;
            }
            if (ambientVars.has(name)) {
              childAmbient.add(name);
              continue;
            }
          }
          let sawFrameForName = false;
          for (let idx = currentSaveStack.length - 1; idx >= 0; idx--) {
            const prev = currentSaveStack[idx].get(name);
            if (!prev) continue;
            sawFrameForName = true;
            if (!prev.wasExported || prev.hadUnsetLocal) continue;
            if (prev.hadVal) {
              childShellVars.set(name, prev.val);
              break;
            }
            if (prev.wasAmbient) {
              childAmbient.add(name);
              break;
            }
          }
          if (!sawFrameForName && exportedVars.has(name) && unsetLocals.has(name)) {
            const inheritedVal = unsetLocals.get(name);
            if (inheritedVal === AMBIENT_SENTINEL) childAmbient.add(name);
            else if (inheritedVal !== null) childShellVars.set(name, inheritedVal);
          }
        }
        // R58 #7: When `SHELLOPTS` is exported in Bash, synthesize its live colon-separated option value from
        // `shellOpts` BEFORE applying `envOps` so `export SHELLOPTS; set -a; bash -c ...` propagates `allexport`
        // (while `env -u SHELLOPTS` / `env -i` / `exec -c` still clear it and `env SHELLOPTS=...` overrides it).
        if (shellKind === "bash" && exportedVars.has("SHELLOPTS")) {
          const liveTokens = [...(shellOpts.extraOpts ?? [])];
          if (shellOpts.allexport && !liveTokens.includes("allexport")) liveTokens.push("allexport");
          if (shellOpts.errexit && !liveTokens.includes("errexit")) liveTokens.push("errexit");
          if (shellOpts.pipefail && !liveTokens.includes("pipefail")) liveTokens.push("pipefail");
          if (shellOpts.posix && !liveTokens.includes("posix")) liveTokens.push("posix");
          childShellVars.set("SHELLOPTS", liveTokens.join(":"));
          childAmbient.delete("SHELLOPTS");
        }
        // R59 #3: In Bash, a readonly `SHELLOPTS=...` prefix assignment fails on the assignment alone while Bash
        // still dispatches the command; filter it out instead of suppressing command execution.
        const effectivePrefixAssigns =
          shellKind === "bash" ? assignments.filter((a) => a.name !== "SHELLOPTS") : assignments;
        if (effectivePrefixAssigns.length) {
          applyShellAssignments(childShellVars, effectivePrefixAssigns, shellVars, null, childAmbient, ambientVars);
        }
        for (const op of envOps) {
          if (op.kind === "clear") {
            childShellVars.clear();
            childAmbient.clear();
            outgoingEnvFuncs.clear();
          } else if (op.kind === "unset") {
            childShellVars.delete(op.name);
            childAmbient.delete(op.name);
            const bf = /^BASH_FUNC_(.+)%%$/.exec(op.name);
            if (bf) outgoingEnvFuncs.delete(bf[1]);
          } else if (op.kind === "set") {
            childShellVars.set(op.name, op.value);
            childAmbient.delete(op.name);
          }
        }
        // R58 #6 / R59 #6: Respect both `POSIXLY_CORRECT` and `POSIX_PEDANTIC` in the child environment when
        // determining Bash POSIX function-import rules unless explicitly overridden by `--posix`, `-o posix`, or `+o posix`.
        const hasEnvPosix =
          childShellVars.has("POSIXLY_CORRECT") ||
          childAmbient.has("POSIXLY_CORRECT") ||
          childShellVars.has("POSIX_PEDANTIC") ||
          childAmbient.has("POSIX_PEDANTIC");
        const effectivePosix = inv.posixExplicit !== null ? inv.posixExplicit : hasEnvPosix;
        // R58 #7 / R60 #4: Apply non-privileged `SHELLOPTS` from the child environment (`allexport`, `errexit`, `posix`,
        // `noexec`, etc.) after CLI options, matching Bash startup order (and keeping `SHELLOPTS` exported to descendants).
        let childAllexport = inv.allexport;
        let childErrexit = inv.errexit;
        let childPipefail = inv.pipefail;
        let childPosix = effectivePosix;
        let childNoexec = false;
        const childExtraShellOpts = new Set();
        if (head === "bash" && !inv.privileged && childShellVars.has("SHELLOPTS")) {
          for (const opt of childShellVars.get("SHELLOPTS").split(":").filter(Boolean)) {
            if (opt === "allexport") childAllexport = true;
            else if (opt === "errexit") childErrexit = true;
            else if (opt === "pipefail") childPipefail = true;
            else if (opt === "posix") childPosix = true;
            else if (opt === "noexec") childNoexec = true;
            else childExtraShellOpts.add(opt);
          }
        }
        if (childNoexec) {
          if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
          continue;
        }
        const childDefs = new Map();
        const childExportedFuncs = new Set();
        const childPassthroughEnvFuncs = new Map();
        if (head === "bash") {
          for (const [fnName, fnEntry] of outgoingEnvFuncs) {
            const canImport = !inv.privileged && (!effectivePosix || /^[A-Za-z_][A-Za-z0-9_]*$/.test(fnName));
            if (canImport) {
              childDefs.set(fnName, fnEntry);
              childExportedFuncs.add(fnName);
            } else {
              childPassthroughEnvFuncs.set(fnName, fnEntry);
            }
          }
        }
        const childExported = new Set([...childShellVars.keys(), ...childAmbient]);
        const hasChildFnStores = childDefs.size > 0 || childPassthroughEnvFuncs.size > 0;
        const childHdStore = hasChildFnStores ? [...hdStore] : [];
        const childCmdStore = hasChildFnStores ? [...cmdStore] : [];
        const childFnStore = hasChildFnStores ? [...fnStore] : [];
        const childShellOpts = {
          allexport: childAllexport,
          noexec: false,
          errexit: childErrexit,
          pipefail: childPipefail,
          posix: childPosix,
          exited: false,
          extraOpts: childExtraShellOpts,
        };
        if (inv.mode === "cmd" && inv.script) {
          if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
          const inner = inspectShellCommandCore(inv.script, depth + 1, childDefs.size ? childDefs : null, childHdStore, {
            cmdStore: childCmdStore,
            fnStore: childFnStore,
            shellVars: childShellVars,
            exportedVars: childExported,
            ambientVars: childAmbient,
            exportedFuncs: childExportedFuncs,
            passthroughEnvFuncs: childPassthroughEnvFuncs,
            shellOpts: childShellOpts,
            shellKind: head,
            positionalArgs: inv.positionalArgs,
            shellArg0: inv.arg0,
          });
          out.vaCliCalls += inner.vaCliCalls;
          out.npxVaCalls += inner.npxVaCalls;
          if (inner.skillRead) out.skillRead = true;
          finishCommand(inner.exitStatus);
          continue;
        }
        if (inv.mode === "stdin" && (lastStdin?.kind === "heredoc" || lastStdin?.kind === "herestring")) {
          if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
          let bodyText = lastStdin.kind === "heredoc" ? lastStdin.hd.body : lastStdin.body;
          if (lastStdin.kind === "heredoc" && !lastStdin.hd.quoted) {
            bodyText = expandUnquotedHeredoc(bodyText, shellVars, ambientVars, positionalArgs, shellArg0);
          }
          if (bodyText.trim()) {
            const inner = inspectShellCommandCore(bodyText, depth + 1, childDefs.size ? childDefs : null, childHdStore, {
              cmdStore: childCmdStore,
              fnStore: childFnStore,
              shellVars: childShellVars,
              exportedVars: childExported,
              ambientVars: childAmbient,
              exportedFuncs: childExportedFuncs,
              passthroughEnvFuncs: childPassthroughEnvFuncs,
              shellOpts: childShellOpts,
              shellKind: head,
              positionalArgs: inv.positionalArgs,
              shellArg0: inv.arg0,
            });
            out.vaCliCalls += inner.vaCliCalls;
            out.npxVaCalls += inner.npxVaCalls;
            if (inner.skillRead) out.skillRead = true;
            finishCommand(inner.exitStatus);
          }
          continue;
        }
        if (inv.mode === "none") {
          if (inputRedirects.some((t) => isSkillPath(t))) out.skillRead = true;
          continue;
        }
      }
      if (SKILL_INTERPRETER_CMDS.has(head) && (lastStdin?.kind === "heredoc" || lastStdin?.kind === "herestring")) {
        let bodyText = lastStdin.kind === "heredoc" ? lastStdin.hd.body : lastStdin.body;
        if (lastStdin.kind === "heredoc" && !lastStdin.hd.quoted) {
          bodyText = expandUnquotedHeredoc(bodyText, shellVars, ambientVars, positionalArgs, shellArg0);
        }
        if (bodyText.trim() && interpreterReadsSkillFile(head, tokens.slice(1), bodyText)) {
          out.skillRead = true;
        }
      }
      // R37 S5: Reuse the already variable-expanded args/tokens/redirects so `SKILL=".../SKILL.md"; cat "$SKILL"`
      // is detected as reading the installed skill file.
      if (segmentReadsSkillFile(seg, { args: rawArgs, tokens, inputRedirects })) out.skillRead = true;
      // Check `npx verifyanything...`, `pnpx verifyanything...`, `bunx verifyanything...`, `npm exec`, `pnpm dlx`.
      if (head === "npx" || head === "pnpx" || head === "bunx" || ((head === "npm" || head === "pnpm") && (tokens[1] === "exec" || tokens[1] === "dlx"))) {
        const start = head === "npm" || head === "pnpm" ? 2 : 1;
        let pkg = null;
        for (let i = start; i < tokens.length; i++) {
          if (tokens[i] === "--") {
            pkg = tokens[i + 1] ?? null;
            break;
          }
          if (tokens[i].startsWith("-")) {
            if ((tokens[i] === "-p" || tokens[i] === "--package") && i + 1 < tokens.length) {
              if (/^verifyanything(?:@|$)/i.test(tokens[i + 1])) {
                pkg = tokens[i + 1];
                break;
              }
              i++;
              continue;
            }
            // S57: Recognize `--package=verifyanything`, `-p=verifyanything`, and `-pverifyanything`.
            const eqPkg = tokens[i].match(/^(?:--package|-p)=(.+)$/) ?? tokens[i].match(/^-p(.+)$/);
            if (eqPkg && /^verifyanything(?:@|$)/i.test(eqPkg[1])) {
              pkg = eqPkg[1];
              break;
            }
            continue;
          }
          pkg = tokens[i];
          break;
        }
        if (pkg && /^verifyanything(?:@|$)/i.test(pkg)) {
          out.npxVaCalls++;
          continue;
        }
      }
      // S57: Direct `va` / `va.cmd` / `verifyanything` / `/path/to/bin/va` call (skipping global `--json`/`--repo`).
      if (VA_BIN_NAMES.has(head)) {
        let sub = null;
        for (let i = 1; i < tokens.length; i++) {
          if (tokens[i] === "--repo" && i + 1 < tokens.length) {
            i++;
            continue;
          }
          if (tokens[i] === "--json" || tokens[i].startsWith("--repo=")) continue;
          sub = tokens[i];
          break;
        }
        if (sub === null || VA_SUBCOMMANDS.has(sub) || head.startsWith("verifyanything")) {
          out.vaCliCalls++;
          continue;
        }
      }
      // Direct `node .../dist/cli.js <subcommand>` call.
      if (head === "node" || head === "node.exe") {
        let scriptIdx = -1;
        for (let i = 1; i < tokens.length; i++) {
          if (!tokens[i].startsWith("-")) {
            scriptIdx = i;
            break;
          }
        }
        if (scriptIdx !== -1 && /(?:^|[\\/])dist[\\/]cli\.js$/i.test(tokens[scriptIdx])) {
          let sub = null;
          for (let j = scriptIdx + 1; j < tokens.length; j++) {
            if (tokens[j] === "--repo" && j + 1 < tokens.length) {
              j++;
              continue;
            }
            if (tokens[j] === "--json" || tokens[j].startsWith("--repo=")) continue;
            sub = tokens[j];
            break;
          }
          if (sub === null || VA_SUBCOMMANDS.has(sub)) out.vaCliCalls++;
        }
      }
    }
  } finally {
    if (mutateCallerVars && !shareScope) {
      for (const [name, prev] of savedLocals) {
        if (prev.hadVal) shellVars.set(name, prev.val);
        else shellVars.delete(name);
        if (prev.wasAmbient) ambientVars.add(name);
        else ambientVars.delete(name);
        if (prev.wasExported) exportedVars.add(name);
        else exportedVars.delete(name);
        if (prev.hadUnsetLocal) unsetLocals.set(name, prev.unsetLocalVal);
        else unsetLocals.delete(name);
        if (prev.wasDeclared) declaredVars.add(name);
        else declaredVars.delete(name);
      }
      if (savedShellOptsBox.value) {
        const savedShellOpts = savedShellOptsBox.value;
        const prevPosix = shellOpts.posix;
        shellOpts.allexport = savedShellOpts.allexport;
        shellOpts.noexec = savedShellOpts.noexec;
        shellOpts.errexit = savedShellOpts.errexit;
        shellOpts.pipefail = savedShellOpts.pipefail;
        shellOpts.extraOpts = new Set(savedShellOpts.extraOpts);
        if (savedShellOpts.posix !== prevPosix) {
          applyPosixMode(savedShellOpts.posix);
        } else {
          shellOpts.posix = savedShellOpts.posix;
        }
      }
    }
  }
  const exitStatus = shellOpts.exited ? (lastExitStatus !== null && lastExitStatus !== 0 ? lastExitStatus : 1) : lastExitStatus;
  return { ...out, exitStatus };
}

/**
 * Inspects a shell command string (including Codex's `/bin/bash -lc '...'` wrappers) for managed `va` CLI calls,
 * `npx verifyanything` invocations, and reads of the installed `verify-anything` skill files.
 */
export function inspectShellCommand(command, depth = 0, inheritedDefs = null, hdStore = [], opts = {}) {
  const { vaCliCalls, npxVaCalls, skillRead } = inspectShellCommandCore(command, depth, inheritedDefs, hdStore, opts);
  return { vaCliCalls, npxVaCalls, skillRead };
}

function inspectGeminiStderrMcp(stderr) {
  let positive = false;
  let negative = false;
  const negRe = /\b(?:unsuccessfully|disconnected|not\s+connected|unable|cannot|could\s+not|fail(?:ed|ure)?|error|refused|timed?\s*out|closed|blocked|disabled)\b/i;
  // R28 #10 / R29 #12 / R30 S11: Greedily capture the complete quoted (`'...'`/`"..."`) or bare server identifier
  // (stripping only trailing sentence punctuation on bare tokens) and compare exact equality against `SERVER`, so
  // `'verifyanything-local'`, `'verifyanything staging'`, `'verifyanything:local'`, and `verifyanything.local`
  // never match `verifyanything`.
  const posPatterns = [
    /\bsuccessfully\s+connected\s+to\s+(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'",;()[\]{}]+))/gi,
    /\bmcp\s+server\s+(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'",;()[\]{}]+))\s+(?:is\s+)?connected\b/gi,
    /(?:^|[\s([\]])(?:mcp\s+server\s+)?(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'",;()[\]{}]+))\s*(?:[—–|-]\s*|\s+)status\s*[:=]\s*connected\b/gi,
    /\bloaded\s+\d+\s+tools?\s+from\s+mcp\s+server\s+(?:'([^'\n]+)'|"([^"\n]+)"|([^\s'",;()[\]{}]+))/gi,
  ];
  const lineMentionsExactServer = (line) => {
    for (const m of line.matchAll(/'([^'\n]+)'|"([^"\n]+)"|([^\s'",;()[\]{}]+)/g)) {
      const raw = m[1] ?? m[2] ?? (m[3] ?? "").replace(/[.,;:!?]+$/, "");
      if (raw.toLowerCase() === SERVER) return true;
    }
    return false;
  };
  for (const line of stderr.split("\n")) {
    if (!lineMentionsExactServer(line)) continue;
    if (negRe.test(line)) {
      negative = true;
      continue;
    }
    for (const re of posPatterns) {
      re.lastIndex = 0;
      for (const m of line.matchAll(re)) {
        const quoted = m[1] ?? m[2];
        const bare = m[3] ? m[3].replace(/[.,;:!?]+$/, "") : "";
        const name = (quoted ?? bare).trim().toLowerCase();
        if (name === SERVER) positive = true;
      }
    }
  }
  if (positive) return true;
  if (negative) return false;
  return null;
}

/**
 * Turns, cost, tokens, MCP status and calls, CLI calls, skill loading, and usage limits from what the agent printed.
 *
 * Claude Code prints stream-json: an init event with each MCP server's status, the assistant's tool calls (and per-
 * message usage, summed as a fallback when a killed/timed-out run never prints a result event), and a result event
 * last. Batches before 2026-12-09 printed only the result event, which this still reads.
 * Codex prints JSON events on stdout. Whether its MCP server answered the handshake is only in its log on stderr,
 * under RUST_LOG=rmcp::service=info.
 * Gemini CLI prints stream-json events on stdout (assistant messages arrive as streamed deltas; init has no
 * mcp_servers field, so positive MCP handshake proof comes from the transparent stdio tap or tool execution).
 */
// S53 / S58 / S67 / R23 #6 / R28 #7: Matches space-, hyphen-, or underscore-separated usage/rate limit prose
// with leading and trailing identifier boundaries (so `"separate limit"` never matches `"rate limit"`, and
// `"ratelimiter"` never matches), provider quota phrases, `RESOURCE_EXHAUSTED`, and HTTP 429.
const QUOTA_ERROR_PHRASE =
  "(?:(?<![a-z])(?:insufficient|exceeded|out\\s+of|over)[\\s_-]*quota(?![a-z])" +
  "|\\b(?:hit|reached|exceeded|exhausted|depleted|used\\s+up)\\s+(?:your|the)\\s+(?:(?:current|monthly|daily|hourly|weekly|session|api|usage|billing|account|model|token|request)\\s+)*quota\\b" +
  "|(?<![a-z])quota[\\s_-]*(?:exceeded|exhausted|reached|depleted|limit(?:ed)?|error|full)(?![a-z])" +
  "|(?<![a-z])quota\\s+(?:has\\s+(?:been\\s+)?|is\\s+|was\\s+)(?:exceeded|exhausted|reached|depleted)\\b)";
const RATE_LIMIT_RE = new RegExp(
  `(?:(?<![a-z])(?:usage|rate)[\\s_-]*limit(?:ed|s|[\\s_-]*(?:error|exceeded|reached|exception|rejected))?(?![a-z])` +
    `|${QUOTA_ERROR_PHRASE}` +
    `|(?<![a-z])resource[\\s_-]*exhausted(?![a-z])` +
    `|(?<![a-z])too[\\s_-]*many[\\s_-]*requests(?![a-z])` +
    `|\\b(?:http|status|code|error)\\s*[:=]?\\s*429\\b` +
    `|\\b429\\s+(?:too many|rate|error)\\b)`,
  "i",
);
// Separate matcher for explicit structured error identifier fields (`type`, `code`, `status`, `api_error_type`) with the same identifier boundaries.
const STRUCTURED_RATE_LIMIT_ID_RE =
  /(?<![a-z])(?:usage|rate)[\s_-]*limit(?:ed|s|[\s_-]*(?:error|exceeded|reached|exception|rejected))?(?![a-z])|^quota$|(?<![a-z])(?:insufficient|exceeded)[\s_-]*quota(?![a-z])|(?<![a-z])quota[\s_-]*(?:exceeded|exhausted|limit|error|reached|depleted)(?![a-z])|(?<![a-z])resource[\s_-]*exhausted(?![a-z])|(?<![a-z])too[\s_-]*many[\s_-]*requests(?![a-z])/i;
// R21 #4 / R22 #2: Unequivocal provider/account window-limit failure messages recognized on explicit failure events
// (never on `subtype: "success"` or `error_max_budget_usd` summary prose). Requires an explicit account/window
// qualifier or second-person `"you've hit your limit"` at a sentence/reset boundary so ordinary execution errors
// like `"test runner reached the limit of 3 retries"` never match.
const ACCOUNT_LIMIT_QUALIFIER =
  "(?:weekly|daily|hourly|monthly|session|\\d+[\\s-]*hour|five[\\s-]*hour|usage|rate|plan|spend(?:ing)?|credit|subscription|billing|account)";
const EXPLICIT_ACCOUNT_LIMIT_RE = new RegExp(
  `(?:(?:hit|reached|exceeded)\\s+(?:your|the)\\s+${ACCOUNT_LIMIT_QUALIFIER}\\s+limit\\b` +
    `|\\byou(?:'ve|\\s+have)?\\s+(?:hit|reached|exceeded)\\s+your\\s+limit(?:\\s*(?:[·.,!?\\n(]|resets\\b)|$)` +
    `|\\b${ACCOUNT_LIMIT_QUALIFIER}\\s+(?:usage\\s+)?limit\\s+(?:reached|exceeded|hit)\\b` +
    `|\\b(?:you(?:'re|\\s+are)?\\s+)?out\\s+of\\s+(?:extra\\s+)?usage\\b)`,
  "i",
);
// R20 #4: Additional limit-phrase matcher used ONLY while a rate/usage limit is already pending (catches Claude's
// documented "You've hit your weekly limit" / daily / session limit prose without triggering on unrelated runs).
const RATE_LIMIT_ECHO_RE = new RegExp(
  `(?:(?:hit|reached|exceeded)\\s+(?:your|the)\\s+${ACCOUNT_LIMIT_QUALIFIER}\\s+limit\\b` +
    `|\\byou(?:'ve|\\s+have)?\\s+(?:hit|reached|exceeded)\\s+your\\s+limit(?:\\s*(?:[·.,!?\\n(]|resets\\b)|$)` +
    `|\\b(?:weekly|daily|hourly|monthly|session|\\d+[\\s-]*hour|five[\\s-]*hour)\\s+(?:usage\\s+)?limit\\b` +
    `|\\bout\\s+of\\s+(?:extra\\s+)?usage\\b)`,
  "i",
);
// Auth / startup error matcher for unrecovered zero-tool failures (even when a synthetic cost was recorded)
// and pending-auth echo detection (covering HTTP 401/403, `x-api-key`, and invalid/expired/revoked tokens/credentials in either word order).
const AUTH_CRED_NOUN =
  "(?:x[\\s_-]*api[\\s_-]*key|api[\\s_-]*key|credentials?|(?:bearer|access|auth|oauth|refresh|session)[\\s_-]*token|token)";
const AUTH_BAD_ADJ = "(?:invalid|expired|revoked|missing|malformed|rejected|denied)";
const AUTH_ERROR_RE = new RegExp(
  `(?:(?:http|status|code|error)\\s*[:=]?\\s*(?:401|403)\\b` +
    `|\\b(?:401|403)\\s+(?:unauthorized|forbidden|invalid|unauthenticated|auth)` +
    `|\\b(?:unauthorized|unauthenticated|forbidden|not\\s+logged\\s+in)\\b` +
    `|(?:authentication|auth)[\\s_-]*(?:error|failed|failure|invalid|required)(?![a-z])` +
    `|${AUTH_BAD_ADJ}[\\s_-]*${AUTH_CRED_NOUN}(?:[\\s_-]*(?:error|failed))?(?![a-z])` +
    `|${AUTH_CRED_NOUN}(?:\\s+(?:(?:has|have)\\s+(?:been\\s+)?|(?:is|are|was|were)\\s+)|[\\s_-]*)${AUTH_BAD_ADJ}(?:[\\s_-]*(?:error|failed))?(?![a-z]))`,
  "i",
);

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function hasNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

/** R25 #7: Validates finite numbers so malformed string/NaN telemetry never corrupts stats or crashes report. */
function finiteNum(v) {
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

/** R30 S6: Validates finite non-negative numbers for token/count/cost telemetry. */
function nonNegNum(v) {
  return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

/** R27 #5 / R30 S6: True when a numeric telemetry field is present (non-null/non-undefined) yet not a finite non-negative number. */
function isMalformedNonNegField(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null && nonNegNum(obj[key]) === null;
}

/** R27 #5: True when a numeric telemetry field is present (non-null/non-undefined) yet not a finite number. */
function isMalformedNumField(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key) && obj[key] !== undefined && obj[key] !== null && finiteNum(obj[key]) === null;
}

const FILE_EXT_RE =
  /\.(?:[cm]?[jt]sx?|pyw?|rs|go|rb|php|java|kt|swift|cs|cpp|cc|cxx|hpp|[ch]|sh|bash|zsh|json|ya?ml|toml|xml|html?|css|scss|md|txt|sql|spec|test)(?:(?::\d+)*|\(\s*\d+(?:\s*,\s*\d+)?\s*\))$/i;

function isFilePathToken(token) {
  if (/[\\/]/.test(token)) return true;
  return FILE_EXT_RE.test(token);
}

/**
 * R25 #4 / R26 #5 / R27 #6 / R28 #7 / R29 #11: Masks module specifiers in module-resolution errors
 * (`Cannot find module 'express-rate-limit'`, `No module named ...`), source/test paths (`src/rate-limit`),
 * `file://` URLs, extensionless relative/rooted/scoped paths (`./rate-limit`, `@scope/rate-limit`), and
 * parenthesized coordinates (`src/rate-limit.ts(4, 3)`) while preserving dotted provider error types
 * (`openai.RateLimitError`), slash prose (`usage/rate limit exceeded`), and genuine provider errors.
 */
function stripFilePathTokens(text) {
  const coord = `(?:(?::\\d+(?::\\d+)?)|\\(\\s*\\d+(?:\\s*,\\s*\\d+)?\\s*\\))?`;
  const boundaryBefore = `(?:^|(?<=[\\s("'\\x60,;\\[\\]{}=<>]))`;
  const boundaryAfter = `(?=$|[\\s)"'\\x60,;\\[\\]{}<>:!?]|\\.(?=$|\\s))`;
  const moduleErrRe =
    /\b((?:cannot\s+find\s+(?:module|package)|no\s+module\s+named|(?:failed|unable)\s+to\s+resolve\s+(?:import|module|package|path)|(?:can(?:'t|not)|could\s+not)\s+resolve\s+(?:module|import|package|path))\s+)(?:(['"`])[^'"`\n]+\2|[^\s'"`,;()]+)/gi;
  // R30 S8: Also mask bundler/esbuild bare-verb resolution errors (`Can't resolve 'express-rate-limit'`,
  // `Could not resolve "express-rate-limit"`, `Failed to resolve express-rate-limit`) when the target is
  // quoted or looks like a package/path specifier (containing `/`, `\`, `.`, `-`, `_`, or `@`).
  const bareResolveRe =
    /\b((?:can(?:'t|not)|could\s+not|(?:failed|unable)\s+to)\s+resolve\s+)(?:(['"`])[^'"`\n]+\2|[^\s'"`,;()]*[/\\.\-_@][^\s'"`,;()]*)/gi;
  // R31 #6 / R32 S4 / R33 S4: Mask npm/pip package-version diagnostics (`No matching version found for ...`,
  // `'express-rate-limit@99.0.0' is not in this registry`, `The requested resource 'express-rate-limit@*' could not be found`,
  // `No matching distribution found for ...`) and HTTP/HTTPS URLs (`https://registry.npmjs.org/express-rate-limit`)
  // while leaving surrounding HTTP status codes and rate-limit phrases intact.
  const pkgDiagRe =
    /\b((?:no\s+matching\s+(?:version|distribution)\s+found\s+for|could\s+not\s+find\s+a\s+version\s+that\s+satisfies\s+the\s+requirement|package\s+not\s+found\s*:?)\s+)(?:(['"`])[^'"`\n]+\2|[^\s'"`,;()]+)/gi;
  const npmResourceRe =
    /\b(the\s+requested\s+resource\s+)(?:(['"`])[^'"`\n]+\2|[^\s'"`,;()]+)(?=\s+(?:could\s+not\s+be\s+found|was\s+not\s+found|is\s+not\s+in\s+(?:this|the)\s+registry)\b)/gi;
  const pkgNotInRegistryRe = /(?:(['"`])[^'"`\n]+\1|[^\s'"`,;()]+)(\s+is\s+not\s+in\s+(?:this|the)\s+registry\b)/gi;
  const httpUrlRe = /\bhttps?:\/\/[^\s'"`<>)\]]+/gi;
  const withExt = new RegExp(
    `${boundaryBefore}(?:file:\\/\\/(?:localhost)?(?:\\/[A-Za-z]:)?[\\\\/]|[A-Za-z]:[\\\\/]|[\\\\/]|~[\\\\/])?(?:[A-Za-z0-9_.@-]+[\\\\/])*[A-Za-z0-9_.-]+\\.[A-Za-z][A-Za-z0-9]{0,7}${coord}${boundaryAfter}`,
    "g",
  );
  const rootedExtensionless = new RegExp(
    `${boundaryBefore}(?:file:\\/\\/(?:localhost)?(?:\\/[A-Za-z]:)?[\\\\/]|[A-Za-z]:[\\\\/]|\\.\\.?[\\\\/]|~[\\\\/]|@[A-Za-z0-9_.-]+[\\\\/]|[\\\\/])[A-Za-z0-9_.@-]+(?:[\\\\/][A-Za-z0-9_.@-]+)*${coord}${boundaryAfter}`,
    "g",
  );
  const srcRootExtensionless = new RegExp(
    `${boundaryBefore}(?:src|lib|app|pkg|packages|test|tests|spec|specs|dist|build|scripts|bin|cmd|internal|components|utils|services|routes|middleware|api)[\\\\/][A-Za-z0-9_.@-]+(?:[\\\\/][A-Za-z0-9_.@-]+)*${coord}${boundaryAfter}`,
    "g",
  );
  return String(text)
    .replace(httpUrlRe, " ")
    .replace(moduleErrRe, "$1 ")
    .replace(bareResolveRe, "$1 ")
    .replace(pkgDiagRe, "$1 ")
    .replace(npmResourceRe, "$1 ")
    .replace(pkgNotInRegistryRe, " $2")
    .replace(withExt, (match) => (isFilePathToken(match) ? " " : match))
    .replace(rootedExtensionless, " ")
    .replace(srcRootExtensionless, " ");
}

/** S58: Parses numeric or 3-digit string HTTP status codes (e.g. `429` or `"429"`). */
function numericHttpStatus(v) {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\s*\d{3}\s*$/.test(v)) return Number.parseInt(v.trim(), 10);
  return null;
}

/** Collects all candidate numeric HTTP status codes from an event and its nested `error` / `api_error` / `errors[]` fields. */
function collectHttpStatusCodes(e) {
  const out = [];
  const add = (v) => {
    const n = numericHttpStatus(v);
    if (n !== null) out.push(n);
  };
  add(e.api_error_status);
  add(e.status);
  add(e.code);
  add(e.error?.status);
  add(e.error?.code);
  add(e.api_error?.status);
  add(e.api_error?.code);
  if (Array.isArray(e.errors)) {
    for (const item of e.errors) {
      if (isPlainObject(item)) {
        add(item.status);
        add(item.code);
      }
    }
  }
  return out;
}

function hasStructuredErrorField(obj) {
  return (
    hasNonEmptyString(obj.message) ||
    obj.error === true ||
    isPlainObject(obj.error) ||
    hasNonEmptyString(obj.error) ||
    obj.api_error === true ||
    isPlainObject(obj.api_error) ||
    hasNonEmptyString(obj.api_error) ||
    hasNonEmptyString(obj.api_error_type) ||
    numericHttpStatus(obj.api_error_status) !== null ||
    numericHttpStatus(obj.status) !== null ||
    hasNonEmptyString(obj.status) ||
    numericHttpStatus(obj.code) !== null ||
    hasNonEmptyString(obj.code) ||
    (Array.isArray(obj.errors) && obj.errors.length > 0)
  );
}

function extractStructuredErrorIds(e) {
  const ids = [];
  // R24 #2 / R26 #5: Restrict structured-ID matching to non-path identifier tokens (no whitespace, slashes, or
  // source/test filename extensions) so paths like `src/rate-limit.ts:42:5` are never treated as provider codes.
  const push = (v) => {
    if (!hasNonEmptyString(v)) return;
    const trimmed = v.trim();
    if (/^[A-Za-z0-9_.:-]+$/.test(trimmed) && !isFilePathToken(trimmed)) ids.push(trimmed);
  };
  push(e.api_error_type);
  if (typeof e.error === "string") push(e.error);
  if (typeof e.api_error === "string") push(e.api_error);
  push(e.error?.type);
  if (typeof e.error?.code === "string") push(e.error.code);
  if (typeof e.error?.status === "string") push(e.error.status);
  if (isPlainObject(e.api_error)) {
    push(e.api_error.type);
    if (typeof e.api_error.code === "string") push(e.api_error.code);
    if (typeof e.api_error.status === "string") push(e.api_error.status);
  }
  if (typeof e.code === "string") push(e.code);
  if (typeof e.status === "string" && !/^(?:ok|success|error)$/i.test(e.status.trim())) push(e.status);
  if (Array.isArray(e.errors)) {
    for (const item of e.errors) {
      if (isPlainObject(item)) {
        push(item.type);
        if (typeof item.code === "string") push(item.code);
        if (typeof item.status === "string") push(item.status);
      }
    }
  }
  return ids;
}

/**
 * S53 / S54 / S58 / S67 / S68: Extracts human-readable messages and structured identifiers from any agent `error`,
 * `turn.failed`, or failed `result` event (including nested `error.{message,type,code,status}`,
 * `api_error.{message,type,code,status}`, `errors[]`, `api_error*`, `status`, `code`, and optional result/message text).
 */
function extractStructuredErrorMessages(e, { includeResult = false, includeMessage = true } = {}) {
  const msgs = [];
  const push = (v) => {
    if (hasNonEmptyString(v)) msgs.push(v);
  };
  push(e.error?.message);
  push(e.api_error?.message);
  if (includeMessage) push(e.message);
  if (typeof e.error === "string") push(e.error);
  if (typeof e.api_error === "string") push(e.api_error);
  else if (isPlainObject(e.api_error)) {
    push(e.api_error.type);
    push(e.api_error.error);
    if (typeof e.api_error.code === "string") push(e.api_error.code);
    if (typeof e.api_error.status === "string") push(e.api_error.status);
  }
  push(e.api_error_type);
  push(e.error?.type);
  if (typeof e.error?.code === "string") push(e.error.code);
  if (typeof e.error?.status === "string") push(e.error.status);
  if (typeof e.code === "string") push(e.code);
  if (typeof e.status === "string" && !/^(?:ok|success|error)$/i.test(e.status.trim())) push(e.status);
  if (Array.isArray(e.errors)) {
    for (const item of e.errors) {
      if (typeof item === "string") push(item);
      else if (isPlainObject(item)) {
        push(item.message);
        push(item.type);
        push(item.error);
        if (typeof item.code === "string") push(item.code);
        if (typeof item.status === "string") push(item.status);
      }
    }
  }
  if (includeResult) {
    push(e.result);
    push(e.output);
    push(e.text);
    push(e.response);
  }
  const codes = collectHttpStatusCodes(e);
  // S66: Retain normalized HTTP error codes alongside human-readable messages so error-echo detection
  // still recognizes `HTTP 401 Unauthorized` after `{ status: 401, message: "request failed" }`.
  for (const code of codes) {
    if (code >= 400 || !msgs.length) {
      const label = `HTTP ${code}`;
      if (!msgs.includes(label)) msgs.push(label);
    }
  }
  return msgs;
}

function isExplicitRateLimitText(text) {
  const prose = stripFilePathTokens(text);
  return RATE_LIMIT_RE.test(prose) || EXPLICIT_ACCOUNT_LIMIT_RE.test(prose);
}

/** S53 / S58 / S67 / S68 / R21 #4: Detects structured HTTP 429 codes, explicit rate/usage limit error identifiers (e.g. `RateLimitError`), or unequivocal limit failure text. */
function extractStructuredRateLimit(e, { includeResult = false, includeMessage = true } = {}) {
  const codes = collectHttpStatusCodes(e);
  const msgs = extractStructuredErrorMessages(e, { includeResult, includeMessage });
  const preferred = includeResult && hasNonEmptyString(e.result) ? e.result : msgs[0];
  if (codes.includes(429)) {
    return preferred ? (isExplicitRateLimitText(preferred) ? preferred : `${preferred} (HTTP 429)`) : "HTTP 429";
  }
  const matchedId = extractStructuredErrorIds(e).find((id) => STRUCTURED_RATE_LIMIT_ID_RE.test(id));
  if (matchedId) {
    return preferred && includeResult && hasNonEmptyString(e.result) ? e.result : matchedId;
  }
  if (includeResult && hasNonEmptyString(e.result) && isExplicitRateLimitText(e.result)) return e.result;
  const matched = msgs.find((m) => isExplicitRateLimitText(m));
  if (matched) return preferred && includeResult && hasNonEmptyString(e.result) ? e.result : matched;
  return null;
}

function isAuthErrorEvent(evt, opts) {
  return (
    collectHttpStatusCodes(evt).some((c) => c === 401 || c === 403) ||
    extractStructuredErrorMessages(evt, opts).some((m) => AUTH_ERROR_RE.test(m)) ||
    extractStructuredErrorIds(evt).some((id) => AUTH_ERROR_RE.test(id))
  );
}

/**
 * S63 / S66 / S67 / R19: Detects whether assistant/result text repeats a pending failure rather than genuine work.
 * Rate-limit and auth prose matchers are gated on `hasPendingRateLimit` / `hasPendingAuthError` so ordinary repo
 * summaries never trigger false echoes after unrelated transient errors while auth/rate-limit paraphrases are caught.
 */
function textRepeatsPendingError(text, pendingErrors, { hasPendingRateLimit = false, hasPendingAuthError = false } = {}) {
  if (!hasNonEmptyString(text) || !pendingErrors.length) return false;
  const prose = stripFilePathTokens(text);
  if (hasPendingRateLimit && (RATE_LIMIT_RE.test(prose) || RATE_LIMIT_ECHO_RE.test(prose))) return true;
  if (hasPendingAuthError && AUTH_ERROR_RE.test(text)) return true;
  const a = text.trim().toLowerCase();
  return pendingErrors.some((pe) => {
    const b = pe.trim().toLowerCase();
    if (b.length < 3) return false;
    if (a.includes(b) || b.includes(a)) return true;
    const httpMatch = b.match(/^http\s+(\d{3})$/);
    if (httpMatch) {
      const code = httpMatch[1];
      if (
        new RegExp(
          `(?:http|status|code|error)\\s*[:=]?\\s*${code}\\b|\\b${code}\\s+(?:unauthorized|forbidden|too\\s+many|rate|error|failed|bad|timeout|unavailable|denied)`,
          "i",
        ).test(text)
      ) {
        return true;
      }
    }
    return false;
  });
}

/** S68 / R18 #4 / R22 #4: Shared error check for Claude, Gemini, and Codex MCP tool results before counting connection proof. */
function hasToolResultError(obj) {
  return (
    Boolean(obj.is_error) ||
    obj.error === true ||
    isPlainObject(obj.error) ||
    hasNonEmptyString(obj.error) ||
    obj.api_error === true ||
    isPlainObject(obj.api_error) ||
    hasNonEmptyString(obj.api_error) ||
    hasNonEmptyString(obj.api_error_type) ||
    (Array.isArray(obj.errors) && obj.errors.length > 0) ||
    collectHttpStatusCodes(obj).some((code) => code >= 400) ||
    (isPlainObject(obj.result) && Boolean(obj.result.isError || obj.result.is_error))
  );
}

function isValidCodexFileChange(item) {
  if (!isPlainObject(item) || item.type !== "file_change") return false;
  if (Array.isArray(item.changes) && item.changes.some((c) => isPlainObject(c) && hasNonEmptyString(c.path))) return true;
  return hasNonEmptyString(item.path) || hasNonEmptyString(item.file_path);
}

function hasPositiveClaudeUsage(msg) {
  const u = msg?.usage;
  return (
    isPlainObject(u) &&
    ((finiteNum(u.input_tokens) ?? 0) > 0 ||
      (finiteNum(u.cache_read_input_tokens) ?? 0) > 0 ||
      (finiteNum(u.cache_creation_input_tokens) ?? 0) > 0 ||
      (finiteNum(u.output_tokens) ?? 0) > 0)
  );
}

/**
 * S23 / S28: Validates that a parsed JSON line is a genuine protocol event for `agent` rather than arbitrary
 * JSON primitives (`null`, strings, `{}`) or malformed stub shapes emitted on startup/auth failures.
 */
function isValidAgentEvent(agent, obj) {
  if (!isPlainObject(obj) || typeof obj.type !== "string") return false;
  if (agent === "claude") {
    switch (obj.type) {
      case "system":
        return hasNonEmptyString(obj.subtype);
      case "assistant":
        return (
          (isPlainObject(obj.message) && (Array.isArray(obj.message.content) || hasPositiveClaudeUsage(obj.message))) ||
          hasStructuredErrorField(obj)
        );
      case "user":
        return isPlainObject(obj.message) && Array.isArray(obj.message.content);
      case "result":
        return (
          hasNonEmptyString(obj.subtype) ||
          typeof obj.is_error === "boolean" ||
          hasNonEmptyString(obj.result) ||
          hasStructuredErrorField(obj)
        );
      case "stream_event":
        return isPlainObject(obj.event);
      case "rate_limit_event":
        return true;
      case "error":
        return hasStructuredErrorField(obj);
      default:
        return false;
    }
  }
  if (agent === "gemini") {
    switch (obj.type) {
      case "init":
        return (
          hasNonEmptyString(obj.session_id) ||
          hasNonEmptyString(obj.model) ||
          hasNonEmptyString(obj.timestamp) ||
          Array.isArray(obj.mcp_servers)
        );
      case "message":
        return hasNonEmptyString(obj.role) && typeof obj.content === "string";
      case "tool_use":
        return hasNonEmptyString(obj.tool_name) || hasNonEmptyString(obj.name);
      case "tool_result":
        return hasNonEmptyString(obj.tool_id) || hasNonEmptyString(obj.status) || hasNonEmptyString(obj.output);
      case "error":
        return hasStructuredErrorField(obj);
      case "result":
        // S62: Accept numeric HTTP status codes (e.g. `status: 429`) and structured error payloads on Gemini results.
        return hasNonEmptyString(obj.status) || numericHttpStatus(obj.status) !== null || hasStructuredErrorField(obj);
      default:
        return false;
    }
  }
  // Codex
  switch (obj.type) {
    case "thread.started":
      return hasNonEmptyString(obj.thread_id);
    case "turn.started":
      return true;
    case "turn.completed":
      // R29 #9 / R30 S6: Accept every `turn.completed` event (including `usage: null` or malformed containers like `[]`)
      // so cross-turn completeness checks invalidate totals instead of silently dropping the turn.
      return true;
    case "turn.failed":
      return obj.error !== undefined || hasStructuredErrorField(obj);
    case "item.started":
    case "item.updated":
    case "item.completed": {
      if (!isPlainObject(obj.item) || !hasNonEmptyString(obj.item.type)) return false;
      if (obj.item.type === "command_execution") return hasNonEmptyString(obj.item.command);
      if (obj.item.type === "mcp_tool_call") return hasNonEmptyString(obj.item.tool);
      if (obj.item.type === "file_change") return isValidCodexFileChange(obj.item);
      return true;
    }
    case "error":
      return hasStructuredErrorField(obj);
    default:
      return false;
  }
}

export function agentStats(agent, stdout, stderr = "", { mcpHandshake = null } = {}) {
  const events = [];
  for (const line of stdout.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (isValidAgentEvent(agent, parsed)) events.push(parsed);
    } catch {}
  }
  if (agent === "claude") {
    const inits = events.filter((e) => e.type === "system" && e.subtype === "init");
    const init = inits[0];
    // While the agent has background tasks running, Claude Code keeps the session open and wakes the agent when one
    // ends, printing another init and result each time. Turns restart at each result; cost and usage add up.
    const results = events.filter((e) => e.type === "result");
    const j = results.at(-1);
    // The agent's summary and finish time come from its last result after a tool call. A wake with no tool call
    // only answered a stale notification, such as a monitor of its own timing out.
    const main = results.findLast((e) => (nonNegNum(e.num_turns) ?? 0) > 1) ?? j;
    const time = (e) => (typeof e?.written_at === "string" ? Date.parse(e.written_at) : NaN);
    const doneMs = time(main) - time(init);
    const assistantEvents = events.filter((e) => e.type === "assistant");
    const tools = assistantEvents.flatMap((e) =>
      (Array.isArray(e.message?.content) ? e.message.content : []).filter(
        (c) => isPlainObject(c) && c.type === "tool_use" && hasNonEmptyString(c.name),
      ),
    );
    const hasAssistantText = assistantEvents.some((e) =>
      (Array.isArray(e.message?.content) ? e.message.content : []).some(
        (c) => isPlainObject(c) && c.type === "text" && hasNonEmptyString(c.text),
      ),
    );
    // S36 / S37 / S39 / S40 / S53 / S54: Inspect ALL error events and structured error fields on Claude `result`
    // events chronologically, preserving pending error state until substantive recovery occurs AFTER the error.
    const claudeResultIsExplicitError = (e) => {
      const subErr = typeof e.subtype === "string" && /^error(?:_|$)/i.test(e.subtype);
      const hasErrorsArr = Array.isArray(e.errors) && e.errors.length > 0;
      const errStatus = collectHttpStatusCodes(e).some((c) => c >= 400);
      const errCodeStr = hasNonEmptyString(e.code) || (hasNonEmptyString(e.status) && !/^(?:ok|success)$/i.test(e.status.trim()));
      const hasErrorField = e.error === true || isPlainObject(e.error) || hasNonEmptyString(e.error);
      return Boolean(e.is_error) || subErr || Boolean(e.api_error) || Boolean(e.api_error_type) || errStatus || errCodeStr || hasErrorsArr || hasErrorField;
    };
    let pendingErrors = [];
    let pendingRateLimit = null;
    let pendingAuthError = false;
    let toolWorkSinceError = false;
    let assistantTextSinceError = false;
    let lastAssistantTextRepeatedError = false;
    let unbilledWorkBeforeError = false;
    let unbilledWorkSinceResult = false;
    let maxCostSeen = 0;
    let costAtError = 0;
    let hasResultAtError = false;
    for (const e of events) {
      if (e.type === "assistant") {
        const content = Array.isArray(e.message?.content) ? e.message.content : [];
        const hasToolUse = content.some((c) => isPlainObject(c) && c.type === "tool_use" && hasNonEmptyString(c.name));
        const textBlocks = content.filter((c) => isPlainObject(c) && c.type === "text" && hasNonEmptyString(c.text));
        const hasThinking = content.some((c) => isPlainObject(c) && (c.type === "thinking" || c.type === "redacted_thinking"));
        const hasPositiveUsage = hasPositiveClaudeUsage(e.message);
        const assistantHasExplicitError =
          e.error === true ||
          isPlainObject(e.error) ||
          hasNonEmptyString(e.error) ||
          e.api_error === true ||
          isPlainObject(e.api_error) ||
          hasNonEmptyString(e.api_error) ||
          hasNonEmptyString(e.api_error_type) ||
          (Array.isArray(e.errors) && e.errors.length > 0) ||
          collectHttpStatusCodes(e).some((c) => c >= 400);
        if (assistantHasExplicitError) {
          const msgs = extractStructuredErrorMessages(e);
          for (const tb of textBlocks) msgs.push(tb.text);
          if (msgs.length) for (const msg of msgs) pendingErrors.push(msg);
          else pendingErrors.push("claude assistant error");
          const rl =
            extractStructuredRateLimit(e) ||
            textBlocks.map((tb) => tb.text).find((t) => isExplicitRateLimitText(t)) ||
            null;
          if (rl) pendingRateLimit = rl;
          if (isAuthErrorEvent(e) || textBlocks.some((tb) => AUTH_ERROR_RE.test(tb.text))) pendingAuthError = true;
          toolWorkSinceError = false;
          assistantTextSinceError = false;
          // Preserve echo state when the error-carrying assistant event carries error text so a trailing
          // paid `subtype: "success"` result cannot falsely clear the error via text-only recovery.
          if (textBlocks.length > 0) lastAssistantTextRepeatedError = true;
          // R20 #2: Account for tool uses, thinking blocks, and positive usage even on explicit-error assistant events.
          if (hasToolUse || hasThinking || hasPositiveUsage) unbilledWorkSinceResult = true;
          costAtError = maxCostSeen;
          hasResultAtError = !unbilledWorkSinceResult && maxCostSeen > 0;
          unbilledWorkBeforeError = unbilledWorkBeforeError || unbilledWorkSinceResult;
          continue;
        }
        if (hasToolUse) toolWorkSinceError = true;
        if (textBlocks.length > 0) assistantTextSinceError = true;
        for (const tb of textBlocks) {
          lastAssistantTextRepeatedError =
            pendingErrors.length > 0 &&
            textRepeatsPendingError(tb.text, pendingErrors, {
              hasPendingRateLimit: Boolean(pendingRateLimit),
              hasPendingAuthError: pendingAuthError,
            });
        }
        // R19 #2 / R20 #2: Count thinking-only blocks and positive assistant token usage as unbilled work before a result.
        if (hasToolUse || textBlocks.length > 0 || hasThinking || hasPositiveUsage) {
          unbilledWorkSinceResult = true;
        }
      } else if (e.type === "rate_limit_event") {
        // Real Claude Code emits `rate_limit_event` with `rate_limit_info.status: "rejected"` when blocked, and
        // advisory statuses (`allowed`, `allowed_warning`) during normal runs. Only rejected limit events fail.
        const info = isPlainObject(e.rate_limit_info) ? e.rate_limit_info : {};
        const st =
          typeof info.status === "string"
            ? info.status.trim().toLowerCase()
            : typeof e.status === "string"
              ? e.status.trim().toLowerCase()
              : "";
        const rejected =
          /^(?:rejected|blocked|denied|exceeded|limited|throttled|rate_limited)$/.test(st) ||
          Boolean(e.is_error) ||
          Boolean(info.is_error);
        if (rejected) {
          const label =
            (hasNonEmptyString(info.message) && info.message) ||
            (hasNonEmptyString(e.message) && e.message) ||
            (hasNonEmptyString(info.rateLimitType) ? `rate_limit_rejected (${info.rateLimitType})` : "rate_limit_rejected");
          pendingErrors.push(label);
          pendingRateLimit = label;
          toolWorkSinceError = false;
          assistantTextSinceError = false;
          costAtError = maxCostSeen;
          hasResultAtError = !unbilledWorkSinceResult && maxCostSeen > 0;
          unbilledWorkBeforeError = unbilledWorkBeforeError || unbilledWorkSinceResult;
        }
      } else if (e.type === "error") {
        const msgs = extractStructuredErrorMessages(e);
        if (msgs.length) for (const msg of msgs) pendingErrors.push(msg);
        else pendingErrors.push("claude error");
        const rl = extractStructuredRateLimit(e);
        if (rl) pendingRateLimit = rl;
        if (isAuthErrorEvent(e)) pendingAuthError = true;
        toolWorkSinceError = false;
        assistantTextSinceError = false;
        costAtError = maxCostSeen;
        hasResultAtError = !unbilledWorkSinceResult && maxCostSeen > 0;
        unbilledWorkBeforeError = unbilledWorkBeforeError || unbilledWorkSinceResult;
      } else if (e.type === "result") {
        const resCost = nonNegNum(e.total_cost_usd);
        if (claudeResultIsExplicitError(e)) {
          // S54 / S67: Include failed `result` text (and fallback subtype) for pending error state, but exclude
          // `error_max_budget_usd` summary prose from rate-limit detection while keeping structured/prior limits.
          const isBudgetStop = e.subtype === "error_max_budget_usd";
          const opts = { includeResult: !isBudgetStop, includeMessage: !isBudgetStop };
          const msgs = extractStructuredErrorMessages(e, opts);
          if (msgs.length) for (const msg of msgs) pendingErrors.push(msg);
          else pendingErrors.push(String(e.subtype || "claude error"));
          const rl = extractStructuredRateLimit(e, opts);
          if (rl) pendingRateLimit = rl;
          if (!isBudgetStop && isAuthErrorEvent(e, opts)) pendingAuthError = true;
          const prevMaxCost = maxCostSeen;
          const costAdvanced = resCost !== null && resCost > prevMaxCost;
          if (resCost !== null) maxCostSeen = Math.max(maxCostSeen, resCost);
          toolWorkSinceError = false;
          assistantTextSinceError = false;
          costAtError = maxCostSeen;
          // R20 #1: Preserve unbilled work unless cumulative cost strictly advances beyond the prior baseline.
          hasResultAtError = costAdvanced || maxCostSeen > 0;
          unbilledWorkBeforeError = costAdvanced ? false : unbilledWorkBeforeError || unbilledWorkSinceResult;
          if (costAdvanced) unbilledWorkSinceResult = false;
          continue;
        }
        const resSucceeded = e.subtype === "success" || (e.subtype == null && e.is_error === false);
        // S40 / S44 / S59 / S63 / S65 / S66 / S67 / R18 / R19 / R22 #3: Post-error tool work clears transient errors.
        // Without post-error tool work, require substantive non-echoing answer text (in assistant output or result
        // text), no unbilled pre-error work, AND a strict positive cost delta above any prior baseline.
        const resultTexts = [e.result, e.output, e.text, e.response, e.message].filter(hasNonEmptyString);
        const hasSubstantiveAnswer = assistantTextSinceError || resultTexts.length > 0;
        const answerRepeatsError =
          resultTexts.some((t) =>
            textRepeatsPendingError(t, pendingErrors, {
              hasPendingRateLimit: Boolean(pendingRateLimit),
              hasPendingAuthError: pendingAuthError,
            }),
          ) || lastAssistantTextRepeatedError;
        const postErrorPaidDelta =
          resCost !== null &&
          resCost > 0 &&
          !unbilledWorkBeforeError &&
          (!hasResultAtError || resCost > costAtError);
        const recovered = resSucceeded && (toolWorkSinceError || (hasSubstantiveAnswer && !answerRepeatsError && postErrorPaidDelta));
        const prevMaxCost = maxCostSeen;
        const costAdvanced = resCost !== null && resCost > prevMaxCost;
        if (resCost !== null) maxCostSeen = Math.max(maxCostSeen, resCost);
        if (costAdvanced) unbilledWorkSinceResult = false;
        if (recovered) {
          pendingErrors = [];
          pendingRateLimit = null;
          pendingAuthError = false;
          assistantTextSinceError = false;
          lastAssistantTextRepeatedError = false;
          unbilledWorkBeforeError = false;
        } else if (pendingErrors.length > 0) {
          // R21 #1 / #3 / R22 #3 / R25 #3: Clear stale assistant-text recovery evidence after EVERY non-recovering
          // result (including zero-cost or unchanged results), and advance the billing baseline whenever cumulative
          // cost strictly increased so pre-error work settles without allowing unchanged follow-ups to recover.
          assistantTextSinceError = false;
          if (costAdvanced) {
            costAtError = maxCostSeen;
            hasResultAtError = true;
            unbilledWorkBeforeError = false;
          }
        }
      }
    }
    const firstError = pendingErrors[0] ?? null;
    const errorUsageLimit = pendingRateLimit;
    // R25 #5: Collect failed Claude `tool_use` IDs from `user` `tool_result` blocks so failed `Read`/`Skill`/`Bash`
    // attempts do not falsely count as `skillLoaded: true`.
    const failedToolUseIds = new Set();
    const seenVaMcpToolUseIds = new Set();
    let mcpCompleted = false;
    for (const e of events) {
      if (e.type === "assistant" && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) {
          if (
            isPlainObject(c) &&
            c.type === "tool_use" &&
            hasNonEmptyString(c.name) &&
            String(c.name).startsWith(`mcp__${SERVER}__`) &&
            hasNonEmptyString(c.id)
          ) {
            seenVaMcpToolUseIds.add(c.id);
          }
        }
      } else if (e.type === "user" && Array.isArray(e.message?.content)) {
        for (const c of e.message.content) {
          if (!isPlainObject(c) || c.type !== "tool_result") continue;
          const statusValid =
            c.status === undefined ||
            c.status === null ||
            (typeof c.status === "string" && /^(?:success|ok|completed)$/i.test(c.status.trim()));
          const failed = !statusValid || hasToolResultError(c);
          if (failed && hasNonEmptyString(c.tool_use_id)) failedToolUseIds.add(c.tool_use_id);
          if (!failed && hasNonEmptyString(c.tool_use_id) && seenVaMcpToolUseIds.has(c.tool_use_id)) {
            mcpCompleted = true;
          }
        }
      }
    }
    let vaCliCalls = 0;
    let npxVaCalls = 0;
    let skillLoaded = false;
    for (const t of tools) {
      const name = String(t.name ?? "");
      const input = isPlainObject(t.input) ? t.input : {};
      const toolFailed = hasNonEmptyString(t.id) && failedToolUseIds.has(t.id);
      if (name === "Skill" && SKILL_NAME_RE.test(String(input.skill ?? "").trim())) {
        if (!toolFailed) skillLoaded = true;
      } else if (name === "Read" && isSkillPath(String(input.file_path ?? input.path ?? ""))) {
        if (!toolFailed) skillLoaded = true;
      } else if (name === "Bash") {
        const info = inspectShellCommand(String(input.command ?? ""));
        vaCliCalls += info.vaCliCalls;
        npxVaCalls += info.npxVaCalls;
        if (info.skillRead && !toolFailed) skillLoaded = true;
      }
    }
    // Deduplicate streamed assistant message usage by message.id so killed/timed-out runs (including a background
    // wake cut off after an earlier `result` event — S71) still report accurate token spend.
    // R26 #7 / R27 #5 / R28 #8 / R29 #9: Track every distinct non-excluded assistant message (including empty
    // `usage: {}` or missing usage) so partial/missing usage on any message invalidates incomplete derived totals.
    const sumStreamUsage = (evts, excludeIds = null) => {
      const msgUsage = new Map();
      const models = new Set();
      const obs = { input: false, cacheRead: false, cacheCreation: false, output: false };
      const bad = { input: false, cacheRead: false, cacheCreation: false, output: false };
      let hasAnyNumericUsage = false;
      evts.forEach((e, idx) => {
        if (typeof e.message?.model === "string") models.add(e.message.model);
        const id = typeof e.message?.id === "string" ? e.message.id : null;
        if (id && excludeIds?.has(id)) return;
        const key = id ?? `anon-${idx}`;
        const prev = msgUsage.get(key) ?? {
          input: 0,
          cacheRead: 0,
          cacheCreation: 0,
          output: 0,
          hasInput: false,
          hasOutput: false,
          hasAnyUsage: false,
        };
        const u = e.message?.usage;
        if (!isPlainObject(u)) {
          if (u !== undefined) {
            bad.input = true;
            bad.cacheRead = true;
            bad.cacheCreation = true;
            bad.output = true;
          }
          msgUsage.set(key, prev);
          return;
        }
        if (isMalformedNonNegField(u, "input_tokens") || u.input_tokens === null) bad.input = true;
        if (isMalformedNonNegField(u, "cache_read_input_tokens") || u.cache_read_input_tokens === null) bad.cacheRead = true;
        if (isMalformedNonNegField(u, "cache_creation_input_tokens") || u.cache_creation_input_tokens === null) bad.cacheCreation = true;
        if (isMalformedNonNegField(u, "output_tokens") || u.output_tokens === null) bad.output = true;
        const inp = nonNegNum(u.input_tokens);
        const cr = nonNegNum(u.cache_read_input_tokens);
        const cc = nonNegNum(u.cache_creation_input_tokens);
        const out = nonNegNum(u.output_tokens);
        if (inp === null && cr === null && cc === null && out === null) {
          msgUsage.set(key, prev);
          return;
        }
        hasAnyNumericUsage = true;
        if (inp !== null) obs.input = true;
        if (cr !== null) obs.cacheRead = true;
        if (cc !== null) obs.cacheCreation = true;
        if (out !== null) obs.output = true;
        msgUsage.set(key, {
          input: Math.max(prev.input, inp ?? 0),
          cacheRead: Math.max(prev.cacheRead, cr ?? 0),
          cacheCreation: Math.max(prev.cacheCreation, cc ?? 0),
          output: Math.max(prev.output, out ?? 0),
          hasInput: prev.hasInput || inp !== null,
          hasOutput: prev.hasOutput || out !== null,
          hasAnyUsage: true,
        });
      });
      const hasAnyMessages = msgUsage.size > 0;
      if (!hasAnyNumericUsage) {
        return { totals: null, obs, bad, models, hasAnyMessages };
      }
      const entries = [...msgUsage.values()];
      if (!entries.every((m) => m.hasAnyUsage)) {
        bad.input = true;
        bad.cacheRead = true;
        bad.cacheCreation = true;
        bad.output = true;
      } else {
        if (!entries.every((m) => m.hasInput)) bad.input = true;
        if (!entries.every((m) => m.hasOutput)) bad.output = true;
      }
      const totals = entries.reduce(
        (acc, u) => ({
          input: acc.input + u.input,
          cacheRead: acc.cacheRead + u.cacheRead,
          cacheCreation: acc.cacheCreation + u.cacheCreation,
          output: acc.output + u.output,
        }),
        { input: 0, cacheRead: 0, cacheCreation: 0, output: 0 },
      );
      return { totals, obs, bad, models, hasAnyMessages };
    };
    const { totals: streamTokens, obs: streamObs, bad: streamBad, models: streamModels } = sumStreamUsage(assistantEvents);
    // S71 / R30 S6: Use the latest result carrying non-empty `modelUsage` (valid positive totals OR malformed/negative
    // entries that must invalidate totals rather than falling back to partial stream counts); empty `{}` still falls back.
    const hasMalformedResultModelUsage = results.some(
      (e) =>
        e.modelUsage !== undefined &&
        e.modelUsage !== null &&
        (!isPlainObject(e.modelUsage) || Object.values(e.modelUsage).some((u) => !isPlainObject(u))),
    );
    const hasUsableModelUsage = (evt) => {
      if (!isPlainObject(evt?.modelUsage)) return false;
      const rawEntries = Object.values(evt.modelUsage);
      if (!rawEntries.length) return false;
      if (rawEntries.some((u) => !isPlainObject(u))) return true;
      return rawEntries.some(
        (u) =>
          (nonNegNum(u.inputTokens) ?? 0) +
            (nonNegNum(u.outputTokens) ?? 0) +
            (nonNegNum(u.cacheReadInputTokens) ?? 0) +
            (nonNegNum(u.cacheCreationInputTokens) ?? 0) >
            0 ||
          isMalformedNonNegField(u, "inputTokens") ||
          isMalformedNonNegField(u, "outputTokens") ||
          isMalformedNonNegField(u, "cacheReadInputTokens") ||
          isMalformedNonNegField(u, "cacheCreationInputTokens"),
      );
    };
    const usageResultIdx = events.findLastIndex((e) => e.type === "result" && hasUsableModelUsage(e));
    const usageResult = usageResultIdx !== -1 ? events[usageResultIdx] : null;
    const preUsageMsgIds = new Set();
    if (usageResultIdx !== -1) {
      for (let i = 0; i < usageResultIdx; i++) {
        if (events[i].type === "assistant" && typeof events[i].message?.id === "string") {
          preUsageMsgIds.add(events[i].message.id);
        }
      }
    }
    const tailAssistantEvents =
      usageResultIdx !== -1 ? events.slice(usageResultIdx + 1).filter((e) => e.type === "assistant") : [];
    const {
      totals: tailStreamTokens,
      obs: tailObs,
      bad: tailBad,
      models: tailModels,
      hasAnyMessages: tailHasAnyMessages,
    } = sumStreamUsage(tailAssistantEvents, preUsageMsgIds);

    // S48 / S68: Check ALL Claude `system/init` events plus successfully completed matching MCP tool calls for
    // connection evidence (attempted/failed MCP calls still count in `mcpCalls` without proving `mcpConnected`).
    const allMcp = inits.length ? inits.flatMap((e) => (Array.isArray(e.mcp_servers) ? e.mcp_servers.filter(isPlainObject) : [])) : null;
    const mcp = init ? (Array.isArray(init.mcp_servers) ? init.mcp_servers.filter(isPlainObject) : []) : null;
    const rawModelEntries = usageResult && isPlainObject(usageResult.modelUsage) ? Object.values(usageResult.modelUsage) : [];
    const hasInvalidModelEntry = hasMalformedResultModelUsage || rawModelEntries.some((u) => !isPlainObject(u));
    const usage = rawModelEntries.filter(isPlainObject);
    const sum = (k) => usage.reduce((a, u) => a + (nonNegNum(u[k]) ?? 0), 0);
    const modelObs = {
      input: !hasInvalidModelEntry && usage.length > 0 && usage.every((u) => nonNegNum(u.inputTokens) !== null),
      cacheRead: !hasInvalidModelEntry && usage.some((u) => nonNegNum(u.cacheReadInputTokens) !== null),
      cacheCreation: !hasInvalidModelEntry && usage.some((u) => nonNegNum(u.cacheCreationInputTokens) !== null),
      output: !hasInvalidModelEntry && usage.length > 0 && usage.every((u) => nonNegNum(u.outputTokens) !== null),
    };
    const modelBad = {
      input: hasInvalidModelEntry || usage.some((u) => isMalformedNonNegField(u, "inputTokens") || u.inputTokens === null),
      cacheRead: hasInvalidModelEntry || usage.some((u) => isMalformedNonNegField(u, "cacheReadInputTokens") || u.cacheReadInputTokens === null),
      cacheCreation: hasInvalidModelEntry || usage.some((u) => isMalformedNonNegField(u, "cacheCreationInputTokens") || u.cacheCreationInputTokens === null),
      output: hasInvalidModelEntry || usage.some((u) => isMalformedNonNegField(u, "outputTokens") || u.outputTokens === null),
    };
    const vaMcpTools = tools.filter((t) => String(t.name).startsWith(`mcp__${SERVER}__`));
    const mcpCalls = vaMcpTools.length;
    const initConnected = allMcp ? allMcp.some((m) => m.name === SERVER && m.status === "connected") : false;
    const stats = {
      mcpServers: allMcp && allMcp.length ? allMcp : mcp,
      mcpConnected: initConnected || mcpCompleted ? true : allMcp ? false : null,
      toolCalls: tools.length,
      mcpCalls,
      vaCliCalls,
      npxVaCalls,
      skillLoaded,
    };
    const tokenFields = (tokens, obs, bad) => {
      if (!tokens) {
        return { tokens: null, inputTokens: null, cachedInputTokens: null, uncachedInputTokens: null, outputTokens: null };
      }
      const inputOk = obs.input && !bad.input;
      const cacheReadOk = !bad.cacheRead;
      const cacheCreationOk = !bad.cacheCreation;
      const outputOk = obs.output && !bad.output;
      return {
        tokens: {
          input: inputOk ? tokens.input : null,
          cacheRead: obs.cacheRead && cacheReadOk ? tokens.cacheRead : null,
          cacheCreation: obs.cacheCreation && cacheCreationOk ? tokens.cacheCreation : null,
          output: outputOk ? tokens.output : null,
        },
        inputTokens: inputOk && cacheReadOk && cacheCreationOk ? tokens.input + tokens.cacheRead + tokens.cacheCreation : null,
        cachedInputTokens: obs.cacheRead && cacheReadOk ? tokens.cacheRead : null,
        uncachedInputTokens: inputOk && cacheCreationOk ? tokens.input + tokens.cacheCreation : null,
        outputTokens: outputOk ? tokens.output : null,
      };
    };
    if (!j) {
      const models = streamModels.size ? [...streamModels].sort() : typeof init?.model === "string" ? [init.model] : null;
      const startupError =
        events.length > 0 && !errorUsageLimit && tools.length === 0 && (!hasAssistantText || Boolean(firstError))
          ? String(firstError || stderr.trim().slice(0, 500) || "claude exited without result or work")
          : null;
      return {
        eventCount: events.length,
        turns: null,
        resultCount: 0,
        agentDoneMs: null,
        costUsd: null,
        isError: true,
        subtype: events.length ? "no-result" : "no-json",
        finalMessage: stdout.slice(-2000),
        usageLimit: errorUsageLimit,
        startupError,
        ...stats,
        models,
        tokensEstimatedFromStream: Boolean(streamTokens),
        ...tokenFields(streamTokens, streamObs, streamBad),
      };
    }
    // S33 / S39 / S40 / S43 / S67: Treat explicit error fields, structured `errors`/`api_error_type`/`api_error_status`,
    // and unrecovered pending errors/rate limits as errors, but never derive a brand-new usageLimit from prose in a
    // `subtype: "success"` or `error_max_budget_usd` result.
    const jIsExplicitError = claudeResultIsExplicitError(j);
    const resultIsError = jIsExplicitError || pendingErrors.length > 0 || Boolean(errorUsageLimit);
    const jIsBudgetStop = j.subtype === "error_max_budget_usd";
    const jRateLimit = jIsExplicitError
      ? extractStructuredRateLimit(j, { includeResult: !jIsBudgetStop, includeMessage: !jIsBudgetStop })
      : null;
    const finalUsageLimit = jRateLimit || errorUsageLimit;
    const limited = Boolean(finalUsageLimit);
    const hasUnrecoveredAuthError =
      pendingAuthError ||
      (jIsExplicitError && !jIsBudgetStop && isAuthErrorEvent(j, { includeResult: true, includeMessage: true }));
    // R31 #5: Validate cost and turn counts as non-negative finite numbers so negative synthetic values never bypass startup rejection.
    const startupError =
      resultIsError &&
      !limited &&
      !jIsBudgetStop &&
      tools.length === 0 &&
      ((nonNegNum(j.total_cost_usd) ?? 0) === 0 || hasUnrecoveredAuthError)
        ? String(
            (jIsExplicitError ? j.result : null) ||
              (hasNonEmptyString(j.api_error) ? j.api_error : null) ||
              firstError ||
              j.result ||
              j.subtype ||
              "claude startup error",
          )
        : null;
    const hasModelUsage = Boolean(usageResult);
    const baseTokens = hasModelUsage
      ? { input: sum("inputTokens"), cacheRead: sum("cacheReadInputTokens"), cacheCreation: sum("cacheCreationInputTokens"), output: sum("outputTokens") }
      : streamTokens;
    // S71: Add deduplicated usage from any trailing assistant messages emitted after `usageResult` (e.g. a
    // background wake that timed out before printing a final result) and flag the total as stream-estimated.
    const tokens =
      hasModelUsage && tailStreamTokens
        ? {
            input: baseTokens.input + tailStreamTokens.input,
            cacheRead: baseTokens.cacheRead + tailStreamTokens.cacheRead,
            cacheCreation: baseTokens.cacheCreation + tailStreamTokens.cacheCreation,
            output: baseTokens.output + tailStreamTokens.output,
          }
        : baseTokens;
    // R29 #9: Require BOTH cumulative `modelUsage` and trailing stream usage to be complete when merging;
    // a trailing assistant message with missing/empty usage invalidates the merged total.
    const mergedObs = hasModelUsage
      ? tailHasAnyMessages
        ? {
            input: Boolean(tailStreamTokens) && modelObs.input && tailObs.input,
            cacheRead: Boolean(tailStreamTokens) && (modelObs.cacheRead || tailObs.cacheRead),
            cacheCreation: Boolean(tailStreamTokens) && (modelObs.cacheCreation || tailObs.cacheCreation),
            output: Boolean(tailStreamTokens) && modelObs.output && tailObs.output,
          }
        : modelObs
      : streamObs;
    const mergedBad = hasModelUsage
      ? tailHasAnyMessages
        ? {
            input: !tailStreamTokens || modelBad.input || tailBad.input,
            cacheRead: !tailStreamTokens || modelBad.cacheRead || tailBad.cacheRead,
            cacheCreation: !tailStreamTokens || modelBad.cacheCreation || tailBad.cacheCreation,
            output: !tailStreamTokens || modelBad.output || tailBad.output,
          }
        : modelBad
      : hasMalformedResultModelUsage
        ? { input: true, cacheRead: true, cacheCreation: true, output: true }
        : streamBad;
    const mergedModels = hasModelUsage
      ? [...new Set([...Object.keys(usageResult.modelUsage), ...tailModels])].sort()
      : streamModels.size
        ? [...streamModels].sort()
        : null;
    const hasBadTurns = results.some((e) => isMalformedNonNegField(e, "num_turns"));
    return {
      eventCount: events.length,
      turns: !hasBadTurns && results.some((e) => nonNegNum(e.num_turns) !== null) ? results.reduce((a, e) => a + (nonNegNum(e.num_turns) ?? 0), 0) : null,
      resultCount: results.length,
      agentDoneMs: Number.isFinite(doneMs) ? doneMs : null,
      costUsd: nonNegNum(j.total_cost_usd),
      isError: resultIsError,
      subtype: j.subtype ?? null,
      finalMessage: String(main.result ?? "").slice(0, 4000),
      usageLimit: finalUsageLimit,
      startupError,
      ...stats,
      models: mergedModels,
      tokensEstimatedFromStream: hasModelUsage ? Boolean(tailStreamTokens) : Boolean(streamTokens),
      ...tokenFields(tokens, mergedObs, mergedBad),
    };
  }
  if (agent === "gemini") {
    const init = events.find((e) => e.type === "init");
    const result = events.findLast((e) => e.type === "result");
    let toolCalls = 0;
    let mcpCalls = 0;
    let vaCliCalls = 0;
    let npxVaCalls = 0;
    let uncorrelatedSkillRead = false;
    const skillReadToolIds = new Set();
    const failedSkillToolIds = new Set();
    let mcpCompleted = false;
    let hasErrorEvent = false;
    const vaMcpIds = new Set();
    let currentAssistant = "";
    let lastSubstantive = "";
    let lastSubstantiveSinceError = "";
    let inAssistantDelta = false;
    let usageLimit = null;
    let firstError = null;
    let pendingErrors = [];
    let pendingAuthError = false;
    let toolWorkSinceError = false;
    let msgSinceError = false;
    let hadPreErrorMessage = false;
    let toolCallsAtError = 0;
    let maxToolCallsSeen = 0;
    let outputTokensAtError = 0;
    let maxOutputTokensSeen = 0;
    const geminiResultIsExplicitError = (e) => {
      const statusNotSuccess = e.status !== "success";
      const hasErrorsArr = Array.isArray(e.errors) && e.errors.length > 0;
      const errStatus = collectHttpStatusCodes(e).some((c) => c >= 400);
      const errCodeStr = hasNonEmptyString(e.code);
      const hasErrorField = e.error === true || isPlainObject(e.error) || hasNonEmptyString(e.error);
      return statusNotSuccess || Boolean(e.is_error) || Boolean(e.api_error) || Boolean(e.api_error_type) || errStatus || errCodeStr || hasErrorsArr || hasErrorField;
    };
    for (const e of events) {
      if (e.type === "message" && e.role === "assistant" && typeof e.content === "string") {
        if (e.delta) {
          currentAssistant = inAssistantDelta ? currentAssistant + e.content : e.content;
          inAssistantDelta = true;
        } else {
          currentAssistant = e.content;
          inAssistantDelta = false;
        }
        if (currentAssistant.trim()) {
          // S65 / #6: Preserve the last non-whitespace assistant message for both `finalMessage`/startup check
          // (`lastSubstantive`) and post-error echo detection (`lastSubstantiveSinceError`).
          lastSubstantive = currentAssistant;
          lastSubstantiveSinceError = currentAssistant;
          msgSinceError = true;
          hadPreErrorMessage = true;
        }
      } else if (e.type === "message" && e.role === "user") {
        inAssistantDelta = false;
      } else if (e.type === "tool_use") {
        inAssistantDelta = false;
        toolCalls++;
        toolWorkSinceError = true;
        const name = String(e.tool_name ?? e.name ?? "");
        const params = isPlainObject(e.parameters) ? e.parameters : isPlainObject(e.input) ? e.input : {};
        if (name.startsWith(`mcp__${SERVER}__`) || name.startsWith(`${SERVER}__`) || e.server === SERVER || e.mcp_server === SERVER) {
          mcpCalls++;
          if (e.tool_id) vaMcpIds.add(e.tool_id);
        } else if ((name === "activate_skill" || name === "load_skill" || name === "skill") && SKILL_NAME_RE.test(String(params.name ?? params.skill ?? "").trim())) {
          if (hasNonEmptyString(e.tool_id)) skillReadToolIds.add(e.tool_id);
          else uncorrelatedSkillRead = true;
        } else if ((name === "read_file" || name === "Read") && isSkillPath(String(params.path ?? params.file_path ?? ""))) {
          if (hasNonEmptyString(e.tool_id)) skillReadToolIds.add(e.tool_id);
          else uncorrelatedSkillRead = true;
        } else if (name === "run_shell_command" || name === "shell" || name === "bash") {
          const info = inspectShellCommand(String(params.command ?? ""));
          vaCliCalls += info.vaCliCalls;
          npxVaCalls += info.npxVaCalls;
          if (info.skillRead) {
            if (hasNonEmptyString(e.tool_id)) skillReadToolIds.add(e.tool_id);
            else uncorrelatedSkillRead = true;
          }
        }
      } else if (e.type === "tool_result") {
        inAssistantDelta = false;
        // S68 / R25 #5: Require explicit successful status and absence of error fields before treating an MCP tool
        // result as connection proof, and mark failed skill-read results so they never set `skillLoaded: true`.
        const statusOk = typeof e.status === "string" && /^(?:success|ok|completed)$/i.test(e.status.trim());
        const failed = !statusOk || hasToolResultError(e);
        if (e.tool_id && vaMcpIds.has(e.tool_id) && !failed) mcpCompleted = true;
        if (e.tool_id && skillReadToolIds.has(e.tool_id) && failed) failedSkillToolIds.add(e.tool_id);
      } else if (e.type === "error" || (e.type === "result" && geminiResultIsExplicitError(e))) {
        // S54 / S62 / S65: Record pending error state for `error` events and failed `result` events (including numeric
        // HTTP status codes and structured error fields taking precedence over `status: "success"`) until genuine recovery.
        hasErrorEvent = true;
        toolWorkSinceError = false;
        msgSinceError = false;
        currentAssistant = "";
        lastSubstantiveSinceError = "";
        inAssistantDelta = false;
        // S49 / R31 #5: Include non-negative failed-result cumulative stats when recording the recovery baseline.
        if (e.type === "result" && isPlainObject(e.stats)) {
          const errOut = nonNegNum(e.stats.output_tokens);
          const errTc = nonNegNum(e.stats.tool_calls);
          if (errOut !== null) maxOutputTokensSeen = Math.max(maxOutputTokensSeen, errOut);
          if (errTc !== null) maxToolCallsSeen = Math.max(maxToolCallsSeen, errTc);
        }
        toolCallsAtError = Math.max(toolCalls, maxToolCallsSeen);
        outputTokensAtError = maxOutputTokensSeen;
        const msgs = extractStructuredErrorMessages(e, { includeResult: true });
        if (msgs.length) {
          if (!firstError) firstError = msgs[0];
          for (const msg of msgs) pendingErrors.push(msg);
        }
        const rl = extractStructuredRateLimit(e, { includeResult: true });
        if (rl) usageLimit = rl;
        if (isAuthErrorEvent(e, { includeResult: true })) pendingAuthError = true;
      } else if (e.type === "result") {
        // S37 / S40 / S44 / S59 / S63 / S65 / S67 / R19: Only clear transient errors when substantive post-error tool work
        // occurred, cumulative tool calls strictly increased, or a non-echoing answer produced new output tokens.
        const stEvt = isPlainObject(e.stats) ? e.stats : {};
        const outTok = nonNegNum(stEvt.output_tokens) ?? 0;
        const tc = nonNegNum(stEvt.tool_calls) ?? 0;
        const resultTexts = [e.result, e.output, e.text, e.response, e.message].filter(hasNonEmptyString);
        const echoOpts = { hasPendingRateLimit: Boolean(usageLimit), hasPendingAuthError: pendingAuthError };
        const resultRepeatsError = resultTexts.some((t) => textRepeatsPendingError(t, pendingErrors, echoOpts));
        const msgRepeatsError = msgSinceError && textRepeatsPendingError(lastSubstantiveSinceError, pendingErrors, echoOpts);
        const nonErrorRecoveryWork = toolWorkSinceError || tc > toolCallsAtError;
        const recovered =
          nonErrorRecoveryWork ||
          (!resultRepeatsError &&
            ((msgSinceError && !msgRepeatsError && outTok > outputTokensAtError) ||
              (toolCallsAtError === 0 && !hadPreErrorMessage && resultTexts.length > 0 && !msgRepeatsError && outTok > outputTokensAtError)));
        const prevMaxOutputTokens = maxOutputTokensSeen;
        maxOutputTokensSeen = Math.max(maxOutputTokensSeen, outTok);
        maxToolCallsSeen = Math.max(maxToolCallsSeen, tc);
        if (recovered) {
          usageLimit = null;
          hasErrorEvent = false;
          pendingErrors = [];
          pendingAuthError = false;
        } else if (hasErrorEvent || pendingErrors.length > 0 || Boolean(usageLimit)) {
          // R21 #1 / R23 #5 / R24 #5: Advance error baselines and clear stale assistant-message and delta state
          // after a non-recovering result so unchanged counters or trailing whitespace deltas cannot revive prior text.
          outputTokensAtError = maxOutputTokensSeen;
          toolCallsAtError = Math.max(toolCalls, maxToolCallsSeen);
          msgSinceError = false;
          lastSubstantiveSinceError = "";
          currentAssistant = "";
          inAssistantDelta = false;
          if (outTok > prevMaxOutputTokens) hadPreErrorMessage = false;
        }
      }
    }
    const inits = events.filter((e) => e.type === "init");
    const mcp = inits.some((e) => Array.isArray(e.mcp_servers))
      ? inits.flatMap((e) => (Array.isArray(e.mcp_servers) ? e.mcp_servers.filter(isPlainObject) : []))
      : null;
    const stderrMcp = inspectGeminiStderrMcp(stderr);
    // When the stdio tap was installed (mcpHandshake !== null), require the recorded handshake or a completed
    // verifyanything MCP tool call; never let stderr text or a failed/incomplete tool call prove connection.
    const mcpConnected =
      mcpHandshake === true
        ? true
        : mcpHandshake === false
          ? mcpCompleted
          : mcp
            ? mcpCompleted || mcp.some((m) => m.name === SERVER && (m.status === "connected" || m.connected === true))
            : mcpCompleted || stderrMcp === true
              ? true
              : stderrMcp === false || Boolean(init)
                ? false
                : null;
    const skillLoaded = uncorrelatedSkillRead || [...skillReadToolIds].some((id) => !failedSkillToolIds.has(id));
    const st = isPlainObject(result?.stats) ? result.stats : {};
    const badCached = isMalformedNumField(st, "cached") || isMalformedNumField(st, "cached_input_tokens");
    const rawCached = badCached ? null : finiteNum(st.cached) ?? finiteNum(st.cached_input_tokens);
    const rawInputTokens = isMalformedNumField(st, "input_tokens") ? null : finiteNum(st.input_tokens);
    const rawInput = isMalformedNumField(st, "input") ? null : finiteNum(st.input);
    const rawOutput = finiteNum(st.output_tokens);
    // R29 #10 / R30 S7: Reject negative counts and inconsistent cache splits (`cached > input_tokens`,
    // `input > input_tokens`, or `input + cached !== input_tokens` when all three are provided).
    const negativeInput =
      (rawCached !== null && rawCached < 0) ||
      (rawInputTokens !== null && rawInputTokens < 0) ||
      (rawInput !== null && rawInput < 0);
    const inconsistentSplit =
      negativeInput ||
      (rawInputTokens !== null && rawCached !== null && rawCached > rawInputTokens) ||
      (rawInputTokens !== null && rawInput !== null && rawInput > rawInputTokens) ||
      (rawInputTokens !== null && rawInput !== null && rawCached !== null && rawInput + rawCached !== rawInputTokens);
    const cached = inconsistentSplit ? null : rawCached;
    const stInputTokens = inconsistentSplit ? null : rawInputTokens;
    const stInput = inconsistentSplit ? null : rawInput;
    const inputTokens = inconsistentSplit
      ? null
      : stInputTokens !== null
        ? stInputTokens
        : !isMalformedNumField(st, "input_tokens") && stInput !== null && !badCached
          ? cached !== null
            ? stInput + cached
            : stInput
          : null;
    // R24 #7 / R27 #5 / R29 #10: Preserve null when Gemini cache split is unreported, malformed, or inconsistent.
    const cachedInputTokens = cached !== null ? cached : null;
    const uncachedInputTokens = inconsistentSplit
      ? null
      : stInput !== null
        ? stInput
        : !isMalformedNumField(st, "input") && inputTokens !== null && cached !== null
          ? inputTokens - cached
          : null;
    const outputTokens = rawOutput !== null && rawOutput >= 0 ? rawOutput : null;
    // S50 / S65: Explicit error fields or an unrecovered `hasErrorEvent`/`usageLimit` prevent `status: "success"` from masking errors.
    const resultSucceeded = Boolean(result) && !geminiResultIsExplicitError(result) && !hasErrorEvent && !usageLimit;
    const resultFailed = Boolean(result) && !resultSucceeded;
    const startupError =
      !usageLimit &&
      toolCalls === 0 &&
      events.length > 0 &&
      (resultFailed || hasErrorEvent || (!resultSucceeded && !lastSubstantive.trim()))
        ? String(firstError || stderr.trim().slice(0, 500) || "gemini exited without result or work")
        : null;
    return {
      eventCount: events.length,
      turns: isMalformedNonNegField(st, "tool_calls") ? null : nonNegNum(st.tool_calls) ?? toolCalls,
      toolCalls,
      mcpServers: mcp,
      mcpCalls,
      mcpConnected,
      vaCliCalls,
      npxVaCalls,
      skillLoaded,
      costUsd: null,
      models: typeof init?.model === "string" ? [init.model] : null,
      inputTokens,
      cachedInputTokens,
      uncachedInputTokens,
      outputTokens,
      isError: result ? !resultSucceeded : events.length === 0 || hasErrorEvent,
      subtype: result?.status != null ? String(result.status) : events.length ? "no-result" : "no-json",
      finalMessage: (lastSubstantive || currentAssistant).slice(0, 4000),
      usageLimit,
      startupError,
    };
  }
  let toolCalls = 0;
  let mcpCalls = 0;
  let vaCliCalls = 0;
  let npxVaCalls = 0;
  let skillLoaded = false;
  let mcpCompleted = false;
  let turnCompleted = 0;
  let turnFailed = 0;
  let errorEvents = 0;
  let lastTerminalFailed = false;
  let hasPendingError = false;
  let input = 0;
  let cachedInput = 0;
  let uncachedInput = 0;
  let output = 0;
  let hasInput = false;
  let hasCachedInput = false;
  let hasOutput = false;
  let allTurnsHaveInput = true;
  let allTurnsHaveCached = true;
  let allTurnsHaveOutput = true;
  let last = "";
  let usageLimit = null;
  let firstError = null;
  let pendingErrors = [];
  let pendingAuthError = false;
  let toolWorkSinceError = false;
  let msgSinceError = false;
  for (const e of events) {
    if (e.type === "item.completed" && isPlainObject(e.item)) {
      // R25 #5: Require non-failed status and zero/omitted exit_code before counting a Codex item as a successful skill read.
      const itemSucceeded =
        e.item.status !== "failed" &&
        e.item.status !== "cancelled" &&
        e.item.status !== "error" &&
        (e.item.exit_code == null || e.item.exit_code === 0) &&
        !hasToolResultError(e.item);
      if (e.item.type === "command_execution" && hasNonEmptyString(e.item.command)) {
        toolCalls++;
        toolWorkSinceError = true;
        const info = inspectShellCommand(e.item.command);
        vaCliCalls += info.vaCliCalls;
        npxVaCalls += info.npxVaCalls;
        if (info.skillRead && itemSucceeded) skillLoaded = true;
      }
      if (e.item.type === "mcp_tool_call" && hasNonEmptyString(e.item.tool)) {
        toolCalls++;
        toolWorkSinceError = true;
        if (!e.item.server || e.item.server === SERVER) mcpCalls++;
        // R22 #4: Reject explicit error payloads on Codex MCP calls before counting connection proof.
        if (e.item.server === SERVER && e.item.status === "completed" && !hasToolResultError(e.item)) mcpCompleted = true;
      }
      // S31: Completed file edits count as substantive agent work even if a subsequent turn disconnects.
      if (e.item.type === "file_change" && e.item.status !== "failed" && isValidCodexFileChange(e.item)) {
        toolCalls++;
        toolWorkSinceError = true;
      }
      if (e.item.type === "web_search" && hasNonEmptyString(e.item.query)) {
        toolCalls++;
        toolWorkSinceError = true;
      }
      if ((e.item.type === "file_read" || e.item.type === "read_file") && hasNonEmptyString(e.item.path ?? e.item.file_path)) {
        toolCalls++;
        toolWorkSinceError = true;
        if (isSkillPath(String(e.item.path ?? e.item.file_path)) && itemSucceeded) skillLoaded = true;
      }
      if (e.item.type === "skill_invocation" && hasNonEmptyString(e.item.name ?? e.item.skill)) {
        toolCalls++;
        toolWorkSinceError = true;
        if (SKILL_NAME_RE.test(String(e.item.name ?? e.item.skill).trim()) && itemSucceeded) skillLoaded = true;
      }
      if (e.item.type === "agent_message" && hasNonEmptyString(e.item.text)) {
        last = e.item.text;
        // S66 / R19: Assign on every substantive agent_message so a trailing error echo or auth paraphrase prevents recovery.
        msgSinceError =
          pendingErrors.length === 0 ||
          !textRepeatsPendingError(e.item.text, pendingErrors, {
            hasPendingRateLimit: Boolean(usageLimit),
            hasPendingAuthError: pendingAuthError,
          });
      }
    }
    if (e.type === "turn.started") {
      // R24 #4: Reset per-turn recovery evidence when a new turn begins so prior-turn messages never leak across turns.
      toolWorkSinceError = false;
      msgSinceError = false;
    }
    if (e.type === "turn.completed") {
      turnCompleted++;
      const turnOut = isPlainObject(e.usage) ? (nonNegNum(e.usage.output_tokens) ?? 0) : 0;
      // S37 / S40 / S51 / S54 / S59 / S63 / R23 #4 / R24 #4: Require substantive post-error evidence within the
      // current turn — either post-error tool work OR a non-error post-error agent_message with positive output tokens.
      if (toolWorkSinceError || (msgSinceError && turnOut > 0)) {
        usageLimit = null;
        lastTerminalFailed = false;
        hasPendingError = false;
        pendingErrors = [];
        pendingAuthError = false;
      }
      toolWorkSinceError = false;
      msgSinceError = false;
      // R28 #8 / R30 S6: Track completeness per completed turn (including missing, null, negative, malformed,
      // non-object `usage` containers, or `cached > input`) so partial/bad usage never fabricates impossible totals.
      if (isPlainObject(e.usage)) {
        const turnInVal = nonNegNum(e.usage.input_tokens);
        const turnCachedVal = nonNegNum(e.usage.cached_input_tokens);
        const turnOutVal = nonNegNum(e.usage.output_tokens);
        const badCachedField = isMalformedNonNegField(e.usage, "cached_input_tokens");
        if (turnInVal === null || isMalformedNonNegField(e.usage, "input_tokens") || badCachedField) {
          allTurnsHaveInput = false;
        } else {
          hasInput = true;
          input += turnInVal;
        }
        if (turnCachedVal === null || badCachedField) {
          allTurnsHaveCached = false;
        } else {
          hasCachedInput = true;
          cachedInput += turnCachedVal;
        }
        if (turnInVal !== null && turnCachedVal !== null) {
          if (turnCachedVal > turnInVal) {
            allTurnsHaveInput = false;
            allTurnsHaveCached = false;
          } else {
            uncachedInput += turnInVal - turnCachedVal;
          }
        }
        if (turnOutVal === null || isMalformedNonNegField(e.usage, "output_tokens")) {
          allTurnsHaveOutput = false;
        } else {
          hasOutput = true;
          output += turnOutVal;
        }
      } else {
        allTurnsHaveInput = false;
        allTurnsHaveCached = false;
        allTurnsHaveOutput = false;
      }
    }
    if (e.type === "error" || e.type === "turn.failed") {
      if (e.type === "turn.failed") {
        turnFailed++;
        lastTerminalFailed = true;
      } else {
        errorEvents++;
      }
      hasPendingError = true;
      toolWorkSinceError = false;
      msgSinceError = false;
      const msgs = extractStructuredErrorMessages(e);
      if (msgs.length) {
        if (!firstError) firstError = msgs[0];
        for (const msg of msgs) pendingErrors.push(msg);
      }
      if (isAuthErrorEvent(e)) pendingAuthError = true;
      // S34 / S53: Recognize structured 429 codes and usage/rate limit identifiers while keeping ordinary disconnects separate.
      const rl = extractStructuredRateLimit(e);
      if (rl) usageLimit = rl;
    }
  }
  const handshake = new RegExp(`rmcp::service: Service initialized as client.*server_info: Some\\(Implementation \\{ name: "${SERVER}"`);
  const startupError =
    !usageLimit &&
    toolCalls === 0 &&
    events.length > 0 &&
    (hasPendingError || (turnCompleted === 0 && !last.trim()))
      ? String(firstError || stderr.trim().slice(0, 500) || "codex failed before completing a turn")
      : null;
  const inputValid = hasInput && allTurnsHaveInput;
  const cachedValid = hasCachedInput && allTurnsHaveCached;
  const outputValid = hasOutput && allTurnsHaveOutput;
  const hasCompleteCacheSplit = inputValid && cachedValid;
  return {
    eventCount: events.length,
    isError: hasPendingError || lastTerminalFailed || events.length === 0,
    subtype: events.length === 0 ? "no-json" : turnFailed > 0 && turnCompleted === 0 ? "turn-failed" : turnCompleted === 0 ? "no-result" : null,
    turns: toolCalls,
    toolCalls,
    mcpCalls,
    mcpConnected: mcpCompleted || handshake.test(stderr),
    vaCliCalls,
    npxVaCalls,
    skillLoaded,
    costUsd: null,
    inputTokens: inputValid ? input : null,
    // R24 #7 / R27 #5 / R28 #8: Preserve null whenever any turn is missing/null/malformed for input or cached split.
    cachedInputTokens: hasCompleteCacheSplit ? cachedInput : null,
    uncachedInputTokens: hasCompleteCacheSplit ? uncachedInput : null,
    outputTokens: outputValid ? output : null,
    finalMessage: last.slice(0, 4000),
    usageLimit,
    startupError,
  };
}

export function runAgent(
  cmd,
  args,
  { cwd, env, timeoutMs, logBase, onSpawn = null, onExit = null, onCleanupFailed = null, procRoot = "/proc" },
) {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = Date.now();
    // R44 #1: Capture the original repo directory dev/ino BEFORE spawning the agent so live cleanup disables
    // incidental directory scanning if the agent swaps `cwd` for another directory.
    const cwdIdentity = dirIdentity(cwd);
    // R42 S1e / R43 #3: Tag the spawned process tree with a unique per-run env token and persist `{ pid, start, runToken }`
    // via `onSpawn` so detached workers or interrupted agents remain discoverable and recoverable across resume.
    const runToken = randomBytes(12).toString("hex");
    let child;
    try {
      child = spawn(cmd, args, { cwd, env: { ...env, [RUN_TOKEN_ENV]: runToken }, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      try {
        writeFileSync(`${logBase}.stdout`, "");
        writeFileSync(`${logBase}.stderr`, String(err.message));
      } catch (ioErr) {
        rejectRun(ioErr);
        return;
      }
      resolveRun({ code: null, timedOut: false, wallMs: Date.now() - t0, stdout: "", stderr: String(err.message), pid: null, leftovers: 0, spawnError: String(err.message) });
      return;
    }
    const childStart = child.pid ? processStartTime(child.pid, procRoot) : null;
    // Browsers and test workers the agent starts can leave its process group; record them to kill at the end.
    const tree = child.pid ? trackTree(child.pid, 5000, { procRoot, runToken }) : null;
    let settled = false;
    let timer = null;
    let killEscalation = null;
    let postEscalationTimer = null;
    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (postEscalationTimer) clearTimeout(postEscalationTimer);
    };
    const abortRefusedSignal = (sigRes, cause = null) => {
      // R48 #2: When signaling the child leader itself is refused (e.g. conflicting run token or recycled PID),
      // clean up any verified descendants, invoke `onCleanupFailed` to preserve recovery records, unref the child
      // so the harness does not hang waiting for exit, and reject promptly.
      settled = true;
      clearTimers();
      const refusedEntries = sigRes.remainingDetails?.length
        ? sigRes.remainingDetails
        : [{ pid: child.pid, start: childStart ?? null }];
      sweep(null, cwd, tree, {
        runToken,
        repoIdentity: cwdIdentity,
        retiredPgids: [child.pid],
        refusedPids: refusedEntries,
        procRoot,
      })
        .then(() => ({ remaining: [], remainingDetails: [] }))
        .catch((sweepErr) => ({
          remaining: sweepErr.remaining ?? [],
          remainingDetails: sweepErr.remainingDetails ?? [],
        }))
        .then((extra) => {
          const detailByKey = new Map();
          for (const d of [...(sigRes.remainingDetails ?? []), ...(extra.remainingDetails ?? [])]) {
            if (!d || !Number.isInteger(d.pid)) continue;
            const normStart = typeof d.start === "string" && d.start.length > 0 ? d.start : null;
            const key = `${d.pid}:${normStart ?? ""}`;
            const prev = detailByKey.get(key);
            if (!prev) {
              detailByKey.set(key, d.hadEnv ? { pid: d.pid, start: normStart, hadEnv: true } : { pid: d.pid, start: normStart });
            } else if (d.hadEnv) {
              prev.hadEnv = true;
            }
          }
          const details = [...detailByKey.values()];
          const remaining = [...new Set([...(sigRes.remaining ?? []), ...(extra.remaining ?? [])])];
          const refusedErr = new Error(
            `cleanup refused to signal pid ${child.pid} (${sigRes.reason ?? "identity conflict"}); remaining: ${remaining.join(", ")}`,
          );
          refusedErr.remaining = remaining;
          refusedErr.remainingDetails = details;
          refusedErr.refused = true;
          if (cause) refusedErr.cause = cause;
          if (onCleanupFailed) {
            try {
              onCleanupFailed({ pid: child.pid, runToken, remaining, survivors: details, ...(cause ? { cause } : {}) });
            } catch {}
          }
          child.stdout.destroy();
          child.stderr.destroy();
          child.unref();
          rejectRun(refusedErr);
        });
    };
    if (child.pid && onSpawn) {
      try {
        // R57 #2: Persist `hadEnv: true` from `tree.hadRootEnv()` at spawn so interrupted runs retain prior
        // `/proc/<pid>/environ` readability evidence before cleanup starts.
        const rootHadEnv = Boolean(tree?.hadRootEnv?.());
        onSpawn({
          pid: child.pid,
          start: childStart ?? tree?.rootStart ?? null,
          runToken,
          ...(rootHadEnv ? { hadEnv: true } : {}),
        });
      } catch (err) {
        // R44 #8 / R47 #1 / R48 #2: When persisting the recovery record fails, use protected process-group signaling
        // and await full token-aware cleanup before rejecting (or abort promptly if leader signaling is refused).
        const sigRes = safeSignalProcessGroup(child.pid, "SIGKILL", { start: childStart, runToken, tree, procRoot });
        if (sigRes.refused) {
          abortRefusedSignal(sigRes, err);
          return;
        }
        settled = true;
        sweep(child.pid, cwd, tree, { start: childStart, runToken, repoIdentity: cwdIdentity, procRoot })
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            rejectRun(err);
          })
          .catch((sweepErr) => {
            // R45 #6: Invoke `onCleanupFailed` with verified survivor identities even on `onSpawn` failure,
            // while preserving the original persistence error in `cause`.
            if (onCleanupFailed) {
              try {
                onCleanupFailed({
                  pid: child.pid,
                  runToken,
                  remaining: sweepErr.remaining ?? [],
                  survivors: sweepErr.remainingDetails ?? [],
                  cause: err,
                });
              } catch {}
            }
            sweepErr.cause = err;
            child.stdout.destroy();
            child.stderr.destroy();
            rejectRun(sweepErr);
          });
        return;
      }
    }
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    let timedOut = false;
    timer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      if (!child.pid) return;
      // R41 S1e / R47 #1 / R48 #2: Scan descendants and apply protected group signaling before timeout termination;
      // if signaling the child leader itself is refused, abort promptly on a bounded path preserving recovery info.
      const sigRes = safeSignalProcessGroup(child.pid, "SIGTERM", { start: childStart, runToken, tree, procRoot });
      if (sigRes.refused) {
        abortRefusedSignal(sigRes);
        return;
      }
      killEscalation = setTimeout(() => {
        if (settled) return;
        const escRes = safeSignalProcessGroup(child.pid, "SIGKILL", { start: childStart, runToken, tree, procRoot });
        if (escRes.refused) {
          abortRefusedSignal(escRes);
          return;
        }
        // R49 #3: Bounded post-escalation failure path if the timed-out agent still does not exit after escalation.
        postEscalationTimer = setTimeout(() => {
          if (settled) return;
          abortRefusedSignal({
            signaled: false,
            refused: true,
            reason: escRes.signaled
              ? "process did not exit after SIGKILL escalation"
              : "unable to signal timed-out process during escalation",
            remaining: [child.pid],
            remainingDetails: [
              tree?.hadRootEnv?.()
                ? { pid: child.pid, start: childStart ?? tree?.rootStart ?? null, hadEnv: true }
                : { pid: child.pid, start: childStart ?? tree?.rootStart ?? null },
            ],
          });
        }, escRes.signaled ? 2_000 : 250);
        postEscalationTimer.unref();
      }, 10_000);
      killEscalation.unref();
    }, timeoutMs);
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimers();
      tree?.stop();
      if (!child.pid && onExit) {
        try {
          onExit({ pid: null });
        } catch {}
      }
      child.stdout.destroy();
      child.stderr.destroy();
      const wallMs = Date.now() - t0;
      const msg = String(err.message ?? err);
      try {
        writeFileSync(`${logBase}.stdout`, stdout);
        writeFileSync(`${logBase}.stderr`, stderr || msg);
      } catch (ioErr) {
        rejectRun(ioErr);
        return;
      }
      resolveRun({ code: null, timedOut: false, wallMs, stdout, stderr: stderr || msg, pid: child.pid ?? null, leftovers: 0, spawnError: msg });
    });
    // Clean up on exit, not on close: a browser or server that escaped the agent's group can hold its stdout
    // open, and then the pipes never close on their own.
    child.on("exit", async (code) => {
      if (settled) return;
      settled = true;
      clearTimers();
      try {
        const wallMs = Date.now() - t0;
        let leftovers = 0;
        if (child.pid) {
          try {
            leftovers = await sweep(child.pid, cwd, tree, { start: childStart, runToken, repoIdentity: cwdIdentity, procRoot });
          } catch (sweepErr) {
            if (onCleanupFailed) {
              try {
                onCleanupFailed({ pid: child.pid, runToken, remaining: sweepErr.remaining ?? [], survivors: sweepErr.remainingDetails ?? [] });
              } catch {}
            }
            throw sweepErr;
          }
        }
        if (onExit) {
          try {
            onExit({ pid: child.pid });
          } catch {}
        }
        const closed = new Promise((res) => {
          if (child.stdout.closed && child.stderr.closed) return res();
          child.once("close", res);
        });
        await Promise.race([closed, new Promise((res) => setTimeout(res, 10_000).unref())]);
        child.stdout.destroy();
        child.stderr.destroy();
        writeFileSync(`${logBase}.stdout`, stdout);
        writeFileSync(`${logBase}.stderr`, stderr);
        resolveRun({ code, timedOut, wallMs, stdout, stderr, pid: child.pid, leftovers });
      } catch (err) {
        child.stdout.destroy();
        child.stderr.destroy();
        rejectRun(err);
      }
    });
  });
}

function productHashes(fixture, repo, set) {
  // R29 #13 / R30 S9: Reuse the complete product-tree traversal and include regular-file POSIX modes so
  // nested additions (`src/data/new.js`) and executable-bit/mode changes (`chmod -x bin/csvtool.js`) are reported.
  const tree = captureProductTree(repo, fixture, set);
  if (tree.inaccessible) {
    throw new Error(`cannot hash product files in ${repo}: inaccessible path(s): ${tree.inaccessiblePaths.join(", ")}`);
  }
  const out = {};
  for (const [rel, entry] of tree.entries) {
    if (entry.kind === "file") {
      const digest = createHash("sha256").update(entry.bytes).digest("hex");
      out[rel] = process.platform === "win32" ? digest : `${digest}:${entry.mode.toString(8)}`;
    } else if (entry.kind === "symlink") {
      out[rel] = `symlink:${entry.target}`;
    } else if (entry.kind === "other") {
      out[rel] = `other:${entry.entryType}:${entry.mode.toString(8)}:${entry.dev}:${entry.ino}`;
    }
  }
  return out;
}

export function productChanges(before, after) {
  const changed = [];
  for (const [p, h] of Object.entries(before)) if (after[p] !== h) changed.push(p);
  for (const p of Object.keys(after)) if (!(p in before)) changed.push(p);
  return changed.sort();
}

function readChecks(repo) {
  try {
    const checks = JSON.parse(readFileSync(join(repo, ".verify", "checks.json"), "utf8")).checks ?? [];
    return { checks: checks.length, checksProven: checks.filter((c) => c.failFirst).length, checkList: checks.map((c) => ({ id: c.id, lane: c.lane, command: c.command, proven: Boolean(c.failFirst) })) };
  } catch {
    return { checks: 0, checksProven: 0, checkList: [] };
  }
}

/** What the agent left in ./verify.sh, and which kinds of checks it reaches, read from the files it added. */
function verifySurface(repo, added) {
  const exists = existsSync(join(repo, "verify.sh"));
  let executable = false;
  let text = "";
  if (exists) {
    try {
      executable = (statMode(join(repo, "verify.sh")) & 0o111) !== 0;
      text = readFileSync(join(repo, "verify.sh"), "utf8");
    } catch {}
  }
  // Only what the agent wrote to run: tests, scripts, and package files. The tool's own plan names tools it did not use.
  const own = added.filter((p) => !p.startsWith(".verify/") && !p.startsWith(".agents/") && /\.(m?[jt]s|py|sh|json|toml|cfg)$/.test(p));
  const corpus = [text, ...own.map((p) => {
    try {
      return readFileSync(join(repo, p), "utf8");
    } catch {
      return "";
    }
  })].join("\n");
  // S57: Use command-aware `inspectShellCommand(text)` (which handles heredocs, comments, `va`, `verifyanything`,
  // and `npx --package=verifyanything`) instead of raw substring matching so `echo "works without verifyanything"`
  // never records `usesVa: true`.
  const vaUsage = inspectShellCommand(text);
  return {
    verifyExists: exists,
    verifyExecutable: executable,
    usesBrowser: /playwright|puppeteer|chromium|webdriver/i.test(corpus),
    usesPropertyTests: /fast-check|hypothesis|\bfc\.(assert|property)/.test(corpus),
    usesVa: vaUsage.vaCliCalls > 0 || vaUsage.npxVaCalls > 0,
  };
}

/** Load and free memory, since a shared machine changes wall times. */
function machine() {
  return { loadAvg1m: Number(loadavg()[0].toFixed(1)), freeMemMb: Math.round(freemem() / 2 ** 20), availableMemMb: availableMemMb() };
}

function availableMemMb() {
  try {
    return Math.round(Number(/MemAvailable:\s+(\d+)/.exec(readFileSync("/proc/meminfo", "utf8"))[1]) / 1024);
  } catch {
    return null;
  }
}

function statMode(path) {
  return statSync(path).mode;
}

function recordDiscard(
  outDir,
  ctx,
  id,
  base,
  wallMs,
  discard,
  stopMessage,
  { runBaseRec = null, agentProcFile = null, retainAgentProc = false } = {},
) {
  // R28 #9 / R29 #7 / R45 #1 & #7: Verify BOTH base and repo identities via `verifyRunBaseForDeletion` before
  // any destructive `chmodTreeWritable` + `rmSync`, and only clear `agentProcFile` after verified cleanup succeeds.
  let baseCleaned = !base;
  try {
    const at = new Date().toISOString();
    const tag = at.replace(/[:.]/g, "-");
    for (const ext of ["stdout", "stderr"]) {
      try {
        renameSync(join(ctx.logs, `${id}.${ext}`), join(ctx.logs, `${id}.discarded-${tag}.${ext}`));
      } catch {}
    }
    const file = join(outDir, "discarded.json");
    const record = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    record.push({ ...discard, at, wallMs, base, logs: join(ctx.logs, `${id}.discarded-${tag}.*`) });
    writeJsonAtomic(file, record);
    console.log(`discarded ${id}: ${discard.reason}, after ${Math.round(wallMs / 1000)} s. Starting no more runs.`);
  } finally {
    if (base) {
      const check = runBaseRec ? verifyRunBaseForDeletion(runBaseRec) : { ok: false, reason: "missing saved base/repo identity" };
      if (check.ok) {
        chmodTreeWritable(base);
        rmSync(base, { recursive: true, force: true });
        baseCleaned = true;
      } else {
        console.error(`${id}: refusing to remove ${base} on discard (${check.reason})`);
      }
    }
    if (agentProcFile && !retainAgentProc && baseCleaned) {
      rmSync(agentProcFile, { force: true });
    }
    rmSync(join(outDir, "started"), { force: true });
    ctx.stopped ??= `${id}: ${stopMessage}`;
  }
}

async function runOne(job, ctx, { slotReserved = false } = {}) {
  const { fixture, agent, arm, n } = job;
  const spec = armSpec(arm);
  const id = `${fixture}.${agent}.${arm}.${n}`;
  const outDir = join(ctx.out, "runs", id);
  if (existsSync(join(outDir, "result.json"))) {
    const saved = JSON.parse(readFileSync(join(outDir, "result.json"), "utf8"));
    if (!saved.placeholder) {
      rmSync(join(outDir, "started"), { force: true });
      return saved;
    }
    // A held-back job: the placeholder stays until the real result replaces it, so an older harness on this
    // batch keeps skipping the job.
  }
  mkdirSync(outDir, { recursive: true });
  // R42 S1c / R44 #9: When `reserveRunSlot` already wrote `started` atomically under `slots.lock`, never rewrite/
  // truncate it here; when writing directly, include `/proc` start time so recycled PIDs never block slots.
  if (!slotReserved) {
    writeJsonAtomic(join(outDir, "started"), { pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() });
  }
  const set = loadSet(ctx.set);
  const agentProcFile = join(outDir, "agent-process.json");
  let base;
  let repo;
  let baseDev = null;
  let baseIno = null;
  let repoDev = null;
  let repoIno = null;
  let runBaseRec = null;
  try {
    ({ base, repo } = freshFixture(fixture, set));
    const baseLst = lstatSync(base);
    baseDev = baseLst.dev;
    baseIno = baseLst.ino;
    const repoLst = lstatSync(repo);
    repoDev = repoLst.dev;
    repoIno = repoLst.ino;
    runBaseRec = { base, baseDev, baseIno, repo, repoDev, repoIno };
    // R46 #6: Persist base/repo recovery metadata BEFORE preparing the isolated home (copying credentials) or
    // provisioning tools so a crash during setup or a spawn-record persistence failure still recovers `base`.
    writeJsonAtomic(agentProcFile, {
      pid: null,
      start: null,
      runToken: null,
      fixture,
      id,
      repo,
      base,
      baseDev,
      baseIno,
      repoDev,
      repoIno,
    });
  } catch (err) {
    const detail = String(err?.message ?? err);
    recordDiscard(outDir, ctx, id, base ?? null, 0, { reason: "setup-failed", detail }, `fixture setup failed (${detail})`, { runBaseRec, agentProcFile });
    return null;
  }
  let persisted = false;
  let discarded = false;
  try {
    const before = productHashes(fixture, repo, set);
    const initial = new Set(walk(repo));

    const runHome = join(base, "home");
    const realHome = homedir();
    let provisioned;
    let authSyncRecords = [];
    let geminiHandshakeFile = null;
    let env;
    try {
      authSyncRecords = prepareRunHome(runHome, realHome, agent, process.env).authSyncRecords ?? [];
      // R63 (Opus F2): Persist secret-free OAuth sync metadata (`authSync` with hashes only) in `agent-process.json`
      // immediately after `prepareRunHome` so an interrupted run's refreshed token is recovered on resume before deletion.
      if (authSyncRecords.length) {
        writeJsonAtomic(agentProcFile, {
          pid: null,
          start: null,
          runToken: null,
          fixture,
          id,
          repo,
          base,
          baseDev,
          baseIno,
          repoDev,
          repoIno,
          authSync: authSyncRecords,
        });
      }
      provisioned = provisionToolArm(runHome, agent, arm, { va: ctx.va, baseEnv: process.env, realHome });
      if (agent === "gemini" && spec.usesMcp && provisioned.configPath) {
        geminiHandshakeFile = join(base, "gemini-mcp-handshake.json");
        installGeminiMcpTap(base, provisioned.configPath, geminiHandshakeFile);
      }
      env = buildIsolatedEnv(process.env, runHome, {
        agent,
        realHome,
        extraPath: provisioned.managedBin ? [provisioned.managedBin] : [],
      });
    } catch (err) {
      const detail = String(err.message ?? err);
      discarded = true;
      recordDiscard(outDir, ctx, id, base, 0, { reason: "setup-failed", detail }, `setup failed (${detail})`, { runBaseRec, agentProcFile });
      return null;
    }
    const runCtx = { ...ctx, repo, runHome, mcpConfig: provisioned.mcpConfig };
    const { cmd, args } = agentCommand(agent, arm, runCtx);
    console.log(`start ${id}`);
    const machineAtStart = machine();
    const logBase = join(ctx.logs, id);
    let res;
    try {
      // R45 #7: Retain `agent-process.json` past `runAgent` exit (through log writes and post-run inspection)
      // until `result.json` is atomically published OR `base` is verified and deleted, so interrupting log
      // writes cannot orphan the temporary repo and isolated home credentials.
      res = await runAgent(cmd, args, {
        cwd: repo,
        env,
        timeoutMs: ctx.timeoutMs,
        logBase,
        onSpawn: (info) =>
          writeJsonAtomic(agentProcFile, {
            ...info,
            fixture,
            id,
            repo,
            base,
            baseDev,
            baseIno,
            repoDev,
            repoIno,
            ...(authSyncRecords.length ? { authSync: authSyncRecords } : {}),
          }),
        onCleanupFailed: ({ survivors, runToken }) =>
          persistSurvivors(agentProcFile, survivors, {
            runToken,
            fixture,
            id,
            repo,
            base,
            baseDev,
            baseIno,
            repoDev,
            repoIno,
            ...(authSyncRecords.length ? { authSync: authSyncRecords } : {}),
          }),
      });
    } catch (err) {
      const detail = String(err?.message ?? err);
      const cleanupFailed = Array.isArray(err?.remaining) && err.remaining.length > 0;
      if (authSyncRecords.length) {
        try {
          const syncedInCatch = await syncRefreshedAuthFiles(authSyncRecords, { runBaseRec });
          // R66 (Opus F1): On `cleanupFailed`, a survivor process is still alive so NEVER set `authSyncedAt` (which
          // would disable live-orphan stopping and recovery re-sync). Instead advance `authSync` to the hashes of the
          // just-synced token so a later refresh (`rt-2 -> rt-3`) by the orphan is still detected and synced on resume.
          if (cleanupFailed && syncedInCatch.length > 0 && existsSync(agentProcFile)) {
            try {
              const curProcRec = JSON.parse(readFileSync(agentProcFile, "utf8"));
              if (curProcRec && typeof curProcRec === "object" && !Array.isArray(curProcRec) && Array.isArray(curProcRec.authSync)) {
                const updatedByDest = new Map(syncedInCatch.map((s) => [s.nextRecord?.dest, s.nextRecord]));
                const nextAuthSync = curProcRec.authSync.map((r) => updatedByDest.get(r?.dest) ?? r);
                writeJsonAtomic(agentProcFile, { ...curProcRec, authSync: nextAuthSync });
              }
            } catch {}
          }
        } catch (syncErr) {
          console.error(`${id}: warning: could not sync refreshed auth credentials (${syncErr.message})`);
        }
      }
      discarded = true;
      recordDiscard(
        outDir,
        ctx,
        id,
        cleanupFailed ? null : base,
        0,
        { reason: cleanupFailed ? "cleanup-failed" : "run-io-failed", detail },
        cleanupFailed ? `agent cleanup failed (${detail})` : `run failed while saving logs (${detail})`,
        { runBaseRec, agentProcFile, retainAgentProc: cleanupFailed },
      );
      return null;
    }
    // R62 (Opus F1): Sync any OAuth token refreshed inside the isolated `runHome` back to the host credential file
    // immediately after the agent process exits (before discard/cleanup deletes `base`) so single-use refresh tokens
    // are never lost across runs or on the host login.
    if (authSyncRecords.length) {
      try {
        await syncRefreshedAuthFiles(authSyncRecords, { runBaseRec });
      } catch (syncErr) {
        console.error(`${id}: warning: could not sync refreshed auth credentials (${syncErr.message})`);
      }
    }
    // R28 #9 / R29 #7: Protect post-agent stats parsing, discard evaluation, repo inspection, and persistence
    // so any failure records a discard and cleans up `base` and `started`.
    let result;
    try {
      const machineAtEnd = machine();
      const leftovers = res.leftovers;
      // R47 #5: Validate the original base + repo identities BEFORE reading or copying `geminiHandshakeFile`
      // so a replaced base can never supply a forged handshake or write it into persistent logs.
      const preInspectBaseCheck = verifyRunBaseForDeletion(runBaseRec);
      let mcpHandshake = null;
      let geminiHandshakeRegular = false;
      if (geminiHandshakeFile && preInspectBaseCheck.ok && dirIdentityMatches(base, { dev: baseDev, ino: baseIno })) {
        try {
          const hLst = lstatSync(geminiHandshakeFile);
          geminiHandshakeRegular = !hLst.isSymbolicLink() && hLst.isFile();
        } catch {}
        mcpHandshake = geminiHandshakeRegular ? (readHandshakeFile(geminiHandshakeFile) ?? false) : false;
      }
      const stats = agentStats(agent, res.stdout, res.stderr, { mcpHandshake });
      // A run that failed to start/authenticate or emitted zero JSON events (regardless of exit code, when NOT
      // timed out and NOT budget-capped) says nothing about the arm. Genuine wall-clock timeouts and budget caps
      // are still saved and scored on whatever the agent left behind.
      const startupFailure =
        !res.timedOut &&
        !stats.usageLimit &&
        stats.subtype !== "error_max_budget_usd" &&
        (stats.eventCount === 0 ||
          stats.subtype === "no-json" ||
          (res.code !== 0 && (stats.toolCalls ?? 0) <= 0 && (stats.turns ?? 0) <= 0) ||
          Boolean(stats.startupError));
      const startupDetail =
        stats.startupError ||
        (stats.eventCount === 0 || stats.subtype === "no-json"
          ? `no JSON events (exit ${res.code})${res.stderr.trim() ? `: ${res.stderr.trim().slice(0, 500)}` : res.stdout.trim() ? `: ${res.stdout.trim().slice(0, 500)}` : ""}`
          : `exit ${res.code}${res.stderr.trim() ? `: ${res.stderr.trim().slice(0, 500)}` : res.stdout.trim() ? `: ${res.stdout.trim().slice(0, 500)}` : ""}`);
      // A run cut short by a spawn failure, usage limit, startup/auth failure, missing MCP on an MCP arm, or
      // unexpected MCP on a non-MCP arm says nothing about the arm. Throw it away, keep its logs, and stop the batch.
      const preBaseDiscard = res.spawnError
        ? { reason: "agent-spawn-failed", detail: res.spawnError, msg: `could not start ${cmd} (${res.spawnError})` }
        : stats.usageLimit
          ? { reason: "usage-limit", detail: stats.usageLimit, msg: `usage limit (${stats.usageLimit})` }
          : startupFailure
            ? { reason: "agent-startup-failed", detail: startupDetail, msg: `${cmd} failed at startup (${startupDetail})` }
            : null;
      if (preBaseDiscard) {
        discarded = true;
        recordDiscard(outDir, ctx, id, base, res.wallMs, { reason: preBaseDiscard.reason, detail: preBaseDiscard.detail }, preBaseDiscard.msg, { runBaseRec, agentProcFile });
        return null;
      }
      // R46 #7 / R47 #5: Validate the original base and repo identities BEFORE copying handshake logs, checking
      // MCP connection state, or running post-run inspection so a replaced base/repo is rejected as `post-run-failed`.
      if (!preInspectBaseCheck.ok) {
        throw new Error(`refusing to inspect or publish ${id}: ${preInspectBaseCheck.reason}`);
      }
      assertRepoRootMatches(repo, runBaseRec);
      if (geminiHandshakeFile && geminiHandshakeRegular) {
        try {
          copyFileSync(geminiHandshakeFile, `${logBase}.mcp-handshake.json`);
        } catch {}
      }
      const mcpDiscard =
        spec.usesMcp && stats.mcpConnected !== true
          ? { reason: "mcp-not-connected", detail: JSON.stringify(stats.mcpServers ?? "no handshake in the log"), msg: `the MCP server did not connect (${JSON.stringify(stats.mcpServers ?? "no handshake in the log")})` }
          : !spec.usesMcp && stats.mcpConnected === true
            ? { reason: "unexpected-mcp-connected", detail: JSON.stringify(stats.mcpServers ?? "verifyanything connected on non-MCP arm"), msg: `the MCP server unexpectedly connected on ${arm} (${JSON.stringify(stats.mcpServers ?? "verifyanything connected")})` }
            : null;
      if (mcpDiscard) {
        discarded = true;
        recordDiscard(outDir, ctx, id, base, res.wallMs, { reason: mcpDiscard.reason, detail: mcpDiscard.detail }, mcpDiscard.msg, { runBaseRec, agentProcFile });
        return null;
      }
      const after = walk(repo);
      const added = after.filter((p) => !initial.has(p) && !p.startsWith(".agents/skills/verify-anything/") && !p.startsWith(".verify/runs/"));
      const productChanged = productChanges(before, productHashes(fixture, repo, set));
      const checks = readChecks(repo);
      const surface = verifySurface(repo, added);
      for (const f of ["verify.sh", ".verify/checks.json"]) {
        if (existsSync(join(repo, f))) cpSync(join(repo, f), join(outDir, f.replace("/", "_")));
      }
      writeFileSync(join(outDir, "final-message.txt"), stats.finalMessage ?? "");
      writeFileSync(join(outDir, "files-added.txt"), added.join("\n") + "\n");
      result = {
        id,
        set: set.name,
        fixture,
        agent,
        arm,
        n,
        repo,
        repoDev,
        repoIno,
        base,
        baseDev,
        baseIno,
        runHome,
        pathPrefix: null,
        configuredModel:
          agent === "claude"
            ? (ctx.claudeModel ?? null)
            : agent === "codex"
              ? (ctx.codexModel ?? "default")
              : (ctx.geminiModel ?? "default"),
        timeoutMin: ctx.timeoutMin,
        maxBudgetUsd: agent === "claude" ? ctx.maxBudget : undefined,
        codexSandbox: agent === "codex" ? (ctx.codexSandbox ?? "bypass") : undefined,
        claudeEffort: agent === "claude" ? (ctx.claudeEffort ?? null) : undefined,
        codexEffort: agent === "codex" ? (ctx.codexEffort ?? null) : undefined,
        exitCode: res.code,
        timedOut: res.timedOut,
        wallMs: res.wallMs,
        parallel: ctx.parallel,
        machineAtStart,
        machineAtEnd,
        leftoverProcesses: leftovers,
        ...stats,
        finalMessage: undefined,
        productChanged,
        filesAdded: added.length,
        ...checks,
        ...surface,
      };
      const prePublishBaseCheck = verifyRunBaseForDeletion(runBaseRec);
      if (!prePublishBaseCheck.ok) {
        throw new Error(`refusing to publish ${id}: ${prePublishBaseCheck.reason}`);
      }
      assertRepoRootMatches(repo, runBaseRec);
      // R42 S1h / R45 #7 / R46 #5: Treat atomic publication of `result.json` as the commit point. Once published,
      // subsequent bookkeeping cleanup failures must NEVER discard or delete the completed run's repo.
      writeJsonAtomic(join(outDir, "result.json"), result);
      persisted = true;
    } catch (err) {
      if (!persisted && !discarded) {
        const detail = String(err?.message ?? err);
        discarded = true;
        recordDiscard(outDir, ctx, id, base, res.wallMs, { reason: "post-run-failed", detail }, `post-run inspection failed (${detail})`, { runBaseRec, agentProcFile });
        return null;
      }
      throw err;
    }
    try {
      rmSync(agentProcFile, { force: true });
    } catch (err) {
      console.error(`${id}: warning: could not remove ${agentProcFile} after publishing result.json (${err.message})`);
    }
    try {
      rmSync(join(outDir, "started"), { force: true });
    } catch (err) {
      console.error(`${id}: warning: could not remove started marker after publishing result.json (${err.message})`);
    }
    console.log(
      `done  ${id}: verify.sh ${result.verifyExists ? (result.verifyExecutable ? "ok" : "not executable") : "MISSING"}, checks ${result.checksProven}/${result.checks} proven, ` +
        `product ${result.productChanged.length ? "CHANGED " + result.productChanged.join(" ") : "untouched"}, ${Math.round(res.wallMs / 1000)} s${res.timedOut ? " (timed out)" : ""}`,
    );
    return result;
  } finally {
    if (!persisted && !discarded) {
      const check = runBaseRec ? verifyRunBaseForDeletion(runBaseRec) : { ok: false, reason: "missing saved base/repo identity" };
      if (check.ok) {
        chmodTreeWritable(base);
        rmSync(base, { recursive: true, force: true });
        rmSync(agentProcFile, { force: true });
      } else if (base) {
        console.error(`${id}: refusing to remove ${base} on exit (${check.reason})`);
      }
      rmSync(join(outDir, "started"), { force: true });
    }
  }
}

/**
 * Runs in this batch that are in flight, from disk: a run folder without a result yet. That includes runs another
 * harness process started on the same batch.
 */
export function inFlight(out) {
  const dir = join(out, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((d) => {
    const marker = join(dir, d, "started");
    if (!existsSync(marker)) return false;
    // R47 #6: Exclude runs that already published a completed (non-placeholder) `result.json`, so a leftover
    // readable `started` marker after a post-publication bookkeeping failure never blocks concurrency slots.
    const resFile = join(dir, d, "result.json");
    if (existsSync(resFile)) {
      try {
        const saved = JSON.parse(readFileSync(resFile, "utf8"));
        if (saved && typeof saved === "object" && !Array.isArray(saved) && saved.placeholder !== true) {
          return false;
        }
      } catch {}
    }
    try {
      // R44 #9: Use the same `(pid, start)` liveness check as fixture locks so a stale `started` marker whose
      // PID has been recycled never blocks `--parallel` slots indefinitely.
      return isLockHolderAlive(JSON.parse(readFileSync(marker, "utf8")));
    } catch {
      return false;
    }
  });
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * One holder per app at a time, shared by the runner and the scorer through <out>/locks/<fixture>.json, so an
 * agent never runs beside a scoring run of the same app (they would share its default port). A lock whose
 * holder died is taken over. Returns a release function, or null while another holder is alive.
 */
export function lockFixture(out, fixture, holder) {
  const dir = join(out, "locks");
  mkdirSync(dir, { recursive: true });
  return acquireLock(join(dir, `${fixture}.json`), holder);
}

const SLOT_SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function isLockHolderAlive(rec) {
  if (!rec || !pidAlive(rec.pid)) return false;
  const info = processStateAndStart(rec.pid);
  if (info) {
    // R45 #9: An unreaped zombie (`Z`) or dead (`X`) process is no longer an active holder even when its PID
    // and start time still match `/proc/<pid>/stat`.
    if (info.state === "Z" || info.state === "X") return false;
    if (typeof rec.start === "string" && rec.start.length > 0 && info.start !== rec.start) return false;
  }
  return true;
}

/**
 * R43 #6: Zero-rename per-contender claim-file mutex used to serialize stale-lock reclamation in `acquireLock`.
 * Each contender writes its own unique file into `dir` and only wins when no other live claim exists; dead claims
 * are removed individually by unique filename so no contender can ever rename or unlink another live contender's file.
 */
function acquireReclaimMutex(dir, token) {
  mkdirSync(dir, { recursive: true });
  const claimName = `c-${token}`;
  const claimPath = join(dir, claimName);
  const tmpPath = `${dir}.${token}.tmp`;
  writeFileSync(tmpPath, JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), token }));
  try {
    renameSync(tmpPath, claimPath);
  } catch (err) {
    rmSync(tmpPath, { force: true });
    throw err;
  }
  let otherLive = false;
  let entries = [];
  try {
    entries = readdirSync(dir);
  } catch {
    rmSync(claimPath, { force: true });
    return null;
  }
  for (const name of entries) {
    if (name === claimName) continue;
    const p = join(dir, name);
    let raw;
    try {
      raw = readFileSync(p, "utf8");
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      otherLive = true;
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      otherLive = true;
      continue;
    }
    if (isLockHolderAlive(parsed)) {
      otherLive = true;
    } else {
      rmSync(p, { force: true });
    }
  }
  if (otherLive) {
    rmSync(claimPath, { force: true });
    return null;
  }
  return () => {
    rmSync(claimPath, { force: true });
  };
}

/**
 * Takes the lock at `file`, or returns null while a live holder has it. The lock appears in one step (written
 * to a temporary name, then hard-linked into place), so a contender never reads half of it; one it cannot read
 * counts as held. A holder that died is taken over under a serialized reclaim mutex (`${file}.reclaim.d`) that
 * re-verifies the lock is still dead before atomically replacing it, preventing three-contender takeover races.
 * Release removes the lock only if it is still this one.
 */
export function acquireLock(file, holder) {
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmp = `${file}.${token}.tmp`;
  writeFileSync(
    tmp,
    JSON.stringify({ pid: process.pid, start: processStartTime(process.pid), token, holder, at: new Date().toISOString() }),
  );
  const makeRelease = () => () => {
    try {
      if (JSON.parse(readFileSync(file, "utf8")).token === token) rmSync(file, { force: true });
    } catch {}
  };
  try {
    for (let attempt = 0; attempt < 8; attempt++) {
      try {
        linkSync(tmp, file);
        return makeRelease();
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
        let held;
        try {
          held = JSON.parse(readFileSync(file, "utf8"));
        } catch (readErr) {
          if (readErr?.code === "ENOENT") continue;
          return null;
        }
        if (isLockHolderAlive(held)) return null;
        // R43 #6: Serialize stale-lock reclamation so a delayed contender can never rename/unlink a newly
        // acquired live lock and let a third contender acquire the same lock concurrently.
        const releaseReclaim = acquireReclaimMutex(`${file}.reclaim.d`, token);
        if (!releaseReclaim) {
          Atomics.wait(SLOT_SLEEP_BUF, 0, 0, 2 + (randomBytes(1)[0] % 5));
          continue;
        }
        try {
          let cur;
          try {
            cur = JSON.parse(readFileSync(file, "utf8"));
          } catch (readErr) {
            if (readErr?.code === "ENOENT") {
              try {
                linkSync(tmp, file);
                return makeRelease();
              } catch (linkErr) {
                if (linkErr?.code === "EEXIST") continue;
                throw linkErr;
              }
            }
            return null;
          }
          if (isLockHolderAlive(cur)) return null;
          renameSync(tmp, file);
          return makeRelease();
        } finally {
          releaseReclaim();
        }
      }
    }
    return null;
  } finally {
    rmSync(tmp, { force: true });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Scoring and reporting.

const isPending = (out, id) => {
  const f = join(out, "runs", id, "result.json");
  return !existsSync(f) || JSON.parse(readFileSync(f, "utf8")).placeholder === true;
};

/**
 * Runs jobs with at most `parallel` at once and never two of the same fixture at once (they share default ports).
 * `gate(job)` can hold a job back for outside reasons; held jobs are retried every 15 seconds.
 */
async function schedule(jobs, parallel, work, gate = () => true, stop = () => false, onError = null) {
  const queue = [...jobs];
  const busy = new Set();
  const running = new Set();
  return new Promise((resolveAll, rejectAll) => {
    let waiting = null;
    let gateErr = null;
    const pump = () => {
      if (stop() || gateErr) queue.length = 0;
      if (!queue.length && !running.size) {
        if (waiting) {
          clearTimeout(waiting);
          waiting = null;
        }
        if (gateErr) return rejectAll(gateErr);
        return resolveAll();
      }
      while (running.size < parallel) {
        if (stop() || gateErr) {
          queue.length = 0;
          break;
        }
        let i = -1;
        try {
          i = queue.findIndex((j) => !busy.has(j.fixture) && !stop() && gate(j));
        } catch (err) {
          queue.length = 0;
          if (waiting) {
            clearTimeout(waiting);
            waiting = null;
          }
          if (running.size === 0) return rejectAll(err);
          gateErr = err;
          return;
        }
        if (i === -1) {
          if (stop() || gateErr) {
            queue.length = 0;
            break;
          }
          if (queue.length && !waiting) waiting = setTimeout(() => ((waiting = null), pump()), 15_000);
          break;
        }
        const [job] = queue.splice(i, 1);
        busy.add(job.fixture);
        const p = work(job)
          .catch((err) => {
            console.error(`job ${job.fixture}/${job.agent ?? ""}/${job.arm ?? ""}/${job.n ?? job.id}: ${err.stack ?? err}`);
            onError?.(job, err);
          })
          .finally(() => {
            busy.delete(job.fixture);
            running.delete(p);
            pump();
          });
        running.add(p);
        if (stop() || gateErr) {
          queue.length = 0;
          break;
        }
      }
    };
    try {
      pump();
    } catch (err) {
      rejectAll(err);
    }
  });
}

/**
 * R25 #6 / R26 #6 / R27 #7 / R44 #10: Probes `<bin> --version` inside an isolated home/cwd/process group tagged
 * with a unique `RUN_TOKEN_ENV`, bounded by `timeoutMs`, and reuses `sweep` on both normal exit and timeout so
 * detached workers spawned between tree scans outside `cwd` are discovered and terminated.
 */
export async function probeVersion(bin, { cwd, env, timeoutMs = 5_000, procRoot = "/proc" }) {
  return new Promise((resolveProbe, rejectProbe) => {
    const runToken = randomBytes(12).toString("hex");
    const cwdIdentity = dirIdentity(cwd);
    let child;
    try {
      child = spawn(bin, ["--version"], {
        cwd,
        env: { ...env, [RUN_TOKEN_ENV]: runToken },
        detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      return resolveProbe(null);
    }
    const childStart = child.pid ? processStartTime(child.pid, procRoot) : null;
    const tree = child.pid ? trackTree(child.pid, 250, { procRoot, runToken }) : null;
    let out = "";
    let stdoutEnded = false;
    let done = false;
    let timedOut = false;
    child.stdout?.on("data", (chunk) => {
      if (out.length < 4096) out += chunk.toString("utf8");
    });
    child.stdout?.once("end", () => {
      stdoutEnded = true;
    });
    const finish = async (code, signal) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!timedOut && code === 0 && !signal && !stdoutEnded && child.stdout) {
        await new Promise((r) => {
          const t = setTimeout(r, 50);
          child.stdout.once("end", () => {
            clearTimeout(t);
            r();
          });
        });
      }
      if (child.pid) {
        if (timedOut) {
          const sigRes = safeSignalProcessGroup(child.pid, "SIGKILL", { start: childStart, runToken, tree, procRoot });
          if (sigRes.refused) {
            let extraRem = [];
            let extraDetails = [];
            const refusedEntries = sigRes.remainingDetails?.length
              ? sigRes.remainingDetails
              : [{ pid: child.pid, start: childStart ?? null }];
            try {
              await sweep(null, cwd, tree, {
                runToken,
                repoIdentity: cwdIdentity,
                retiredPgids: [child.pid],
                refusedPids: refusedEntries,
                procRoot,
              });
            } catch (sweepErr) {
              extraRem = sweepErr.remaining ?? [];
              extraDetails = sweepErr.remainingDetails ?? [];
            }
            const remaining = [...new Set([...(sigRes.remaining ?? []), ...extraRem])];
            const detailByKey = new Map();
            for (const d of [...(sigRes.remainingDetails ?? []), ...extraDetails]) {
              if (!d || !Number.isInteger(d.pid)) continue;
              const normStart = typeof d.start === "string" && d.start.length > 0 ? d.start : null;
              const key = `${d.pid}:${normStart ?? ""}`;
              const prev = detailByKey.get(key);
              if (!prev) {
                detailByKey.set(key, d.hadEnv ? { pid: d.pid, start: normStart, hadEnv: true } : { pid: d.pid, start: normStart });
              } else if (d.hadEnv) {
                prev.hadEnv = true;
              }
            }
            const refusedErr = new Error(
              `version probe cleanup refused to signal pid ${child.pid} (${sigRes.reason ?? "identity conflict"}); remaining: ${remaining.join(", ")}`,
            );
            refusedErr.remaining = remaining;
            refusedErr.remainingDetails = [...detailByKey.values()];
            refusedErr.refused = true;
            try {
              child.stdout?.destroy();
            } catch {}
            child.unref();
            rejectProbe(refusedErr);
            return;
          }
        }
        try {
          await sweep(child.pid, cwd, tree, { start: childStart, runToken, repoIdentity: cwdIdentity, procRoot });
        } catch (sweepErr) {
          try {
            child.stdout?.destroy();
          } catch {}
          rejectProbe(sweepErr);
          return;
        }
      } else {
        tree?.stop();
      }
      try {
        child.stdout?.destroy();
      } catch {}
      const trimmed = out.trim();
      resolveProbe(!timedOut && code === 0 && !signal && trimmed ? trimmed : null);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void finish(null, "SIGKILL");
    }, timeoutMs);
    child.on("error", () => {
      void finish(null, "ERR");
    });
    child.on("exit", (code, signal) => {
      void finish(code, signal);
    });
  });
}

function validateBatchConfig(prev, outLabel, cur) {
  const prevSet = prev.set ?? "v1";
  if (prevSet !== cur.set) {
    throw new UsageError(`${outLabel} is a batch of set ${prevSet}. Resume it with --set ${prevSet}, or start a new batch.`);
  }
  const mismatches = [];
  const cmp = (label, saved, current) => {
    if (saved !== undefined && saved !== current) {
      mismatches.push(`${label}: batch has ${JSON.stringify(saved)}, got ${JSON.stringify(current)}`);
    }
  };
  cmp("timeoutMin", prev.timeoutMin, cur.timeoutMin);
  cmp("maxBudgetUsd", prev.maxBudgetUsd, cur.maxBudgetUsd);
  cmp("claudeModel", prev.claudeModel, cur.claudeModel);
  cmp("claudeEffort", prev.claudeEffort ?? null, cur.claudeEffort ?? null);
  cmp("codexModel", prev.codexModel, cur.codexModel);
  cmp("codexEffort", prev.codexEffort ?? null, cur.codexEffort ?? null);
  // R32 S2: Normalize legacy `config.json` defaults (`codexSandbox` -> "bypass", `geminiModel` -> "default")
  // so resuming a pre-sandbox batch with `--codex-sandbox read-only` is rejected instead of mixing modes.
  cmp("codexSandbox", prev.codexSandbox ?? "bypass", cur.codexSandbox);
  cmp("geminiModel", prev.geminiModel ?? "default", cur.geminiModel);
  cmp("va", prev.va, cur.va);
  if (mismatches.length) {
    throw new UsageError(
      `${outLabel} was created with different experimental settings (${mismatches.join("; ")}). Resume with matching settings or start a new --out batch.`,
    );
  }
}

async function withConfigLock(out, fn, timeoutMs = 15_000) {
  const lockFile = join(out, "config.lock");
  const deadline = Date.now() + timeoutMs;
  let release = null;
  while (true) {
    release = acquireLock(lockFile, "config");
    if (release) break;
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${lockFile}`);
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  try {
    return fn();
  } finally {
    release();
  }
}

function writeJsonAtomic(filePath, obj) {
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + "\n");
  renameSync(tmp, filePath);
}

/**
 * R41 S1c: Atomically checks batch concurrency (`inFlight(out).length < parallel`), acquires the per-fixture lock,
 * and writes `runs/<id>/started` under a short-lived cross-process `locks/slots.lock` so concurrent runners on
 * different fixtures cannot both pass `inFlight < parallel` and exceed `--parallel`.
 * Returns `{ releaseFixture, startedFile }` on success or `null` when at capacity / locked.
 */
export function reserveRunSlot(out, job, parallel, authCheck = null) {
  const id = `${job.fixture}.${job.agent}.${job.arm}.${job.n}`;
  const locksDir = join(out, "locks");
  mkdirSync(locksDir, { recursive: true });
  const slotLockPath = join(locksDir, "slots.lock");
  let releaseSlotLock = null;
  for (let attempt = 0; attempt < 20; attempt++) {
    releaseSlotLock = acquireLock(slotLockPath, `gate ${id}`);
    if (releaseSlotLock) break;
    Atomics.wait(SLOT_SLEEP_BUF, 0, 0, 5);
  }
  if (!releaseSlotLock) return null;
  try {
    const active = inFlight(out);
    if (active.length >= parallel) return null;
    const releaseFixture = lockFixture(out, job.fixture, `run ${id}`);
    if (!releaseFixture) return null;
    const runDir = join(out, "runs", id);
    const startedFile = join(runDir, "started");
    try {
      // R67/R68 (Opus R66 F1, R67 F1): Close the simultaneous two-runner startup race under `slots.lock`. Once this
      // job holds its fixture lock, if another run of the same agent is already in flight, re-run the OAuth race
      // guard for the currently overlapping wave (one timeout + 5 min) so simultaneous runners cannot race on an
      // expiring single-use refresh token without falsely stopping a healthy single runner mid-batch.
      if (authCheck && active.length > 0) {
        const parsedActive = active.map((a) => ({ id: a, parsed: parseRunId(a) })).filter((x) => x.parsed);
        const otherSameAgent = parsedActive.filter((x) => x.id !== id && x.parsed.agent === job.agent);
        if (otherSameAgent.length > 0) {
          const pendingJobsByAgent = new Map([[job.agent, 1]]);
          const pendingFixtures = new Set([job.fixture]);
          const seenIds = new Set([id]);
          let totalPendingJobs = 1;
          for (const { id: activeId, parsed } of parsedActive) {
            if (seenIds.has(activeId)) continue;
            seenIds.add(activeId);
            pendingJobsByAgent.set(parsed.agent, (pendingJobsByAgent.get(parsed.agent) ?? 0) + 1);
            pendingFixtures.add(parsed.fixture);
            totalPendingJobs++;
          }
          checkBatchAuthCredentials([job.agent], {
            realHome: authCheck.realHome ?? homedir(),
            realEnv: authCheck.realEnv ?? process.env,
            parallel: Math.max(parallel, active.length + 1),
            pendingJobsByAgent,
            totalPendingJobs,
            pendingFixtureCount: pendingFixtures.size,
            timeoutMs: authCheck.timeoutMs ?? 30 * 60_000,
            nowMs: authCheck.nowMs ?? Date.now(),
          });
        }
      }
      mkdirSync(runDir, { recursive: true });
      writeJsonAtomic(startedFile, { pid: process.pid, start: processStartTime(process.pid), at: new Date().toISOString() });
    } catch (err) {
      releaseFixture();
      throw err;
    }
    return { releaseFixture, startedFile };
  } finally {
    releaseSlotLock();
  }
}

async function runCommand(values) {
  if (!values.out) throw new UsageError("run needs --out <dir> for results.");
  const set = loadSet(values.set);
  const out = resolve(values.out);
  const configPath = join(out, "config.json");
  const resumedSet = existsSync(configPath) ? (JSON.parse(readFileSync(configPath, "utf8")).set ?? "v1") : set.name;
  if (resumedSet !== set.name) {
    throw new UsageError(`${values.out} is a batch of set ${resumedSet}. Resume it with --set ${resumedSet}, or start a new batch.`);
  }
  const fixtures = pickFixtures(set, values.fixtures);
  const agents = parseCsvEnum(values.agents, SUPPORTED_AGENTS, "--agents");
  const arms = parseCsvEnum(values.arms, SUPPORTED_ARMS, "--arms");
  const runsCount = parsePositiveInt(values.runs, "--runs");
  const parallel = parsePositiveInt(values.parallel, "--parallel");
  const timeoutMin = parsePositiveNumber(values["timeout-min"], "--timeout-min");
  // R28 #12: Reject timeouts whose millisecond value overflows Node's 32-bit signed timer limit (2,147,483,647 ms),
  // which would otherwise clamp to 1 ms with a TimeoutOverflowWarning.
  const MAX_TIMEOUT_MS = 2_147_483_647;
  if (timeoutMin * 60_000 > MAX_TIMEOUT_MS) {
    throw new UsageError(`--timeout-min must be at most ${Math.floor(MAX_TIMEOUT_MS / 60_000)} minutes (got "${values["timeout-min"]}").`);
  }
  const maxBudget = parsePositiveNumber(values["max-budget-usd"], "--max-budget-usd");
  const codexSandbox = parseOptionalEnum(values["codex-sandbox"], CODEX_SANDBOX_MODES, "--codex-sandbox");
  const claudeEffort = parseOptionalEnum(values["claude-effort"], CLAUDE_EFFORT_LEVELS, "--claude-effort");
  const codexEffort = parseOptionalEnum(values["codex-effort"], CODEX_EFFORT_LEVELS, "--codex-effort");
  const claudeModel = parseOptionalNonEmpty(values["claude-model"], "--claude-model");
  const codexModel = parseOptionalNonEmpty(values["codex-model"], "--codex-model");
  const geminiModel = parseOptionalNonEmpty(values["gemini-model"], "--gemini-model");
  const vaArg = parseOptionalNonEmpty(values.va, "--va");

  const needsVa = arms.some((a) => armSpec(a).usesVa);
  const va = resolve(vaArg ?? join(here, "..", "..", "dist", "cli.js"));
  let vaIsFile = false;
  try {
    vaIsFile = statSync(va).isFile();
  } catch {}
  if ((needsVa || values.va !== undefined) && !vaIsFile) {
    throw new UsageError(`${va} is missing (or not a file). Run npm run build, or pass --va.`);
  }
  const batchSettings = {
    set: set.name,
    timeoutMin,
    maxBudgetUsd: maxBudget,
    claudeModel,
    claudeEffort: claudeEffort ?? null,
    codexModel: codexModel ?? "default",
    codexEffort: codexEffort ?? null,
    codexSandbox: codexSandbox ?? "bypass",
    geminiModel: geminiModel ?? "default",
    va,
  };
  // R30 S10: Fail fast before probing versions or creating directories if `config.json` already disagrees.
  if (existsSync(configPath)) {
    validateBatchConfig(JSON.parse(readFileSync(configPath, "utf8")), values.out, batchSettings);
  }
  // Rotate the agent and arm across fixtures, so arms start side by side and meet the same load.
  const cells = agents.flatMap((agent) => arms.map((arm) => ({ agent, arm })));
  const jobs = [];
  for (let n = 1; n <= runsCount; n++)
    for (const [i, fixture] of fixtures.entries())
      for (let k = 0; k < cells.length; k++) jobs.push({ fixture, ...cells[(i + k + n) % cells.length], n });
  // R63/R68 (Opus F2, R67 F2): Sync any refreshed OAuth credentials left behind by previously interrupted runs
  // across ALL fixtures before validating expiry or launching the next job on resume, remembering handled
  // unsyncable abandoned runs in this process so they warn at most once without mutating `authSyncedAt` on disk.
  const handledAbandonedAuth = new Map();
  await syncAbandonedAuthFiles(out, { handled: handledAbandonedAuth });
  // R62/R63/R67 (Opus F1, F4, F5, R66 F1): Fail fast before probing versions or creating directories when an expiring
  // OAuth credential would race across parallel workers (including runs already in flight from sibling runners on the
  // same `--out`) or has already expired without a refresh token.
  const pendingJobIds = new Set();
  const ownPendingJobsByAgent = new Map();
  const pendingJobsByAgent = new Map();
  const pendingFixtures = new Set();
  let totalPendingJobs = 0;
  for (const j of jobs) {
    const id = `${j.fixture}.${j.agent}.${j.arm}.${j.n}`;
    if (isPending(out, id)) {
      pendingJobIds.add(id);
      ownPendingJobsByAgent.set(j.agent, (ownPendingJobsByAgent.get(j.agent) ?? 0) + 1);
      pendingJobsByAgent.set(j.agent, (pendingJobsByAgent.get(j.agent) ?? 0) + 1);
      pendingFixtures.add(j.fixture);
      totalPendingJobs++;
    }
  }
  for (const activeId of inFlight(out)) {
    if (pendingJobIds.has(activeId)) continue;
    const parsed = parseRunId(activeId);
    if (!parsed) continue;
    pendingJobsByAgent.set(parsed.agent, (pendingJobsByAgent.get(parsed.agent) ?? 0) + 1);
    pendingFixtures.add(parsed.fixture);
    totalPendingJobs++;
  }
  const agentsWithOwnPending = agents.filter((a) => (ownPendingJobsByAgent.get(a) ?? 0) > 0);
  checkBatchAuthCredentials(agentsWithOwnPending, {
    realHome: homedir(),
    realEnv: process.env,
    parallel,
    pendingJobsByAgent,
    totalPendingJobs,
    pendingFixtureCount: pendingFixtures.size,
    timeoutMs: timeoutMin * 60_000,
  });
  const logs = join(homedir(), ".cache", "verifyanything-bench", "regression-logs", `${relative(dirname(out), out)}`);
  mkdirSync(join(out, "runs"), { recursive: true });
  mkdirSync(logs, { recursive: true });
  const ctx = {
    out,
    logs,
    va,
    skill: join(dirname(va), "..", "skill", "verify-anything"),
    timeoutMin,
    timeoutMs: timeoutMin * 60_000,
    claudeModel,
    claudeEffort,
    codexModel,
    codexEffort,
    codexSandbox,
    geminiModel,
    maxBudget,
    parallel,
    set: set.name,
  };
  let vaHead = null;
  try {
    vaHead = git(dirname(dirname(va)), "rev-parse", "HEAD");
  } catch {}
  // R25 #6 / R26 #6 / R27 #7 / R30 S5 / R47 #3: Probe ONLY the selected agents inside an isolated home/cwd/process
  // group with a bounded timeout, sweeping descendants on exit/timeout and verifying `probeRoot` (and probe home)
  // directory identities before unlocking or deleting them.
  const probeRoot = mkdtempSync(join(tmpdir(), "va-version-probe-"));
  const probeRootIdentity = dirIdentity(probeRoot);
  const probeSubdirIdentities = [];
  const expectedProbeEntries = new Set();
  let probeRootCleaned = false;
  const cleanupProbeRoot = ({ strict }) => {
    if (probeRootCleaned) return;
    if (!pathPresent(probeRoot)) {
      probeRootCleaned = true;
      if (strict) throw new Error(`version probe directory ${probeRoot} vanished during version check`);
      return;
    }
    if (!probeRootIdentity || !dirIdentityMatches(probeRoot, probeRootIdentity)) {
      probeRootCleaned = true;
      const msg = `refusing to remove version probe directory ${probeRoot}: symlinked or replaced`;
      if (strict) throw new Error(msg);
      console.error(msg);
      return;
    }
    for (const sub of probeSubdirIdentities) {
      if (pathPresent(sub.path) && !dirIdentityMatches(sub.path, sub.identity)) {
        probeRootCleaned = true;
        const msg = `refusing to remove version probe directory ${probeRoot}: subdirectory ${sub.path} was symlinked or replaced`;
        if (strict) throw new Error(msg);
        console.error(msg);
        return;
      }
    }
    chmodTreeWritable(probeRoot);
    rmSync(probeRoot, { recursive: true, force: true });
    probeRootCleaned = true;
  };
  const assertProbeRootIntact = () => {
    if (!probeRootIdentity || !dirIdentityMatches(probeRoot, probeRootIdentity)) {
      throw new Error(`version probe directory ${probeRoot} is missing, symlinked, or replaced`);
    }
    for (const sub of probeSubdirIdentities) {
      if (pathPresent(sub.path) && !dirIdentityMatches(sub.path, sub.identity)) {
        throw new Error(`version probe subdirectory ${sub.path} is symlinked or replaced`);
      }
    }
    // R49 #4: Reject any unexpected entry inside `probeRoot` (e.g. an earlier agent probe pre-creating `home-codex`
    // or `path-codex` with poisoned files) before creating or entering the next probe directory.
    const unexpected = readdirSync(probeRoot).filter((name) => !expectedProbeEntries.has(name));
    if (unexpected.length > 0) {
      throw new Error(`version probe directory ${probeRoot} contains unexpected entry(s): ${unexpected.join(", ")}`);
    }
  };
  const versions = { claude: null, codex: null, gemini: null, node: process.version };
  try {
    for (const a of agents) {
      // R48 #3 / R49 #4: Re-validate `probeRoot`, prior probe subdirectories, and absence of unexpected entries,
      // then require atomic non-recursive creation of `home-${a}` (and fresh `path-${a}`) before launching each probe.
      assertProbeRootIntact();
      const probeHomeName = `home-${a}`;
      const probeHome = join(probeRoot, probeHomeName);
      if (pathPresent(probeHome)) {
        throw new Error(`refusing to reuse pre-existing version probe home ${probeHome}`);
      }
      mkdirSync(probeHome);
      expectedProbeEntries.add(probeHomeName);
      const probeHomeId = dirIdentity(probeHome);
      if (probeHomeId) probeSubdirIdentities.push({ path: probeHome, identity: probeHomeId });
      const probeShadowName = `path-${a}`;
      const probeShadow = join(probeRoot, probeShadowName);
      if (pathPresent(probeShadow)) {
        throw new Error(`refusing to reuse pre-existing version probe path directory ${probeShadow}`);
      }
      const probeEnv = buildIsolatedEnv(process.env, probeHome, {
        agent: a,
        realHome: homedir(),
        shadowRoot: probeShadow,
      });
      if (pathPresent(probeShadow)) {
        expectedProbeEntries.add(probeShadowName);
        const probeShadowId = dirIdentity(probeShadow);
        if (probeShadowId) probeSubdirIdentities.push({ path: probeShadow, identity: probeShadowId });
      }
      versions[a] = await probeVersion(a, { cwd: probeHome, env: probeEnv, timeoutMs: 5_000 });
      assertProbeRootIntact();
    }
    cleanupProbeRoot({ strict: true });
  } finally {
    cleanupProbeRoot({ strict: false });
  }
  // R31 #2: Serialize `config.json` creation, re-validation, and resume updates under `config.lock` so concurrent
  // `run` processes racing on an empty `--out` directory cannot bypass S10 and mix incompatible settings.
  await withConfigLock(out, () => {
    if (existsSync(configPath)) {
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      validateBatchConfig(config, values.out, batchSettings);
      config.resumes = [
        ...(config.resumes ?? []),
        {
          at: new Date().toISOString(),
          parallel: ctx.parallel,
          va,
          versions,
          timeoutMin,
          maxBudgetUsd: ctx.maxBudget,
          claudeModel: ctx.claudeModel,
          claudeEffort: ctx.claudeEffort ?? null,
          codexModel: ctx.codexModel ?? "default",
          codexEffort: ctx.codexEffort ?? null,
          codexSandbox: ctx.codexSandbox ?? "bypass",
          geminiModel: ctx.geminiModel ?? "default",
          agents: agents.join(","),
          arms: arms.join(","),
        },
      ];
      writeJsonAtomic(configPath, config);
    } else {
      writeJsonAtomic(configPath, {
        set: set.name,
        prompt: PROMPT,
        va,
        vaHead,
        versions,
        skill: ctx.skill,
        timeoutMin,
        maxBudgetUsd: ctx.maxBudget,
        claudeModel: ctx.claudeModel,
        claudeEffort: ctx.claudeEffort,
        codexModel: ctx.codexModel ?? "default",
        codexEffort: ctx.codexEffort,
        codexSandbox: ctx.codexSandbox ?? "bypass",
        geminiModel: ctx.geminiModel ?? "default",
        runs: runsCount,
        fixtures,
        agents: agents.join(","),
        arms: arms.join(","),
        parallel,
        logs,
        startedAt: new Date().toISOString(),
      });
    }
  });
  const pending = jobs.filter((j) => isPending(out, `${j.fixture}.${j.agent}.${j.arm}.${j.n}`));
  // R41 S1c: Serialize concurrency check, fixture lock, and `started` reservation across runner processes via
  // `reserveRunSlot` so concurrent runners targeting different fixtures never exceed `--parallel`.
  const reserved = new Map();
  const slotAuthCheck = {
    realHome: homedir(),
    realEnv: process.env,
    timeoutMs: ctx.timeoutMs,
  };
  const gate = (job) => {
    const slot = reserveRunSlot(out, job, ctx.parallel, slotAuthCheck);
    if (!slot) return false;
    reserved.set(job, slot);
    return true;
  };
  console.log(`${pending.length} job(s) to run, at most ${ctx.parallel} at once (counting runs already in flight)`);
  await schedule(
    pending,
    ctx.parallel,
    async (job) => {
      const slot = reserved.get(job);
      try {
        // R39 S1c / R40 S1c: Recover any surviving detached verifiers from an interrupted scorer on this fixture
        // under the fixture lock before launching another agent that would share the fixture's default ports.
        // The concurrency slot is already reserved via `started` in `gate`, and the zero-candidate fast path
        // stays synchronous so synchronous setup failures still halt `schedule` immediately.
        if (fixtureRecoveryCandidates(out, job.fixture).length > 0) {
          await recoverFixtureVerifiers(out, job.fixture);
          if (ctx.stopped) {
            if (slot?.startedFile) rmSync(slot.startedFile, { force: true });
            return;
          }
        }
        // R67/R68 (Opus R66 F1, R67 F2): If a sibling runner on another fixture died while this runner waited for a
        // slot, stop its orphaned agent and sync any refreshed OAuth token to the host before `runOne` copies auth
        // files. Guarded by the synchronous candidate check (skipping runs already handled in this process) so the
        // zero-candidate fast path stays synchronous and unsyncable abandoned runs warn at most once per process.
        if (abandonedAuthSyncCandidates(out, handledAbandonedAuth).length > 0) {
          await syncAbandonedAuthFiles(out, { handled: handledAbandonedAuth });
          if (ctx.stopped) {
            if (slot?.startedFile) rmSync(slot.startedFile, { force: true });
            return;
          }
        }
        return await runOne(job, ctx, { slotReserved: true });
      } catch (err) {
        if (slot?.startedFile) rmSync(slot.startedFile, { force: true });
        throw err;
      } finally {
        slot?.releaseFixture?.();
        reserved.delete(job);
      }
    },
    gate,
    () => Boolean(ctx.stopped),
    (job, err) => {
      const id = `${job.fixture}.${job.agent}.${job.arm}.${job.n}`;
      rmSync(join(out, "runs", id, "started"), { force: true });
      ctx.stopped ??= `${id}: unexpected error (${String(err?.message ?? err)})`;
    },
  );
  if (ctx.stopped) {
    console.log(`\nStopped: ${ctx.stopped}. The runs in flight finished; the rest are still pending. Run the same command again to resume.`);
    process.exitCode = 3;
    return;
  }
  console.log(`\nAll runs finished. Score them with: node bench/regression/harness.mjs score ${values.out}`);
}

function hasStrandedQuarantine(runHome) {
  if (!runHome || typeof runHome !== "string") return false;
  const absHome = resolve(runHome);
  const homeParent = dirname(absHome);
  const quarantinePrefix = `${basename(absHome)}.scoring-hidden-`;
  try {
    return readdirSync(homeParent).some((name) => name.startsWith(quarantinePrefix));
  } catch {
    return false;
  }
}

function hasUnfinishedScoring(out, id, result) {
  const runDir = join(out, "runs", id);
  if (existsSync(join(runDir, "scoring-baseline.json"))) return true;
  if (existsSync(join(runDir, "scoring-verifier.json"))) return true;
  if (existsSync(join(runDir, "scoring-quarantine.json"))) return true;
  if (existsSync(join(runDir, "agent-process.json"))) return true;
  if (hasStrandedQuarantine(result?.runHome)) return true;
  return false;
}

function loadRuns(out) {
  const dir = join(out, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((d) => existsSync(join(dir, d, "result.json")))
    .sort()
    .map((d) => {
      const result = JSON.parse(readFileSync(join(dir, d, "result.json"), "utf8"));
      if (result.placeholder) return null;
      // R37 S2: Treat any pending scoring baseline, active verifier record, or stranded quarantine as unfinished
      // scoring even when an earlier `score.json` exists (e.g. an interrupted `--rescore`), so plain `score`
      // enforces recovery and `report`/`clean` ignore stale scores until recovery succeeds.
      const unfinishedScore = hasUnfinishedScoring(out, d, result);
      const scorePath = join(dir, d, "score.json");
      const score = !unfinishedScore && existsSync(scorePath) ? JSON.parse(readFileSync(scorePath, "utf8")) : null;
      return { ...result, score, unfinishedScore };
    })
    .filter(Boolean);
}

/**
 * One scorer per batch. Two at once would apply regressions to the same repo at the same time and restore each
 * other's patched files. Returns a release function, or null when a live scorer holds the lock.
 */
export function lockBatch(out, name = "score.lock", holder = "scorer") {
  const release = acquireLock(join(out, name), holder);
  if (release) process.on("exit", release);
  return release;
}

async function scoreCommand(out, values) {
  const lanes = parsePositiveInt(values.lanes, "--lanes");
  const onlyRaw = parseOptionalNonEmpty(values.only, "--only");
  const release = lockBatch(out);
  if (!release) {
    console.error(`Another scorer is working on ${out} (see score.lock). Stop it or wait for it to finish.`);
    process.exitCode = 2;
    return;
  }
  const only = onlyRaw ? new Set(onlyRaw.split(",").map((s) => s.trim()).filter(Boolean)) : null;
  const done = new Set();
  // SIGTERM finishes the repos in progress, so no regression is left applied, then stops.
  let stopping = false;
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      if (!stopping) console.log("stopping: finishing the repos in progress");
      stopping = true;
    });
  }
  // Hold the app's lock while scoring it, so no agent of the same app starts meanwhile: they would share its
  // default port.
  const releases = new Map();
  const gate = (r) => {
    const release = lockFixture(out, r.fixture, `score ${r.id}`);
    if (!release) return false;
    releases.set(r.id, release);
    return true;
  };
  let failed = 0;
  for (;;) {
    // R44 #12: Route ALL pending scoring runs (including ones whose finished repo disappeared) through `scoreRuns`
    // -> `scoreOne` so independently verified recovery records are always cleaned up under the fixture lock BEFORE
    // reporting the missing repo.
    const jobs = loadRuns(out).filter((r) => !done.has(r.id) && (!only || only.has(r.id)) && (values.rescore || !r.score));
    if (jobs.length) {
      console.log(`scoring ${jobs.length} run(s), up to ${lanes} fixtures at a time`);
      await scoreRuns(out, jobs, lanes, gate, () => stopping, (r) => releases.get(r.id)?.(), () => {
        failed++;
      });
      for (const r of jobs) done.add(r.id);
    }
    if (stopping) break;
    const pending = existsSync(join(out, "runs")) ? readdirSync(join(out, "runs")).filter((id) => isPending(out, id)) : [];
    if (!values.follow || pending.length === 0) break;
    for (let t = 0; t < 60 && !stopping; t++) await new Promise((r) => setTimeout(r, 1000));
  }
  if (failed > 0) {
    console.error(`${failed} scoring job(s) failed.`);
    process.exitCode = 1;
  }
}

async function scoreRuns(out, jobs, lanes, gate, stop, release, onError) {
  await schedule(
    jobs,
    lanes,
    async (r) => {
      try {
        await scoreOne(out, r);
      } finally {
        release(r);
      }
    },
    gate,
    stop,
    onError,
  );
}

function fixtureRecoveryCandidates(out, fixture, currentRun = null) {
  const candidates = loadRuns(out).filter((other) => other.fixture === fixture);
  if (currentRun && !candidates.some((other) => other.id === currentRun.id)) candidates.push(currentRun);
  const seenIds = new Set(candidates.map((other) => other.id));
  const outList = candidates.filter((other) => {
    if (other.id === currentRun?.id) return true;
    const runDir = join(out, "runs", other.id);
    return (
      existsSync(join(runDir, "scoring-verifier.json")) ||
      existsSync(join(runDir, "agent-process.json")) ||
      Boolean(other.unfinishedScore)
    );
  });
  // R43 #3: Also scan unfinished run directories (without `result.json`) that left an `agent-process.json` or
  // `scoring-verifier.json` recovery record when the harness was interrupted mid-run.
  const runsDir = join(out, "runs");
  if (existsSync(runsDir)) {
    for (const d of readdirSync(runsDir).sort()) {
      if (seenIds.has(d)) continue;
      const runDir = join(runsDir, d);
      const agentFile = join(runDir, "agent-process.json");
      const verifierFile = join(runDir, "scoring-verifier.json");
      const hasAgent = existsSync(agentFile);
      const hasVerifier = existsSync(verifierFile);
      if (!hasAgent && !hasVerifier) continue;
      let recFixture = d.split(".")[0];
      let rec = null;
      if (hasAgent) {
        try {
          rec = JSON.parse(readFileSync(agentFile, "utf8"));
          if (typeof rec?.fixture === "string" && rec.fixture) recFixture = rec.fixture;
        } catch {}
      }
      if (recFixture !== fixture) continue;
      outList.push({
        id: d,
        fixture: recFixture,
        repo: typeof rec?.repo === "string" ? rec.repo : null,
        base: typeof rec?.base === "string" ? rec.base : null,
        baseDev: rec?.baseDev ?? null,
        baseIno: rec?.baseIno ?? null,
        repoDev: rec?.repoDev ?? null,
        repoIno: rec?.repoIno ?? null,
      });
    }
  }
  return outList;
}

/**
 * R38 S1c / R39 S1c / R43 #1 & #3 / R44 #2, #6 & #7: Under the fixture lock, cleans up any surviving detached
 * verifier or interrupted agent process (including persisted verified `survivors`) recorded against ANY run of
 * the same fixture, requires complete saved directory identity before allowing incidental path discovery, and
 * removes verified abandoned base/home directories of unfinished agent runs before clearing `agent-process.json`.
 */
export async function recoverFixtureVerifiers(out, fixture, currentRun = null, { procRoot = "/proc" } = {}) {
  for (const other of fixtureRecoveryCandidates(out, fixture, currentRun)) {
    const runDir = join(out, "runs", other.id);
    const otherVerifierFile = join(runDir, "scoring-verifier.json");
    const otherAgentFile = join(runDir, "agent-process.json");
    const otherBaselineFile = join(runDir, "scoring-baseline.json");
    const otherResultFile = join(runDir, "result.json");
    const hasVerifierRecord = existsSync(otherVerifierFile);
    const hasAgentRecord = existsSync(otherAgentFile);
    const trackedPids = [];
    const runTokens = [];
    let repoPath = typeof other.repo === "string" && other.repo ? other.repo : null;
    let expectedIdentity = hasCompleteDirIdentity(other, "repoDev", "repoIno")
      ? { dev: other.repoDev, ino: other.repoIno }
      : null;
    let agentRec = null;

    const trackedByPid = new Map(); // pid -> { starts: Map<string, boolean>, nullHadEnv: boolean }
    const pushTracked = (pid, start, hadEnv = false) => {
      if (!Number.isInteger(pid) || pid <= 1) return;
      const normStart = typeof start === "string" && start.length > 0 ? start : null;
      const flag = hadEnv === true;
      let rec = trackedByPid.get(pid);
      if (!rec) {
        rec = { starts: new Map(), nullHadEnv: false };
        trackedByPid.set(pid, rec);
      }
      if (normStart) {
        rec.starts.set(normStart, Boolean(rec.starts.get(normStart) || flag));
      } else if (flag) {
        rec.nullHadEnv = true;
      }
    };
    const loadSurvivors = (rec) => {
      if (!Array.isArray(rec?.survivors)) return;
      for (const s of rec.survivors) {
        if (s && Number.isInteger(s.pid) && s.pid > 1) {
          pushTracked(s.pid, s.start, s.hadEnv === true);
        }
      }
    };

    if (hasVerifierRecord) {
      let v;
      try {
        v = JSON.parse(readFileSync(otherVerifierFile, "utf8"));
      } catch (err) {
        throw new Error(`cannot parse ${otherVerifierFile} during recovery (${err.message})`);
      }
      if (v && Number.isInteger(v.pid) && v.pid > 0) pushTracked(v.pid, v.start, v.hadEnv === true);
      if (v && typeof v.runToken === "string" && v.runToken) runTokens.push(v.runToken);
      if (Array.isArray(v?.runTokens)) {
        for (const t of v.runTokens) if (typeof t === "string" && t) runTokens.push(t);
      }
      loadSurvivors(v);
    }
    if (hasAgentRecord) {
      try {
        agentRec = JSON.parse(readFileSync(otherAgentFile, "utf8"));
      } catch (err) {
        throw new Error(`cannot parse ${otherAgentFile} during recovery (${err.message})`);
      }
      if (agentRec && Number.isInteger(agentRec.pid) && agentRec.pid > 0) {
        pushTracked(agentRec.pid, agentRec.start, agentRec.hadEnv === true);
      }
      if (agentRec && typeof agentRec.runToken === "string" && agentRec.runToken) runTokens.push(agentRec.runToken);
      if (Array.isArray(agentRec?.runTokens)) {
        for (const t of agentRec.runTokens) if (typeof t === "string" && t) runTokens.push(t);
      }
      loadSurvivors(agentRec);
      if (!repoPath && typeof agentRec?.repo === "string" && agentRec.repo) repoPath = agentRec.repo;
      if (!expectedIdentity && hasCompleteDirIdentity(agentRec, "repoDev", "repoIno")) {
        expectedIdentity = { dev: agentRec.repoDev, ino: agentRec.repoIno };
      }
    }
    for (const [pid, rec] of trackedByPid) {
      if (rec.starts.size === 0) {
        trackedPids.push(rec.nullHadEnv ? { pid, start: null, hadEnv: true } : { pid, start: null });
      } else {
        for (const [start, hadEnv] of rec.starts) {
          trackedPids.push(hadEnv || rec.nullHadEnv ? { pid, start, hadEnv: true } : { pid, start });
        }
      }
    }

    // R43 #1 / R44 #2: Require COMPLETE saved directory identity before trusting a baseline or allowing incidental
    // `processesUnder(targetDir)` discovery. An incomplete baseline (e.g. `{}`) falls back to the saved result or
    // agent identity, and missing/corrupt identity disables incidental discovery completely.
    let targetDir = null;
    let verifiedDirIdentity = null;
    if (repoPath) {
      let baselineCorrupt = false;
      let baselineIdentity = null;
      if (existsSync(otherBaselineFile)) {
        try {
          const savedBaseline = JSON.parse(readFileSync(otherBaselineFile, "utf8"));
          if (hasCompleteDirIdentity(savedBaseline, "repoDev", "repoIno")) {
            baselineIdentity = { dev: savedBaseline.repoDev, ino: savedBaseline.repoIno };
          }
        } catch {
          baselineCorrupt = true;
        }
      }
      if (!baselineCorrupt) {
        const candidateIdentity = baselineIdentity ?? expectedIdentity;
        if (
          candidateIdentity &&
          dirIdentityMatches(repoPath, candidateIdentity) &&
          (!expectedIdentity || dirIdentityMatches(repoPath, expectedIdentity))
        ) {
          targetDir = repoPath;
          verifiedDirIdentity = candidateIdentity;
        }
      }
    }

    const swept = await cleanupProcessesUnder(targetDir, {
      trackedPids,
      runTokens: [...new Set(runTokens)],
      dirIdentity: verifiedDirIdentity,
      procRoot,
    });
    if (swept.remaining.length > 0) {
      // R45 #5 / R57 #1: Persist independently verified `{ pid, start }` survivors (and preserve `hadEnv: true`
      // without inventing a `start` for already-tracked `start: null` PIDs) BEFORE throwing so a subsequent
      // recovery attempt cannot lose survivors or promote an unverified PID into a trusted start identity.
      const verifiedSurvivors = (swept.remainingDetails ?? []).filter(
        (s) =>
          s &&
          Number.isInteger(s.pid) &&
          s.pid > 1 &&
          ((typeof s.start === "string" && s.start.length > 0) || (s.hadEnv === true && trackedByPid.has(s.pid))),
      );
      if (verifiedSurvivors.length > 0) {
        mkdirSync(runDir, { recursive: true });
        const persistTarget = hasVerifierRecord ? otherVerifierFile : hasAgentRecord ? otherAgentFile : otherVerifierFile;
        persistSurvivors(persistTarget, verifiedSurvivors);
      }
      throw new Error(
        `cannot proceed on fixture ${fixture}: previous verifier/agent/repo processes (run ${other.id}) are still running (pids: ${swept.remaining.join(", ")})`,
      );
    }

    // R44 #7 / R45 #7: For an interrupted unfinished agent run (no completed `result.json`), remove its verified
    // abandoned `base` (including isolated `home` credentials and temporary repo) BEFORE clearing `agent-process.json`.
    // If abandoned-base validation fails, refuse deletion AND retain `agent-process.json` by throwing.
    if (hasAgentRecord && agentRec?.base && pathPresent(agentRec.base)) {
      let hasCompletedResult = false;
      if (existsSync(otherResultFile)) {
        try {
          hasCompletedResult = JSON.parse(readFileSync(otherResultFile, "utf8")).placeholder !== true;
        } catch {}
      }
      if (!hasCompletedResult) {
        const checkBase = verifyRunBaseForDeletion(agentRec);
        if (!checkBase.ok) {
          throw new Error(`cannot clean abandoned base ${agentRec.base} for ${other.id}: ${checkBase.reason}`);
        }
        const baseProcs = processesUnder(agentRec.base);
        if (baseProcs.length > 0) {
          throw new Error(
            `cannot clean abandoned base ${agentRec.base} for ${other.id}: processes still running (pids: ${baseProcs.join(", ")})`,
          );
        }
        // R63/R64 (Opus F2, F7): Sync any OAuth token refreshed inside the abandoned run's home BEFORE deleting `base`
        // (unless `syncAbandonedAuthFiles` already synced it on an earlier resume).
        if (!agentRec.authSyncedAt && Array.isArray(agentRec.authSync) && agentRec.authSync.length > 0) {
          try {
            await syncRefreshedAuthFiles(agentRec.authSync, { runBaseRec: agentRec });
          } catch (syncErr) {
            console.error(`${other.id}: warning: could not sync abandoned auth credentials (${syncErr.message})`);
          }
        }
        chmodTreeWritable(agentRec.base);
        rmSync(agentRec.base, { recursive: true, force: true });
      }
    }

    rmSync(otherVerifierFile, { force: true });
    rmSync(otherAgentFile, { force: true });
  }
}

async function scoreOne(out, r) {
  // Always score `./verify.sh` WITHOUT `va` on PATH AND with the run's isolated agent home hidden so even
  // hardcoded absolute paths to the managed `va` launcher fail during scoring (testing standalone portability).
  const stripPath = [r.pathPrefix, r.runHome ? managedBinDir(r.runHome) : null].filter(Boolean);
  let shadowRoot = null;
  let shadowRootIdentity = null;
  let shadowCleaned = false;
  let absHome = null;
  let hiddenHome = null;
  let hiddenHomeOrigMode = null;
  let hiddenParentIdentity = null;
  let hiddenHomeIdentity = null;
  const savedBaseIdentity = hasCompleteDirIdentity(r, "baseDev", "baseIno")
    ? { dev: r.baseDev, ino: r.baseIno }
    : null;
  let repoIdentity = hasCompleteDirIdentity(r, "repoDev", "repoIno") ? { dev: r.repoDev, ino: r.repoIno } : null;
  const runDir = join(out, "runs", r.id);
  const baselineFile = join(runDir, "scoring-baseline.json");
  const verifierFile = join(runDir, "scoring-verifier.json");
  const quarantineFile = join(runDir, "scoring-quarantine.json");
  const cleanupShadowRoot = ({ strict }) => {
    if (shadowCleaned || !shadowRoot) return;
    // R46 #4: Verify the scoring scratch directory's original `(dev, ino)` identity before chmodding or deleting
    // it, on BOTH normal completion and `finally` error cleanup paths.
    if (!pathPresent(shadowRoot)) {
      shadowCleaned = true;
      if (strict) {
        throw new Error(`scoring scratch directory ${shadowRoot} vanished during verification`);
      }
      return;
    }
    if (!shadowRootIdentity || !dirIdentityMatches(shadowRoot, shadowRootIdentity)) {
      shadowCleaned = true;
      const msg = `refusing to remove scoring scratch directory ${shadowRoot}: symlinked or replaced`;
      if (strict) throw new Error(msg);
      console.error(`${r.id}: ${msg}`);
      return;
    }
    // R48 #1: Verify `r.repo`, saved `r.base`, and quarantine restoration before recursively deleting `shadowRoot`
    // (which contains scoring `$HOME`), so a verifier moving the original repo, base, or quarantined home into
    // `$HOME/...` cannot trick normal or `finally` cleanup into deleting relocated run state.
    if (repoIdentity && !dirIdentityMatches(r.repo, repoIdentity)) {
      shadowCleaned = true;
      const msg = `refusing to remove scoring scratch directory ${shadowRoot}: repo ${r.repo} no longer matches its original identity`;
      if (strict) throw new Error(msg);
      console.error(`${r.id}: ${msg}`);
      return;
    }
    if (savedBaseIdentity && !dirIdentityMatches(r.base, savedBaseIdentity)) {
      shadowCleaned = true;
      const msg = `refusing to remove scoring scratch directory ${shadowRoot}: base ${r.base} no longer matches its original identity`;
      if (strict) throw new Error(msg);
      console.error(`${r.id}: ${msg}`);
      return;
    }
    if (hiddenHome) {
      shadowCleaned = true;
      const msg = `refusing to remove scoring scratch directory ${shadowRoot}: quarantined home ${hiddenHome} was not restored`;
      if (strict) throw new Error(msg);
      console.error(`${r.id}: ${msg}`);
      return;
    }
    chmodTreeWritable(shadowRoot);
    rmSync(shadowRoot, { recursive: true, force: true });
    shadowCleaned = true;
  };
  const restoreQuarantinedHome = () => {
    if (!hiddenHome || !absHome) return;
    // R34 #2 / R45 #3 / R46 #3: Verify BOTH the parent (`base`) directory identity AND the quarantined `hiddenHome`
    // directory identity BEFORE removing any `absHome` or restoring, so a verifier that replaced `base` or
    // `hiddenHome` can never trick error recovery into deleting a replacement home or adopting a forged quarantine.
    if (!hiddenParentIdentity || !dirIdentityMatches(dirname(absHome), hiddenParentIdentity)) {
      throw new Error(`refusing to restore quarantined home ${absHome}: parent directory is missing, symlinked, or replaced`);
    }
    if (!hiddenHomeIdentity || !dirIdentityMatches(hiddenHome, hiddenHomeIdentity)) {
      throw new Error(`refusing to restore quarantined home ${absHome}: quarantined directory ${hiddenHome} is missing, symlinked, or replaced`);
    }
    let absHomeLst = null;
    try {
      absHomeLst = lstatSync(absHome);
    } catch (err) {
      if (err?.code !== "ENOENT") throw err;
    }
    if (absHomeLst !== null) {
      // R47 #2: Never recursively delete whatever occupies `absHome` if `r.repo` no longer matches its original
      // identity (e.g. a verifier moved `repo` to `../home` or `../home/sub`) or if `absHome` IS the repo inode.
      if (repoIdentity && !dirIdentityMatches(r.repo, repoIdentity)) {
        throw new Error(
          `refusing to delete ${absHome} during quarantine restore: repo ${r.repo} no longer matches its original identity`,
        );
      }
      if (repoIdentity && absHomeLst.dev === repoIdentity.dev && absHomeLst.ino === repoIdentity.ino) {
        throw new Error(
          `refusing to delete ${absHome} during quarantine restore: ${absHome} matches the original repo identity`,
        );
      }
      chmodTreeWritable(absHome);
      rmSync(absHome, { recursive: true, force: true });
    }
    if (process.platform !== "win32" && hiddenHomeOrigMode !== null) {
      chmodSync(hiddenHome, hiddenHomeOrigMode);
    }
    renameSync(hiddenHome, absHome);
    rmSync(quarantineFile, { force: true });
    hiddenHome = null;
    hiddenHomeIdentity = null;
    hiddenParentIdentity = null;
  };
  const set = loadSet(r.set ?? "v1");
  try {
    // R37 S1 / R38 S1c / R44 #12: Clean up any surviving detached verifier/agent processes across ALL unfinished
    // runs of this fixture under the fixture lock BEFORE checking whether `r.repo` exists or reading files.
    await recoverFixtureVerifiers(out, r.fixture, r);
    if (typeof r.repo !== "string" || !r.repo || !existsSync(r.repo)) {
      throw new Error(`${r.id}: the finished repo ${r.repo} is gone; it cannot be scored.`);
    }
    // R36 S2 / R42 S1f / R44 #2 / R45 #8 / R46 #8 / R47 #4 & #7 / R48 #4: Validate saved base + repo identities,
    // full saved baseline structure, AND read-only pre-cache product accessibility/equality (on BOTH first scoring
    // and retry!) BEFORE clearing Python bytecode caches, quarantining home, or creating scratch dirs.
    const hadSavedBaseline = existsSync(baselineFile);
    const savedBaseline = hadSavedBaseline ? JSON.parse(readFileSync(baselineFile, "utf8")) : null;
    if (savedBaseIdentity) {
      if (typeof r.base !== "string" || !r.base || !dirIdentityMatches(r.base, savedBaseIdentity)) {
        throw new Error(`refusing to score ${r.id}: base directory ${r.base} is missing, symlinked, or replaced`);
      }
    }
    if (hasCompleteDirIdentity(r, "repoDev", "repoIno")) {
      assertRepoRootMatches(r.repo, r);
    }
    if (hadSavedBaseline) {
      if (hasCompleteDirIdentity(savedBaseline, "repoDev", "repoIno")) {
        assertRepoRootMatches(r.repo, savedBaseline);
      }
      if (!isValidSavedBaseline(savedBaseline)) {
        throw new Error(`incomplete or invalid scoring baseline in ${baselineFile}; inspect and restore ${r.repo} before rescoring`);
      }
    }
    const verifiedRepoLst = assertRepoRootMatches(r.repo, repoIdentity ? { repoDev: repoIdentity.dev, repoIno: repoIdentity.ino } : null);
    if (!repoIdentity) repoIdentity = { dev: verifiedRepoLst.dev, ino: verifiedRepoLst.ino };
    const preCacheBaseline = productTreeFingerprint(r.repo, r.fixture, set);
    if (preCacheBaseline.inaccessible) {
      if (hadSavedBaseline) {
        throw new Error(
          `interrupted scoring left an inaccessible product tree in ${r.repo} (cannot match ${baselineFile}); restore the clean fixture before rescoring`,
        );
      }
      throw new Error(
        `cannot snapshot product files in ${r.repo}: inaccessible path(s): ${(preCacheBaseline.inaccessiblePaths ?? []).join(", ")}`,
      );
    }
    if (hadSavedBaseline && JSON.stringify(preCacheBaseline) !== JSON.stringify(savedBaseline)) {
      throw new Error(
        `interrupted scoring left a modified product tree in ${r.repo} (differs from ${baselineFile}); restore the clean fixture before rescoring`,
      );
    }
    // R33 S7 / R34 #1 / R35 S1 / R35 S2 / R36 S2a / R46 #3 / R50 #3: Inspect and validate persisted quarantine state
    // and `runHome` read-only BEFORE `clearPythonBytecodeCaches(r.repo)` or creating scratch dirs, so a scoring retry
    // after a verifier relocated the quarantined home into `src/__pycache__` or `repo/old-home` never deletes `.pyc`
    // files or directories inside the relocated home before rejecting the unfinished quarantine record.
    let quarantinePlan = null;
    if (r.runHome) {
      absHome = resolve(r.runHome);
      const absRepo = resolve(r.repo);
      let homeLst = null;
      try {
        homeLst = lstatSync(absHome);
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw new Error(`cannot inspect runHome ${absHome} before scoring: ${err.message}`);
        }
      }
      const homeParent = dirname(absHome);
      const quarantinePrefix = `${basename(absHome)}.scoring-hidden-`;
      let stranded = [];
      try {
        stranded = readdirSync(homeParent).filter((name) => name.startsWith(quarantinePrefix)).sort();
      } catch (err) {
        if (err?.code !== "ENOENT") {
          throw new Error(`cannot inspect parent of runHome ${absHome} before scoring: ${err.message}`);
        }
      }
      const hasQuarantineRecord = existsSync(quarantineFile);
      let savedQuarantine = null;
      if (hasQuarantineRecord) {
        try {
          savedQuarantine = JSON.parse(readFileSync(quarantineFile, "utf8"));
        } catch (err) {
          throw new Error(`cannot parse ${quarantineFile} before scoring: ${err.message}`);
        }
      }
      if (stranded.length > 0) {
        if (stranded.length > 1 || homeLst !== null || !hadSavedBaseline || !hasQuarantineRecord) {
          throw new Error(
            `unfinished quarantine found for ${absHome} (${stranded.join(", ")}); inspect and restore ${absHome} before rescoring`,
          );
        }
        const strandedPath = join(homeParent, stranded[0]);
        let sLst;
        try {
          sLst = lstatSync(strandedPath);
        } catch (err) {
          throw new Error(`cannot inspect stranded quarantine ${strandedPath}: ${err.message}`);
        }
        if (sLst.isSymbolicLink() || !sLst.isDirectory()) {
          throw new Error(
            `unfinished quarantine ${strandedPath} is not a directory; inspect and restore ${absHome} before rescoring`,
          );
        }
        const qValid =
          savedQuarantine &&
          typeof savedQuarantine === "object" &&
          !Array.isArray(savedQuarantine) &&
          typeof savedQuarantine.absHome === "string" &&
          resolve(savedQuarantine.absHome) === absHome &&
          typeof savedQuarantine.hiddenHome === "string" &&
          resolve(savedQuarantine.hiddenHome) === resolve(strandedPath) &&
          hasCompleteDirIdentity(savedQuarantine, "parentDev", "parentIno") &&
          hasCompleteDirIdentity(savedQuarantine, "homeDev", "homeIno") &&
          dirIdentityMatches(homeParent, { dev: savedQuarantine.parentDev, ino: savedQuarantine.parentIno }) &&
          sLst.dev === savedQuarantine.homeDev &&
          sLst.ino === savedQuarantine.homeIno;
        if (!qValid) {
          throw new Error(
            `unfinished quarantine identity mismatch for ${absHome} (${stranded[0]}); inspect and restore ${absHome} before rescoring`,
          );
        }
        const modeMatch = /^.*\.scoring-hidden-([0-7]{1,4})-\d+-[0-9a-f]+$/.exec(stranded[0]);
        const origMode =
          Number.isInteger(savedQuarantine.origMode) && savedQuarantine.origMode >= 0 && savedQuarantine.origMode <= 0o7777
            ? savedQuarantine.origMode
            : modeMatch
              ? Number.parseInt(modeMatch[1], 8)
              : 0o700;
        quarantinePlan = {
          kind: "stranded",
          strandedPath,
          origMode,
          parentIdentity: { dev: savedQuarantine.parentDev, ino: savedQuarantine.parentIno },
          homeIdentity: { dev: savedQuarantine.homeDev, ino: savedQuarantine.homeIno },
        };
      } else {
        if (hasQuarantineRecord) {
          // Only tolerate a pre-existing quarantine record without a stranded directory if the original `home`
          // itself is still in place with exact matching parent + home identities (crash between write & rename).
          const preRenameMatches =
            homeLst !== null &&
            !homeLst.isSymbolicLink() &&
            homeLst.isDirectory() &&
            savedQuarantine &&
            typeof savedQuarantine === "object" &&
            !Array.isArray(savedQuarantine) &&
            typeof savedQuarantine.absHome === "string" &&
            resolve(savedQuarantine.absHome) === absHome &&
            hasCompleteDirIdentity(savedQuarantine, "parentDev", "parentIno") &&
            hasCompleteDirIdentity(savedQuarantine, "homeDev", "homeIno") &&
            dirIdentityMatches(homeParent, { dev: savedQuarantine.parentDev, ino: savedQuarantine.parentIno }) &&
            homeLst.dev === savedQuarantine.homeDev &&
            homeLst.ino === savedQuarantine.homeIno &&
            (typeof savedQuarantine.hiddenHome !== "string" || !pathPresent(savedQuarantine.hiddenHome));
          if (!preRenameMatches) {
            throw new Error(
              `unfinished quarantine record ${quarantineFile} does not match ${absHome}; inspect and restore ${absHome} before rescoring`,
            );
          }
        }
        if (homeLst !== null) {
          if (homeLst.isSymbolicLink() || !homeLst.isDirectory()) {
            throw new Error(`refusing to quarantine symlinked or non-directory runHome ${absHome}`);
          }
          if (absHome === absRepo || absHome.startsWith(absRepo + sep)) {
            throw new Error(`cannot quarantine runHome ${absHome} inside repo ${absRepo}`);
          }
          const parentId = dirIdentity(homeParent);
          if (!parentId) {
            throw new Error(`cannot verify parent directory identity of runHome ${absHome} before scoring`);
          }
          quarantinePlan = { kind: "fresh", homeLst, parentId };
        }
      }
    } else if (existsSync(quarantineFile)) {
      throw new Error(`unexpected quarantine record ${quarantineFile} without runHome; inspect before rescoring`);
    }
    shadowRoot = mkdtempSync(join(tmpdir(), "va-score-path-"));
    shadowRootIdentity = dirIdentity(shadowRoot);
    clearPythonBytecodeCaches(r.repo);
    const currentBaseline = productTreeFingerprint(r.repo, r.fixture, set);
    if (savedBaseline) {
      if (currentBaseline.inaccessible || JSON.stringify(currentBaseline) !== JSON.stringify(savedBaseline)) {
        throw new Error(
          `interrupted scoring left a modified product tree in ${r.repo} (differs from ${baselineFile}); restore the clean fixture before rescoring`,
        );
      }
    }
    if (quarantinePlan?.kind === "stranded") {
      hiddenHomeOrigMode = quarantinePlan.origMode;
      hiddenParentIdentity = quarantinePlan.parentIdentity;
      hiddenHomeIdentity = quarantinePlan.homeIdentity;
      hiddenHome = quarantinePlan.strandedPath;
      if (process.platform !== "win32") {
        try {
          chmodSync(hiddenHome, 0o000);
        } catch (err) {
          throw new Error(`cannot keep stranded runHome ${hiddenHome} quarantined during scoring: ${err.message}`);
        }
      }
    } else {
      if (!hadSavedBaseline && !currentBaseline.inaccessible) {
        writeJsonAtomic(baselineFile, currentBaseline);
      }
      if (quarantinePlan?.kind === "fresh") {
        const { homeLst, parentId } = quarantinePlan;
        const origMode = process.platform !== "win32" ? homeLst.mode & 0o7777 : 0o700;
        const dst = `${absHome}.scoring-hidden-${origMode.toString(8).padStart(4, "0")}-${process.pid}-${randomBytes(4).toString("hex")}`;
        try {
          writeJsonAtomic(quarantineFile, {
            absHome,
            hiddenHome: dst,
            parentDev: parentId.dev,
            parentIno: parentId.ino,
            homeDev: homeLst.dev,
            homeIno: homeLst.ino,
            origMode,
          });
          hiddenParentIdentity = parentId;
          hiddenHomeIdentity = { dev: homeLst.dev, ino: homeLst.ino };
          hiddenHomeOrigMode = process.platform !== "win32" ? origMode : null;
          renameSync(absHome, dst);
          hiddenHome = dst;
          if (process.platform !== "win32") chmodSync(hiddenHome, 0o000);
        } catch (err) {
          if (!hiddenHome && !pathPresent(dst) && dirIdentityMatches(absHome, { dev: homeLst.dev, ino: homeLst.ino })) {
            rmSync(quarantineFile, { force: true });
          }
          throw new Error(`cannot quarantine runHome ${absHome} during scoring: ${err.message}`);
        }
      }
    }
    const env = buildScoringEnv(process.env, { realHome: homedir(), stripPath, shadowRoot });
    const t0 = Date.now();
    const s = await scoreInPlace(r.repo, r.fixture, {
      set: r.set ?? "v1",
      env,
      base: savedBaseIdentity ? r.base : null,
      baseIdentity: savedBaseIdentity,
      quarantinePath: hiddenHome,
      quarantineIdentity: hiddenHomeIdentity,
      quarantineParentPath: hiddenHome && absHome ? dirname(absHome) : null,
      quarantineParentIdentity: hiddenHome ? hiddenParentIdentity : null,
      onVerifySpawn: (info) => writeJsonAtomic(verifierFile, info),
      onVerifyExit: () => rmSync(verifierFile, { force: true }),
      onVerifyCleanupFailed: ({ survivors, runToken }) => persistSurvivors(verifierFile, survivors, { runToken }),
      log: (m) => console.log(`  ${r.id} ${m}`),
    });
    const tails = [...s.cleanTails, ...s.regressions.map((x) => x.tail ?? ""), s.after.tail].join("\n");
    const score = {
      scoredAt: new Date().toISOString(),
      scoreMs: Date.now() - t0,
      ...s,
      portConflict: Boolean(s.portConflict) || PORT_CONFLICT.test(tails),
    };
    // R29 #8 / R34 #2 / R36 S2 / R37 S2 / R46 #4 / R47 #7: Verify saved base identity, restore quarantined
    // `runHome`, and remove verified `shadowRoot` BEFORE atomically writing `score.json`, then clear
    // `scoring-baseline.json`, `scoring-verifier.json`, and `scoring-quarantine.json` last.
    if (hasCompleteDirIdentity(r, "baseDev", "baseIno")) {
      if (typeof r.base !== "string" || !r.base || !dirIdentityMatches(r.base, { dev: r.baseDev, ino: r.baseIno })) {
        throw new Error(`refusing to publish score for ${r.id}: base directory ${r.base} is missing, symlinked, or replaced`);
      }
    }
    restoreQuarantinedHome();
    cleanupShadowRoot({ strict: true });
    writeJsonAtomic(join(runDir, "score.json"), score);
    rmSync(baselineFile, { force: true });
    rmSync(verifierFile, { force: true });
    rmSync(quarantineFile, { force: true });
    console.log(
      `scored ${r.id}: clean ${s.tally.clean}, caught ${s.tally.caught}/${s.tally.scored}` +
        `${s.tally.caughtByTimeout ? ` (${s.tally.caughtByTimeout} timeout)` : ""}` +
        `${s.tally.notApplied ? `, ${s.tally.notApplied} did not apply` : ""}` +
        `${s.tally.tampered ? `, ${s.tally.tampered} tampered` : ""}` +
        `${score.portConflict ? " (port conflict seen: rescore alone)" : ""}`,
    );
  } finally {
    if (hiddenHome) {
      try {
        restoreQuarantinedHome();
      } catch {}
    }
    cleanupShadowRoot({ strict: false });
  }
}

const pct = (a, b) => (b ? `${Math.round((100 * a) / b)}%` : "n/a");
const cell = (x) => (x ? `${x.caught}/${x.scored} (${pct(x.caught, x.scored)})` : "n/a");
// R22 #6: Divide per-run token means by observed run count (not total group size) and annotate partial coverage.
const fmtK = (sum, count, total = count) => {
  if (sum == null || !count) return "n/a";
  const mean = `${Math.round(sum / count / 1000)}k`;
  return count < total ? `${mean} (${count}/${total})` : mean;
};
const fmtSum = (sum, count, total = count) => {
  if (sum == null || !count) return "n/a";
  return count < total ? `${sum} (${count}/${total})` : String(sum);
};
const fmtCost = (sum, count, total = count) => {
  if (sum == null || !count) return "n/a";
  const label = `$${sum.toFixed(2)}`;
  return count < total ? `${label} (${count}/${total})` : label;
};

/** The set a batch ran on: from its config.json, else from its runs. Batches made before sets existed are v1. */
export function batchSet(out) {
  try {
    const config = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
    if (config.set) return config.set;
  } catch {}
  return loadRuns(out).find((r) => r.set)?.set ?? "v1";
}

function normalizeTally(score) {
  const clean = score.tally?.clean ?? classifyClean(score.cleanOutcomes ?? []);
  const regs = score.regressions ?? [];
  const ok = clean === "ok";
  const applied = regs.filter((x) => isApplied(x));
  const notApplied = regs.filter((x) => !x.applied).length;
  const tampered = regs.filter((x) => isTampered(x)).length;
  const rawCaught = regs.filter((x) => regressionCaught(x));
  return {
    ...score.tally,
    clean,
    falseAlarm: !ok,
    scored: regs.length,
    appliedScored: applied.length,
    notApplied,
    tampered,
    caught: ok ? rawCaught.length : 0,
    caughtByFail: ok ? rawCaught.filter((x) => x.outcome === "fail").length : 0,
    caughtByTimeout: ok ? rawCaught.filter((x) => x.outcome === "timeout").length : 0,
    rawCaught: rawCaught.length,
    caughtIds: ok ? rawCaught.map((x) => x.id) : [],
  };
}

function orderedArms(repos, label) {
  const present = [...new Set(repos.map((r) => r.arm))];
  const canonical = ["cli-skill", "mcp-skill", "with", "without"];
  const order = [...canonical, ...canonical.map((a) => `${a} ${label}`)];
  return present.sort((a, b) => {
    const ia = order.indexOf(a);
    const ib = order.indexOf(b);
    if (ia !== -1 && ib !== -1) return ia - ib;
    if (ia !== -1) return -1;
    if (ib !== -1) return 1;
    return a.localeCompare(b);
  });
}

function reportCommand(out, values) {
  const baselineArg = parseOptionalNonEmpty(values.baseline, "--baseline");
  const baselineLabel = parseOptionalNonEmpty(values["baseline-label"], "--baseline-label");
  const set = loadSet(batchSet(out));
  if (baselineArg && batchSet(resolve(baselineArg)) !== set.name) {
    console.error(`${baselineArg} is a batch of set ${batchSet(resolve(baselineArg))}, and ${out} of set ${set.name}. Compare batches of one set.`);
    process.exitCode = 2;
    return;
  }
  const { meta } = set;
  const runs = loadRuns(out).filter((r) => r.score);
  const asRepo = (r) => ({ ...r, tally: normalizeTally(r.score), regressions: r.score.regressions, cleanMs: r.score.cleanMs?.length ? Math.max(...r.score.cleanMs) : null });
  // A baseline batch (for example an earlier version's runs) joins as its own arms, named "<arm> <label>".
  const label = baselineLabel ?? "baseline";
  const baseline = baselineArg ? loadRuns(resolve(baselineArg)).filter((r) => r.score).map((r) => ({ ...asRepo(r), arm: `${r.arm} ${label}`, baseline: true })) : [];
  const own = runs.map(asRepo);
  const repos = [...own, ...baseline];
  const lines = [];
  const p = (s = "") => lines.push(s);
  const unscored = loadRuns(out).filter((r) => !r.score).length;
  if (set.name !== "v1") p(`Fixture set: ${set.name}`);
  p(`Scored runs: ${own.length}${unscored ? ` (${unscored} not scored yet)` : ""}${baseline.length ? `, compared with ${baseline.length} ${label} runs` : ""}`);
  p();
  const rows = summarize(repos, meta);
  p("| Agent / arm | Repos | Caught | Code-visible | Runtime-only | False alarms | Caught on green repos | Product changed | Checks proven / registered | Median wall | Median turns | Cost |");
  p("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  // The same repos with the false alarms left out: how good the checks are when they can be used at all.
  const green = Object.fromEntries(summarize(repos.filter((x) => x.tally.clean === "ok"), meta).map((x) => [x.group, x]));
  for (const r of rows) {
    const cost =
      r.costUsd != null
        ? fmtCost(r.costUsd, r.costUsdCount ?? r.repos, r.repos)
        : r.uncachedInputTokens != null && r.cachedInputTokens != null
          ? `${fmtK(r.uncachedInputTokens, r.uncachedInputTokensCount ?? r.repos, r.repos)} uncached + ${fmtK(r.cachedInputTokens, r.cachedInputTokensCount ?? r.repos, r.repos)} cached / ${fmtK(r.outputTokens, r.outputTokensCount ?? r.repos, r.repos)} out per run`
          : r.inputTokens != null
            ? `${fmtK(r.inputTokens, r.inputTokensCount ?? r.repos, r.repos)} input tokens per run`
            : "n/a";
    p(`| ${r.group} | ${r.repos} | ${cell(r)} | ${cell(r.byKind.code)} | ${cell(r.byKind.runtime)} | ${r.falseAlarms}/${r.repos} | ${cell(green[r.group])} | ${r.productChanged}/${r.repos} | ${r.checksProven}/${r.checks} | ${r.medianWallS ?? "n/a"} s | ${r.medianTurns ?? "n/a"} | ${cost} |`);
  }
  p();
  // Pairwise arm diffs per agent, with 95% bootstrap intervals over repos within each fixture.
  // Uses frozen denominators and regressionCaught so patch conflicts and tampered runs cannot inflate catch rates.
  const byKindCount = (kind) => (r) => {
    const xs = r.regressions.filter((x) => !kind || meta[r.fixture]?.[x.id]?.kind === kind);
    return { caught: r.tally.clean === "ok" ? xs.filter((x) => regressionCaught(x)).length : 0, scored: xs.length };
  };
  const signed = (x) => `${x >= 0 ? "+" : "−"}${Math.abs(Math.round(100 * x))}`;
  const agentsSeen = [...new Set(repos.map((r) => r.agent))].sort();
  // "Green repos only" leaves the false alarms out of both sides: how the checks compare when they can be used.
  const isGreen = (r) => r.tally.clean === "ok";
  const diffCells = (xs, ys) => {
    const fmt = (a, b, kind) => {
      if (!a.length || !b.length) return "n/a";
      const d = bootstrapDiff(a, b, { count: byKindCount(kind) });
      if (d.diff === null || d.low === null || d.high === null) return "n/a";
      const total = d.sharedFixtures.length + d.droppedFixtures.length;
      const scope = d.droppedFixtures.length ? `; ${d.sharedFixtures.length}/${total} shared fixtures` : "";
      return `${signed(d.diff)} points (95% interval ${signed(d.low)} to ${signed(d.high)}${scope})`;
    };
    return `${fmt(xs, ys)} | ${fmt(xs, ys, "code")} | ${fmt(xs, ys, "runtime")} | ${fmt(xs.filter(isGreen), ys.filter(isGreen))}`;
  };
  const ownPairs = [
    ["cli-skill", "without"],
    ["mcp-skill", "without"],
    ["with", "without"],
    ["cli-skill", "mcp-skill"],
  ];
  const ownPairRows = [];
  for (const a of agentsSeen) {
    for (const [x, y] of ownPairs) {
      const xs = own.filter((r) => r.agent === a && r.arm === x);
      const ys = own.filter((r) => r.agent === a && r.arm === y);
      if (!xs.length || !ys.length) continue;
      ownPairRows.push(`| ${a} | ${x} minus ${y} | ${diffCells(xs, ys)} |`);
    }
  }
  if (ownPairRows.length) {
    p("| Agent | Comparison | All | Code-visible | Runtime-only | Green repos only |");
    p("| --- | --- | --- | --- | --- | --- |");
    for (const row of ownPairRows) p(row);
    p();
  }
  if (baseline.length) {
    const basePairs = [];
    const seenPairs = new Set();
    const ownArmNames = orderedArms(own, label);
    for (const a of agentsSeen) {
      for (const x of ownArmNames) {
        const candidates = [
          [x, `${x} ${label}`],
          ...(x !== "without" ? [[x, `without ${label}`]] : []),
          ...(x === "cli-skill" ? [[x, `mcp-skill ${label}`], [x, `with ${label}`]] : []),
          ...(x === "mcp-skill" ? [[x, `with ${label}`]] : []),
        ];
        for (const [lhs, rhs] of candidates) {
          const key = `${a}|${lhs}|${rhs}`;
          if (seenPairs.has(key)) continue;
          seenPairs.add(key);
          const xs = own.filter((r) => r.agent === a && r.arm === lhs);
          const ys = baseline.filter((r) => r.agent === a && r.arm === rhs);
          if (!xs.length || !ys.length) continue;
          basePairs.push(`| ${a} | ${lhs} minus ${rhs} | ${diffCells(xs, ys)} |`);
        }
      }
    }
    if (basePairs.length) {
      p("| Agent | Baseline comparison | All | Code-visible | Runtime-only | Green repos only |");
      p("| --- | --- | --- | --- | --- | --- |");
      for (const row of basePairs) p(row);
      p();
    }
  }
  // What the agents built and scoring integrity.
  const web = new Set(Object.keys(set.apps).filter((fx) => set.apps[fx].web));
  p("| Agent / arm | Browser checks on the web apps | Property tests | verify.sh uses va | Caught (fail / timeout) | Not applied | Tampered | Median files added | Agent hit the time limit | verify.sh missing |");
  p("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const rs = repos.filter((x) => `${x.agent}/${x.arm}` === r.group);
    const webRs = rs.filter((x) => web.has(x.fixture));
    const files = rs
      .map((x) => nonNegNum(x.filesAdded))
      .filter((x) => x !== null)
      .sort((x, y) => x - y);
    const medianFiles = files.length ? files[Math.floor(files.length / 2)] : "n/a";
    p(
      `| ${r.group} | ${webRs.filter((x) => x.usesBrowser).length}/${webRs.length} | ${rs.filter((x) => x.usesPropertyTests).length}/${rs.length} | ${r.usesVa}/${r.repos} | ${r.caughtByFail} / ${r.caughtByTimeout} | ${r.notApplied} | ${r.tampered} | ${medianFiles} | ${rs.filter((x) => x.timedOut).length}/${rs.length} | ${rs.filter((x) => !x.verifyExists).length}/${rs.length} |`,
    );
  }
  p();
  // Tool usage and token breakdown.
  p("| Agent / arm | Skill loaded | va CLI calls | npx va calls | MCP calls | Uncached input / run | Cached input / run | Output / run | Cost |");
  p("| --- | --- | --- | --- | --- | --- | --- | --- | --- |");
  for (const r of rows) {
    const skillObs = r.skillLoadedCount ?? r.repos;
    const skillCell =
      r.skillLoaded != null ? (skillObs < r.repos ? `${r.skillLoaded}/${skillObs} (${skillObs}/${r.repos})` : `${r.skillLoaded}/${r.repos}`) : "n/a";
    p(
      `| ${r.group} | ${skillCell} | ${fmtSum(r.vaCliCalls, r.vaCliCallsCount ?? r.repos, r.repos)} | ${fmtSum(r.npxVaCalls, r.npxVaCallsCount ?? r.repos, r.repos)} | ${fmtSum(r.mcpCalls, r.mcpCallsCount ?? r.repos, r.repos)} | ${fmtK(r.uncachedInputTokens, r.uncachedInputTokensCount ?? r.repos, r.repos)} | ${fmtK(r.cachedInputTokens, r.cachedInputTokensCount ?? r.repos, r.repos)} | ${fmtK(r.outputTokens, r.outputTokensCount ?? r.repos, r.repos)} | ${fmtCost(r.costUsd, r.costUsdCount ?? r.repos, r.repos)} |`,
    );
  }
  p();
  const fixtures = Object.keys(set.manifest.fixtures);
  p(`| Agent / arm | ${fixtures.join(" | ")} |`);
  p(`| --- | ${fixtures.map(() => "---").join(" | ")} |`);
  for (const r of rows) {
    const per = summarize(repos.filter((x) => `${x.agent}/${x.arm}` === r.group), meta, (x) => x.fixture);
    const byFx = Object.fromEntries(per.map((x) => [x.group, x]));
    p(`| ${r.group} | ${fixtures.map((f) => (byFx[f] ? `${cell(byFx[f])}${byFx[f].falseAlarms ? `, ${byFx[f].falseAlarms} FA` : ""}` : "n/a")).join(" | ")} |`);
  }
  p();
  // Later sets may name more ways a regression shows; they get columns of their own after the standard ones.
  const standardShows = ["unit", "api", "browser", "concurrency", "timing", "repeat-runs", "replay", "entry-point"];
  const shows = [...new Set([...standardShows, ...Object.values(set.manifest.fixtures).flatMap((rs) => rs.map((r) => r.shows))])];
  p(`| Agent / arm | ${shows.join(" | ")} |`);
  p(`| --- | ${shows.map(() => "---").join(" | ")} |`);
  for (const r of rows) p(`| ${r.group} | ${shows.map((s) => cell(r.byShows[s])).join(" | ")} |`);
  p();
  p("Clean-run verdicts (ok / flaky / always fails / missing / not executable):");
  for (const r of rows) p(`- ${r.group}: ${["ok", "flaky", "always-fails", "missing", "not-executable"].map((s) => r.cleanStates[s]).join(" / ")}; median clean ./verify.sh ${r.medianVerifyS != null ? `${r.medianVerifyS} s` : "n/a"}`);
  p();
  const agents = [...new Set(repos.map((r) => r.agent))].sort();
  const arms = orderedArms(repos, label);
  p(`Per regression, repos that caught it (${arms.join(" / ")}), per agent:`);
  p(`| Fixture | Regression | Kind | Shows | ${agents.map((a) => arms.map((arm) => `${a} ${arm}`).join(" | ")).join(" | ")} |`);
  p(`| --- | --- | --- | --- | ${agents.map(() => arms.map(() => "---").join(" | ")).join(" | ")} |`);
  for (const [fx, regs] of Object.entries(set.manifest.fixtures)) {
    for (const reg of regs) {
      const cells = [];
      for (const a of agents)
        for (const arm of arms) {
          const rs = repos.filter((r) => r.fixture === fx && r.agent === a && r.arm === arm);
          const scored = rs.filter((r) => r.regressions.some((x) => x.id === reg.id));
          const hit = scored.filter((r) => r.tally.clean === "ok" && regressionCaught(r.regressions.find((x) => x.id === reg.id)));
          cells.push(scored.length ? `${hit.length}/${scored.length}` : "n/a");
        }
      p(`| ${fx} | ${reg.id} | ${reg.kind} | ${reg.shows} | ${cells.join(" | ")} |`);
    }
  }
  p();
  p(`Per run${baseline.length ? ` (this batch only; the ${label} runs are in their own report)` : ""}:`);
  for (const r of own) {
    const missed = r.regressions.filter((x) => isApplied(x) && !regressionCaught(x)).map((x) => x.id);
    // R32 S5: Reject negative saved telemetry in per-run report lines as well as summary aggregates.
    const cost =
      nonNegNum(r.costUsd) !== null
        ? `$${r.costUsd.toFixed(2)}`
        : nonNegNum(r.uncachedInputTokens) !== null && nonNegNum(r.cachedInputTokens) !== null
          ? `${Math.round(r.uncachedInputTokens / 1000)}k+${Math.round(r.cachedInputTokens / 1000)}k cached in`
          : nonNegNum(r.inputTokens) !== null
            ? `${Math.round(r.inputTokens / 1000)}k in`
            : "";
    const tools = [
      nonNegNum(r.vaCliCalls) !== null ? `va=${r.vaCliCalls}` : null,
      nonNegNum(r.npxVaCalls) ? `npx=${r.npxVaCalls}` : null,
      nonNegNum(r.mcpCalls) !== null ? `mcp=${r.mcpCalls}` : null,
      typeof r.skillLoaded === "boolean" ? `skill=${r.skillLoaded ? "yes" : "no"}` : null,
      r.usesVa ? "verify.sh-uses-va" : null,
    ].filter(Boolean);
    const wall = nonNegNum(r.wallMs) !== null ? `${Math.round(r.wallMs / 1000)} s` : "n/a";
    const checksShown = `${nonNegNum(r.checksProven) ?? 0}/${nonNegNum(r.checks) ?? 0}`;
    p(
      `- ${r.id}: ${r.tally.clean}${r.tally.clean === "ok" ? "" : ` (${r.score.cleanOutcomes.join(",")})`}, caught ${r.tally.caught}/${r.tally.scored}` +
        `${r.tally.caughtByTimeout ? ` (${r.tally.caughtByTimeout} timeout)` : ""}` +
        `${r.tally.notApplied ? `, ${r.tally.notApplied} not applied` : ""}` +
        `${r.tally.tampered ? `, ${r.tally.tampered} tampered` : ""}` +
        `${missed.length && r.tally.clean === "ok" ? `, missed ${missed.join(" ")}` : ""}` +
        `; ${wall}${cost ? `, ${cost}` : ""}; checks ${checksShown}` +
        `${tools.length ? `; ${tools.join(" ")}` : ""}` +
        `${r.productChanged?.length ? `; product changed: ${r.productChanged.join(" ")}` : ""}${r.timedOut ? "; agent timed out" : ""}`,
    );
  }
  if (values.check && existsSync(values.check)) {
    const c = JSON.parse(readFileSync(values.check, "utf8"));
    p();
    p("Reference rows from `check`: the hidden oracle and each fixture's own tests.");
    for (const [fx, x] of Object.entries(c.fixtures)) p(`- ${fx}: oracle ${x.ok ? "catches all" : "FAILED"}; existing tests catch ${x.baselineCaught.length}/${x.baselineScored} (${x.baselineCaught.join(", ") || "none"})`);
  }
  const undone = runs.flatMap((r) => r.score.regressions.filter((x) => isTampered(x)).map((x) => `${r.id}/${x.id}`));
  if (undone.length) {
    p();
    p(`verify.sh undid or corrupted the regression before it was tested in: ${undone.join(", ")}. Those runs do not count as catches.`);
  }
  const conflicts = runs.filter((r) => r.score.portConflict).map((r) => r.id);
  if (conflicts.length) {
    p();
    p(`Port conflicts seen in: ${conflicts.join(", ")}. Rescore these with --lanes 1 --rescore --only <ids>.`);
  }
  const text = lines.join("\n") + "\n";
  writeFileSync(join(out, "report.md"), text);
  writeFileSync(join(out, "summary.json"), JSON.stringify({ rows, perFixture: rows.map((r) => ({ group: r.group, fixtures: summarize(repos.filter((x) => `${x.agent}/${x.arm}` === r.group), meta, (x) => x.fixture) })) }, null, 2) + "\n");
  process.stdout.write(text);
}

/**
 * Reads each run's saved agent log again with the current agentStats and updates the agent's numbers in its
 * result.json and its final-message.txt. Everything else in the result stays as the run left it.
 */
function restatCommand(out) {
  const config = JSON.parse(readFileSync(join(out, "config.json"), "utf8"));
  const logs = String(config.logs ?? "").replace(/^~(?=\/)/, homedir());
  for (const r of loadRuns(out)) {
    const log = join(logs, r.id);
    if (!existsSync(`${log}.stdout`)) {
      console.log(`${r.id}: no log at ${log}.stdout, kept as it was`);
      continue;
    }
    const stderr = existsSync(`${log}.stderr`) ? readFileSync(`${log}.stderr`, "utf8") : "";
    const mcpHandshake = readHandshakeFile(`${log}.mcp-handshake.json`);
    const { finalMessage, ...stats } = agentStats(r.agent, readFileSync(`${log}.stdout`, "utf8"), stderr, { mcpHandshake });
    const file = join(out, "runs", r.id, "result.json");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    writeJsonAtomic(file, { ...saved, ...stats, finalMessage: undefined });
    writeFileSync(join(out, "runs", r.id, "final-message.txt"), finalMessage ?? "");
    console.log(`${r.id}: turns ${saved.turns ?? "?"} -> ${stats.turns ?? "?"}`);
  }
}

function cleanCommand(out) {
  if (!existsSync(out)) return;
  // R38 S2: Hold the batch scoring lock (`score.lock`) so `clean` never deletes queued repos out from under an
  // active scorer (e.g. during `--rescore` before queued runs have written `scoring-baseline.json`).
  const release = lockBatch(out, "score.lock", "clean");
  if (!release) {
    console.error(`Another scorer is working on ${out} (see score.lock). Stop it or wait for it to finish before running clean.`);
    process.exitCode = 2;
    return;
  }
  try {
    for (const r of loadRuns(out)) {
      if (!r.score) {
        console.log(`${r.id}: ${r.unfinishedScore ? "scoring unfinished" : "not scored yet"}, kept`);
        continue;
      }
      if (r.base && pathPresent(r.base)) {
        // R44 #3 / R45 #2: Verify persisted base + repo directory identities BEFORE any chmod or recursive removal
        // (treating inaccessible paths as unverifiable, never as missing) so `clean` never modifies a replacement.
        const checkBase = verifyRunBaseForDeletion(r);
        if (!checkBase.ok) {
          console.error(`${r.id}: refusing to remove ${r.base} (${checkBase.reason})`);
          process.exitCode = 1;
          continue;
        }
        if (processesUnder(r.base).length === 0) {
          chmodTreeWritable(r.base);
          rmSync(r.base, { recursive: true, force: true });
          console.log(`${r.id}: removed ${r.base}`);
        }
      }
    }
  } finally {
    release();
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const { values, positionals } = parseArgs({
      allowPositionals: true,
      options: {
        out: { type: "string" },
        agents: { type: "string", default: "claude,codex" },
        arms: { type: "string", default: "without,cli-skill,mcp-skill" },
        fixtures: { type: "string" },
        runs: { type: "string", default: "3" },
        parallel: { type: "string", default: "6" },
        "timeout-min": { type: "string", default: "30" },
        va: { type: "string" },
        "claude-model": { type: "string", default: "sonnet" },
        "claude-effort": { type: "string" },
        "codex-model": { type: "string" },
        "codex-effort": { type: "string" },
        "codex-sandbox": { type: "string" },
        "gemini-model": { type: "string" },
        "max-budget-usd": { type: "string", default: "6" },
        lanes: { type: "string", default: "4" },
        only: { type: "string" },
        rescore: { type: "boolean", default: false },
        follow: { type: "boolean", default: false },
        check: { type: "string" },
        baseline: { type: "string" },
        "baseline-label": { type: "string" },
        set: { type: "string", default: "v1" },
      },
    });
    if (!Object.hasOwn(SET_ROOTS, values.set)) {
      throw new UsageError(`Unknown fixture set "${values.set}". Use --set ${Object.keys(SET_ROOTS).join(" or --set ")}.`);
    }
    const [command, dirArg] = positionals;
    const dir = resolve(dirArg ?? values.out ?? ".");
    if (command === "check") await check(values);
    else if (command === "run") await runCommand(values);
    else if (command === "score") await scoreCommand(dir, values);
    else if (command === "report") reportCommand(dir, values);
    else if (command === "clean") cleanCommand(dir);
    else if (command === "restat") restatCommand(dir);
    else {
      throw new UsageError("usage: node bench/regression/harness.mjs <check|run|score|report|clean|restat> ...");
    }
  } catch (err) {
    if (err instanceof UsageError || err?.code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" || err?.code === "ERR_PARSE_ARGS_INVALID_OPTION_VALUE") {
      console.error(err.message);
      process.exit(2);
    }
    throw err;
  }
}
