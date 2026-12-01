import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";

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

/**
 * The repo root for a path someone gave: the git top level when the path is inside a repository, or the
 * folder itself. Throws when the path does not exist or is a file, so a typo is never read as an empty
 * repo, and nothing gets written under it.
 */
export function repoRoot(path: string): string {
  const base = resolve(path);
  let folder: boolean;
  try {
    folder = statSync(base).isDirectory();
  } catch {
    throw new Error(`No folder at ${base}.`);
  }
  if (!folder) throw new Error(`${base} is a file, not a folder.`);
  return gitTopLevel(base) ?? base;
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

/** Whether the repository has any remote at all. */
export function hasRemote(cwd: string): boolean {
  return Boolean(git(cwd, ["remote"])?.trim());
}

/**
 * A remote URL safe to print: the user name and password or token before `@` become `***`.
 * An ssh login with no password, like `ssh://git@host`, is kept, since it names an account, not a secret.
 */
export function redactUrl(url: string): string {
  return url.replace(/^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]*)@/i, (whole, scheme: string, userinfo: string) =>
    /^(?:git\+)?ssh:/i.test(scheme) && !userinfo.includes(":") ? whole : `${scheme}***@`,
  );
}

/** The remote's URL, with credentials removed so it can be shown to people and agents. */
export function remoteUrl(cwd: string, remote = "origin"): string | undefined {
  const url = git(cwd, ["remote", "get-url", remote])?.trim();
  return url ? redactUrl(url) : undefined;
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
  // With --no-renames there are no rename or copy entries, so each entry is "XY path".
  return out
    .split("\0")
    .filter(Boolean)
    .map((entry) => entry.slice(3));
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

/** Files that differ between a ref and the working tree, including untracked ones. A rename counts as both paths. */
export function filesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const tracked = trackedFilesDifferentFromRef(cwd, ref);
  if (tracked === undefined) return undefined;
  return [...new Set([...tracked, ...untrackedFiles(cwd)])].sort();
}

/** Tracked files (committed or staged) that differ between a ref and the working tree. A rename counts as both paths. */
export function trackedFilesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const out = git(cwd, ["diff", "--name-only", "--no-renames", "-z", ref]);
  if (out === undefined) return undefined;
  return [...new Set(out.split("\0").filter(Boolean))].sort();
}

/** Untracked files that .gitignore does not exclude. */
export function untrackedFiles(cwd: string): string[] {
  const out = git(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]);
  return (out?.split("\0").filter(Boolean) ?? []).sort();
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

/** Every file in a commit's tree with its mode and blob id, from `git ls-tree`. Undefined when git cannot read the tree. */
export function treeBlobs(cwd: string, ref: string): { path: string; mode: string; id: string }[] | undefined {
  const out = git(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref]);
  if (out === undefined) return undefined;
  const blobs: { path: string; mode: string; id: string }[] = [];
  // Each entry is "<mode> <type> <id>\t<path>".
  for (const entry of out.split("\0")) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, id] = entry.slice(0, tab).split(" ");
    if (type === "blob" || type === "commit") blobs.push({ path: entry.slice(tab + 1), mode: mode!, id: id! });
  }
  return blobs;
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
