import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, relative, isAbsolute } from "node:path";
import { execFileSync } from "node:child_process";
import { addEntry, currentRun, ensureVerifyDir, newEntryId, saveOutputs, VERIFY_DIR, type CanFailEntry, type CanFailVerdict } from "./evidence.js";
import { runCommand } from "./exec.js";
import { fileAtRef, filesDifferentFromRef, headCommit, isGitRepo, resolveRef } from "./git.js";
import { matchesAny } from "./glob.js";
import { getCheck, recordFailFirst } from "./checks.js";

export interface Edit {
  file: string;
  find: string;
  replace: string;
  /** Replace every occurrence instead of requiring exactly one. */
  all?: boolean;
}

export interface CanFailInput {
  command?: string;
  checkId?: string;
  name?: string;
  /** What the break does, in plain words. */
  description?: string;
  edits?: Edit[];
  /** A unified diff applied with `git apply`. */
  patch?: string;
  /** Put product files back to this ref (for a bug fix: the base branch) while keeping test files as they are now. */
  againstRef?: string;
  /** Globs kept at their current content when using againstRef. Defaults to common test paths. */
  keep?: string[];
  timeoutSeconds?: number;
}

export const DEFAULT_KEEP = [
  "**/*.test.*",
  "**/*.spec.*",
  "**/*.e2e.*",
  "**/__tests__/**",
  "**/test/**",
  "**/tests/**",
  "**/spec/**",
  "**/e2e/**",
  "**/*_test.go",
  "**/test_*.py",
  "**/*_test.py",
  "**/*Tests.swift",
  "**/*Test.java",
  "**/*Test.kt",
  "**/*_spec.rb",
  "**/testdata/**",
  "**/fixtures/**",
  ".verify/**",
  ".agents/**",
  ".claude/**",
  ".cursor/**",
  ".codex/**",
  "AGENTS.md",
  "CLAUDE.md",
];

interface Snapshot {
  path: string;
  existed: boolean;
  sha256?: string;
  backup?: string;
  mode?: number;
  /** Whether the file exists once the break is applied, and its sha256 then. */
  brokenExists: boolean;
  brokenSha256?: string;
}

interface LockFile {
  id: string;
  pid: number;
  startedAt: string;
  backupDir: string;
  snapshots: Snapshot[];
}

const LOCK = "can-fail.lock";

function sha(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Resolves symlinks in the longest existing prefix, so /var and /private/var on macOS compare equal. */
function canonical(path: string): string {
  let head = path;
  const rest: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) break;
    rest.unshift(basename(head));
    head = parent;
  }
  try {
    head = realpathSync(head);
  } catch {
    // Keep the unresolved path; the containment check below still applies.
  }
  return join(head, ...rest);
}

function safeRepoPath(repo: string, file: string): string {
  // Comparing real paths also refuses a symlink inside the repo that points outside it.
  const root = canonical(repo);
  const rel = relative(root, canonical(resolve(repo, file)));
  if (rel.startsWith("..") || isAbsolute(rel)) throw new Error(`${file} is outside the repository.`);
  if (rel.split(/[\\/]/)[0] === ".git") throw new Error(`Refusing to touch ${file}.`);
  return rel.split("\\").join("/");
}

/** sha256 of the file, or undefined when it does not exist. */
function hashOf(abs: string): string | undefined {
  try {
    return sha(readFileSync(abs));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** The temporary file a run writes next to `abs` before renaming it into place. */
function tempFor(abs: string, id: string): string {
  return join(dirname(abs), `.${basename(abs)}.va-${id}.tmp`);
}

/**
 * Replaces the file in one rename, so a kill never leaves it half written.
 * `content` undefined deletes the file.
 */
function writeWhole(abs: string, content: Buffer | undefined, id: string, mode?: number): void {
  if (content === undefined) {
    rmSync(abs, { force: true });
    return;
  }
  mkdirSync(dirname(abs), { recursive: true });
  const tmp = tempFor(abs, id);
  writeFileSync(tmp, content);
  if (mode !== undefined) chmodSync(tmp, mode);
  renameSync(tmp, abs);
}

interface RestoreResult {
  /** Every file holds its original bytes. */
  ok: boolean;
  /** Files someone changed while the break was applied. They are left as they are. */
  conflicts: string[];
  /** Restores that failed and can be retried. The lock stays until they succeed. */
  errors: string[];
}

/**
 * Puts back each file that still holds the break. A file that holds anything else was changed by someone
 * else while the break was applied: it is left as it is, and the original stays in the backup.
 */
function restoreSnapshots(repo: string, id: string, snapshots: Snapshot[]): RestoreResult {
  const conflicts: string[] = [];
  const errors: string[] = [];
  for (const s of snapshots) {
    const abs = join(repo, s.path);
    try {
      rmSync(tempFor(abs, id), { force: true });
      const now = hashOf(abs);
      if (now === s.sha256) continue;
      const holdsBreak = s.brokenExists ? now !== undefined && now === s.brokenSha256 : now === undefined;
      if (!holdsBreak) {
        conflicts.push(
          `${s.path} changed while the break was applied, so it was left as it is. ${s.existed && s.backup ? `The original is in ${relative(repo, s.backup)}.` : "It did not exist before the run."}`,
        );
        continue;
      }
      if (!s.existed) {
        rmSync(abs, { force: true });
        continue;
      }
      const bytes = readFileSync(s.backup!);
      if (sha(bytes) !== s.sha256) {
        errors.push(`the backup of ${s.path} at ${relative(repo, s.backup!)} does not match its recorded sha256`);
        continue;
      }
      writeWhole(abs, bytes, id, s.mode);
      if (hashOf(abs) !== s.sha256) errors.push(`${s.path} did not restore byte for byte`);
    } catch (e) {
      errors.push(`${s.path}: ${(e as Error).message}`);
    }
  }
  return { ok: !conflicts.length && !errors.length, conflicts, errors };
}

export interface RecoveryResult {
  recovered: boolean;
  files: string[];
  /** Files left as they are because someone changed them, and restores that failed. */
  problems: string[];
  /** True when a restore failed: the lock stays so the next run or `va restore` tries again. */
  retry: boolean;
}

/** Restores files left broken by a can-fail run that was killed before it could clean up. */
export function recoverInterruptedBreak(repoInput: string): RecoveryResult {
  const repo = resolve(repoInput);
  const lockPath = join(repo, VERIFY_DIR, LOCK);
  if (!existsSync(lockPath)) return { recovered: false, files: [], problems: [], retry: false };
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
  if (lock.pid !== process.pid && pidAlive(lock.pid)) {
    throw new Error(`Another can-fail run (pid ${lock.pid}) is changing files in this repo. Wait for it to finish.`);
  }
  const res = restoreSnapshots(repo, lock.id ?? "", lock.snapshots);
  if (!res.errors.length) unlinkSync(lockPath);
  return { recovered: true, files: lock.snapshots.map((s) => s.path), problems: [...res.conflicts, ...res.errors], retry: res.errors.length > 0 };
}

/** What `git apply` makes of each touched file, worked out in a scratch copy so the repo is not touched. */
function patchedContents(repo: string, patchFile: string, paths: string[]): Map<string, Buffer | undefined> {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "va-patch-")));
  try {
    for (const p of paths) {
      if (!existsSync(join(repo, p))) continue;
      mkdirSync(dirname(join(scratch, p)), { recursive: true });
      copyFileSync(join(repo, p), join(scratch, p));
    }
    try {
      execFileSync("git", ["apply", "--whitespace=nowarn", patchFile], {
        cwd: scratch,
        stdio: ["ignore", "pipe", "pipe"],
        // Keep git from finding a repository above the scratch directory.
        env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(scratch) },
      });
    } catch (e) {
      const err = e as { stderr?: Buffer };
      throw new Error(`The patch does not apply: ${err.stderr?.toString().trim() ?? "unknown error"}`);
    }
    return new Map(paths.map((p) => [p, existsSync(join(scratch, p)) ? readFileSync(join(scratch, p)) : undefined]));
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function touchedByPatch(repo: string, patchFile: string): string[] {
  const out = execFileSync("git", ["apply", "--numstat", "-z", patchFile], { cwd: repo, encoding: "utf8" });
  // Each record: added \t deleted \t path \0 (renames: added \t deleted \t \0 old \0 new \0)
  const parts = out.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const fields = parts[i]!.split("\t");
    if (fields.length >= 3 && fields[2]) files.push(fields[2]);
    else if (fields.length >= 2) {
      // rename: next two entries are old and new paths
      if (parts[i + 1]) files.push(parts[i + 1]!);
      if (parts[i + 2]) files.push(parts[i + 2]!);
      i += 2;
    }
  }
  return [...new Set(files)];
}

export interface CanFailResult {
  entry: CanFailEntry;
  explanation: string;
}

export async function checkCanFail(repoInput: string, input: CanFailInput): Promise<CanFailResult> {
  const repo = resolve(repoInput);
  const modes = [input.edits?.length ? "edits" : undefined, input.patch ? "patch" : undefined, input.againstRef ? "againstRef" : undefined].filter(Boolean);
  if (modes.length !== 1) throw new Error("Describe exactly one break: edits, a patch, or againstRef.");
  let command = input.command;
  let timeoutSeconds = input.timeoutSeconds;
  if (input.checkId) {
    const check = getCheck(repo, input.checkId);
    command = check.command;
    timeoutSeconds ??= check.timeoutSeconds;
  }
  if (!command) throw new Error("Pass a command or a registered check id.");

  ensureVerifyDir(repo);
  const prior = recoverInterruptedBreak(repo);
  if (prior.retry) throw new Error(`Files from an interrupted run could not be restored: ${prior.problems.join("; ")}`);

  const run = currentRun(repo);
  const id = newEntryId();
  const backupDir = join(run.dir, `can-fail-${id}`);
  mkdirSync(backupDir, { recursive: true });
  const name = input.name ?? input.checkId ?? command;
  const timeoutMs = (timeoutSeconds ?? 600) * 1000;

  // Work out which files the break touches and what it writes. Each file is read once, so the snapshot is
  // exactly the content the break was computed from.
  const read = new Map<string, Buffer | undefined>();
  const current = (rel: string): Buffer | undefined => {
    if (!read.has(rel)) read.set(rel, existsSync(join(repo, rel)) ? readFileSync(join(repo, rel)) : undefined);
    return read.get(rel);
  };
  let writes: { path: string; content?: Buffer }[] = [];
  let description = input.description;
  if (input.edits?.length) {
    const byFile = new Map<string, string>();
    for (const edit of input.edits) {
      const rel = safeRepoPath(repo, edit.file);
      const text = byFile.get(rel) ?? current(rel)?.toString("utf8");
      if (text === undefined) throw new Error(`${rel} does not exist.`);
      const count = text.split(edit.find).length - 1;
      if (count === 0) throw new Error(`The text to find was not found in ${rel}.`);
      if (count > 1 && !edit.all) throw new Error(`The text to find appears ${count} times in ${rel}. Add more context or set all: true.`);
      byFile.set(rel, edit.all ? text.split(edit.find).join(edit.replace) : text.replace(edit.find, () => edit.replace));
    }
    writes = [...byFile.entries()].map(([path, text]) => ({ path, content: Buffer.from(text, "utf8") }));
    description ??= `edited ${writes.map((w) => w.path).join(", ")}`;
  } else if (input.patch) {
    if (!isGitRepo(repo)) throw new Error("Applying a patch needs a git repository. Use edits instead.");
    const patchFile = join(backupDir, "break.patch");
    writeFileSync(patchFile, input.patch.endsWith("\n") ? input.patch : input.patch + "\n");
    const paths = touchedByPatch(repo, patchFile).map((path) => safeRepoPath(repo, path));
    for (const p of paths) current(p);
    const after = patchedContents(repo, patchFile, paths);
    writes = paths.map((path) => ({ path, content: after.get(path) }));
    description ??= `applied a patch to ${writes.map((w) => w.path).join(", ")}`;
  } else if (input.againstRef) {
    if (!isGitRepo(repo)) throw new Error("againstRef needs a git repository.");
    const ref = input.againstRef;
    if (!resolveRef(repo, ref)) throw new Error(`Could not resolve "${ref}".`);
    const keep = input.keep ?? DEFAULT_KEEP;
    const changed = (filesDifferentFromRef(repo, ref) ?? []).filter((f) => !matchesAny(f, keep));
    if (changed.length === 0) throw new Error(`Nothing to put back: every file that differs from ${ref} matches the keep globs, so the check would run against the same code.`);
    writes = changed.map((path) => ({ path: safeRepoPath(repo, path), content: fileAtRef(repo, ref, path) }));
    description ??= `product code put back to ${ref} (${writes.length} file${writes.length === 1 ? "" : "s"}), tests kept as they are now`;
  }

  // Snapshot everything the break may touch before running anything.
  const snapshots: Snapshot[] = writes.map((w, i) => {
    const abs = join(repo, w.path);
    const bytes = current(w.path);
    const brokenExists = w.content !== undefined;
    const brokenSha256 = w.content === undefined ? undefined : sha(w.content);
    if (bytes === undefined) return { path: w.path, existed: false, brokenExists, brokenSha256 };
    const backup = join(backupDir, `${i}.bak`);
    writeFileSync(backup, bytes);
    return { path: w.path, existed: true, sha256: sha(bytes), backup, mode: statSync(abs).mode & 0o7777, brokenExists, brokenSha256 };
  });

  // 1. Clean run.
  const cleanResult = await runCommand(command, { cwd: repo, timeoutMs });
  const clean = saveOutputs(run, `${name} (unbroken)`, cleanResult);

  // 2. Break, run, restore.
  const lockPath = join(repo, VERIFY_DIR, LOCK);
  const lock: LockFile = { id, pid: process.pid, startedAt: new Date().toISOString(), backupDir, snapshots };
  writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  let restored = false;
  let restoreProblems: string[] = [];
  const onSignal = (signal: NodeJS.Signals): void => {
    const res = restoreSnapshots(repo, id, snapshots);
    try {
      if (!res.errors.length) unlinkSync(lockPath);
    } catch {
      // already gone
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let broken;
  let changedFirst: string | undefined;
  try {
    // Write the break only over the exact bytes the snapshot holds. A file that changed during the clean
    // pass was edited by someone else; stop, and let the restore below undo what was already written.
    for (const [i, w] of writes.entries()) {
      const abs = join(repo, w.path);
      if (hashOf(abs) !== snapshots[i]!.sha256) {
        changedFirst = w.path;
        break;
      }
      writeWhole(abs, w.content, id, snapshots[i]!.mode);
    }
    if (!changedFirst) {
      const brokenResult = await runCommand(command, { cwd: repo, timeoutMs });
      broken = saveOutputs(run, `${name} (broken)`, brokenResult);
    }
  } finally {
    const res = restoreSnapshots(repo, id, snapshots);
    restored = res.ok;
    restoreProblems = [...res.conflicts, ...res.errors];
    if (!res.errors.length) unlinkSync(lockPath);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
  }
  if (changedFirst || !broken) {
    // The file that stopped the break was never broken; only problems with other files are worth reporting.
    const others = restoreProblems.filter((p) => !p.startsWith(`${changedFirst} `));
    throw new Error(`${changedFirst} changed while the clean pass ran, so no break was left in place. Rerun can-fail once nothing else is editing it.${others.length ? ` ${others.join(" ")}` : ""}`);
  }

  let verdict: CanFailVerdict;
  if (clean.spawnError || broken.spawnError) verdict = "error";
  else if (clean.passed && !broken.passed) verdict = "can-fail";
  else if (clean.passed && broken.passed) verdict = "never-fails";
  else if (!clean.passed && !broken.passed) verdict = "baseline-fails";
  else verdict = "inverted";

  const entry: CanFailEntry = {
    type: "can-fail",
    id,
    at: new Date().toISOString(),
    name,
    checkId: input.checkId,
    command,
    verdict,
    breakDescription: description ?? "unspecified break",
    brokenFiles: writes.map((w) => w.path),
    clean,
    broken,
    restored,
  };
  addEntry(run, entry);

  if (verdict === "can-fail" && input.checkId) {
    recordFailFirst(repo, input.checkId, { commit: isGitRepo(repo) ? headCommit(repo) : undefined, at: entry.at, break: entry.breakDescription });
  }

  const explanations: Record<CanFailVerdict, string> = {
    "can-fail": `The check passes on the current code and fails when ${entry.breakDescription}. It can catch this break.`,
    "never-fails": `The check passed even when ${entry.breakDescription}. It does not detect this break, so a pass proves nothing about it. Strengthen the check or pick a break it is meant to catch.`,
    "baseline-fails": "The check already fails on the current code, so the break proves nothing. Either the code has a bug (a finding) or the check is broken. Read the unbroken output first.",
    inverted: "The check fails on the current code and passes on the broken code. The check or the break is backwards.",
    error: `The command could not start: ${clean.spawnError ?? broken.spawnError}.`,
  };
  let explanation = explanations[verdict];
  if (prior.problems.length) explanation += ` Before this run: ${prior.problems.join(" ")}`;
  if (!restored) explanation += ` WARNING: ${restoreProblems.join(" ")} Backups are in ${relative(repo, backupDir)}.`;
  return { entry, explanation };
}
