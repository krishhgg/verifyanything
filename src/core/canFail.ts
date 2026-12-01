import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, unlinkSync } from "node:fs";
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
}

interface LockFile {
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

function restoreSnapshots(repo: string, snapshots: Snapshot[]): { ok: boolean; problems: string[] } {
  const problems: string[] = [];
  for (const s of snapshots) {
    const abs = join(repo, s.path);
    try {
      if (s.existed && s.backup) {
        mkdirSync(dirname(abs), { recursive: true });
        const bytes = readFileSync(s.backup);
        writeFileSync(abs, bytes);
        if (sha(readFileSync(abs)) !== s.sha256) problems.push(`${s.path} did not restore byte for byte`);
      } else if (!s.existed && existsSync(abs)) {
        unlinkSync(abs);
      }
    } catch (e) {
      problems.push(`${s.path}: ${(e as Error).message}`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Restores files left broken by a can-fail run that was killed before it could clean up. */
export function recoverInterruptedBreak(repoInput: string): { recovered: boolean; files: string[]; problems: string[] } {
  const repo = resolve(repoInput);
  const lockPath = join(repo, VERIFY_DIR, LOCK);
  if (!existsSync(lockPath)) return { recovered: false, files: [], problems: [] };
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as LockFile;
  if (lock.pid !== process.pid && pidAlive(lock.pid)) {
    throw new Error(`Another can-fail run (pid ${lock.pid}) is changing files in this repo. Wait for it to finish.`);
  }
  const res = restoreSnapshots(repo, lock.snapshots);
  if (res.ok) unlinkSync(lockPath);
  return { recovered: true, files: lock.snapshots.map((s) => s.path), problems: res.problems };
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
  if (prior.problems.length) throw new Error(`Files from an interrupted run could not be restored: ${prior.problems.join("; ")}`);

  const run = currentRun(repo);
  const id = newEntryId();
  const backupDir = join(run.dir, `can-fail-${id}`);
  mkdirSync(backupDir, { recursive: true });
  const name = input.name ?? input.checkId ?? command;
  const timeoutMs = (timeoutSeconds ?? 600) * 1000;

  // Work out which files the break touches and what it writes.
  let writes: { path: string; content?: Buffer }[] = [];
  let patchFile: string | undefined;
  let description = input.description;
  if (input.edits?.length) {
    const byFile = new Map<string, string>();
    for (const edit of input.edits) {
      const rel = safeRepoPath(repo, edit.file);
      const current = byFile.get(rel) ?? (existsSync(join(repo, rel)) ? readFileSync(join(repo, rel), "utf8") : undefined);
      if (current === undefined) throw new Error(`${rel} does not exist.`);
      const count = current.split(edit.find).length - 1;
      if (count === 0) throw new Error(`The text to find was not found in ${rel}.`);
      if (count > 1 && !edit.all) throw new Error(`The text to find appears ${count} times in ${rel}. Add more context or set all: true.`);
      byFile.set(rel, edit.all ? current.split(edit.find).join(edit.replace) : current.replace(edit.find, () => edit.replace));
    }
    writes = [...byFile.entries()].map(([path, text]) => ({ path, content: Buffer.from(text, "utf8") }));
    description ??= `edited ${writes.map((w) => w.path).join(", ")}`;
  } else if (input.patch) {
    if (!isGitRepo(repo)) throw new Error("Applying a patch needs a git repository. Use edits instead.");
    patchFile = join(backupDir, "break.patch");
    writeFileSync(patchFile, input.patch.endsWith("\n") ? input.patch : input.patch + "\n");
    try {
      execFileSync("git", ["apply", "--check", "--whitespace=nowarn", patchFile], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      const err = e as { stderr?: Buffer };
      throw new Error(`The patch does not apply: ${err.stderr?.toString().trim() ?? "unknown error"}`);
    }
    writes = touchedByPatch(repo, patchFile).map((path) => ({ path: safeRepoPath(repo, path) }));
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
    if (!existsSync(abs)) return { path: w.path, existed: false };
    const bytes = readFileSync(abs);
    const backup = join(backupDir, `${i}.bak`);
    writeFileSync(backup, bytes);
    return { path: w.path, existed: true, sha256: sha(bytes), backup };
  });

  // 1. Clean run.
  const cleanResult = await runCommand(command, { cwd: repo, timeoutMs });
  const clean = saveOutputs(run, `${name} (unbroken)`, cleanResult);

  // 2. Break, run, restore.
  const lockPath = join(repo, VERIFY_DIR, LOCK);
  const lock: LockFile = { pid: process.pid, startedAt: new Date().toISOString(), backupDir, snapshots };
  writeFileSync(lockPath, JSON.stringify(lock, null, 2));
  let restored = false;
  let restoreProblems: string[] = [];
  const onSignal = (signal: NodeJS.Signals): void => {
    restoreSnapshots(repo, snapshots);
    try {
      unlinkSync(lockPath);
    } catch {
      // already gone
    }
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let broken;
  try {
    if (patchFile) {
      execFileSync("git", ["apply", "--whitespace=nowarn", patchFile], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    } else {
      for (const w of writes) {
        const abs = join(repo, w.path);
        if (w.content === undefined) {
          if (existsSync(abs)) rmSync(abs);
        } else {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, w.content);
        }
      }
    }
    const brokenResult = await runCommand(command, { cwd: repo, timeoutMs });
    broken = saveOutputs(run, `${name} (broken)`, brokenResult);
  } finally {
    const res = restoreSnapshots(repo, snapshots);
    restored = res.ok;
    restoreProblems = res.problems;
    if (res.ok) unlinkSync(lockPath);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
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
  if (!restored) explanation += ` WARNING: some files did not restore cleanly (${restoreProblems.join("; ")}). Backups are in ${relative(repo, backupDir)}.`;
  return { entry, explanation };
}
