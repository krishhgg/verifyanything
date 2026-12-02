import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import { isIgnored, parseIgnore } from "./ignore.js";
import { acquire, LOCK_NAME } from "./lock.js";

export const TMP_PREFIX = ".filesync-tmp-";
const IGNORE_FILE = ".syncignore";

/** Names filesync itself owns in the destination: never copied, never deleted. */
const own = (name) => name === LOCK_NAME || name.startsWith(`${LOCK_NAME}.`) || name.startsWith(TMP_PREFIX);

function readRules(source) {
  try {
    return parseIgnore(readFileSync(join(source, IGNORE_FILE), "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
}

function statOrNull(path) {
  try {
    return lstatSync(path);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Whether the destination copy needs replacing. */
function differs(srcPath, srcStat, destPath, destStat, checksum) {
  if (!destStat || !destStat.isFile()) return true;
  if (srcStat.size !== destStat.size) return true;
  if (checksum) return sha256(srcPath) !== sha256(destPath);
  return Math.abs(srcStat.mtimeMs - destStat.mtimeMs) >= 1;
}

/** Copies under a temporary name next to the target, then renames it into place. */
function copyFile(srcPath, srcStat, destPath) {
  const tmp = join(dirname(destPath), `${TMP_PREFIX}${process.pid}-${destPath.slice(dirname(destPath).length + 1)}`);
  try {
    copyFileSync(srcPath, tmp);
    chmodSync(tmp, srcStat.mode & 0o7777);
    utimesSync(tmp, srcStat.atime, srcStat.mtime);
    renameSync(tmp, destPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

function copyLink(target, destPath) {
  const tmp = join(dirname(destPath), `${TMP_PREFIX}${process.pid}-link`);
  rmSync(tmp, { force: true });
  symlinkSync(target, tmp);
  renameSync(tmp, destPath);
}

/**
 * Makes sure `destDir` is a real folder before the walk writes into it. A symbolic link there is replaced, so a sync
 * never writes through a link to somewhere outside the destination. A file there is in the way: that is reported.
 */
function prepareDir(destDir, rel) {
  const st = rel ? statOrNull(destDir) : null;
  if (st?.isSymbolicLink()) rmSync(destDir);
  else if (st && !st.isDirectory()) throw Object.assign(new Error("a file in the destination is where the source has a folder"), { code: "ENOTDIR" });
  mkdirSync(destDir, { recursive: true });
}

/**
 * Removes temporary files a killed sync left in the destination. Ignored folders are skipped, and a folder that
 * can't be read or cleaned is left as it is: neither stops the sync.
 */
function removeLeftovers(dest, rel, rules) {
  let entries;
  try {
    entries = readdirSync(join(dest, rel), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    try {
      if (e.name.startsWith(TMP_PREFIX)) rmSync(join(dest, r), { recursive: true, force: true });
      else if (e.isDirectory() && !isIgnored(rules, r, true)) removeLeftovers(dest, r, rules);
    } catch {}
  }
}

/**
 * Makes `dest` match `source`. Options: deleteExtra (remove what the source lacks), dryRun (report only),
 * checksum (compare contents, not size and time). Returns what it did; failures are listed, not thrown.
 */
export function sync(source, dest, { deleteExtra = false, dryRun = false, checksum = false } = {}) {
  const result = { copied: [], deleted: [], unchanged: 0, failed: [], dryRun };
  const rules = readRules(source);
  if (!dryRun) mkdirSync(dest, { recursive: true });
  const release = dryRun ? () => {} : acquire(dest);
  try {
    if (!dryRun) removeLeftovers(dest, "", rules);
    const seen = new Set();
    // Source folders that could not be read: --delete must not treat their copies as extra.
    const unread = new Set();
    const walk = (rel) => {
      const srcDir = join(source, rel);
      const destDir = join(dest, rel);
      if (!dryRun) prepareDir(destDir, rel);
      const entries = readdirSync(srcDir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (own(e.name) || isIgnored(rules, r, e.isDirectory())) continue;
        seen.add(r);
        const srcPath = join(source, r);
        const destPath = join(dest, r);
        try {
          if (e.isDirectory()) {
            walk(r);
            continue;
          }
          const destStat = statOrNull(destPath);
          if (e.isSymbolicLink()) {
            const target = readlinkSync(srcPath);
            const same = destStat?.isSymbolicLink() && readlinkSync(destPath) === target;
            if (same) result.unchanged++;
            else {
              if (!dryRun) copyLink(target, destPath);
              result.copied.push(r);
            }
            continue;
          }
          if (!e.isFile()) continue;
          const srcStat = lstatSync(srcPath);
          if (!differs(srcPath, srcStat, destPath, destStat, checksum)) {
            result.unchanged++;
            continue;
          }
          if (!dryRun) {
            if (destStat?.isDirectory()) {
              // A folder where the source has a file: replace it, unless it holds files .syncignore protects.
              if (keepsSomething(dest, r, rules)) throw Object.assign(new Error("a folder in the destination holds ignored files where the source has a file"), { code: "EISDIR" });
              rmSync(destPath, { recursive: true });
            }
            copyFile(srcPath, srcStat, destPath);
          }
          result.copied.push(r);
        } catch (err) {
          if (e.isDirectory()) unread.add(r);
          result.failed.push({ path: r, error: err.code ?? err.message });
        }
      }
    };
    walk("");
    if (deleteExtra && existsSync(dest)) removeExtra(dest, "", seen, unread, rules, dryRun, result);
  } finally {
    release();
  }
  return result;
}

/**
 * Whether a destination folder holds anything --delete must keep: an ignored path, or filesync's own files. A folder
 * it can't read counts as holding something, since nothing in it can be checked.
 */
function keepsSomething(dest, rel, rules) {
  let entries;
  try {
    entries = readdirSync(join(dest, rel), { withFileTypes: true });
  } catch {
    return true;
  }
  for (const e of entries) {
    const r = `${rel}/${e.name}`;
    if (own(e.name) || isIgnored(rules, r, e.isDirectory())) return true;
    if (e.isDirectory() && keepsSomething(dest, r, rules)) return true;
  }
  return false;
}

/** Deletes what is in the destination but not in the source. Ignored paths are left alone, at any depth. */
function removeExtra(dest, rel, seen, unread, rules, dryRun, result) {
  let entries;
  try {
    entries = readdirSync(join(dest, rel), { withFileTypes: true });
  } catch (err) {
    result.failed.push({ path: rel, error: err.code ?? err.message });
    return;
  }
  for (const e of entries) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (unread.has(r)) continue;
    if (own(e.name) || isIgnored(rules, r, e.isDirectory())) continue;
    try {
      // A folder the source lacks still goes through the walk when it holds something to keep.
      if (seen.has(r) || (e.isDirectory() && keepsSomething(dest, r, rules))) {
        if (e.isDirectory()) removeExtra(dest, r, seen, unread, rules, dryRun, result);
        continue;
      }
      if (!dryRun) rmSync(join(dest, r), { recursive: true, force: true });
      result.deleted.push(r);
    } catch (err) {
      result.failed.push({ path: r, error: err.code ?? err.message });
    }
  }
}
