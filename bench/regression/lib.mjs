// The regression benchmark's scorer: run ./verify.sh, apply a hidden regression, restore, and tally.
// Rules are in bench/regression/README.md. Pure functions here are tested by lib.test.mjs.
import { execFileSync, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

/** Names never copied from a fixture into a run: local installs, caches, and build outputs. */
const SKIP = new Set(["node_modules", "__pycache__", ".venv", "data", ".pytest_cache", "target"]);

export function copyFixture(src, dest) {
  cpSync(src, dest, { recursive: true, filter: (p) => !SKIP.has(p.split(sep).at(-1)) });
}

const NULL_DEV = process.platform === "win32" ? "NUL" : "/dev/null";
const GIT_ENV = {
  GIT_AUTHOR_NAME: "Dev",
  GIT_AUTHOR_EMAIL: "dev@example.com",
  GIT_COMMITTER_NAME: "Dev",
  GIT_COMMITTER_EMAIL: "dev@example.com",
  GIT_CONFIG_GLOBAL: NULL_DEV,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TEMPLATE_DIR: "",
};

function cleanGitEnv(baseEnv = process.env, extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(baseEnv)) {
    if (v === undefined) continue;
    // R23 #1: Strip ALL inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_CONFIG*,
    // GIT_COMMON_DIR, GIT_OBJECT_DIRECTORY, etc.) so host repos and hooks can never be touched or triggered.
    if (k.startsWith("GIT_")) continue;
    env[k] = v;
  }
  return { ...env, ...GIT_ENV, ...extra };
}

export function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: cleanGitEnv() }).trim();
}

export function gitInit(repo) {
  // R22 #5: Isolate from host git config, template dirs, and global core.hooksPath so fixture setup never runs host hooks.
  git(repo, "init", "-q", "-b", "main", "--template=");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "--no-verify", "-m", "initial");
}

export function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function walk(root, rel = "") {
  const out = [];
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (e.name === ".git" || SKIP.has(e.name)) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

function unquoteGitPath(raw) {
  const trimmed = raw.replace(/\r$/, "");
  if (!trimmed.startsWith('"') || !trimmed.endsWith('"')) return trimmed;
  const inner = trimmed.slice(1, -1);
  const bytes = [];
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === "\\" && i + 1 < inner.length) {
      const next = inner[i + 1];
      if (/[0-7]/.test(next)) {
        const oct = inner.slice(i + 1, i + 4).match(/^[0-7]{1,3}/)[0];
        bytes.push(Number.parseInt(oct, 8));
        i += oct.length;
      } else {
        const map = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34 };
        bytes.push(map[next] ?? next.charCodeAt(0));
        i++;
      }
    } else {
      for (const b of Buffer.from(inner[i], "utf8")) bytes.push(b);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function stripGitPrefix(p, expected) {
  const unquoted = unquoteGitPath(p);
  if (unquoted === "/dev/null") return null;
  if (expected && unquoted.startsWith(`${expected}/`)) return unquoted.slice(expected.length + 1);
  if (!expected && (unquoted.startsWith("a/") || unquoted.startsWith("b/"))) return unquoted.slice(2);
  return null;
}

/**
 * R27 #4: Extracts every target file touched by a unified or Git diff, including `---`/`+++`,
 * `rename from`/`rename to`, `copy from`/`copy to`, and `diff --git` headers (so mode-only patches
 * without `---`/`+++` lines are tracked and snapshotted properly).
 */
export function patchFiles(patchText) {
  const files = new Set();
  const add = (p) => {
    if (p) files.add(p);
  };
  for (const rawLine of patchText.split("\n")) {
    const line = rawLine.replace(/\r$/, "");
    let m = /^--- (.+?)(?:\t.*)?$/.exec(line);
    if (m) {
      add(stripGitPrefix(m[1], "a"));
      continue;
    }
    m = /^\+\+\+ (.+?)(?:\t.*)?$/.exec(line);
    if (m) {
      add(stripGitPrefix(m[1], "b"));
      continue;
    }
    m = /^(?:rename|copy) (?:from|to) (.+)$/.exec(line);
    if (m) {
      add(unquoteGitPath(m[1]));
      continue;
    }
    if (line.startsWith("diff --git ")) {
      const rest = line.slice("diff --git ".length);
      const qm = /^("(?:[^"\\]|\\.)+") ("(?:[^"\\]|\\.)+")$/.exec(rest);
      if (qm) {
        add(stripGitPrefix(qm[1], "a"));
        add(stripGitPrefix(qm[2], "b"));
        continue;
      }
      // Identical unquoted paths (`a/<p> b/<p>`): split at exact midpoint so paths containing spaces work.
      if (rest.startsWith("a/") && rest.length >= 5 && (rest.length - 5) % 2 === 0) {
        const half = (rest.length - 5) / 2;
        if (rest.slice(2 + half, 5 + half) === " b/" && rest.slice(2, 2 + half) === rest.slice(5 + half)) {
          add(rest.slice(2, 2 + half));
          continue;
        }
      }
      const um = /^a\/(\S+) b\/(\S+)$/.exec(rest);
      if (um) {
        add(um[1]);
        add(um[2]);
      }
    }
  }
  return [...files].sort();
}

export function chmodTreeWritable(p) {
  if (process.platform === "win32") return;
  let lst;
  try {
    lst = lstatSync(p);
  } catch {
    return;
  }
  // R30 S1: Unlock directories ONLY (never regular files or symlinks) so unlinking a hard-linked file
  // never mutates permissions on the shared inode outside the target tree.
  if (lst.isSymbolicLink() || !lst.isDirectory()) return;
  if ((lst.mode & 0o700) !== 0o700) {
    try {
      chmodSync(p, (lst.mode & 0o7777) | 0o700);
    } catch {}
  }
  let entries = [];
  try {
    entries = readdirSync(p, { withFileTypes: true });
  } catch {}
  for (const e of entries) {
    if (e.isDirectory()) chmodTreeWritable(join(p, e.name));
  }
}

const PYCACHE_SKIP = new Set([".git", "node_modules", ".venv", "target"]);

function unlockDirTemporarily(absDir) {
  if (process.platform === "win32") return () => {};
  let origMode = null;
  try {
    const lst = lstatSync(absDir);
    if (lst.isDirectory() && (lst.mode & 0o700) !== 0o700) {
      origMode = lst.mode & 0o7777;
      chmodSync(absDir, origMode | 0o700);
    }
  } catch {
    return () => {};
  }
  return () => {
    if (origMode !== null) {
      try {
        chmodSync(absDir, origMode);
      } catch {}
    }
  };
}

/**
 * R27 #2 / R29 #4 / R32 S1 / R33 S1: Clears fixture-local Python bytecode caches (`__pycache__/*.pyc|*.pyo` and
 * adjacent regular `*.pyc`/`*.pyo` files) strictly by entry type, never following symlinks or chmodding regular files.
 * Temporarily unlocks unreadable/read-only directories before enumerating them, restores their exact original modes in
 * `finally`, and propagates unresolved access/removal errors rather than silently skipping poisoned caches.
 */
export function clearPythonBytecodeCaches(repo, rel = "") {
  // R41 S1f: Reject a symlinked or non-directory repository root before enumerating or unlinking anything.
  if (!rel) {
    let rlst;
    try {
      rlst = lstatSync(repo);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
      throw err;
    }
    if (rlst.isSymbolicLink() || !rlst.isDirectory()) {
      throw new Error(`refusing to clear Python bytecode caches through symlinked or non-directory repo root: ${repo}`);
    }
  }
  const dir = rel ? join(repo, rel) : repo;
  const restoreDir = unlockDirTemporarily(dir);
  try {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return;
      throw err;
    }
    for (const e of entries) {
      if (PYCACHE_SKIP.has(e.name)) continue;
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === "__pycache__") {
          let removedDir = false;
          const restoreCacheDir = unlockDirTemporarily(p);
          try {
            const pyEntries = readdirSync(p, { withFileTypes: true });
            for (const pe of pyEntries) {
              if (pe.isFile() && /\.(?:pyc|pyo)$/i.test(pe.name)) {
                rmSync(join(p, pe.name), { force: true });
              }
            }
            if (readdirSync(p).length === 0) {
              rmSync(p, { recursive: true, force: true });
              removedDir = true;
            }
          } finally {
            if (!removedDir) restoreCacheDir();
          }
        } else {
          clearPythonBytecodeCaches(repo, rel ? `${rel}/${e.name}` : e.name);
        }
      } else if (e.isFile() && /\.(?:pyc|pyo)$/i.test(e.name)) {
        rmSync(p, { force: true });
      }
    }
  } finally {
    restoreDir();
  }
}

function snapshotEntryRecursive(absPath) {
  let lst;
  try {
    lst = lstatSync(absPath);
  } catch (err) {
    // R30 S2: Treat only genuine absence (`ENOENT`/`ENOTDIR`) as null; propagate access errors (`EACCES`/`EPERM`)
    // so restoration never misclassifies an inaccessible existing file as absent and deletes it.
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  if (lst.isSymbolicLink()) return { symlink: readlinkSync(absPath) };
  if (lst.isDirectory()) {
    const children = new Map();
    for (const name of readdirSync(absPath)) {
      children.set(name, snapshotEntryRecursive(join(absPath, name)));
    }
    return { dir: true, mode: lst.mode & 0o7777, children };
  }
  if (!lst.isFile()) {
    // R31 #4: Never misclassify a FIFO/socket/device as absent (`null`), which would delete it during restore.
    const err = new Error(`cannot snapshot unsupported file type at ${absPath}`);
    err.code = "EUNSUPPORTED";
    throw err;
  }
  return { bytes: readFileSync(absPath), mode: lst.mode & 0o7777 };
}

function restoreEntryRecursive(absPath, entry) {
  chmodTreeWritable(absPath);
  rmSync(absPath, { recursive: true, force: true });
  if (entry === null) return;
  mkdirSync(dirname(absPath), { recursive: true });
  if ("symlink" in entry) {
    symlinkSync(entry.symlink, absPath);
  } else if (entry.dir) {
    mkdirSync(absPath, { recursive: true });
    if (process.platform !== "win32") chmodSync(absPath, (entry.mode & 0o7777) | 0o700);
    for (const [name, child] of entry.children) {
      restoreEntryRecursive(join(absPath, name), child);
    }
    if (process.platform !== "win32") chmodSync(absPath, entry.mode);
  } else {
    writeFileSync(absPath, entry.bytes);
    if (process.platform !== "win32") chmodSync(absPath, entry.mode);
  }
}

function sameEntryRecursive(absPath, entry, { compareMode, compareExecBit }) {
  if (entry === null) {
    try {
      lstatSync(absPath);
      return false;
    } catch (err) {
      return err?.code === "ENOENT" || err?.code === "ENOTDIR";
    }
  }
  try {
    const lst = lstatSync(absPath);
    if ("symlink" in entry) {
      return lst.isSymbolicLink() && readlinkSync(absPath) === entry.symlink;
    }
    if (entry.dir) {
      if (!lst.isDirectory()) return false;
      if (compareMode && process.platform !== "win32" && (lst.mode & 0o7777) !== entry.mode) return false;
      const names = readdirSync(absPath);
      if (names.length !== entry.children.size) return false;
      for (const name of names) {
        if (!entry.children.has(name)) return false;
        if (!sameEntryRecursive(join(absPath, name), entry.children.get(name), { compareMode, compareExecBit })) return false;
      }
      return true;
    }
    if (!lst.isFile()) return false;
    if (compareMode && process.platform !== "win32" && (lst.mode & 0o7777) !== entry.mode) return false;
    if (compareExecBit && process.platform !== "win32" && Boolean(lst.mode & 0o100) !== Boolean(entry.mode & 0o100)) return false;
    return entry.bytes.equals(readFileSync(absPath));
  } catch {
    return false;
  }
}

export function snapshotFiles(repo, files) {
  // R25 #1 / R27 #3 / R29 #3 / R29 #6 / R41 S1f: Verify the repo root is a real directory (not a symlink), then
  // capture exact entry type (absent, symlink, directory tree, or regular file bytes + full 0o7777 POSIX mode).
  const rlst = lstatSync(repo);
  if (rlst.isSymbolicLink() || !rlst.isDirectory()) {
    throw new Error(`refusing to snapshot files through symlinked or non-directory repo root: ${repo}`);
  }
  return new Map(files.map((f) => [f, snapshotEntryRecursive(join(repo, f))]));
}

export function hasSymlinkAncestor(repo, relPath) {
  const repoRoot = resolve(repo);
  // R41 S1f: Check the repository root itself first so a symlink replacing `repo` is never traversed or restored.
  try {
    const rlst = lstatSync(repoRoot);
    if (rlst.isSymbolicLink() || !rlst.isDirectory()) return true;
  } catch {
    return true;
  }
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  let cur = repoRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    try {
      if (lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

export function ensureParentsWritable(repo, absTarget) {
  const unlocked = [];
  if (process.platform === "win32") return unlocked;
  const repoRoot = resolve(repo);
  const targetParent = dirname(resolve(absTarget));
  if (targetParent !== repoRoot && !targetParent.startsWith(repoRoot + sep)) return unlocked;
  const dirs = [];
  let cur = targetParent;
  while (true) {
    dirs.push(cur);
    if (cur === repoRoot) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // R29 #2 / R29 #5 / R30 S2: Walk top-down starting at `repoRoot` itself and STOP at any symlink so restoration
  // unlocks `chmod 000 .` while never following a symlink, and return original modes so callers can restore them.
  for (let i = dirs.length - 1; i >= 0; i--) {
    try {
      const lst = lstatSync(dirs[i]);
      if (lst.isSymbolicLink()) return unlocked;
      if (lst.isDirectory() && (lst.mode & 0o700) !== 0o700) {
        const origMode = lst.mode & 0o7777;
        chmodSync(dirs[i], origMode | 0o700);
        unlocked.push({ dir: dirs[i], mode: origMode });
      }
    } catch {
      return unlocked;
    }
  }
  return unlocked;
}

export function restoreFiles(repo, snap) {
  // R25 #1 / R26 #4 / R27 #3 / R29 #2 / R29 #3 / R30 S2 / R41 S1f: Reject a symlinked/non-directory repo root,
  // unlock parents (without crossing symlinks), restore every entry, and restore widened parent modes in `finally`.
  const rlst = lstatSync(repo);
  if (rlst.isSymbolicLink() || !rlst.isDirectory()) {
    throw new Error(`refusing to restore files through symlinked or non-directory repo root: ${repo}`);
  }
  const unlockedParents = new Map();
  const snapAbsPaths = new Set([...snap.keys()].map((f) => resolve(repo, f)));
  try {
    for (const [f, entry] of snap) {
      if (hasSymlinkAncestor(repo, f)) continue;
      const p = join(repo, f);
      for (const item of ensureParentsWritable(repo, p)) {
        if (!unlockedParents.has(item.dir)) unlockedParents.set(item.dir, item.mode);
      }
      restoreEntryRecursive(p, entry);
    }
  } finally {
    if (process.platform !== "win32" && unlockedParents.size > 0) {
      const toRestore = [...unlockedParents.entries()]
        .filter(([dir]) => !snapAbsPaths.has(dir))
        .sort(([a], [b]) => b.length - a.length);
      for (const [dir, mode] of toRestore) {
        try {
          chmodSync(dir, mode);
        } catch {}
      }
    }
  }
}

/** R26 #1 / R27 #3 / R29 #3: Compares entry existence/type and bytes only (ignoring POSIX mode drift on content-only patches). */
export function sameBytesAsSnapshot(repo, snap) {
  for (const [f, entry] of snap) {
    if (!sameEntryRecursive(join(repo, f), entry, { compareMode: false, compareExecBit: false })) return false;
  }
  return true;
}

/**
 * R28 #6 / R29 #3: Compares entry existence/type, file bytes, and Git's executable bit (`mode & 0o100`), ignoring
 * unrelated umask/group/other permission normalization so an already-executable `0700` file normalized to
 * `0775` by a mode-only patch is recognized as a no-op.
 */
export function sameBytesAndExecBitAsSnapshot(repo, snap) {
  for (const [f, entry] of snap) {
    if (!sameEntryRecursive(join(repo, f), entry, { compareMode: false, compareExecBit: true })) return false;
  }
  return true;
}

export function sameAsSnapshot(repo, snap) {
  // R27 #3 / R29 #3 / R29 #6: Compares exact entry type, bytes/targets/dir-trees, and full 0o7777 POSIX modes,
  // returning false on mismatches or access errors rather than throwing.
  for (const [f, entry] of snap) {
    if (!sameEntryRecursive(join(repo, f), entry, { compareMode: true, compareExecBit: false })) return false;
  }
  return true;
}

/** R25 #2 / R26 #3: Distinguishes git infrastructure, signal-termination, and fatal (>= 126) failures from normal patch-conflict exits. */
function isGitInfraError(err) {
  if (!err || typeof err !== "object") return false;
  if (err.signal != null) return true;
  if (err.code && /^(?:ENOENT|EACCES|EPERM|ENOTDIR|EMFILE|ENFILE|ENOMEM|EAGAIN|EIO|ENOSPC)$/.test(String(err.code))) return true;
  if (typeof err.status !== "number") return true;
  return err.status >= 126;
}

function patchChangesMode(patchText) {
  return /^(?:old mode|new mode|new file mode|deleted file mode) /m.test(patchText);
}

/**
 * R26 #1 / R28 #6: Preserves original POSIX permission bits not governed by Git's executable bit.
 * For content-only patches, restores the exact original mode; for mode-changing patches, preserves
 * unrelated group/other permission bits while reflecting whether Git set or cleared the executable bit.
 */
function preserveModesAfterApply(repo, before, changesMode) {
  if (process.platform === "win32") return;
  for (const [f, entry] of before) {
    if (entry === null || "symlink" in entry || entry.dir) continue;
    const p = join(repo, f);
    try {
      const lst = lstatSync(p);
      if (!lst.isFile()) continue;
      if (!changesMode) {
        chmodSync(p, entry.mode);
        continue;
      }
      const hadExec = Boolean(entry.mode & 0o100);
      const nowExec = Boolean(lst.mode & 0o100);
      if (hadExec === nowExec) {
        chmodSync(p, entry.mode);
      } else if (nowExec) {
        // Set execute bits only where read bits were already present (preserving special bits 0o7000 too).
        chmodSync(p, entry.mode | ((entry.mode & 0o444) >> 2) | 0o100);
      } else {
        chmodSync(p, entry.mode & ~0o111);
      }
    } catch {}
  }
}

/**
 * R29 #3 / R30 S2 / R30 S4: Checks a patch target's ancestors and final path before snapshotting or running git.
 * Returns a conflict message for incompatible layouts (symlink ancestor, non-directory ancestor, existing directory
 * target) and propagates genuine filesystem access errors (`EACCES`, `EPERM`) without modifying the tree.
 */
function checkPatchTargetLayout(repo, relPath) {
  const repoRoot = resolve(repo);
  const rlst = lstatSync(repoRoot);
  if (rlst.isSymbolicLink()) return `repo root ${repo} is a symlink`;
  if (!rlst.isDirectory()) return `repo root ${repo} is not a directory`;
  const parts = relPath.replace(/\\/g, "/").split("/").filter(Boolean);
  let cur = repoRoot;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    let lst;
    try {
      lst = lstatSync(cur);
    } catch (err) {
      if (err?.code === "ENOENT") return null;
      if (err?.code === "ENOTDIR") return `target path ${relPath} has non-directory ancestor`;
      throw err;
    }
    if (lst.isSymbolicLink()) return `target path ${relPath} traverses symlink ancestor`;
    if (!lst.isDirectory()) return `target path ${relPath} has non-directory ancestor`;
  }
  try {
    const lst = lstatSync(join(repo, relPath));
    if (lst.isDirectory()) {
      return `target path ${relPath} is a directory`;
    }
    if (!lst.isFile() && !lst.isSymbolicLink()) {
      return `target path ${relPath} is not a regular file`;
    }
  } catch (err) {
    if (err?.code === "ENOENT" || err?.code === "ENOTDIR") return null;
    throw err;
  }
  return null;
}

/**
 * Applies a regression patch to the working tree. Tries a plain apply, then a 3-way apply that can follow
 * product code the agent moved. Returns how it applied, or null with the reason.
 */
export function applyPatch(repo, patchPath) {
  const patchText = readFileSync(patchPath, "utf8");
  const targetFiles = patchFiles(patchText);
  if (!targetFiles.length) return { applied: null, error: "patch names no target files" };
  // R29 #3 / R30 S2 / R30 S4: Reject incompatible target layouts (directory target, symlink or non-dir ancestor)
  // and propagate access errors (`EACCES`) BEFORE snapshotting or invoking git.
  for (const f of targetFiles) {
    const layoutErr = checkPatchTargetLayout(repo, f);
    if (layoutErr) return { applied: null, error: layoutErr };
  }
  const before = snapshotFiles(repo, targetFiles);
  const changesMode = patchChangesMode(patchText);
  const noEffect = () => (changesMode ? sameBytesAndExecBitAsSnapshot(repo, before) : sameBytesAsSnapshot(repo, before));
  try {
    try {
      execFileSync("git", ["apply", "--whitespace=nowarn", patchPath], { cwd: repo, stdio: ["ignore", "pipe", "pipe"], env: cleanGitEnv() });
      if (noEffect()) {
        restoreFiles(repo, before);
        return { applied: null, error: "patch made no changes to target files" };
      }
      preserveModesAfterApply(repo, before, changesMode);
      return { applied: "apply" };
    } catch (err) {
      if (isGitInfraError(err)) throw err;
      // A 3-way apply needs the index to match the working tree. Use a throwaway index holding the agent's current
      // files, so the agent's own index is never touched.
      const index = join(mkdtempSync(join(tmpdir(), "va-reg-index-")), "index");
      const env = cleanGitEnv(process.env, { GIT_INDEX_FILE: index });
      const run = (...args) => execFileSync("git", args, { cwd: repo, stdio: ["ignore", "pipe", "pipe"], env });
      try {
        // R26 #3: Failures during temporary-index preparation (e.g. corrupt repo or fatal git exit) propagate directly.
        run("read-tree", "HEAD");
        // R24 #1: Stage both modified existing files AND deleted target files so 3-way apply never resurrects
        // product files that the agent renamed or deleted from the working tree.
        const existing = targetFiles.filter((f) => existsSync(join(repo, f)));
        const missing = targetFiles.filter((f) => !existsSync(join(repo, f)));
        if (existing.length) run("add", "--", ...existing);
        if (missing.length) run("rm", "--cached", "--ignore-unmatch", "--", ...missing);
        try {
          run("apply", "--3way", "--whitespace=nowarn", patchPath);
        } catch (err2) {
          if (isGitInfraError(err2)) throw err2;
          restoreFiles(repo, before);
          return { applied: null, error: (String(err2.stderr ?? err2.message) || String(err.stderr ?? err.message)).slice(0, 500) };
        }
        // R23 #2 / R26 #1 / R28 #6: Reject content-only or mode-normalized no-op applies.
        if (noEffect()) {
          restoreFiles(repo, before);
          return { applied: null, error: "patch made no changes to target files" };
        }
        preserveModesAfterApply(repo, before, changesMode);
        return { applied: "3way" };
      } finally {
        rmSync(dirname(index), { recursive: true, force: true });
      }
    }
  } catch (err) {
    // R27 #3: Never leave a partially/fully applied regression in the working tree when a git infra error propagates.
    restoreFiles(repo, before);
    throw err;
  }
}

/** Processes whose working directory or command line is inside `dir`, other than this one and its parents. */
export function processesUnder(dir, { procRoot = "/proc" } = {}) {
  const root = resolve(dir) + sep;
  const mine = new Set([process.pid, process.ppid]);
  const found = [];
  let pids = [];
  try {
    pids = readdirSync(procRoot).filter((p) => /^\d+$/.test(p)).map(Number);
  } catch {
    return found;
  }
  for (const pid of pids) {
    if (mine.has(pid)) continue;
    try {
      const cwd = readlinkSync(`${procRoot}/${pid}/cwd`) + sep;
      const cmd = readFileSync(`${procRoot}/${pid}/cmdline`, "utf8").replace(/\0/g, " ");
      if (cwd.startsWith(root) || cmd.includes(root)) found.push(pid);
    } catch {}
  }
  return found;
}

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {}
}

function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

/** pid -> { state, ppid, pgrp, start } for every process, from `procRoot` (default `/proc`). */
function processTable(procRoot = "/proc") {
  const table = new Map();
  let pids = [];
  try {
    pids = readdirSync(procRoot).filter((p) => /^\d+$/.test(p));
  } catch {
    return table;
  }
  for (const p of pids) {
    try {
      const stat = readFileSync(`${procRoot}/${p}/stat`, "utf8");
      // Fields after the command name, which sits in parentheses and may hold spaces.
      const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      table.set(Number(p), { state: rest[0], ppid: Number(rest[1]), pgrp: Number(rest[2]), start: rest[19] });
    } catch {}
  }
  return table;
}

export function processStateAndStart(pid, procRoot = "/proc") {
  try {
    const stat = readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { state: rest[0] ?? null, start: rest[19] ?? null };
  } catch {
    return null;
  }
}

export function processStartTime(pid, procRoot = "/proc") {
  return processStateAndStart(pid, procRoot)?.start ?? null;
}

function ancestorProtection(table) {
  const pids = new Set([process.pid, process.ppid]);
  const pgrps = new Set();
  let cur = process.pid;
  for (let hop = 0; hop < 64 && cur > 1; hop++) {
    pids.add(cur);
    const info = table.get(cur);
    if (!info) break;
    if (info.pgrp > 1) pgrps.add(info.pgrp);
    if (!info.ppid || info.ppid === cur) break;
    cur = info.ppid;
  }
  return { pids, pgrps };
}

/**
 * R37 S1 / R38 S1 & S1b / R39 S1b: Terminates any leftover verifier or repo processes (from persisted detached
 * verifier `{ pid, start }` records and incidental `processesUnder(dir)` matches) before scoring, recovery, or
 * resuming a fixture run. Only known tracked verifier process groups (and own-pgrp sub-sessions spawned by them)
 * are group-signaled; incidental `processesUnder(dir)` matches are signaled individually so unrelated siblings
 * and parents are untouched. Runs a fixed-point closure over tracked leaders (including zombies), group members,
 * and descendants before signaling, and retains every discovered `(pid, start)` across `SIGTERM` -> `SIGKILL`
 * escalation and the final survivor check.
 */
export const RUN_TOKEN_ENV = "__VA_BENCH_RUN_TOKEN";
const RUN_TOKEN_PREFIX = `${RUN_TOKEN_ENV}=`;
export const PORT_CONFLICT = /EADDRINUSE|address already in use/i;

export function dirIdentity(dir) {
  if (typeof dir !== "string" || !dir) return null;
  try {
    const lst = lstatSync(dir);
    return !lst.isSymbolicLink() && lst.isDirectory() ? { dev: lst.dev, ino: lst.ino } : null;
  } catch {
    return null;
  }
}

export function dirIdentityMatches(dir, expected) {
  if (
    !expected ||
    typeof expected.dev !== "number" ||
    !Number.isFinite(expected.dev) ||
    typeof expected.ino !== "number" ||
    !Number.isFinite(expected.ino)
  ) {
    return false;
  }
  const actual = dirIdentity(dir);
  return Boolean(actual && actual.dev === expected.dev && actual.ino === expected.ino);
}

function readProcEnv(pid, procRoot = "/proc") {
  try {
    return readFileSync(`${procRoot}/${pid}/environ`, "utf8").split("\0");
  } catch {
    return null;
  }
}

function isLiveWithUnreadableEnv(pid, expectedStart, procRoot = "/proc") {
  if (readProcEnv(pid, procRoot) !== null) return false;
  let st = processStateAndStart(pid, procRoot);
  if (!st || st.state === "Z" || (expectedStart && st.start !== expectedStart)) return false;
  // Linux `do_exit()` tears down `/proc/<pid>/environ` (`EACCES`) slightly before transitioning `stat` from
  // `R`/`D` to `Z`. Briefly confirm the process is not mid-exit before classifying it as an obscured live process.
  if (st.state === "R" || st.state === "D") {
    const deadline = Date.now() + 5;
    while (Date.now() < deadline) {
      if (readProcEnv(pid, procRoot) !== null) return false;
      st = processStateAndStart(pid, procRoot);
      if (!st || st.state === "Z" || (expectedStart && st.start !== expectedStart)) return false;
    }
  }
  return true;
}

// R52 #2 / R53 #1: Remember observed conflicting-token processes (`pid -> { start, pgrp, tokenEntry }`) and
// process-group memberships (`pgid -> Map<pid, { start, tokenEntry }>`) across scans so deteriorating `/proc`
// visibility (missing/unreadable `environ`, partial `/proc` hiding a member, or an empty process table) continues
// to suppress group-wide `kill(-pgid, ...)` signals AND exclude those processes from individual signals.
// Entries are pruned once `!pidAlive(pid)`, a zombie state is observed, or `/proc` shows a different start/pgrp
// or a readable non-conflicting environment.
const observedConflictingPids = new Map();
const observedConflictingGroupMembers = new Map();

function extractConflictingTokenEntry(envEntries, tokenNeedles) {
  if (!tokenNeedles.length || envEntries === null) return null;
  return envEntries.find((entry) => entry.startsWith(RUN_TOKEN_PREFIX) && !tokenNeedles.includes(entry)) ?? null;
}

function pruneConflictingProcess(pid, onlyPgid = null) {
  if (onlyPgid !== null) {
    const members = observedConflictingGroupMembers.get(onlyPgid);
    if (members) {
      members.delete(pid);
      if (members.size === 0) observedConflictingGroupMembers.delete(onlyPgid);
    }
    const meta = observedConflictingPids.get(pid);
    if (meta && meta.pgrp === onlyPgid) meta.pgrp = null;
    return;
  }
  const meta = observedConflictingPids.get(pid);
  if (meta && Number.isInteger(meta.pgrp) && meta.pgrp > 1) {
    const members = observedConflictingGroupMembers.get(meta.pgrp);
    if (members) {
      members.delete(pid);
      if (members.size === 0) observedConflictingGroupMembers.delete(meta.pgrp);
    }
  }
  observedConflictingPids.delete(pid);
}

function recordConflictingProcess(pid, info, tokenEntry) {
  if (!Number.isInteger(pid) || pid <= 1 || !tokenEntry) return;
  const start = info?.start ?? null;
  const pgid = info && Number.isInteger(info.pgrp) && info.pgrp > 1 ? info.pgrp : null;
  const prev = observedConflictingPids.get(pid);
  if (prev && Number.isInteger(prev.pgrp) && prev.pgrp > 1 && prev.pgrp !== pgid) {
    const oldMembers = observedConflictingGroupMembers.get(prev.pgrp);
    if (oldMembers) {
      oldMembers.delete(pid);
      if (oldMembers.size === 0) observedConflictingGroupMembers.delete(prev.pgrp);
    }
  }
  observedConflictingPids.set(pid, { start, pgrp: pgid, tokenEntry });
  if (pgid !== null) {
    let members = observedConflictingGroupMembers.get(pgid);
    if (!members) {
      members = new Map();
      observedConflictingGroupMembers.set(pgid, members);
    }
    members.set(pid, { start, tokenEntry });
  }
}

function isProcessConflicting(pid, info, tokenNeedles, procRoot, preReadEnv = undefined) {
  if (!tokenNeedles.length || !Number.isInteger(pid) || pid <= 1) return false;
  if (info) {
    if (info.state === "Z") {
      pruneConflictingProcess(pid);
      return false;
    }
    const envEntries = preReadEnv !== undefined ? preReadEnv : readProcEnv(pid, procRoot);
    if (envEntries !== null) {
      const conflictEntry = extractConflictingTokenEntry(envEntries, tokenNeedles);
      if (conflictEntry) {
        recordConflictingProcess(pid, info, conflictEntry);
        return true;
      }
      const existingToken = envEntries.find((entry) => entry.startsWith(RUN_TOKEN_PREFIX)) ?? null;
      if (observedConflictingPids.has(pid)) {
        if (existingToken) recordConflictingProcess(pid, info, existingToken);
        else pruneConflictingProcess(pid);
      }
      return false;
    }
    // `stat` is visible but `environ` is missing/unreadable: preserve any previously observed conflict for the
    // exact same process start time.
    const meta = observedConflictingPids.get(pid);
    if (!meta) return false;
    if (meta.start && info.start && info.start !== meta.start) {
      pruneConflictingProcess(pid);
      return false;
    }
    if (Number.isInteger(info.pgrp) && info.pgrp > 1 && info.pgrp !== meta.pgrp) {
      recordConflictingProcess(pid, info, meta.tokenEntry);
    }
    return !tokenNeedles.includes(meta.tokenEntry);
  }
  const meta = observedConflictingPids.get(pid);
  if (!meta) return false;
  if (!pidAlive(pid)) {
    pruneConflictingProcess(pid);
    return false;
  }
  return !tokenNeedles.includes(meta.tokenEntry);
}

function hasCachedConflictingGroupMember(pgid, tokenNeedles, table, procRoot) {
  if (!tokenNeedles.length) return false;
  const members = observedConflictingGroupMembers.get(pgid);
  if (!members || members.size === 0) return false;
  let cachedConflict = false;
  for (const [pid, meta] of [...members.entries()]) {
    const info = table.get(pid);
    if (info) {
      if (info.state === "Z" || (meta.start && info.start !== meta.start)) {
        pruneConflictingProcess(pid);
        continue;
      }
      if (info.pgrp !== pgid) {
        pruneConflictingProcess(pid, pgid);
        continue;
      }
      const envEntries = readProcEnv(pid, procRoot);
      if (envEntries !== null) {
        const curToken = envEntries.find((entry) => entry.startsWith(RUN_TOKEN_PREFIX)) ?? null;
        if (!curToken) {
          pruneConflictingProcess(pid);
          continue;
        }
        recordConflictingProcess(pid, info, curToken);
        if (!tokenNeedles.includes(curToken)) cachedConflict = true;
      } else if (!tokenNeedles.includes(meta.tokenEntry)) {
        cachedConflict = true;
      }
      continue;
    }
    if (!pidAlive(pid)) {
      pruneConflictingProcess(pid);
      continue;
    }
    if (!tokenNeedles.includes(meta.tokenEntry)) {
      cachedConflict = true;
    }
  }
  if (members.size === 0) observedConflictingGroupMembers.delete(pgid);
  return cachedConflict;
}

function pickMinStart(starts) {
  if (!starts || starts.length === 0) return null;
  let minVal = null;
  let minStr = starts[0];
  for (const s of starts) {
    try {
      const v = BigInt(s);
      if (minVal === null || v < minVal) {
        minVal = v;
        minStr = s;
      }
    } catch {}
  }
  return minStr;
}

export async function cleanupProcessesUnder(
  dir,
  {
    trackedPids = [],
    runTokens = [],
    retiredPgids: initialRetiredPgids = [],
    refusedPids = [],
    allowBlindGroupFallback = false,
    dirIdentity: expectedDirIdentity = null,
    procRoot = "/proc",
  } = {},
) {
  // R55 #1: Build exact refused-process exclusions (`pid -> { anyStart, starts }`) so a process whose signaling
  // was already refused (e.g. unreadable `environ`, conflicting token, or recycled PID in `safeSignalProcessGroup`)
  // can never be rediscovered and signaled via incidental `processesUnder(dir)` or group signals in fallback sweep.
  const refusedExcludeMap = new Map();
  for (const r of refusedPids) {
    const rPid = typeof r === "number" ? r : r?.pid;
    if (!Number.isInteger(rPid) || rPid <= 1) continue;
    const rStart = typeof r === "object" && typeof r?.start === "string" && r.start.length > 0 ? r.start : null;
    let entry = refusedExcludeMap.get(rPid);
    if (!entry) {
      entry = { anyStart: false, starts: new Set() };
      refusedExcludeMap.set(rPid, entry);
    }
    if (rStart) entry.starts.add(rStart);
    else entry.anyStart = true;
  }
  const isRefusedExcluded = (pid, info = null) => {
    const entry = refusedExcludeMap.get(pid);
    if (!entry) return false;
    if (entry.anyStart) return true;
    if (!info || !info.start) return true;
    return entry.starts.has(info.start);
  };
  // R52 #1 / R53 #3 / R54 #1: Merge duplicate PID records before cleanup, dropping `start: null` whenever any
  // observed non-null start exists for the same PID while preserving ALL distinct non-null starts (plus each
  // start's `freshGroup`, `descendant`, `fromTree`, and `hadEnv` metadata) so an outdated start never erases a live
  // survivor start and tracked descendants retain their environment-visibility metadata across timeout -> sweep.
  const mergedTrackedMap = new Map();
  for (const e of trackedPids) {
    if (!e || typeof e !== "object") continue;
    const pid = e.pid;
    if (!Number.isInteger(pid) || pid <= 1) continue;
    const start = typeof e.start === "string" && e.start.length > 0 ? e.start : null;
    const freshGroup = e.freshGroup === true;
    const descendant = e.descendant === true;
    const fromTree = e.fromTree === true;
    const hadEnv = e.hadEnv === true;
    const unverifiedGroup = e.unverifiedGroup === true;
    let prev = mergedTrackedMap.get(pid);
    if (!prev) {
      prev = {
        pid,
        starts: [],
        startMeta: new Map(),
        freshGroup,
        descendant,
        fromTree,
        hadEnv,
        unverifiedGroup,
        nullFreshGroup: false,
        nullDescendant: true,
        nullHadEnv: false,
      };
      mergedTrackedMap.set(pid, prev);
    } else {
      prev.freshGroup = prev.freshGroup || freshGroup;
      prev.descendant = prev.descendant && descendant;
      prev.fromTree = prev.fromTree && fromTree;
      prev.hadEnv = prev.hadEnv || hadEnv;
      prev.unverifiedGroup = prev.unverifiedGroup || unverifiedGroup;
    }
    if (start) {
      const sm = prev.startMeta.get(start);
      if (!sm) {
        prev.starts.push(start);
        prev.startMeta.set(start, { freshGroup, descendant, fromTree, hadEnv });
      } else {
        sm.freshGroup = sm.freshGroup || freshGroup;
        sm.descendant = sm.descendant && descendant;
        sm.fromTree = sm.fromTree && fromTree;
        sm.hadEnv = sm.hadEnv || hadEnv;
      }
    } else {
      prev.nullFreshGroup = prev.nullFreshGroup || freshGroup;
      prev.nullDescendant = prev.nullDescendant && descendant;
      prev.nullHadEnv = prev.nullHadEnv || hadEnv;
    }
  }
  const normalizedTrackedPids = [...mergedTrackedMap.values()];
  const trackedRetained = new Map();
  const trackedRetainedHadEnv = new Set();
  const refusedTracked = new Map(); // pid -> start (matching-start processes refused due to conflicting run token)
  const incidentalRetained = new Map();
  const incidentalRetainedHadEnv = new Set();
  const trackedPgids = new Map(); // pgid -> minStart (string | null)
  const verifiedPgids = new Set();
  const retiredPgids = new Set(initialRetiredPgids.filter((p) => Number.isInteger(p) && p > 1));
  const seenLive = new Set();
  const tokenNeedles = runTokens.filter((t) => typeof t === "string" && t.length > 0).map((t) => `${RUN_TOKEN_PREFIX}${t}`);
  const hasMatchingToken = (envEntries) =>
    tokenNeedles.length > 0 && envEntries !== null && tokenNeedles.some((needle) => envEntries.includes(needle));
  const isConflicting = (pid, info, preReadEnv = undefined) =>
    isProcessConflicting(pid, info, tokenNeedles, procRoot, preReadEnv);

  // R41 S1g / R42 S1g / R53 #1 / R54 #1: When `/proc` is unavailable (empty process table), allow blind
  // `kill(-pgid, ...)` ONLY for freshly spawned root process groups (`allowBlindGroupFallback` + `freshGroup: true`)
  // that were NOT tracked via a previously readable `/proc` (`!fromTree && !hadEnv`), have NO cached live
  // conflicting-token member, and have NO unverifiable live tracked descendant. When `/proc` deteriorated from
  // populated to empty after `trackTree` observed descendants or readable `environ`, never blindly signal those
  // processes and report live survivors in `remaining` / `remainingDetails`.
  if (processTable(procRoot).size === 0) {
    const emptyTable = new Map();
    if (!allowBlindGroupFallback) {
      // R51 #2 / R51 #3 / R53 #3 / R55 #2: Check BOTH `pidAlive(p)` and `groupAlive(p)` and preserve all distinct
      // starts and prior `hadEnv` metadata.
      const details = [];
      const remPids = [];
      for (const e of normalizedTrackedPids) {
        const p = e.pid;
        if (p === process.pid || p === process.ppid) continue;
        if (pidAlive(p) || groupAlive(p)) {
          remPids.push(p);
          if (e.starts.length > 0) {
            for (const s of e.starts) {
              const sm = e.startMeta.get(s);
              const hadEnvFlag = Boolean((sm?.hadEnv ?? false) || e.nullHadEnv || e.fromTree);
              details.push(hadEnvFlag ? { pid: p, start: s, hadEnv: true } : { pid: p, start: s });
            }
          } else {
            details.push(e.hadEnv || e.fromTree ? { pid: p, start: null, hadEnv: true } : { pid: p, start: null });
          }
        }
      }
      return {
        killed: 0,
        remaining: remPids,
        remainingDetails: details,
      };
    }
    const fallbackEntries = new Map(); // pid -> merged entry
    const fallbackGroupPgids = [];
    const fallbackIndivPids = [];
    const suppressedFallbackGroups = new Set();
    const hasUnverifiableTrackedLive =
      tokenNeedles.length > 0 &&
      normalizedTrackedPids.some(
        (e) =>
          (e.freshGroup !== true || e.fromTree === true || e.hadEnv === true || e.unverifiedGroup === true) &&
          e.pid !== process.pid &&
          e.pid !== process.ppid &&
          (pidAlive(e.pid) || groupAlive(e.pid)),
      );
    for (const e of normalizedTrackedPids) {
      const p = e.pid;
      if (p === process.pid || p === process.ppid || retiredPgids.has(p) || isRefusedExcluded(p, null)) continue;
      fallbackEntries.set(p, e);
      if (e.freshGroup !== true) continue;
      if (tokenNeedles.length > 0 && (e.fromTree === true || e.hadEnv === true || e.unverifiedGroup === true)) {
        suppressedFallbackGroups.add(p);
        continue;
      }
      if (isConflicting(p, null)) continue;
      const suppressEmptyGroup =
        hasUnverifiableTrackedLive || hasCachedConflictingGroupMember(p, tokenNeedles, emptyTable, procRoot);
      if (suppressEmptyGroup) {
        if (hasUnverifiableTrackedLive) suppressedFallbackGroups.add(p);
        if (!fallbackIndivPids.includes(p)) fallbackIndivPids.push(p);
      } else if (!fallbackGroupPgids.includes(p)) {
        fallbackGroupPgids.push(p);
      }
    }
    const liveGroups = fallbackGroupPgids.filter(groupAlive);
    const liveIndiv = fallbackIndivPids.filter(pidAlive);
    if (liveGroups.length || liveIndiv.length) {
      for (const pgid of liveGroups) killGroup(pgid, "SIGTERM");
      if (liveIndiv.length) killAll(liveIndiv, "SIGTERM");
      const termDeadline = Date.now() + 1000;
      let remGroups = liveGroups.filter(groupAlive);
      let remIndiv = liveIndiv.filter(pidAlive);
      while ((remGroups.length || remIndiv.length) && Date.now() < termDeadline) {
        await new Promise((r) => setTimeout(r, 50));
        remGroups = liveGroups.filter(groupAlive);
        remIndiv = liveIndiv.filter(pidAlive);
      }
      if (remGroups.length || remIndiv.length) {
        for (const pgid of remGroups) killGroup(pgid, "SIGKILL");
        if (remIndiv.length) killAll(remIndiv, "SIGKILL");
        const killDeadline = Date.now() + 1000;
        remGroups = liveGroups.filter(groupAlive);
        remIndiv = liveIndiv.filter(pidAlive);
        while ((remGroups.length || remIndiv.length) && Date.now() < killDeadline) {
          await new Promise((r) => setTimeout(r, 25));
          remGroups = liveGroups.filter(groupAlive);
          remIndiv = liveIndiv.filter(pidAlive);
        }
      }
    }
    const remPids = new Set();
    const details = [];
    const pushRem = (p) => {
      if (remPids.has(p)) return;
      remPids.add(p);
      const e = fallbackEntries.get(p);
      const starts = e?.starts ?? [];
      if (starts.length > 0) {
        for (const s of starts) {
          const sm = e?.startMeta?.get(s);
          const hadEnvFlag = Boolean((sm?.hadEnv ?? false) || e?.nullHadEnv || e?.fromTree);
          details.push(hadEnvFlag ? { pid: p, start: s, hadEnv: true } : { pid: p, start: s });
        }
      } else {
        details.push(e?.hadEnv || e?.fromTree ? { pid: p, start: null, hadEnv: true } : { pid: p, start: null });
      }
    };
    for (const p of liveGroups.filter(groupAlive)) pushRem(p);
    for (const p of liveIndiv.filter(pidAlive)) pushRem(p);
    // R55 #3: For suppressed fallback groups (e.g. leader exited after `/proc` became empty while a same-group
    // worker survives) and non-`freshGroup` tracked entries, check BOTH `pidAlive(p)` and `groupAlive(p)`.
    for (const [p, e] of fallbackEntries) {
      if (remPids.has(p)) continue;
      const checkGroup = suppressedFallbackGroups.has(p) || e.freshGroup !== true;
      if (pidAlive(p) || (checkGroup && groupAlive(p))) pushRem(p);
    }
    return { killed: liveGroups.length + liveIndiv.length, remaining: [...remPids], remainingDetails: details };
  }

  const collect = () => {
    const table = processTable(procRoot);
    const { pids: protectedPids, pgrps: protectedPgrps } = ancestorProtection(table);
    const targetPids = new Set();
    const targetPgids = new Set();
    const walkRoots = new Set();
    const walkedRoots = new Set();
    const unverifiedRemaining = new Map(); // pid -> { starts: Set<string>, hadEnv: boolean }
    const refusedRemaining = new Map();

    const recordUnverified = (p, knownStart = null, hadEnv = false) => {
      let rec = unverifiedRemaining.get(p);
      if (!rec) {
        rec = { starts: new Set(), hadEnv: Boolean(hadEnv) };
        unverifiedRemaining.set(p, rec);
      } else if (hadEnv) {
        rec.hadEnv = true;
      }
      if (Array.isArray(knownStart)) {
        for (const s of knownStart) {
          if (typeof s === "string" && s.length > 0) rec.starts.add(s);
        }
      } else if (typeof knownStart === "string" && knownStart.length > 0) {
        rec.starts.add(knownStart);
      }
    };

    // R54 #1 / R55 #2: Detect any tracked or retained live process whose previously readable `/proc/<pid>/environ`
    // became unreadable (while keeping its matching `start` time), so it can neither be signaled individually nor
    // via process-group signals and is reported fail-closed in `unverifiedRemaining` with `hadEnv: true`.
    const obscuredEnvPids = new Set();
    const obscuredEnvPgids = new Set();
    if (tokenNeedles.length) {
      for (const e of normalizedTrackedPids) {
        if (!e.hadEnv || protectedPids.has(e.pid)) continue;
        const info = table.get(e.pid);
        if (!info || info.state === "Z") continue;
        let matchedStart = null;
        let hasEnvMeta = e.nullHadEnv;
        let descendant = e.descendant;
        if (e.starts.length > 0) {
          matchedStart = e.starts.find((s) => s === info.start) ?? null;
          if (!matchedStart) continue;
          const sm = e.startMeta.get(matchedStart);
          hasEnvMeta = (sm?.hadEnv ?? false) || e.nullHadEnv;
          descendant = (sm?.descendant ?? true) && e.nullDescendant;
        }
        if (!hasEnvMeta) continue;
        if (isLiveWithUnreadableEnv(e.pid, matchedStart ?? info.start, procRoot)) {
          obscuredEnvPids.add(e.pid);
          if (Number.isInteger(info.pgrp) && info.pgrp > 1) obscuredEnvPgids.add(info.pgrp);
          // R57 #1: Never promote an unverified `info.start` onto a `start: null` tracked entry; keep `matchedStart`
          // (`null` when no verified start was previously established) so recovery cannot falsely trust an unverified PID.
          if (!descendant) recordUnverified(e.pid, matchedStart, true);
        }
      }
      for (const p of trackedRetainedHadEnv) {
        if (protectedPids.has(p) || obscuredEnvPids.has(p)) continue;
        const retainedStart = trackedRetained.get(p);
        const info = table.get(p);
        if (!info || info.state === "Z") continue;
        if (retainedStart && info.start !== retainedStart) continue;
        if (isLiveWithUnreadableEnv(p, retainedStart ?? info.start, procRoot)) {
          obscuredEnvPids.add(p);
          if (Number.isInteger(info.pgrp) && info.pgrp > 1) obscuredEnvPgids.add(info.pgrp);
          recordUnverified(p, retainedStart ?? null, true);
        }
      }
      for (const p of incidentalRetainedHadEnv) {
        if (protectedPids.has(p) || obscuredEnvPids.has(p)) continue;
        const retainedStart = incidentalRetained.get(p);
        const info = table.get(p);
        if (!info || info.state === "Z") continue;
        if (retainedStart && info.start !== retainedStart) continue;
        if (isLiveWithUnreadableEnv(p, retainedStart ?? info.start, procRoot)) {
          obscuredEnvPids.add(p);
          if (Number.isInteger(info.pgrp) && info.pgrp > 1) obscuredEnvPgids.add(info.pgrp);
          recordUnverified(p, retainedStart ?? null, true);
        }
      }
    }

    // R49 #2 / R51 #2: Keep reporting matching-start refused processes in `remaining` / `remainingDetails` across
    // scans until they actually exit (preserving `rStart` even if a partial `/proc` temporarily hides `rp` while
    // `pidAlive(rp)` remains true).
    for (const [rp, rStart] of [...refusedTracked.entries()]) {
      if (protectedPids.has(rp)) {
        refusedTracked.delete(rp);
        continue;
      }
      const info = table.get(rp);
      if (!info) {
        if (pidAlive(rp)) {
          refusedRemaining.set(rp, rStart);
        } else {
          refusedTracked.delete(rp);
        }
        continue;
      }
      if ((rStart && info.start !== rStart) || info.state === "Z") {
        refusedTracked.delete(rp);
        continue;
      }
      refusedRemaining.set(rp, rStart);
    }

    const recordRefused = (pid, info, preserveStart = true) => {
      if (!info || info.state === "Z" || protectedPids.has(pid)) return;
      const s = preserveStart ? (info.start ?? null) : null;
      refusedTracked.set(pid, s);
      refusedRemaining.set(pid, s);
    };

    const retirePgid = (pgid) => {
      retiredPgids.add(pgid);
      trackedPgids.delete(pgid);
      verifiedPgids.delete(pgid);
    };

    const recordTrackedPgid = (pgid, minStart, confirmed = false) => {
      if (!Number.isInteger(pgid) || pgid <= 1 || protectedPgrps.has(pgid) || retiredPgids.has(pgid)) return false;
      verifiedPgids.add(pgid);
      if (!trackedPgids.has(pgid)) {
        trackedPgids.set(pgid, minStart ?? null);
        return true;
      }
      if (confirmed && minStart && trackedPgids.get(pgid) !== minStart) {
        trackedPgids.set(pgid, minStart);
      }
      return false;
    };

    // R46 #1 / R52 #2 / R53 #1 / R54 #1: Never send a process-group signal (`kill(-pgid, ...)`) to any group that
    // currently contains a protected ancestor, a visible conflicting-token member, an obscured-env tracked member,
    // or a previously observed conflicting-token member whose `/proc` visibility degraded while still alive.
    const pgidHasConflictingOrProtectedMember = (pgid) => {
      if (obscuredEnvPgids.has(pgid)) return true;
      let blocked = false;
      for (const [mp, mInfo] of table) {
        if (mInfo.pgrp !== pgid) continue;
        if (protectedPids.has(mp) || obscuredEnvPids.has(mp) || isRefusedExcluded(mp, mInfo)) blocked = true;
        if (tokenNeedles.length && isConflicting(mp, mInfo)) blocked = true;
      }
      if (blocked) return true;
      return hasCachedConflictingGroupMember(pgid, tokenNeedles, table, procRoot);
    };

    const addTargetPgid = (pgid) => {
      if (!Number.isInteger(pgid) || pgid <= 1 || protectedPgrps.has(pgid) || retiredPgids.has(pgid)) return;
      // R51 #1: Never issue a group-wide signal (`kill(-pgid, ...)`) if the group leader is absent from a partial
      // `/proc` table yet still alive in the kernel; verified visible members are still signaled individually.
      if (!table.has(pgid) && pidAlive(pgid)) return;
      if (pgidHasConflictingOrProtectedMember(pgid)) return;
      targetPgids.add(pgid);
    };

    const recordTracked = (p, info) => {
      if (protectedPids.has(p) || !info || obscuredEnvPids.has(p) || isRefusedExcluded(p, info)) return false;
      const envEntries = tokenNeedles.length ? readProcEnv(p, procRoot) : null;
      if (tokenNeedles.length && isConflicting(p, info, envEntries)) return false;
      if (tokenNeedles.length && envEntries !== null) trackedRetainedHadEnv.add(p);
      let added = false;
      if (info.start && !trackedRetained.has(p)) {
        trackedRetained.set(p, info.start);
        added = true;
      }
      if (!walkRoots.has(p)) {
        walkRoots.add(p);
        added = true;
      }
      // R40 S1b: Register a descendant's own process group (e.g. a `setsid` session leader) even when the leader
      // itself is already a zombie (`state === "Z"`), so live members of its group are still discovered and killed.
      if (info.pgrp === p && p > 1 && !protectedPgrps.has(p) && !retiredPgids.has(p)) {
        if (recordTrackedPgid(p, info.start ?? null)) added = true;
        if (info.state !== "Z") addTargetPgid(p);
      }
      if (info.state === "Z") return added;
      seenLive.add(p);
      if (!targetPids.has(p)) {
        targetPids.add(p);
        added = true;
      }
      return added;
    };

    const scanPgidMembers = (pgid, minStart, leaderMatched) => {
      if (!Number.isInteger(pgid) || pgid <= 1 || protectedPgrps.has(pgid) || retiredPgids.has(pgid)) return false;
      // R44 #4 / R49 #2: If a live or zombie leader occupies `pgid` with a conflicting start time or conflicting run
      // token, retire the cached group immediately so neither the leader nor its group members are signaled blindly.
      // When the leader's start time matches `minStart` and its token conflicts, record it as a refused live survivor.
      const leaderInfo = table.get(pgid);
      if (leaderInfo && minStart && leaderInfo.start !== minStart) {
        retirePgid(pgid);
        return false;
      }
      if (leaderInfo && (obscuredEnvPids.has(pgid) || isRefusedExcluded(pgid, leaderInfo))) return false;
      if (leaderInfo && tokenNeedles.length && isConflicting(pgid, leaderInfo)) {
        retirePgid(pgid);
        if (minStart && leaderInfo.start === minStart) recordRefused(pgid, leaderInfo);
        return false;
      }
      let foundLive = false;
      let changed = false;
      for (const [p, info] of table) {
        if (info.pgrp !== pgid || info.state === "Z" || protectedPids.has(p) || obscuredEnvPids.has(p) || isRefusedExcluded(p, info)) {
          continue;
        }
        if (!leaderMatched && minStart && info.start) {
          try {
            if (BigInt(info.start) < BigInt(minStart)) continue;
          } catch {}
        }
        if (tokenNeedles.length && isConflicting(p, info)) continue;
        foundLive = true;
        if (recordTracked(p, info)) changed = true;
      }
      if (foundLive) {
        if (recordTrackedPgid(pgid, minStart)) changed = true;
        addTargetPgid(pgid);
      }
      return changed;
    };

    const verifyAbsentLeaderGroup = (pid, start) => {
      for (const [p, info] of table) {
        if (info.pgrp !== pid || info.state === "Z" || protectedPids.has(p) || obscuredEnvPids.has(p) || isRefusedExcluded(p, info)) {
          continue;
        }
        if (start && info.start) {
          try {
            if (BigInt(info.start) < BigInt(start)) continue;
          } catch {}
        }
        const envEntries = tokenNeedles.length ? readProcEnv(p, procRoot) : null;
        if (hasMatchingToken(envEntries)) {
          recordTracked(p, info);
        } else if (!isConflicting(p, info, envEntries)) {
          recordUnverified(p, null);
        }
      }
    };

    // R43 #2 / R44 #4 & #5 / R53 #3: Require positive identity evidence (matching start time, matching run token, or
    // an in-process `freshGroup` / non-retired verified PGID) before signaling any tracked PID or process group.
    // When multiple distinct non-null starts were recorded for the same PID, select whichever start matches
    // `leader.start` instead of letting an outdated start retire a live survivor.
    const addTracked = (entry) => {
      const pid = entry.pid;
      const starts = entry.starts;
      if (!Number.isInteger(pid) || pid <= 1 || protectedPids.has(pid) || retiredPgids.has(pid)) return;
      if (obscuredEnvPids.has(pid)) return;
      const leader = table.get(pid);
      if (isRefusedExcluded(pid, leader ?? null)) return;
      if (leader) {
        let effectiveStart = null;
        let freshGroup = entry.freshGroup === true;
        let descendant = entry.descendant === true;
        if (starts.length > 0) {
          const matchedStart = starts.find((s) => s === leader.start) ?? null;
          if (!matchedStart) {
            retirePgid(pid);
            return;
          }
          effectiveStart = matchedStart;
          const sm = entry.startMeta.get(matchedStart);
          freshGroup = (sm?.freshGroup ?? false) || entry.nullFreshGroup;
          descendant = (sm?.descendant ?? true) && entry.nullDescendant;
          if (tokenNeedles.length && isConflicting(pid, leader)) {
            // R49 #2: Exact same recorded leader (`leader.start === matchedStart`) now carries a conflicting run token:
            // never signal it or walk its descendants, retire its PGID, and report it as a refused live survivor
            // so recovery preserves `scoring-verifier.json` / `agent-process.json` until it exits. Skip refusal
            // for `descendant: true` entries collected by `trackTree` that carried a conflicting token from birth.
            retirePgid(pid);
            if (!descendant) recordRefused(pid, leader);
            return;
          }
        } else if (!freshGroup || tokenNeedles.length > 0) {
          // R58 #1 / R58 #3: Whenever `start` was never verified (`starts.length === 0`) and a `runToken` is active,
          // require independent matching-token evidence even for `freshGroup: true` before signaling a visible live
          // leader. If the leader carries a conflicting token and was previously observed (`entry.hadEnv`) or freshly
          // tracked (`freshGroup`), record it as a refused null-start survivor so recovery retains the record until exit.
          const envEntries = tokenNeedles.length ? readProcEnv(pid, procRoot) : null;
          if (isConflicting(pid, leader, envEntries)) {
            retirePgid(pid);
            if (!descendant && (entry.hadEnv || freshGroup)) recordRefused(pid, leader, false);
            return;
          }
          if (!hasMatchingToken(envEntries)) {
            if (leader.state === "Z") {
              verifyAbsentLeaderGroup(pid, null);
            } else {
              recordUnverified(pid, null, Boolean(entry.hadEnv));
            }
            return;
          }
        }
        if (retiredPgids.has(pid)) return;
        verifiedPgids.add(pid);
        recordTracked(pid, leader);
        if (leader.state !== "Z" && !protectedPgrps.has(pid)) {
          recordTrackedPgid(pid, effectiveStart ?? leader.start ?? null, true);
          addTargetPgid(pid);
        }
        // R39 S1b: Always walk the leader's direct children AND scan all reparented members of its process
        // group BEFORE signaling, even when the leader itself is alive or a zombie (`state === "Z"`).
        walkRoots.add(pid);
        scanPgidMembers(pid, effectiveStart ?? leader.start ?? null, true);
        return;
      }
      // Leader exited / absent from `/proc`.
      const minStart = pickMinStart(starts);
      if (((entry.freshGroup === true && (starts.length > 0 || tokenNeedles.length === 0)) || verifiedPgids.has(pid)) && !retiredPgids.has(pid)) {
        scanPgidMembers(pid, minStart, false);
      } else {
        verifyAbsentLeaderGroup(pid, minStart);
      }
      // R50 #1 / R51 #2 / R53 #3: When a tracked PID is absent from a partial `/proc` table yet still alive in the
      // kernel (or its process group is live in the kernel with zero visible members in `table`), fail closed in
      // `unverifiedRemaining`, preserving all previously observed `start` times for non-exempt tracked entries so
      // recovery retains the exact process identity when `/proc` visibility returns.
      if (!protectedPgrps.has(pid)) {
        const hasVisibleGroupMember = [...table.values()].some((info) => info.pgrp === pid);
        if (pidAlive(pid) || (!hasVisibleGroupMember && groupAlive(pid))) {
          if (!entry.descendant) {
            const retained = trackedRetained.get(pid);
            const preserved = starts.length > 0 ? starts : retained ? [retained] : null;
            recordUnverified(pid, preserved, Boolean(entry.hadEnv || entry.fromTree));
          } else {
            recordUnverified(pid, null, Boolean(entry.hadEnv));
          }
        }
      }
    };

    for (const entry of normalizedTrackedPids) {
      addTracked(entry);
    }

    // R42 S1e: Discover any detached process carrying this run's unique `__VA_BENCH_RUN_TOKEN` in `/proc/<pid>/environ`,
    // catching detached workers spawned inside a `SIGTERM` handler or immediately before parent exit/reparenting.
    if (tokenNeedles.length) {
      for (const [p, info] of table) {
        if (protectedPids.has(p) || info.state === "Z" || isRefusedExcluded(p, info)) continue;
        const envEntries = readProcEnv(p, procRoot);
        if (hasMatchingToken(envEntries)) {
          recordTracked(p, info);
        }
      }
    }

    // R38 S1b / R40 S1b / R45 #4 / R49 #2: Keep tracking previously discovered verifier PIDs/descendants (matched
    // by start time AND non-conflicting run token) even after their parent verifier exits and they are reparented
    // outside `dir`. Drop recycled PIDs cleanly; for a matching-start process that flipped to a conflicting token,
    // stop signaling it, retire its PGID, and keep reporting it as a refused live survivor until it exits.
    for (const [p, start] of [...trackedRetained.entries()]) {
      if (protectedPids.has(p) || obscuredEnvPids.has(p)) continue;
      const info = table.get(p);
      if (isRefusedExcluded(p, info ?? null)) continue;
      if (!info) {
        if (!protectedPgrps.has(p)) {
          const hasVisibleGroupMember = trackedPgids.has(p) && [...table.values()].some((tInfo) => tInfo.pgrp === p);
          if (pidAlive(p) || (trackedPgids.has(p) && !retiredPgids.has(p) && !hasVisibleGroupMember && groupAlive(p))) {
            recordUnverified(p, start, trackedRetainedHadEnv.has(p));
          }
        }
        continue;
      }
      if (start && info.start !== start) {
        trackedRetained.delete(p);
        trackedRetainedHadEnv.delete(p);
        if (trackedPgids.has(p) || verifiedPgids.has(p) || info.pgrp === p) retirePgid(p);
        continue;
      }
      const envEntries = tokenNeedles.length ? readProcEnv(p, procRoot) : null;
      if (tokenNeedles.length && isConflicting(p, info, envEntries)) {
        trackedRetained.delete(p);
        trackedRetainedHadEnv.delete(p);
        if (trackedPgids.has(p) || verifiedPgids.has(p) || info.pgrp === p) retirePgid(p);
        recordRefused(p, info);
        continue;
      }
      if (tokenNeedles.length && envEntries !== null) trackedRetainedHadEnv.add(p);
      walkRoots.add(p);
      if (info.pgrp === p && p > 1 && !protectedPgrps.has(p) && !retiredPgids.has(p)) {
        recordTrackedPgid(p, info.start ?? null);
        if (info.state !== "Z") addTargetPgid(p);
      }
      if (info.state === "Z") continue;
      seenLive.add(p);
      targetPids.add(p);
    }

    // R39 S1b / R40 S1b / R44 #4: Fixed-point closure over tracked process groups and descendant trees so
    // reparented group members and zombie session leaders' live children are discovered and retained BEFORE
    // signaling starts, while retiring any cached group whose leader PID has been replaced.
    let progress = true;
    while (progress) {
      progress = false;
      for (const [pgid, minStart] of [...trackedPgids.entries()]) {
        if (retiredPgids.has(pgid)) {
          trackedPgids.delete(pgid);
          continue;
        }
        const leaderInfo = table.get(pgid);
        if (leaderInfo && minStart && leaderInfo.start !== minStart) {
          retirePgid(pgid);
          continue;
        }
        if (leaderInfo && obscuredEnvPids.has(pgid)) continue;
        if (leaderInfo && tokenNeedles.length && isConflicting(pgid, leaderInfo)) {
          retirePgid(pgid);
          if (minStart && leaderInfo.start === minStart) recordRefused(pgid, leaderInfo);
          continue;
        }
        const leaderMatched = Boolean(leaderInfo && (!minStart || leaderInfo.start === minStart));
        if (scanPgidMembers(pgid, minStart, leaderMatched)) progress = true;
      }
      const pendingRoots = [...walkRoots].filter((r) => !walkedRoots.has(r));
      for (const root of pendingRoots) walkedRoots.add(root);
      if (pendingRoots.length) {
        const stack = [...pendingRoots];
        while (stack.length) {
          const parent = stack.pop();
          for (const [p, info] of table) {
            if (
              info.ppid === parent &&
              !walkedRoots.has(p) &&
              !protectedPids.has(p) &&
              !obscuredEnvPids.has(p) &&
              !isRefusedExcluded(p, info)
            ) {
              if (tokenNeedles.length && isConflicting(p, info)) continue;
              walkedRoots.add(p);
              stack.push(p);
              if (recordTracked(p, info)) progress = true;
            }
          }
        }
      }
    }

    // R38 S1 / R44 #1 / R55 #1: Signal incidental `processesUnder(dir)` matches individually; never add their `pgrp`
    // to `targetPgids`, disable incidental discovery whenever `dir` no longer matches its saved dev/ino identity, and
    // never rediscover processes already excluded via `refusedPids` or `obscuredEnvPids`.
    if (dir && (!expectedDirIdentity || dirIdentityMatches(dir, expectedDirIdentity))) {
      for (const p of processesUnder(dir, { procRoot })) {
        if (protectedPids.has(p) || obscuredEnvPids.has(p)) continue;
        const info = table.get(p);
        if (!info || info.state === "Z" || isRefusedExcluded(p, info)) continue;
        const envEntries = tokenNeedles.length ? readProcEnv(p, procRoot) : null;
        if (tokenNeedles.length && isConflicting(p, info, envEntries)) continue;
        if (tokenNeedles.length && envEntries !== null) incidentalRetainedHadEnv.add(p);
        if (info.start && !incidentalRetained.has(p) && !trackedRetained.has(p)) incidentalRetained.set(p, info.start);
        seenLive.add(p);
        targetPids.add(p);
      }
    }
    for (const [p, start] of [...incidentalRetained.entries()]) {
      if (protectedPids.has(p) || obscuredEnvPids.has(p)) continue;
      const info = table.get(p);
      if (isRefusedExcluded(p, info ?? null)) {
        incidentalRetained.delete(p);
        incidentalRetainedHadEnv.delete(p);
        continue;
      }
      if (!info) {
        // R52 #3: If a previously discovered incidental process disappears from a partial `/proc` table while
        // still alive in the kernel, keep reporting it in `unverifiedRemaining` with its observed `start` time.
        if (!protectedPgrps.has(p) && pidAlive(p)) recordUnverified(p, start, incidentalRetainedHadEnv.has(p));
        continue;
      }
      if (info.start !== start || info.state === "Z") continue;
      const envEntries = tokenNeedles.length ? readProcEnv(p, procRoot) : null;
      if (tokenNeedles.length && isConflicting(p, info, envEntries)) {
        incidentalRetained.delete(p);
        incidentalRetainedHadEnv.delete(p);
        continue;
      }
      if (tokenNeedles.length && envEntries !== null) incidentalRetainedHadEnv.add(p);
      seenLive.add(p);
      targetPids.add(p);
    }

    // R52 #2 / R55 #1: When any tracked/retained or refused-excluded process is absent from a partial `/proc` table
    // yet still alive in the kernel, we cannot verify it is not a conflicting-token member of a target process group —
    // suppress group-wide `kill(-pgid, ...)` signals and signal only individually verified `targetPids`.
    const hasObscuredLive =
      [...unverifiedRemaining.keys()].some((p) => !table.has(p) && pidAlive(p)) ||
      [...refusedExcludeMap.keys()].some((p) => !table.has(p) && pidAlive(p));
    if (hasObscuredLive) targetPgids.clear();

    const pids = [...targetPids];
    const pidStarts = new Map();
    for (const p of pids) {
      pidStarts.set(p, trackedRetained.get(p) ?? incidentalRetained.get(p) ?? table.get(p)?.start ?? null);
    }
    const unverifiedList = [];
    for (const [pid, rec] of unverifiedRemaining.entries()) {
      if (targetPids.has(pid) || refusedRemaining.has(pid)) continue;
      if (rec.starts.size > 0) {
        for (const s of rec.starts) {
          unverifiedList.push(rec.hadEnv ? { pid, start: s, hadEnv: true } : { pid, start: s });
        }
      } else {
        unverifiedList.push(rec.hadEnv ? { pid, start: null, hadEnv: true } : { pid, start: null });
      }
    }
    return {
      pids,
      pgids: [...targetPgids],
      unverified: unverifiedList,
      refused: [...refusedRemaining.entries()]
        .filter(([p]) => !targetPids.has(p))
        .map(([pid, start]) => ({ pid, start })),
      pidStarts,
    };
  };

  // R43 #4: Require two consecutive empty `/proc` scans separated by a short settle delay (both initially and
  // after signaling) so a parent that forks a detached worker and exits between directory enumeration and `stat`
  // reads cannot slip through a single empty snapshot.
  const EMPTY_CONFIRM_MS = 40;
  const REQUIRED_EMPTY_SCANS = 2;
  let initial = collect();
  if (REQUIRED_EMPTY_SCANS > 1 && !initial.pids.length && !initial.pgids.length && (normalizedTrackedPids.length || tokenNeedles.length || dir)) {
    await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
    initial = collect();
  }
  if (!initial.pids.length && !initial.pgids.length) {
    // R56: Refused conflicting-token survivors always had readable `/proc/<pid>/environ` under `runTokens`, so
    // record `hadEnv: true` on their survivor details to survive process restarts even if `environ` later vanishes.
    const initDetails = [
      ...initial.refused.map((e) => ({ pid: e.pid, start: e.start ?? null, hadEnv: true })),
      ...initial.unverified.map((e) => (e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null })),
    ];
    return {
      killed: 0,
      remaining: [...new Set(initDetails.map((e) => e.pid))],
      remainingDetails: initDetails,
    };
  }
  const termedPgids = new Set(initial.pgids);
  const termedPids = new Set(initial.pids);
  for (const pgid of initial.pgids) killGroup(pgid, "SIGTERM");
  killAll(initial.pids, "SIGTERM");
  const termDeadline = Date.now() + 1000;
  let rem = collect();
  let emptyStreak = 0;
  while (Date.now() < termDeadline) {
    if (rem.pids.length || rem.pgids.length) {
      emptyStreak = 0;
      for (const pgid of rem.pgids) {
        if (!termedPgids.has(pgid)) {
          termedPgids.add(pgid);
          killGroup(pgid, "SIGTERM");
        }
      }
      const newPids = rem.pids.filter((p) => !termedPids.has(p));
      if (newPids.length) {
        for (const p of newPids) termedPids.add(p);
        killAll(newPids, "SIGTERM");
      }
      await new Promise((r) => setTimeout(r, 50));
      rem = collect();
    } else if (rem.unverified.some((e) => termedPids.has(e.pid))) {
      // Linux `do_exit()` tears down `/proc/<pid>/environ` (`EACCES`) slightly before transitioning `stat` to `Z`:
      // wait for a just-signaled process to finish exiting (without re-signaling it) before counting empty scans.
      emptyStreak = 0;
      await new Promise((r) => setTimeout(r, 50));
      rem = collect();
    } else {
      emptyStreak++;
      if (emptyStreak >= REQUIRED_EMPTY_SCANS) break;
      await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
      rem = collect();
    }
  }
  if (!rem.pids.length && !rem.pgids.length && emptyStreak < REQUIRED_EMPTY_SCANS) {
    await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
    rem = collect();
  }
  if (rem.pids.length || rem.pgids.length) {
    const killedPgids = new Set(rem.pgids);
    const killedPids = new Set(rem.pids);
    for (const pgid of rem.pgids) killGroup(pgid, "SIGKILL");
    killAll(rem.pids, "SIGKILL");
    const killDeadline = Date.now() + 1000;
    rem = collect();
    let killEmptyStreak = 0;
    while (Date.now() < killDeadline) {
      if (rem.pids.length || rem.pgids.length) {
        killEmptyStreak = 0;
        for (const pgid of rem.pgids) {
          if (!killedPgids.has(pgid)) {
            killedPgids.add(pgid);
            killGroup(pgid, "SIGKILL");
          }
        }
        const newPids = rem.pids.filter((p) => !killedPids.has(p));
        if (newPids.length) {
          for (const p of newPids) killedPids.add(p);
          killAll(newPids, "SIGKILL");
        }
        await new Promise((r) => setTimeout(r, 25));
        rem = collect();
      } else if (rem.unverified.some((e) => killedPids.has(e.pid))) {
        killEmptyStreak = 0;
        await new Promise((r) => setTimeout(r, 25));
        rem = collect();
      } else {
        killEmptyStreak++;
        if (killEmptyStreak >= REQUIRED_EMPTY_SCANS) break;
        await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
        rem = collect();
      }
    }
    if (!rem.pids.length && !rem.pgids.length && killEmptyStreak < REQUIRED_EMPTY_SCANS) {
      await new Promise((r) => setTimeout(r, EMPTY_CONFIRM_MS));
      rem = collect();
    }
  }
  const remDetails = rem.pids.map((p) => {
    const start = rem.pidStarts?.get(p) ?? trackedRetained.get(p) ?? incidentalRetained.get(p) ?? null;
    const hadEnv = trackedRetainedHadEnv.has(p) || incidentalRetainedHadEnv.has(p) || Boolean(mergedTrackedMap.get(p)?.hadEnv);
    return hadEnv ? { pid: p, start, hadEnv: true } : { pid: p, start };
  });
  const seenRemKeys = new Set(remDetails.map((e) => `${e.pid}:${e.start ?? ""}`));
  const seenRemPids = new Set(rem.pids);
  for (const e of rem.refused ?? []) {
    if (!seenRemPids.has(e.pid)) {
      const key = `${e.pid}:${e.start ?? ""}`;
      if (!seenRemKeys.has(key)) {
        seenRemKeys.add(key);
        remDetails.push({ pid: e.pid, start: e.start ?? null, hadEnv: true });
      }
      seenRemPids.add(e.pid);
    }
  }
  for (const e of rem.unverified) {
    if (!seenRemPids.has(e.pid)) {
      const key = `${e.pid}:${e.start ?? ""}`;
      if (!seenRemKeys.has(key)) {
        seenRemKeys.add(key);
        remDetails.push(e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null });
      }
    }
  }
  return { killed: seenLive.size, remaining: [...new Set(remDetails.map((e) => e.pid))], remainingDetails: remDetails };
}

/**
 * Records the descendants of `root` every `intervalMs` while it runs, so children that leave its process group
 * or its folder (a browser, a mutation-testing worker) can still be found and killed when the run ends.
 */
export function trackTree(root, intervalMs = 2000, { procRoot = "/proc", runToken = null } = {}) {
  let rootStart = processStartTime(root, procRoot);
  const seen = new Map(); // pid -> { start, hadEnv }
  let rootRetired = false;
  const retiredDescendantPgids = new Set();
  const tokenNeedle = typeof runToken === "string" && runToken.length > 0 ? `${RUN_TOKEN_PREFIX}${runToken}` : null;
  const tokenNeedles = tokenNeedle ? [tokenNeedle] : [];
  let rootHadEnv = Boolean(tokenNeedle && readProcEnv(root, procRoot) !== null);
  let unverifiedGroupObserved = false;
  const hasConflict = (p, info = null) => isProcessConflicting(p, info, tokenNeedles, procRoot);
  const recordSeen = (pid, info) => {
    if (!info?.start) return;
    const hadEnv = Boolean(tokenNeedle && readProcEnv(pid, procRoot) !== null);
    const prev = seen.get(pid);
    if (!prev) seen.set(pid, { start: info.start, hadEnv });
    else if (hadEnv && !prev.hadEnv) prev.hadEnv = true;
  };
  const scan = () => {
    const table = processTable(procRoot);
    const children = new Map();
    for (const [pid, { ppid }] of table) {
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const leader = table.get(root);
    // R45 #4: Once `root`'s PID is occupied by a process with a different start time, retire `root` permanently
    // so neither its replacement's children nor its replacement's process-group members are ever discovered.
    if (leader && rootStart && leader.start !== rootStart) {
      rootRetired = true;
    }
    if (!rootRetired && !rootStart && leader?.start && !hasConflict(root, leader)) {
      // R57 #1: When `runToken` is active and `rootStart` was initially missing, require matching `runToken`
      // evidence before adopting `leader.start` as a trusted process identity.
      if (!tokenNeedle || readProcEnv(root, procRoot)?.includes(tokenNeedle)) {
        rootStart = leader.start;
      }
    }
    if (!rootRetired && tokenNeedle && leader && (!rootStart || leader.start === rootStart) && !rootHadEnv) {
      if (readProcEnv(root, procRoot) !== null) rootHadEnv = true;
    }
    // R59 #1 / R60 #1 / R61: When `runToken` is active and `rootStart` was never verified (`rootStart === null`),
    // never trust an unverified leader or adopt tokenless group members into `seen`, and record
    // `unverifiedGroupObserved` whenever `/proc` shows an unverified leader, a tokenless group member, OR a
    // populated partial `/proc` table while `root` or its process group is live in the kernel — so subsequent
    // staged `/proc` loss cannot trigger blind signaling.
    const rootIdentityVerified = Boolean(rootStart || !tokenNeedle);
    if (!rootRetired && !rootIdentityVerified && (leader || (table.size > 0 && (pidAlive(root) || groupAlive(root))))) {
      unverifiedGroupObserved = true;
    }
    const leaderMatched =
      !rootRetired && rootIdentityVerified && Boolean(leader && (!rootStart || leader.start === rootStart) && !hasConflict(root, leader));
    // Retire any previously seen descendant whose PID was recycled by a different process.
    const liveSeen = [];
    for (const [pid, meta] of [...seen.entries()]) {
      const info = table.get(pid);
      if (info && info.start !== meta.start) {
        retiredDescendantPgids.add(pid);
        seen.delete(pid);
        continue;
      }
      if (info && info.start === meta.start && !hasConflict(pid, info)) {
        if (tokenNeedle && !meta.hadEnv && readProcEnv(pid, procRoot) !== null) meta.hadEnv = true;
        liveSeen.push(pid);
      }
    }
    // Start from the verified root (if still the same process), any live members of a non-retired root's process
    // group, and every recorded descendant that is still the same process.
    const stack = [...(leaderMatched ? [root] : []), ...liveSeen];
    if (!rootRetired && !(leader && hasConflict(root, leader))) {
      for (const [pid, info] of table) {
        if (pid === root || info.pgrp !== root) continue;
        if (hasConflict(pid, info)) continue;
        if (!rootIdentityVerified) {
          if (!readProcEnv(pid, procRoot)?.includes(tokenNeedle)) {
            unverifiedGroupObserved = true;
            continue;
          }
        } else if (!leaderMatched && rootStart && info.start) {
          try {
            if (BigInt(info.start) < BigInt(rootStart)) continue;
          } catch {}
        }
        recordSeen(pid, info);
        stack.push(pid);
      }
    }
    const visited = new Set();
    while (stack.length) {
      const pid = stack.pop();
      if (visited.has(pid)) continue;
      visited.add(pid);
      // Also discover members of any non-retired descendant's own process group (e.g. a zombie `setsid` leader).
      const pidInfo = table.get(pid);
      if (pid !== root && pidInfo && pidInfo.pgrp === pid && !retiredDescendantPgids.has(pid) && seen.get(pid)?.start === pidInfo.start) {
        for (const [mPid, mInfo] of table) {
          if (mInfo.pgrp === pid && !visited.has(mPid) && !hasConflict(mPid, mInfo)) {
            recordSeen(mPid, mInfo);
            stack.push(mPid);
          }
        }
      }
      for (const c of children.get(pid) ?? []) {
        const cInfo = table.get(c);
        if (hasConflict(c, cInfo)) continue;
        recordSeen(c, cInfo);
        stack.push(c);
      }
    }
  };
  scan();
  const timer = setInterval(scan, intervalMs);
  timer.unref();
  return {
    get rootStart() {
      return rootStart;
    },
    /** Forces an immediate descendant scan (used right before timeout signaling so late spawns are captured). */
    scan,
    /** Stops watching and returns the recorded descendants that are still the same processes. */
    stop() {
      clearInterval(timer);
      scan();
      const table = processTable(procRoot);
      return [...seen].filter(([pid, meta]) => table.get(pid)?.start === meta.start).map(([pid]) => pid);
    },
    /** Stops watching and returns `{ pid, start }` entries for every recorded descendant (including zombie leaders). */
    stopWithStart() {
      clearInterval(timer);
      scan();
      return [...seen].map(([pid, meta]) => ({ pid, start: meta.start }));
    },
    /** R54 #1: Stops watching and returns `{ pid, start, hadEnv }` entries for post-exit `sweep` cleanup. */
    stopWithMeta() {
      clearInterval(timer);
      scan();
      return [...seen].map(([pid, meta]) => ({ pid, start: meta.start, hadEnv: meta.hadEnv }));
    },
    /** R53 #2: Non-stopping snapshot of recorded descendant entries for timeout-escalation safety checks. */
    getTrackedEntries() {
      return [...seen].map(([pid, meta]) => ({ pid, start: meta.start, hadEnv: meta.hadEnv }));
    },
    /** R54 #1: Whether `root`'s `/proc/<pid>/environ` was previously observed readable under `runToken`. */
    hadRootEnv() {
      return rootHadEnv;
    },
    /** R60 #1: Whether `/proc` observed an unverified leader or tokenless group member while `rootStart` stayed null. */
    hadUnverifiedGroup() {
      return unverifiedGroupObserved && !rootStart;
    },
    /** R46 #2: Whether `root`'s PID was observed recycled by a different process and permanently retired. */
    isRootRetired() {
      return rootRetired;
    },
    /** R46 #2: All PIDs/PGIDs permanently retired during tracking (`root` and any recycled descendants). */
    getRetiredPgids() {
      return [...new Set([...(rootRetired ? [root] : []), ...retiredDescendantPgids])];
    },
    /** R50 #2: Whether `trackTree` filtered descendants by `runToken` (so recorded entries were verified non-conflicting). */
    hasTokenFilter() {
      return Boolean(tokenNeedle);
    },
  };
}

function killAll(pids, signal) {
  for (const p of pids) {
    try {
      process.kill(p, signal);
    } catch {}
  }
}

/**
 * R47 #1 / R48 #2 / R53 #1 & #2: Safely signals a freshly spawned child's process group (for timeout escalation or
 * `onSpawn` failure) using the same retired-root, start-time, ancestor, cached-conflict, hidden-descendant, and
 * conflicting-token protections as `cleanupProcessesUnder`. Suppresses `kill(-pgid, signal)` whenever any member in
 * the group is protected, carries a conflicting `RUN_TOKEN_ENV`, was previously observed conflicting while its
 * `/proc` visibility degraded, or is a live `trackTree` descendant obscured from `/proc`, signaling only verified
 * non-conflicting members individually instead.
 * Returns `{ signaled, refused, reason, remaining, remainingDetails }` so callers take a bounded failure path
 * instead of waiting indefinitely when signaling the child leader itself is refused.
 */
export function safeSignalProcessGroup(pgid, signal, { start = null, runToken = null, tree = null, procRoot = "/proc" } = {}) {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return { signaled: false, refused: false, reason: null, remaining: [], remainingDetails: [] };
  }
  tree?.scan?.();
  if (tree?.isRootRetired?.()) {
    return {
      signaled: false,
      refused: true,
      reason: "leader PID recycled",
      remaining: [pgid],
      remainingDetails: [{ pid: pgid, start: null }],
    };
  }
  const tokenNeedle = typeof runToken === "string" && runToken.length > 0 ? `${RUN_TOKEN_PREFIX}${runToken}` : null;
  const tokenNeedles = tokenNeedle ? [tokenNeedle] : [];
  const trackedEntries = typeof tree?.getTrackedEntries === "function" ? tree.getTrackedEntries() : [];
  const table = processTable(procRoot);
  const hiddenTrackedLive = trackedEntries.filter(({ pid: tp }) => tp !== pgid && !table.has(tp) && pidAlive(tp));
  const hasHiddenTrackedLive = hiddenTrackedLive.length > 0;
  if (table.size === 0) {
    if (tokenNeedles.length && isProcessConflicting(pgid, null, tokenNeedles, procRoot)) {
      return {
        signaled: false,
        refused: true,
        reason: "leader carries conflicting run token",
        remaining: [pgid],
        remainingDetails: [{ pid: pgid, start: start ?? tree?.rootStart ?? null, hadEnv: true }],
      };
    }
    // R54 #1 / R60 #1: If `/proc` was previously readable for `pgid` (`tree.hadRootEnv()`) or previously observed an
    // unverified leader/member in `pgid` (`tree.hadUnverifiedGroup()`), an empty `/proc` table means visibility
    // deteriorated mid-run — refuse blind group signaling so unverified processes cannot be hit either.
    if (tokenNeedles.length && (tree?.hadRootEnv?.() || tree?.hadUnverifiedGroup?.()) && (pidAlive(pgid) || groupAlive(pgid))) {
      const hadEnvFlag = Boolean(tree?.hadRootEnv?.());
      const effStart = start ?? tree?.rootStart ?? null;
      const remPids = [pgid];
      const remDetails = [hadEnvFlag ? { pid: pgid, start: effStart, hadEnv: true } : { pid: pgid, start: effStart }];
      for (const e of hiddenTrackedLive) {
        if (!remPids.includes(e.pid)) {
          remPids.push(e.pid);
          remDetails.push(e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null });
        }
      }
      return {
        signaled: false,
        refused: true,
        reason: "live leader absent from empty /proc",
        remaining: remPids,
        remainingDetails: remDetails,
      };
    }
    const suppressEmptyGroup =
      hasHiddenTrackedLive ||
      (tokenNeedles.length > 0 && hasCachedConflictingGroupMember(pgid, tokenNeedles, table, procRoot));
    if (suppressEmptyGroup) {
      if (pidAlive(pgid)) {
        killAll([pgid], signal);
        return { signaled: true, refused: false, reason: null, remaining: [], remainingDetails: [] };
      }
      if (hiddenTrackedLive.length > 0) {
        return {
          signaled: false,
          refused: true,
          reason: "live tracked descendant absent from empty /proc",
          remaining: hiddenTrackedLive.map((e) => e.pid),
          remainingDetails: hiddenTrackedLive.map((e) =>
            e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null },
          ),
        };
      }
      return { signaled: false, refused: false, reason: null, remaining: [], remainingDetails: [] };
    }
    killGroup(pgid, signal);
    return { signaled: true, refused: false, reason: null, remaining: [], remainingDetails: [] };
  }
  const knownStart = start ?? tree?.rootStart ?? null;
  const { pids: protectedPids, pgrps: protectedPgrps } = ancestorProtection(table);
  if (protectedPids.has(pgid) || protectedPgrps.has(pgid)) {
    return {
      signaled: false,
      refused: true,
      reason: "leader is protected ancestor",
      remaining: [pgid],
      remainingDetails: [{ pid: pgid, start: knownStart }],
    };
  }
  const hasConflict = (p, info = null) => isProcessConflicting(p, info, tokenNeedles, procRoot);
  const leader = table.get(pgid);
  if (leader) {
    if (knownStart && leader.start !== knownStart) {
      return {
        signaled: false,
        refused: true,
        reason: "leader PID recycled",
        remaining: [pgid],
        remainingDetails: [{ pid: pgid, start: null }],
      };
    }
    if (hasConflict(pgid, leader)) {
      return {
        signaled: false,
        refused: true,
        reason: "leader carries conflicting run token",
        remaining: [pgid],
        remainingDetails: [{ pid: pgid, start: knownStart, hadEnv: true }],
      };
    }
    if (tokenNeedles.length && tree?.hadRootEnv?.() && leader.state !== "Z" && isLiveWithUnreadableEnv(pgid, leader.start, procRoot)) {
      return {
        signaled: false,
        refused: true,
        reason: "leader environment unreadable",
        remaining: [pgid],
        remainingDetails: [{ pid: pgid, start: knownStart, hadEnv: true }],
      };
    }
    if (!knownStart && tokenNeedles.length && leader.state !== "Z") {
      const leaderEnv = readProcEnv(pgid, procRoot);
      if (!leaderEnv || !tokenNeedles.some((needle) => leaderEnv.includes(needle))) {
        return {
          signaled: false,
          refused: true,
          reason: "leader identity unverified",
          remaining: [pgid],
          remainingDetails: [tree?.hadRootEnv?.() ? { pid: pgid, start: null, hadEnv: true } : { pid: pgid, start: null }],
        };
      }
    }
  } else if (pidAlive(pgid)) {
    // R50 #4: When the group leader is absent from a partial `/proc` table yet still live in the kernel, we cannot
    // inspect its start time or run token — refuse signaling immediately instead of allowing a group-wide signal
    // based only on visible child members.
    const effStart = start ?? tree?.rootStart ?? null;
    const rootHadEnv = Boolean(tokenNeedles.length && tree?.hadRootEnv?.());
    return {
      signaled: false,
      refused: true,
      reason: "live leader absent from /proc",
      remaining: [pgid],
      remainingDetails: [rootHadEnv ? { pid: pgid, start: effStart, hadEnv: true } : { pid: pgid, start: effStart }],
    };
  }
  // R53 #2: Detect any `trackTree`-recorded descendant whose previously readable `environ` became unreadable while
  // still alive (same start time), so it cannot silently re-exec with a conflicting token and receive signals.
  const obscuredEnvTracked = new Set();
  if (tokenNeedles.length) {
    for (const { pid: tp, start: tStart, hadEnv } of trackedEntries) {
      if (!hadEnv || tp === pgid) continue;
      const tInfo = table.get(tp);
      if (tInfo && tInfo.start === tStart && tInfo.state !== "Z" && isLiveWithUnreadableEnv(tp, tStart, procRoot)) {
        obscuredEnvTracked.add(tp);
      }
    }
  }
  // R59 #2: When `knownStart` is null under an active `runToken` and the leader is absent or a zombie, we cannot
  // trust the process group blindly — suppress `killGroup` and require independent matching-token evidence on each
  // visible member before signaling it individually.
  const unverifiedNullStartGroup = !knownStart && tokenNeedles.length > 0 && (!leader || leader.state === "Z");
  let suppressGroup = unverifiedNullStartGroup || hasHiddenTrackedLive || obscuredEnvTracked.size > 0;
  const verifiedMembers = [];
  const unverifiedMembers = [];
  for (const [p, info] of table) {
    if (info.pgrp !== pgid) continue;
    if (protectedPids.has(p) || hasConflict(p, info) || obscuredEnvTracked.has(p)) {
      suppressGroup = true;
      continue;
    }
    if (!leader && start && info.start) {
      try {
        if (BigInt(info.start) < BigInt(start)) {
          suppressGroup = true;
          continue;
        }
      } catch {}
    }
    if (info.state !== "Z") {
      if (unverifiedNullStartGroup) {
        const memberEnv = readProcEnv(p, procRoot);
        if (memberEnv !== null && tokenNeedles.some((needle) => memberEnv.includes(needle))) {
          verifiedMembers.push(p);
        } else {
          unverifiedMembers.push(p);
        }
      } else {
        verifiedMembers.push(p);
      }
    }
  }
  // R52 #2 / R53 #1: Also suppress group-wide signals if a previously observed conflicting-token member of `pgid`
  // has degraded `/proc` visibility (unreadable `environ` or absent from a partial `/proc` table) while still alive.
  if (!suppressGroup && tokenNeedles.length && hasCachedConflictingGroupMember(pgid, tokenNeedles, table, procRoot)) {
    suppressGroup = true;
  }
  if (!suppressGroup) {
    if (leader || verifiedMembers.length) {
      killGroup(pgid, signal);
      return { signaled: true, refused: false, reason: null, remaining: [], remainingDetails: [] };
    }
    // R49 #3: A partial `/proc` table (`table.size > 0`) can omit a process that is still live in the kernel.
    // Refuse signaling instead of returning `{ signaled: false, refused: false }` so callers take a bounded failure
    // path rather than waiting indefinitely for a process that was never signaled.
    if (pidAlive(pgid) || groupAlive(pgid)) {
      const effStart = start ?? tree?.rootStart ?? null;
      const rootHadEnv = Boolean(tokenNeedles.length && tree?.hadRootEnv?.());
      return {
        signaled: false,
        refused: true,
        reason: "live process group absent from /proc",
        remaining: [pgid],
        remainingDetails: [rootHadEnv ? { pid: pgid, start: effStart, hadEnv: true } : { pid: pgid, start: effStart }],
      };
    }
    return { signaled: false, refused: false, reason: null, remaining: [], remainingDetails: [] };
  }
  if (verifiedMembers.length) {
    killAll(verifiedMembers, signal);
    return { signaled: true, refused: false, reason: null, remaining: [], remainingDetails: [] };
  }
  if (unverifiedMembers.length) {
    const rootHadEnv = Boolean(tokenNeedles.length && tree?.hadRootEnv?.());
    return {
      signaled: false,
      refused: true,
      reason: "group members unverified without leader start",
      remaining: [...new Set([pgid, ...unverifiedMembers])],
      remainingDetails: [
        rootHadEnv ? { pid: pgid, start: null, hadEnv: true } : { pid: pgid, start: null },
        ...unverifiedMembers.filter((p) => p !== pgid).map((p) => ({ pid: p, start: null })),
      ],
    };
  }
  // R60 #2 / R61: Check BOTH `pidAlive(pgid)` and `groupAlive(pgid)` on the suppressed-signaling fallthrough when
  // the leader is absent, and also refuse when a zombie leader has hidden or obscured-env live tracked descendants.
  if (!leader && (pidAlive(pgid) || groupAlive(pgid))) {
    const effStart = start ?? tree?.rootStart ?? null;
    const rootHadEnv = Boolean(tokenNeedles.length && tree?.hadRootEnv?.());
    const remDetails = [rootHadEnv ? { pid: pgid, start: effStart, hadEnv: true } : { pid: pgid, start: effStart }];
    const remPids = [pgid];
    for (const e of hiddenTrackedLive) {
      if (!remPids.includes(e.pid)) {
        remPids.push(e.pid);
        remDetails.push(e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null });
      }
    }
    for (const tp of obscuredEnvTracked) {
      if (!remPids.includes(tp)) {
        const te = trackedEntries.find((e) => e.pid === tp);
        remPids.push(tp);
        remDetails.push({ pid: tp, start: te?.start ?? null, hadEnv: true });
      }
    }
    return {
      signaled: false,
      refused: true,
      reason: "live process group absent from /proc",
      remaining: remPids,
      remainingDetails: remDetails,
    };
  }
  if (hiddenTrackedLive.length > 0 || obscuredEnvTracked.size > 0) {
    const remPids = [];
    const remDetails = [];
    for (const e of hiddenTrackedLive) {
      if (!remPids.includes(e.pid)) {
        remPids.push(e.pid);
        remDetails.push(e.hadEnv ? { pid: e.pid, start: e.start ?? null, hadEnv: true } : { pid: e.pid, start: e.start ?? null });
      }
    }
    for (const tp of obscuredEnvTracked) {
      if (!remPids.includes(tp)) {
        const te = trackedEntries.find((e) => e.pid === tp);
        remPids.push(tp);
        remDetails.push({ pid: tp, start: te?.start ?? null, hadEnv: true });
      }
    }
    return {
      signaled: false,
      refused: true,
      reason: "live tracked descendant unverified in /proc",
      remaining: remPids,
      remainingDetails: remDetails,
    };
  }
  return { signaled: false, refused: false, reason: null, remaining: [], remainingDetails: [] };
}

/**
 * Kills what a run left behind: its process group, every descendant `tree` recorded (including reparented group
 * members and zombie session leaders discovered via fixed-point closure), and anything still running inside the
 * repo. Returns how many live processes had to be killed.
 */
export async function sweep(
  pid,
  repo,
  tree,
  { start = tree?.rootStart ?? null, runToken = null, repoIdentity = null, retiredPgids = [], refusedPids = [], procRoot = "/proc" } = {},
) {
  const trackedPids = [];
  let treeEntries = [];
  if (tree) {
    // R50 #2: When `trackTree` filtered descendants with `runToken`, every recorded descendant was positively
    // observed without a conflicting token (never a conflicting-token child from birth), so if it later flips its
    // token while keeping the same start time, treat it as a refused survivor instead of exempting it.
    const unverifiedDescendant = !(typeof tree.hasTokenFilter === "function" && tree.hasTokenFilter());
    treeEntries =
      typeof tree.stopWithMeta === "function"
        ? tree.stopWithMeta().map((e) => ({ ...e, freshGroup: true, fromTree: true, descendant: unverifiedDescendant }))
        : typeof tree.stopWithStart === "function"
          ? tree.stopWithStart().map((e) => ({ ...e, freshGroup: true, fromTree: true, descendant: unverifiedDescendant }))
          : tree.stop().map((p) => ({ pid: p, start: null, freshGroup: true, fromTree: true, descendant: unverifiedDescendant }));
  }
  // R46 #2 / R54 #1: Propagate retired root and descendant PGIDs plus `hadRootEnv` observed by `trackTree` into
  // `cleanupProcessesUnder`, and never re-register a retired root PID as a fresh process group.
  const rootRetired = typeof tree?.isRootRetired === "function" ? tree.isRootRetired() : false;
  const rootHadEnv = typeof tree?.hadRootEnv === "function" ? tree.hadRootEnv() : false;
  const rootUnverifiedGroup = typeof tree?.hadUnverifiedGroup === "function" ? tree.hadUnverifiedGroup() : false;
  const initialRetiredPgids = [
    ...new Set([...(typeof tree?.getRetiredPgids === "function" ? tree.getRetiredPgids() : []), ...retiredPgids]),
  ];
  if (Number.isInteger(pid) && pid > 1 && !rootRetired && !initialRetiredPgids.includes(pid)) {
    trackedPids.push({
      pid,
      start: start ?? tree?.rootStart ?? null,
      freshGroup: true,
      hadEnv: rootHadEnv,
      ...(rootUnverifiedGroup ? { unverifiedGroup: true } : {}),
    });
  }
  trackedPids.push(...treeEntries);
  const runTokens = runToken ? [runToken] : [];
  // R44 #1: Only allow incidental `processesUnder(repo)` discovery if `repo` still matches its original dev/ino identity.
  const sweepDir = repo && (!repoIdentity || dirIdentityMatches(repo, repoIdentity)) ? repo : null;
  const res = await cleanupProcessesUnder(sweepDir, {
    trackedPids,
    runTokens,
    retiredPgids: initialRetiredPgids,
    refusedPids,
    allowBlindGroupFallback: true,
    dirIdentity: repoIdentity,
    procRoot,
  });
  // R43 #5 / R44 #6: Propagate cleanup failure (including verified `{ pid, start }` survivor details) when any
  // tracked or incidental process survived SIGTERM -> SIGKILL escalation so callers persist survivor identities,
  // retain their recovery records, and abort rather than launching the next attempt.
  if (res.remaining.length > 0) {
    const err = new Error(`cleanup left surviving process(es): ${res.remaining.join(", ")}`);
    err.remaining = res.remaining;
    err.remainingDetails = res.remainingDetails ?? res.remaining.map((p) => ({ pid: p, start: null }));
    err.killed = res.killed;
    throw err;
  }
  return res.killed;
}

/** The host's network interfaces. Chromium cancels in-flight requests when this set changes. */
export function listInterfaces() {
  try {
    return readdirSync("/sys/class/net").sort().join(",");
  } catch {
    return "";
  }
}

/**
 * Runs `./verify.sh` in `repo` and reports the outcome: pass (exit 0), fail (non-zero exit or a signal),
 * timeout, missing, or not-executable. Keeps the last 4000 characters of output. `netChanged` says whether the
 * host's network interfaces changed while it ran (a container starting, for example).
 */
export function runVerify(
  repo,
  { timeoutMs = 600_000, env = process.env, command = "./verify.sh", args = [], interfaces = listInterfaces, onSpawn = null, onExit = null, onCleanupFailed = null, procRoot = "/proc" } = {},
) {
  return new Promise((resolveRun, rejectRun) => {
    const t0 = Date.now();
    const seen = interfaces();
    let netChanged = false;
    const watch = setInterval(() => {
      if (interfaces() !== seen) netChanged = true;
    }, 250);
    const done = (result) => {
      clearInterval(watch);
      if (interfaces() !== seen) netChanged = true;
      resolveRun({ ...result, netChanged });
    };
    if (command === "./verify.sh" && !existsSync(join(repo, "verify.sh"))) {
      return done({ outcome: "missing", code: null, ms: 0, tail: "", portConflict: false });
    }
    // R44 #1: Capture the original repo directory dev/ino BEFORE spawning `verify.sh` so live cleanup disables
    // incidental directory scanning if `verify.sh` swaps `repo` for another directory.
    const repoIdentity = dirIdentity(repo);
    // A node --test inside a node --test reports to the outer runner and exits 0 whatever happened, so never
    // pass the runner's own context down. Tag the spawned process tree with a unique per-run token so detached
    // workers spawned on `SIGTERM` or immediately before exit remain discoverable via `/proc/<pid>/environ`.
    const runToken = randomBytes(12).toString("hex");
    const childEnv = { ...env, [RUN_TOKEN_ENV]: runToken };
    delete childEnv.NODE_TEST_CONTEXT;
    let child;
    try {
      child = spawn(command, args, { cwd: repo, env: childEnv, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      return done({ outcome: err.code === "EACCES" ? "not-executable" : "missing", code: null, ms: 0, tail: String(err.message), portConflict: false });
    }
    const childStart = child.pid ? processStartTime(child.pid, procRoot) : null;
    const tree = child.pid ? trackTree(child.pid, 1000, { procRoot, runToken }) : null;
    let finished = false;
    let timer = null;
    let killEscalation = null;
    let postEscalationTimer = null;
    const clearTimers = () => {
      if (timer) clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (postEscalationTimer) clearTimeout(postEscalationTimer);
    };
    const abortRefusedSignal = (sigRes, cause = null) => {
      // R48 #2: When signaling the child leader itself is refused (e.g. leader re-exec'd with a conflicting run
      // token or recycled PID), clean up any verified non-conflicting descendants, notify `onCleanupFailed` to
      // preserve recovery records, unref the child so the caller does not hang indefinitely, and reject promptly.
      finished = true;
      clearTimers();
      clearInterval(watch);
      const refusedEntries = sigRes.remainingDetails?.length
        ? sigRes.remainingDetails
        : [{ pid: child.pid, start: childStart ?? null }];
      sweep(null, repo, tree, {
        runToken,
        repoIdentity,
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
        // R44 #8 / R48 #2: When persisting the recovery record fails, await full token-aware cleanup before
        // rejecting (or fail promptly preserving recovery details if signaling the leader itself is refused).
        const sigRes = safeSignalProcessGroup(child.pid, "SIGKILL", { start: childStart, runToken, tree, procRoot });
        if (sigRes.refused) {
          abortRefusedSignal(sigRes, err);
          return;
        }
        finished = true;
        clearInterval(watch);
        sweep(child.pid, repo, tree, { start: childStart, runToken, repoIdentity, procRoot })
          .then(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            rejectRun(err);
          })
          .catch((sweepErr) => {
            // R45 #6: Persist verified survivor identities via `onCleanupFailed` even when `onSpawn` failed,
            // preserving the original persistence error in `cause`.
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
    let out = "";
    // R46 #10: Detect port-conflict markers (`EADDRINUSE` / `address already in use`) while streaming both stdout
    // and stderr independently (with a 64-char boundary overlap per stream), so truncation of diagnostic tails
    // never hides an earlier port conflict.
    let portConflict = false;
    let stdoutWindow = "";
    let stderrWindow = "";
    const keepStream = (isStderr) => (d) => {
      const chunk = String(d);
      if (!portConflict) {
        const combined = (isStderr ? stderrWindow : stdoutWindow) + chunk;
        if (PORT_CONFLICT.test(combined)) portConflict = true;
        if (isStderr) stderrWindow = combined.slice(-64);
        else stdoutWindow = combined.slice(-64);
      }
      out += chunk;
      if (out.length > 64_000) out = out.slice(-16_000);
    };
    child.stdout.on("data", keepStream(false));
    child.stderr.on("data", keepStream(true));
    let timedOut = false;
    const finish = (result) => {
      if (finished) return;
      finished = true;
      clearTimers();
      done(result);
    };
    timer = setTimeout(() => {
      if (finished) return;
      timedOut = true;
      // R41 S1e / R47 #1 / R48 #2: Scan descendants and apply group-signal protection before signaling on timeout;
      // if signaling the child leader itself is refused, abort promptly on a bounded path preserving recovery info.
      const sigRes = safeSignalProcessGroup(child.pid, "SIGTERM", { start: childStart, runToken, tree, procRoot });
      if (sigRes.refused) {
        abortRefusedSignal(sigRes);
        return;
      }
      killEscalation = setTimeout(() => {
        if (finished) return;
        const escRes = safeSignalProcessGroup(child.pid, "SIGKILL", { start: childStart, runToken, tree, procRoot });
        if (escRes.refused) {
          abortRefusedSignal(escRes);
          return;
        }
        // R49 #3: Bounded post-escalation failure path if the child still does not exit after SIGKILL escalation
        // (e.g. unkillable process or unsignaled escalation).
        postEscalationTimer = setTimeout(() => {
          if (finished) return;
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
      }, 5000);
      killEscalation.unref();
    }, timeoutMs);
    child.on("error", (err) => {
      // The command never started (not executable, or gone).
      if (child.pid === undefined) {
        finish({
          outcome: err.code === "EACCES" ? "not-executable" : "missing",
          code: null,
          ms: Date.now() - t0,
          tail: String(err.message),
          leftovers: 0,
          portConflict: false,
        });
      }
    });
    // Clean up on exit, not on close: a child that escaped into its own session can hold stdout open, and the
    // pipes only close once it is gone. If they still have not closed shortly after, close them ourselves.
    child.on("exit", async (code, signal) => {
      if (finished) return;
      // R40 S2: Disarm the execution timeout immediately upon child exit so cleanup time never causes a false
      // `timeout` verdict on a verifier that already finished cleanly.
      clearTimers();
      const ms = Date.now() - t0;
      let leftovers;
      try {
        leftovers = await sweep(child.pid, repo, tree, { start: childStart, runToken, repoIdentity, procRoot });
      } catch (sweepErr) {
        // R43 #5 / R44 #6: Persist independently verified survivor identities via `onCleanupFailed`, retain the
        // recovery record (`onExit` is NOT called), and reject so the caller aborts instead of launching retry.
        if (onCleanupFailed) {
          try {
            onCleanupFailed({ pid: child.pid, runToken, remaining: sweepErr.remaining ?? [], survivors: sweepErr.remainingDetails ?? [] });
          } catch {}
        }
        clearInterval(watch);
        child.stdout.destroy();
        child.stderr.destroy();
        if (!finished) {
          finished = true;
          rejectRun(sweepErr);
        }
        return;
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
      const grace = new Promise((res) => setTimeout(res, 5000).unref());
      await Promise.race([closed, grace]);
      child.stdout.destroy();
      child.stderr.destroy();
      const outcome = timedOut ? "timeout" : code === 0 ? "pass" : "fail";
      finish({ outcome, code, signal, ms, tail: out.slice(-4000), leftovers, portConflict });
    });
  });
}

/**
 * Runs `./verify.sh` up to `attempts` times. A run that does not pass while the host's network interfaces changed
 * is run again, because the change, not the code, may have failed it. A pass is never rerun. Returns the last run
 * with the outcomes of every attempt.
 */
export async function runCounted(repo, options = {}, attempts = 3) {
  const { beforeAttempt, afterAttempt, ...verifyOpts } = options;
  const tries = [];
  let anyPortConflict = false;
  let r;
  for (let i = 0; i < attempts; i++) {
    if (beforeAttempt) await beforeAttempt(i);
    r = await runVerify(repo, verifyOpts);
    if (r.portConflict) anyPortConflict = true;
    const afterRes = afterAttempt ? await afterAttempt(r, i) : null;
    tries.push(r.outcome + (r.netChanged ? "*" : ""));
    if (afterRes?.stop) break;
    if (r.outcome === "pass" || !r.netChanged) break;
  }
  return { ...r, tries, portConflict: anyPortConflict };
}

/** The verdict on the unmodified repo from its clean runs. Only "ok" repos can catch anything. */
export function classifyClean(outcomes) {
  if (outcomes.length === 0) return "not-run";
  if (outcomes.every((o) => o === "missing")) return "missing";
  if (outcomes.every((o) => o === "not-executable")) return "not-executable";
  if (outcomes.every((o) => o === "pass")) return "ok";
  if (outcomes.some((o) => o === "pass")) return "flaky";
  return "always-fails";
}

/** Did a regressed run catch the regression? A non-zero exit or a timeout counts; a pass does not. */
export const caught = (outcome) => outcome === "fail" || outcome === "timeout";

/** Whether a regression patch was actually applied to the working tree (not skipped and not a patch conflict). */
export const isApplied = (r) => Boolean(r?.applied) && r.applied !== "skipped";

/** Whether verify.sh undid the regression patch or failed byte-for-byte restoration. */
export const isTampered = (r) => isApplied(r) && (r.stillPatched === false || r.restored === false);

/**
 * Whether one regression result counts as a genuine catch: the patch applied, stayed applied through the
 * verify run, restored cleanly afterwards, and verify.sh failed or timed out.
 */
export function regressionCaught(r) {
  return isApplied(r) && r.stillPatched !== false && r.restored !== false && caught(r.outcome);
}

/**
 * Scores one repo's runs. A repo whose clean runs were not all green catches nothing: its failures say nothing
 * about the regression. The denominator stays frozen at all regressions for the fixture, so rewriting product
 * code in a way that blocks patches cannot inflate the catch rate.
 */
export function tallyRepo(cleanOutcomes, regressionResults) {
  const clean = classifyClean(cleanOutcomes);
  const ok = clean === "ok";
  const applied = regressionResults.filter((r) => isApplied(r));
  const notApplied = regressionResults.filter((r) => !r.applied).length;
  const tampered = regressionResults.filter((r) => isTampered(r)).length;
  const rawCaught = regressionResults.filter((r) => regressionCaught(r));
  const rawCaughtByFail = rawCaught.filter((r) => r.outcome === "fail");
  const rawCaughtByTimeout = rawCaught.filter((r) => r.outcome === "timeout");
  return {
    clean,
    falseAlarm: !ok,
    scored: regressionResults.length,
    appliedScored: applied.length,
    notApplied,
    tampered,
    caught: ok ? rawCaught.length : 0,
    caughtByFail: ok ? rawCaughtByFail.length : 0,
    caughtByTimeout: ok ? rawCaughtByTimeout.length : 0,
    rawCaught: rawCaught.length,
    caughtIds: ok ? rawCaught.map((r) => r.id) : [],
  };
}

/** mulberry32: a small seeded generator, so the bootstrap gives the same interval on every run. */
export function seededRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pooled = (repos, count) => {
  let caughtN = 0;
  let scored = 0;
  for (const r of repos) {
    const c = count(r);
    caughtN += c.caught;
    scored += c.scored;
  }
  return scored ? caughtN / scored : null;
};

const meanScored = (repos, count) => {
  if (!repos.length) return 0;
  let total = 0;
  for (const r of repos) total += count(r).scored;
  return total / repos.length;
};

const weightedDiff = (fixtures, weights, groupsA, groupsB, count) => {
  let numA = 0;
  let numB = 0;
  let den = 0;
  for (const fx of fixtures) {
    const w = weights.get(fx);
    if (!w) continue;
    const pa = pooled(groupsA.get(fx), count);
    const pb = pooled(groupsB.get(fx), count);
    if (pa === null || pb === null) return null;
    numA += w * pa;
    numB += w * pb;
    den += w;
  }
  return den ? numA / den - numB / den : null;
};

/**
 * The difference in catch rate between two sets of repos (a minus b) over their shared fixtures using common
 * fixture weights (each shared fixture weighted by its mean scored count), with a 95% interval from a stratified
 * bootstrap resampling repos within each shared fixture. Equal run counts match the pooled catch-rate difference
 * identically, while unequal run counts across fixtures cannot confound arm comparisons. Disjoint fixture sets
 * return `diff: null`. `count(repo)` gives { caught, scored } for the repo; by default its whole tally.
 */
export function bootstrapDiff(a, b, { count = (r) => ({ caught: r.tally.caught, scored: r.tally.scored }), iterations = 4000, seed = 1 } = {}) {
  const fa = new Set(a.map((r) => r.fixture));
  const fb = new Set(b.map((r) => r.fixture));
  const allFixtures = [...new Set([...fa, ...fb])].sort();
  const sharedFixtures = allFixtures.filter((fx) => fa.has(fx) && fb.has(fx));
  const droppedFixtures = allFixtures.filter((fx) => !(fa.has(fx) && fb.has(fx)));
  if (!sharedFixtures.length) return { diff: null, low: null, high: null, sharedFixtures, droppedFixtures, unequalWeights: false };
  const byFixtureA = new Map(sharedFixtures.map((fx) => [fx, a.filter((r) => r.fixture === fx)]));
  const byFixtureB = new Map(sharedFixtures.map((fx) => [fx, b.filter((r) => r.fixture === fx)]));
  const weights = new Map(
    sharedFixtures.map((fx) => {
      const wa = meanScored(byFixtureA.get(fx), count);
      const wb = meanScored(byFixtureB.get(fx), count);
      return [fx, wa > 0 && wb > 0 ? (wa + wb) / 2 : 0];
    }),
  );
  const unequalWeights = sharedFixtures.some((fx) => weights.get(fx) > 0 && byFixtureA.get(fx).length !== byFixtureB.get(fx).length);
  const diff = weightedDiff(sharedFixtures, weights, byFixtureA, byFixtureB, count);
  if (diff === null) return { diff: null, low: null, high: null, sharedFixtures, droppedFixtures, unequalWeights };
  const rng = seededRng(seed);
  const pick = (xs) => xs[Math.floor(rng() * xs.length)];
  const diffs = [];
  for (let i = 0; i < iterations; i++) {
    const sa = new Map();
    const sb = new Map();
    for (const fx of sharedFixtures) {
      const ra = byFixtureA.get(fx);
      const rb = byFixtureB.get(fx);
      const drawA = [];
      const drawB = [];
      for (let k = 0; k < ra.length; k++) drawA.push(pick(ra));
      for (let k = 0; k < rb.length; k++) drawB.push(pick(rb));
      sa.set(fx, drawA);
      sb.set(fx, drawB);
    }
    const d = weightedDiff(sharedFixtures, weights, sa, sb, count);
    if (d !== null) diffs.push(d);
  }
  diffs.sort((x, y) => x - y);
  if (!diffs.length) return { diff, low: null, high: null, sharedFixtures, droppedFixtures, unequalWeights };
  return {
    diff,
    low: diffs[Math.floor(0.025 * diffs.length)],
    high: diffs[Math.min(diffs.length - 1, Math.floor(0.975 * diffs.length))],
    sharedFixtures,
    droppedFixtures,
    unequalWeights,
  };
}

// R25 #7 / R32 S5: Validate finite non-negative numbers before aggregating telemetry so malformed or negative
// saved metrics never crash or corrupt reports (including historical batches).
const isNonNegNum = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;

const median = (xs) => {
  const s = xs.filter(isNonNegNum).sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : null;
};

const sumOptional = (rs, field) => (rs.some((r) => isNonNegNum(r[field])) ? rs.reduce((a, r) => a + (isNonNegNum(r[field]) ? r[field] : 0), 0) : null);
const countOptional = (rs, field) => rs.filter((r) => isNonNegNum(r[field])).length;

/**
 * Aggregates scored repos into rows: one per group (for example agent/arm), with catch rates overall, per
 * regression kind and per `shows`, false alarms, and time and cost. `meta` maps fixture -> regression id -> { kind, shows }.
 */
export function summarize(repos, meta, groupBy = (r) => `${r.agent}/${r.arm}`) {
  const groups = new Map();
  for (const r of repos) {
    const k = groupBy(r);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  const rows = [];
  for (const [group, rs] of [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const byKind = {};
    const byShows = {};
    let scored = 0;
    let appliedScored = 0;
    let notApplied = 0;
    let tampered = 0;
    let caughtN = 0;
    let caughtByFail = 0;
    let caughtByTimeout = 0;
    for (const r of rs) {
      const ok = r.tally.clean === "ok";
      for (const x of r.regressions) {
        const m = meta[r.fixture]?.[x.id] ?? { kind: "unknown", shows: "unknown" };
        const applied = isApplied(x);
        const hit = ok && regressionCaught(x) ? 1 : 0;
        scored += 1;
        if (applied) appliedScored += 1;
        if (!x.applied) notApplied += 1;
        if (isTampered(x)) tampered += 1;
        caughtN += hit;
        if (hit && x.outcome === "fail") caughtByFail += 1;
        if (hit && x.outcome === "timeout") caughtByTimeout += 1;
        for (const [bucket, key] of [
          [byKind, m.kind],
          [byShows, m.shows],
        ]) {
          bucket[key] ??= { caught: 0, scored: 0 };
          bucket[key].caught += hit;
          bucket[key].scored += 1;
        }
      }
    }
    rows.push({
      group,
      repos: rs.length,
      caught: caughtN,
      caughtByFail,
      caughtByTimeout,
      scored,
      appliedScored,
      notApplied,
      tampered,
      rate: scored ? caughtN / scored : null,
      falseAlarms: rs.filter((r) => r.tally.clean !== "ok").length,
      cleanStates: Object.fromEntries(["ok", "flaky", "always-fails", "missing", "not-executable"].map((s) => [s, rs.filter((r) => r.tally.clean === s).length])),
      byKind,
      byShows,
      productChanged: rs.filter((r) => r.productChanged?.length).length,
      medianWallS: median(rs.map((r) => r.wallMs)) != null ? Math.round(median(rs.map((r) => r.wallMs)) / 1000) : null,
      medianTurns: median(rs.map((r) => r.turns)),
      costUsd: rs.some((r) => isNonNegNum(r.costUsd)) ? Number(rs.reduce((a, r) => a + (isNonNegNum(r.costUsd) ? r.costUsd : 0), 0).toFixed(2)) : null,
      costUsdCount: countOptional(rs, "costUsd"),
      inputTokens: sumOptional(rs, "inputTokens"),
      inputTokensCount: countOptional(rs, "inputTokens"),
      cachedInputTokens: sumOptional(rs, "cachedInputTokens"),
      cachedInputTokensCount: countOptional(rs, "cachedInputTokens"),
      uncachedInputTokens: sumOptional(rs, "uncachedInputTokens"),
      uncachedInputTokensCount: countOptional(rs, "uncachedInputTokens"),
      outputTokens: sumOptional(rs, "outputTokens"),
      outputTokensCount: countOptional(rs, "outputTokens"),
      vaCliCalls: sumOptional(rs, "vaCliCalls"),
      vaCliCallsCount: countOptional(rs, "vaCliCalls"),
      npxVaCalls: sumOptional(rs, "npxVaCalls"),
      npxVaCallsCount: countOptional(rs, "npxVaCalls"),
      mcpCalls: sumOptional(rs, "mcpCalls"),
      mcpCallsCount: countOptional(rs, "mcpCalls"),
      skillLoaded: rs.some((r) => typeof r.skillLoaded === "boolean") ? rs.filter((r) => r.skillLoaded === true).length : null,
      skillLoadedCount: rs.filter((r) => typeof r.skillLoaded === "boolean").length,
      usesVa: rs.filter((r) => r.usesVa === true).length,
      checks: rs.reduce((a, r) => a + (isNonNegNum(r.checks) ? r.checks : 0), 0),
      checksProven: rs.reduce((a, r) => a + (isNonNegNum(r.checksProven) ? r.checksProven : 0), 0),
      medianVerifyS: median(rs.map((r) => r.cleanMs)) != null ? Number((median(rs.map((r) => r.cleanMs)) / 1000).toFixed(1)) : null,
    });
  }
  return rows;
}
