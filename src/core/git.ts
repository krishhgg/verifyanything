import { execGit } from "./exec.js";
import { existsSync, lstatSync, readlinkSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

function git(cwd: string, args: string[], opts: { maxBuffer?: number; env?: NodeJS.ProcessEnv } = {}): string | undefined {
  try {
    return execGit(args, {
      cwd,
      env: opts.env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: opts.maxBuffer ?? 64 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

/**
 * git's NUL-separated output, one string per entry. Read as bytes with no size cap and split before
 * decoding: git status in a repo with hundreds of thousands of files can print more than any fixed buffer,
 * and a list cut off there read as no files at all. Undefined when git fails.
 */
function gitList(cwd: string, args: string[], env?: NodeJS.ProcessEnv): string[] | undefined {
  let out: Buffer;
  try {
    out = execGit(args, { cwd, env, stdio: ["ignore", "pipe", "ignore"], maxBuffer: Infinity });
  } catch {
    return undefined;
  }
  const entries: string[] = [];
  for (let start = 0; start < out.length; ) {
    const nul = out.indexOf(0, start);
    const end = nul === -1 ? out.length : nul;
    if (end > start) entries.push(out.toString("utf8", start, end));
    start = end + 1;
  }
  return entries;
}

export function gitOrThrow(cwd: string, args: string[], input?: string | Buffer, env?: NodeJS.ProcessEnv): string {
  return execGit(args, {
    cwd,
    env,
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

/**
 * The branch HEAD names, also in a repository with no commits yet, where rev-parse cannot resolve HEAD.
 * Undefined for a detached HEAD or outside git.
 */
export function currentBranch(cwd: string): string | undefined {
  return git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"])?.trim() || undefined;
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

/**
 * Passed to every diff, status, and log that decides what changed. A repo can hide submodule changes with
 * submodule.<name>.ignore in .gitmodules or diff.ignoreSubmodules in its config, which would hide a
 * submodule bump from drift and affected. This flag overrides both. It still sees a bump and an edit to a
 * file the submodule tracks, but not an untracked file inside it, such as a build output: that changes
 * nothing the superproject records, and no commit in the superproject could take it.
 */
const SUBMODULES = "--ignore-submodules=untracked";

// A git call that reads files in the working tree (status, a diff against it, hash-object) runs a filter's
// clean program for each file the filter applies to and git cannot trust by its timestamp. The program is
// named in git config. Config the repo itself holds (.git/config, a worktree's config, and files they
// include, such as a .gitconfig the repo commits and asks contributors to include) can name a program in
// the repo, and a read-only va command must not start it. So such a call turns off every filter driver
// that config sets, in this repo and in each submodule checked out under it, since status reads those too.
// A driver from the person's global or system config, such as git-lfs, is theirs and stays on.
//
// The cost: with its filter off, git reads a file's bytes as they are on disk. A file it trusts by its
// timestamp, and the list of files, read the same. A filtered file git must read again, as after a touch
// or right after a commit, reads as changed, and its hash for a proof is of the bytes on disk.

/** Config scopes the person controls. Any other scope is the repo's own. */
const PERSON_SCOPES = new Set(["system", "global", "command"]);

/** The names of filter drivers that the config of the repo at `dir` sets in a scope of its own. */
function repoFilterDrivers(dir: string): string[] {
  const names = new Set<string>();
  const driver = (key: string): string | undefined => /^filter\.([\s\S]*)\.[^.]+$/.exec(key)?.[1];
  let out: Buffer;
  try {
    out = execGit(["config", "--null", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], { cwd: dir, stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    // Exit 1: no filter is set. A git too old for --show-scope fails otherwise; then every driver counts.
    if ((e as { status?: number }).status === 1) return [];
    for (const key of gitList(dir, ["config", "--null", "--name-only", "--get-regexp", "^filter\\."]) ?? []) {
      const name = driver(key);
      if (name !== undefined) names.add(name);
    }
    return [...names];
  }
  const entries = out.toString("utf8").split("\0");
  // Each entry is a scope, then a key.
  for (let i = 0; i + 1 < entries.length; i += 2) {
    const name = driver(entries[i + 1]!);
    if (name !== undefined && !PERSON_SCOPES.has(entries[i]!)) names.add(name);
  }
  return [...names];
}

/**
 * The environment for a git call in `cwd` that reads files in the working tree: the filter drivers the
 * repo's own config sets, here and in the submodules checked out under it, turned off. Undefined when
 * there are none. `staged` is `git ls-files -s -z` output the caller already has.
 */
function workingTreeEnv(cwd: string, staged?: string[]): NodeJS.ProcessEnv | undefined {
  const names = new Set<string>();
  const visit = (dir: string, depth: number, entries?: string[]): void => {
    for (const name of repoFilterDrivers(dir)) names.add(name);
    if (depth >= 8) return;
    // A gitlink's entry is "160000 <id> <stage>\t<path>". git status looks inside every one checked out.
    for (const entry of entries ?? gitList(dir, ["ls-files", "-s", "-z"]) ?? []) {
      const tab = entry.indexOf("\t");
      if (!entry.startsWith("160000 ") || tab === -1) continue;
      const sub = join(dir, entry.slice(tab + 1));
      if (existsSync(join(sub, ".git"))) visit(sub, depth + 1);
    }
  };
  visit(cwd, 0, staged);
  if (!names.size) return undefined;
  // Passed as GIT_CONFIG_COUNT pairs, which take any driver name (-c cannot take one with "="), and which
  // git hands on to the git it starts inside a submodule. A clean program left empty with required set
  // would make git fail, so required is turned off too.
  const env: NodeJS.ProcessEnv = { ...process.env };
  let n = Number(env.GIT_CONFIG_COUNT) || 0;
  for (const name of names) {
    for (const [key, value] of [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const) {
      env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
      env[`GIT_CONFIG_VALUE_${n}`] = value;
      n += 1;
    }
  }
  env.GIT_CONFIG_COUNT = String(n);
  return env;
}

/** Tracked and untracked (not ignored) files, repo-relative. */
export function listGitFiles(cwd: string): string[] | undefined {
  const out = gitList(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  return out && [...new Set(out)];
}

/** Paths with uncommitted changes (staged, unstaged, or untracked). A rename lists both the old and the new path. */
export function dirtyFiles(cwd: string): string[] {
  const out = gitList(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", SUBMODULES], workingTreeEnv(cwd));
  // With --no-renames there are no rename or copy entries, so each entry is "XY path".
  return (out ?? []).map((entry) => entry.slice(3));
}

/**
 * Files changed on this branch since it left `from`, plus uncommitted changes. A rename counts as both paths.
 * Undefined when git cannot diff, for example when `from` and HEAD share no history.
 */
export function changedFilesSince(cwd: string, from: string): string[] | undefined {
  const committed = gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES, `${from}...HEAD`]);
  if (committed === undefined) return undefined;
  const files = new Set(committed);
  for (const f of dirtyFiles(cwd)) files.add(f);
  return [...files].sort();
}

/** Files that differ between two commits. A rename counts as both paths. */
export function changedFilesBetween(cwd: string, from: string, to: string): string[] | undefined {
  return gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES, from, to])?.sort();
}

/** Files that differ between a ref and the working tree, including untracked ones. A rename counts as both paths. */
export function filesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const tracked = trackedFilesDifferentFromRef(cwd, ref);
  if (tracked === undefined) return undefined;
  return [...new Set([...tracked, ...untrackedFiles(cwd)])].sort();
}

/** Tracked files (committed or staged) that differ between a ref and the working tree. A rename counts as both paths. */
export function trackedFilesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const out = gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", ref], workingTreeEnv(cwd));
  return out && [...new Set(out)].sort();
}

/** Untracked files that .gitignore does not exclude. */
export function untrackedFiles(cwd: string): string[] {
  return (gitList(cwd, ["ls-files", "-z", "--others", "--exclude-standard"]) ?? []).sort();
}

/** Content of a file at a ref, or undefined if it did not exist there. */
export function fileAtRef(cwd: string, ref: string, path: string): Buffer | undefined {
  try {
    return execGit(["show", `${ref}:${path}`], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 256 * 1024 * 1024,
    });
  } catch {
    return undefined;
  }
}

export function commitSubjects(cwd: string, from: string, to: string, paths: string[]): { sha: string; subject: string }[] {
  // With log.showSignature set, log starts gpg.program for each signed commit, and the repo's config can name it.
  const out = git(cwd, ["log", "--no-show-signature", "--format=%H%x09%s", SUBMODULES, `${from}..${to}`, "--", ...paths]);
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
  const out = gitList(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref]);
  if (out === undefined) return undefined;
  const blobs: { path: string; mode: string; id: string }[] = [];
  // Each entry is "<mode> <type> <id>\t<path>".
  for (const entry of out) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const [mode, type, id] = entry.slice(0, tab).split(" ");
    if (type === "blob" || type === "commit") blobs.push({ path: entry.slice(tab + 1), mode: mode!, id: id! });
  }
  return blobs;
}

/**
 * The id worktreeBlobs gives a file git cannot read, such as a root-owned file a container wrote. It is
 * never a real blob id, so a hash that includes it never equals one taken while the file was readable.
 */
export const UNREADABLE = "unreadable";

/** Blob ids for files on disk, in order. A file git cannot open gets UNREADABLE instead of failing the rest. */
function hashObjects(cwd: string, paths: string[], env?: NodeJS.ProcessEnv): string[] {
  // Paths go as arguments, not one per line on stdin, so a name with a newline in it stays one path.
  try {
    return gitOrThrow(cwd, ["hash-object", "--", ...paths], undefined, env).trim().split("\n");
  } catch {
    return paths.map((path) => {
      try {
        return gitOrThrow(cwd, ["hash-object", "--", path], undefined, env).trim();
      } catch {
        return UNREADABLE;
      }
    });
  }
}

/**
 * Every file git would track in the working tree that `wanted` keeps, with the mode and blob id `git add`
 * would record: the index entry for a file that matches it, `git hash-object` for a changed or untracked
 * one, and the checked-out commit for a submodule. A deleted file is left out, and one git cannot read
 * gets the id UNREADABLE. Undefined when git cannot list the files.
 */
export function worktreeBlobs(cwd: string, wanted: (path: string) => boolean = () => true): { path: string; mode: string; id: string }[] | undefined {
  const staged = gitList(cwd, ["ls-files", "-s", "-z"]);
  if (staged === undefined) return undefined;
  const env = workingTreeEnv(cwd, staged);
  const byPath = new Map<string, { path: string; mode: string; id: string }>();
  // Each entry is "<mode> <id> <stage>\t<path>". A conflicted file has several stages; the first is kept.
  for (const entry of staged) {
    const tab = entry.indexOf("\t");
    if (tab === -1) continue;
    const path = entry.slice(tab + 1);
    const [mode, id] = entry.slice(0, tab).split(" ");
    if (wanted(path) && !byPath.has(path)) byPath.set(path, { path, mode: mode!, id: id! });
  }
  // Without core.filemode, git ignores the executable bit on disk and keeps the mode in the index.
  const diskModes = process.platform !== "win32" && git(cwd, ["config", "--bool", "core.filemode"])?.trim() !== "false";
  const changed = new Set([...(gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES], env) ?? []), ...untrackedFiles(cwd)].filter(wanted));
  const files: { path: string; mode: string }[] = [];
  for (const path of changed) {
    let stat;
    try {
      stat = lstatSync(join(cwd, path));
    } catch {
      byPath.delete(path);
      continue;
    }
    if (stat.isDirectory()) {
      // A submodule's entry is the commit it has checked out.
      const head = byPath.get(path)?.mode === "160000" ? git(join(cwd, path), ["rev-parse", "HEAD"])?.trim() : undefined;
      if (head) byPath.set(path, { path, mode: "160000", id: head });
      continue;
    }
    if (stat.isSymbolicLink()) {
      // Git stores a link's target text as its blob.
      const id = gitOrThrow(cwd, ["hash-object", "--stdin"], readlinkSync(join(cwd, path))).trim();
      byPath.set(path, { path, mode: "120000", id });
      continue;
    }
    // git add records 100755 only when the owner may execute the file; a group or other bit alone gives 100644.
    const mode = diskModes ? (stat.mode & 0o100 ? "100755" : "100644") : (byPath.get(path)?.mode ?? "100644");
    files.push({ path, mode });
  }
  for (let i = 0; i < files.length; i += 200) {
    const batch = files.slice(i, i + 200);
    const ids = hashObjects(cwd, batch.map((f) => f.path), env);
    batch.forEach((f, j) => byPath.set(f.path, { ...f, id: ids[j]! }));
  }
  return [...byPath.values()];
}

export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  try {
    execGit(["merge-base", "--is-ancestor", ancestor, descendant], { cwd, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}
