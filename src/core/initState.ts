import { createHash, randomUUID } from "node:crypto";
import { closeSync, fchmodSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertNoBreakOnDisk } from "./canFail.js";
import { withFileLock } from "./evidence.js";
import { realpathNative } from "./exec.js";
import { gitOrThrow } from "./git.js";
import { initImage, planInit, previewInit, type InitImage, type InitOptions } from "./init.js";
import { workflowPath } from "./initGithub.js";

const journal = "verify-anything-init.json";
const allowed = new Set(["verify.sh", "AGENTS.md", "CLAUDE.md", "GEMINI.md", ".verify/checks.json", ".verify/.gitignore", workflowPath]);
const directories = [".verify", ".github", ".github/workflows"];
type Options = InitOptions & { undo?: boolean };
type Preview = ReturnType<typeof previewInit>;

// Each edit appends or creates. The original is the unchanged prefix of the new
// file, so the journal needs only its length, permissions and content hash.
interface Stamp { bytes: number; mode: number; hash: string }
interface RecordEdit { path: string; before?: Stamp; after: Stamp }
// Older records have only a path. Never remove a directory without its identity.
type SavedDir = { path: string; id: string } | string;
interface Batch { temp: string; pending: boolean; files: RecordEdit[]; dirs: SavedDir[] }
interface Change { path: string; before?: InitImage; after?: InitImage; cleanupOnly?: boolean }

function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function stamp(image: InitImage): Stamp {
  return { bytes: Buffer.byteLength(image.text), mode: image.mode, hash: digest(image.text) };
}

function matches(image?: InitImage, expected?: Stamp, checkout = false): boolean {
  if (!image || !expected) return !image && !expected;
  // Git records only owner execute. Group and other access can change with
  // the checkout's umask. Writes, rollback and temporary files still match exactly.
  const mask = process.platform === "win32" ? 0o200 : checkout ? 0o100 : 0o777;
  return (image.mode & mask) === (expected.mode & mask) &&
    Buffer.byteLength(image.text) === expected.bytes && digest(image.text) === expected.hash;
}

/** Keep undo records in the checkout's own Git directory, including linked worktrees. */
function privateDir(repo: string): string {
  const marker = join(repo, ".git");
  const info = lstatSync(marker, { throwIfNoEntry: false });
  if (info?.isDirectory()) return marker;
  if (info?.isFile()) {
    const path = gitOrThrow(repo, ["rev-parse", "--absolute-git-dir"]).trimEnd();
    const backlink = initImage(path, "gitdir")?.text.trimEnd();
    if (backlink && realpathNative(resolve(path, backlink)) === realpathNative(marker)) return realpathNative(path);
  }
  throw new Error("Use a Git checkout with its own .git directory or a linked worktree.");
}

function validStamp(s: Stamp) {
  return s && Number.isSafeInteger(s.bytes) && s.bytes >= 0 && Number.isInteger(s.mode) && s.mode >= 0 && s.mode <= 0o777 &&
    typeof s.hash === "string" && /^[0-9a-f]{64}$/.test(s.hash);
}

function history(image?: InitImage): Batch[] {
  if (!image) return [];
  try {
    const batches: Batch[] = JSON.parse(image.text);
    if (Array.isArray(batches) && batches.every((b) =>
      typeof b.temp === "string" && /^\.va-init-[\da-f-]{36}\.tmp$/.test(b.temp) &&
      typeof b.pending === "boolean" && Array.isArray(b.dirs) && b.dirs.every((d) =>
        typeof d === "string" ? directories.includes(d) : directories.includes(d.path) && typeof d.id === "string") &&
      Array.isArray(b.files) && b.files.length > 0 && new Set(b.files.map((e) => e.path)).size === b.files.length &&
      b.files.every((e) => allowed.has(e.path) && validStamp(e.after) &&
        (e.before === undefined || (validStamp(e.before) && e.before.bytes < e.after.bytes && e.before.mode === e.after.mode))))) {
      return batches;
    }
  } catch { /* Avoid quoting private file contents. */ }
  throw new Error(`The local undo record ${journal} is invalid. Review it before continuing.`);
}

function exists(repo: string, path: string) {
  return Boolean(lstatSync(join(repo, path), { throwIfNoEntry: false }));
}

function protectsEvidence(repo: string, path: string) {
  return path === ".verify/.gitignore" && (exists(repo, ".verify/runs") || exists(repo, ".verify/can-fail.lock"));
}

function undoPlan(repo: string, batch?: Batch): { preview: Preview; changes: Change[] } {
  const changes: Change[] = [];
  const restoreCopies = new Map<string, Stamp>();
  const notes: string[] = [];
  const blockers: string[] = [];
  for (const saved of [...(batch?.files ?? [])].reverse()) {
    const { path } = saved;
    const before = initImage(repo, path, batch?.pending && !saved.before ? batch.temp : undefined);
    if (matches(before, saved.before, true)) continue; // Already restored or interrupted before this edit.
    if (!before || !matches(before, saved.after, true)) {
      blockers.push(`${path} has changed since setup. Keep your edits or restore the setup version before undoing it.`);
      continue;
    }
    // Restore the original permissions without widening access tightened since setup.
    const after = saved.before && { text: Buffer.from(before.text).subarray(0, saved.before.bytes).toString(), mode: saved.before.mode & before.mode };
    if (!matches(after, saved.before, true)) throw new Error(`The original contents of ${path} do not match the undo record.`);
    // A previous undo may already have written this copy before evidence arrived.
    if (batch?.pending && after) restoreCopies.set(path, stamp(after));
    if (protectsEvidence(repo, path)) {
      notes.push("Keep .verify/.gitignore so local evidence stays private.");
      if (before.temporary) changes.push({ path, before, cleanupOnly: true });
      continue;
    }
    changes.push({ path, before, after });
  }
  // A crash may leave a complete copy before the atomic rename. Clean it up
  // only if its name and contents both belong to this unfinished transaction.
  if (batch?.pending) {
    for (const dir of new Set(batch.files.map((f) => dirname(f.path)))) {
      if (changes.some((e) => e.before?.temporary === batch.temp && dirname(e.path) === dir)) continue;
      const path = dir === "." ? batch.temp : `${dir}/${batch.temp}`;
      const before = initImage(repo, path);
      if (!before) continue;
      if (batch.files.some((f) => dirname(f.path) === dir && (matches(before, f.after) || matches(before, restoreCopies.get(f.path))))) {
        changes.unshift({ path, before });
      } else {
        blockers.push(`Move ${path} outside the checkout before retrying undo. Its contents could not be confirmed.`);
      }
    }
  }
  if (blockers.length) changes.length = 0;
  const actions = changes.map(({ path, before, after, cleanupOnly }) => cleanupOnly ? {
    path, action: "cleanup", mode: before!.mode, diff: `Remove only the temporary link for ${path}.`,
  } : ({
    path, action: after ? "restore" : "remove", mode: after?.mode ?? before!.mode,
    diff: after ? `Restore ${path} to its contents before setup.` : `Remove ${path} created by setup.`,
  }));
  if (batch && !blockers.length && batch.dirs.some((d) => typeof d !== "string" && directoryId(directoryPath(repo, d.path)) === d.id)) {
    notes.push("Remove empty directories created by setup if they still match.");
  } else if (!actions.length && batch && !blockers.length) notes.push("Only the local undo record remains to clear.");
  const fingerprint = digest(JSON.stringify({ repo, batch, actions, notes }));
  return { preview: { repo, changes: actions, notes, blockers, fingerprint, command: "", prepare: "" }, changes };
}

function inspect(repo: string, options: Options, dir: string) {
  const original = initImage(dir, journal);
  const batches = history(original);
  const latest = batches.at(-1);
  if (options.undo) return { ...undoPlan(repo, latest), original, batches, pending: Boolean(latest) };
  if (latest?.pending) throw new Error("Setup was interrupted. Run va init --undo before trying again.");
  const plan = planInit(repo, options);
  for (const e of plan.edits) {
    if (!allowed.has(e.path) || !e.after.text.startsWith(e.before?.text ?? "") || Buffer.byteLength(e.after.text) > 1024 * 1024) {
      throw new Error(`Cannot safely add to ${e.path}. Review the file and try again.`);
    }
  }
  return { preview: previewInit(plan), changes: plan.edits as Change[], original, batches, pending: plan.edits.length > 0 };
}

export function reviewInit(repo: string, options: Options): { preview: Preview; pending: boolean } {
  const { preview, pending } = inspect(repo, options, privateDir(repo));
  return { preview, pending };
}

class PendingCopy extends Error {}

/** Build a complete file beside its destination. Create with no overwrite or
 * replace only after checking the exact version that was approved. */
function replace(root: string, { path, before, after, cleanupOnly }: Change, tempName: string = `.va-init-${randomUUID()}.tmp`) {
  const target = join(root, path);
  const check = () => {
    const current = initImage(root, path, before?.temporary);
    if (!matches(current, before && stamp(before)) || current?.temporary !== before?.temporary) {
      throw new Error(`${path} changed during setup. Preview it again.`);
    }
  };
  check();
  if (!after) {
    if (before?.temporary) unlinkSync(join(dirname(target), before.temporary));
    if (cleanupOnly) return;
    if (protectsEvidence(root, path)) throw new Error("Evidence appeared during undo. Kept its ignore rules. Rerun va init --undo.");
    return unlinkSync(target);
  }
  const temp = join(dirname(target), tempName);
  const fd = openSync(temp, "wx", 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(fd, after.text);
      fchmodSync(fd, after.mode);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    check();
    if (before || path === journal) {
      if (before && before.text.length > after.text.length && protectsEvidence(root, path)) {
        throw new Error("Evidence appeared during undo. Kept its ignore rules. Rerun va init --undo.");
      }
      renameSync(temp, target);
      renamed = true;
    } else linkSync(temp, target);
  } finally {
    if (!renamed) {
      try { unlinkSync(temp); } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new PendingCopy(`Could not remove ${temp}. Review va init --undo --dry-run.`);
      }
    }
  }
}

// Check the parent again on creation and cleanup. The directory may have
// changed since preview or an earlier interrupted setup.
function directoryPath(repo: string, path: string) {
  const parent = dirname(path);
  if (parent !== ".") {
    const info = lstatSync(join(repo, parent), { throwIfNoEntry: false });
    if (info && !info.isDirectory()) throw new Error(`${parent} changed during setup. Check the directory before continuing.`);
  }
  return join(repo, path);
}

function directoryId(target: string): string | undefined {
  const info = lstatSync(target, { bigint: true, throwIfNoEntry: false });
  if (!info?.isDirectory() || !info.ino) return;
  return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
}

function removeEmptyDirs(repo: string, dirs: SavedDir[]) {
  for (const d of [...dirs].reverse()) {
    if (typeof d === "string") continue;
    const target = directoryPath(repo, d.path);
    if (directoryId(target) !== d.id) continue;
    try { rmdirSync(target); } catch (e) {
      if (!["ENOTEMPTY", "EEXIST", "ENOENT"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    }
  }
}

/** Replan under a lock. Persist the undo record before the first project write.
 * A killed setup or partially completed undo can be resumed with --undo. */
export function applyInit(repo: string, options: Options, fingerprint?: string): { preview: Preview; pending: boolean } {
  const dir = privateDir(repo);
  return withFileLock(join(dir, journal + ".lock"), "Another project setup is in progress.", () => {
    assertNoBreakOnDisk(repo, "register");
    const { preview, changes, original, batches, pending } = inspect(repo, options, dir);
    if (fingerprint && (preview.blockers.length || preview.fingerprint !== fingerprint)) throw new Error("The project changed. Preview it again with va init --dry-run.");
    if (!pending || preview.blockers.length) return { preview, pending };
    let record = original;
    const save = () => {
      const after = batches.length ? { text: JSON.stringify(batches) + "\n", mode: 0o600 } : undefined;
      replace(dir, { path: journal, before: record, after });
      record = after;
    };
    if (options.undo) {
      const batch = batches.at(-1)!;
      batch.pending = true;
      save();
      for (const change of changes) replace(repo, change, batch.temp);
      removeEmptyDirs(repo, batch.dirs);
      batches.pop();
      save();
      return { preview, pending };
    }

    const batch: Batch = {
      temp: `.va-init-${randomUUID()}.tmp`,
      pending: true,
      files: changes.map((e) => ({ path: e.path, before: e.before && stamp(e.before), after: stamp(e.after!) })),
      dirs: [],
    };
    const missing = directories.filter((d) => changes.some((e) => e.path.startsWith(d + "/")) && !exists(repo, d));
    batches.push(batch);
    save();
    const done: Change[] = [];
    try {
      for (const path of missing) {
        const target = directoryPath(repo, path);
        mkdirSync(target);
        const id = directoryId(target);
        if (id) batch.dirs.push({ path, id });
      }
      if (batch.dirs.length) save();
      for (const change of changes) {
        replace(repo, change, batch.temp);
        done.push(change);
      }
      for (const file of batch.files) {
        if (!matches(initImage(repo, file.path), file.after)) throw new Error(`${file.path} changed during setup. Preview it again.`);
      }
      batch.pending = false;
      save();
    } catch (e) {
      if (e instanceof PendingCopy) throw e;
      const edited: string[] = [];
      try {
        for (const change of done.reverse()) {
          const { path, after, before } = change;
          if (protectsEvidence(repo, path)) continue;
          if (!matches(initImage(repo, path), stamp(after!))) {
            edited.push(path);
            continue;
          }
          replace(repo, { path, before: after, after: before }, batch.temp);
        }
        removeEmptyDirs(repo, batch.dirs);
        batches.pop();
        save();
      } catch {
        throw new Error("Setup stopped during recovery. Review the files with va init --undo --dry-run.");
      }
      if (edited.length) throw new Error(`Kept concurrent edits to ${edited.join(", ")}. Other changes rolled back. Preview again.`);
      throw e;
    }
    return { preview, pending };
  });
}
