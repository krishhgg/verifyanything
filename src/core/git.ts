import { execFileSync } from "node:child_process";

function git(cwd: string, args: string[], opts: { maxBuffer?: number } = {}): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

export function gitOrThrow(cwd: string, args: string[], input?: string | Buffer): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    input,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    maxBuffer: 256 * 1024 * 1024,
  });
}

export function isGitRepo(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
}

export function gitTopLevel(cwd: string): string | undefined {
  return git(cwd, ["rev-parse", "--show-toplevel"])?.trim() || undefined;
}

export function headCommit(cwd: string): string | undefined {
  return git(cwd, ["rev-parse", "HEAD"])?.trim() || undefined;
}

export function resolveRef(cwd: string, ref: string): string | undefined {
  return git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() || undefined;
}

export function currentBranch(cwd: string): string | undefined {
  const name = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"])?.trim();
  return name && name !== "HEAD" ? name : undefined;
}

export function remoteUrl(cwd: string, remote = "origin"): string | undefined {
  return git(cwd, ["remote", "get-url", remote])?.trim() || undefined;
}

/** Tracked and untracked (not ignored) files, repo-relative. */
export function listGitFiles(cwd: string): string[] | undefined {
  const out = git(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  if (out === undefined) return undefined;
  return [...new Set(out.split("\0").filter(Boolean))];
}

/** Paths with uncommitted changes (staged, unstaged, or untracked). A rename lists both the old and the new path. */
export function dirtyFiles(cwd: string): string[] {
  const out = git(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]);
  if (!out) return [];
  const entries = out.split("\0").filter(Boolean);
  const files: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const status = entry.slice(0, 2);
    files.push(entry.slice(3));
    // Renames and copies carry the original path in the next field. --no-renames should prevent them; keep both if not.
    if (status.includes("R") || status.includes("C")) {
      i += 1;
      if (entries[i] !== undefined) files.push(entries[i]!);
    }
  }
  return files;
}

/**
 * Files changed on this branch since it left `from`, plus uncommitted changes. A rename counts as both paths.
 * Undefined when git cannot diff, for example when `from` and HEAD share no history.
 */
export function changedFilesSince(cwd: string, from: string): string[] | undefined {
  const committed = git(cwd, ["diff", "--name-only", "--no-renames", "-z", `${from}...HEAD`]);
  if (committed === undefined) return undefined;
  const files = new Set(committed.split("\0").filter(Boolean));
  for (const f of dirtyFiles(cwd)) files.add(f);
  return [...files].sort();
}

/** Files that differ between two commits. A rename counts as both paths. */
export function changedFilesBetween(cwd: string, from: string, to: string): string[] | undefined {
  const out = git(cwd, ["diff", "--name-only", "--no-renames", "-z", from, to]);
  if (out === undefined) return undefined;
  return out.split("\0").filter(Boolean).sort();
}

/** Files that differ between a ref and the working tree, including untracked ones. */
export function filesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const out = git(cwd, ["diff", "--name-only", "-z", ref]);
  if (out === undefined) return undefined;
  const files = new Set(out.split("\0").filter(Boolean));
  const untracked = git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  for (const f of untracked?.split("\0").filter(Boolean) ?? []) files.add(f);
  return [...files].sort();
}

/** Content of a file at a ref, or undefined if it did not exist there. */
export function fileAtRef(cwd: string, ref: string, path: string): Buffer | undefined {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

export function commitSubjects(cwd: string, from: string, to: string, paths: string[]): { sha: string; subject: string }[] {
  const out = git(cwd, ["log", "--format=%H%x09%s", `${from}..${to}`, "--", ...paths]);
  if (!out) return [];
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split("\t");
      return { sha: sha!, subject: rest.join("\t") };
    });
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
