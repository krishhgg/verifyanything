import { execGit, realpathNative } from "./exec.js";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { bare, escaped } from "./text.js";

/**
 * A git command va needs an answer from failed inside a repository, as when a submodule's git folder is
 * gone or the index is corrupt. Read as an empty answer, it would mean "nothing changed": drift would call
 * a check in sync and affected would skip it while a covered file is broken. So it is an error that names
 * the command and git's reason.
 */
export class GitReadError extends Error {
  constructor(
    /** The git subcommand, such as "status". */
    readonly command: string,
    /** What git printed, escaped. */
    readonly reason: string,
    readonly cwd: string,
  ) {
    super(`git ${command} failed: ${reason}. Until it works, va cannot tell which files changed. Run git ${command} in ${cwd} to see why.`);
    this.name = "GitReadError";
  }
}

/** The error for a failed git call: the fatal and error lines git printed, or all of them when there are none. */
function readError(cwd: string, args: string[], e: unknown): GitReadError {
  const err = e as NodeJS.ErrnoException & { stderr?: Buffer | string; status?: number | null };
  const lines = (err.stderr?.toString() ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  const fatal = lines.filter((l) => /^(fatal|error):/i.test(l));
  const said = (fatal.length ? fatal : lines).join("; ");
  const reason = said || (err.code === "ENOENT" ? "git is not installed" : typeof err.status === "number" ? `it exited with code ${err.status}` : err.message);
  return new GitReadError(args[0] ?? "", escaped(bare(reason)).slice(0, 500), cwd);
}

/**
 * For a git read that failed: undefined outside a repository, where there is nothing to read, and a
 * GitReadError inside one, so the failure is never taken for an empty answer.
 */
function failedRead(cwd: string, args: string[], e: unknown): undefined {
  let repo: boolean;
  try {
    repo = isGitRepo(cwd);
  } catch {
    repo = true; // git fails here too: the read's own error says more
  }
  if (repo) throw readError(cwd, args, e);
  return undefined;
}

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

// ignoreBOM: a name can start with U+FEFF, which is part of the name, not a byte order mark.
const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** How many bytes the UTF-8 sequence at `i` takes, or 0 when the bytes there are not valid UTF-8. */
function utf8Length(b: Buffer, i: number): number {
  const c = b[i]!;
  if (c < 0x80) return 1;
  const n = c >= 0xc2 && c <= 0xdf ? 2 : c >= 0xe0 && c <= 0xef ? 3 : c >= 0xf0 && c <= 0xf4 ? 4 : 0;
  if (!n || i + n > b.length) return 0;
  for (let k = 1; k < n; k++) if ((b[i + k]! & 0xc0) !== 0x80) return 0;
  const c1 = b[i + 1]!;
  // Overlong forms, UTF-16 surrogates, and code points past U+10FFFF are not valid UTF-8.
  if ((c === 0xe0 && c1 < 0xa0) || (c === 0xed && c1 > 0x9f) || (c === 0xf0 && c1 < 0x90) || (c === 0xf4 && c1 > 0x8f)) return 0;
  return n;
}

/**
 * A file name git printed, as a string that keeps it exactly. Linux allows a name that is not UTF-8; each
 * byte of it that does not decode becomes a lone surrogate, U+DC80 to U+DCFF, as Python's surrogateescape
 * does. No valid UTF-8 decodes to a lone surrogate, so the name never equals another file's, and nameBytes
 * gives back its bytes. Read as plain UTF-8, every such byte would become U+FFFD, the name would match no
 * file on disk, and two names would read as one.
 */
export function decodeName(bytes: Buffer): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    let out = "";
    for (let i = 0; i < bytes.length; ) {
      const n = utf8Length(bytes, i);
      out += n ? bytes.toString("utf8", i, i + n) : String.fromCharCode(0xdc00 + bytes[i]!);
      i += n || 1;
    }
    return out;
  }
}

/** A lone surrogate that decodeName made from a byte: a low surrogate with no high one before it. */
const ESCAPED_BYTE = /(?<![\uD800-\uDBFF])[\uDC80-\uDCFF]/;

/** Whether decodeName kept bytes of the name that are not UTF-8. */
export function hasRawBytes(name: string): boolean {
  return ESCAPED_BYTE.test(name);
}

/** The bytes of a name decodeName made. */
export function nameBytes(name: string): Buffer {
  if (!hasRawBytes(name)) return Buffer.from(name, "utf8");
  const parts: Buffer[] = [];
  for (const ch of name) {
    const c = ch.charCodeAt(0);
    parts.push(ch.length === 1 && c >= 0xdc80 && c <= 0xdcff ? Buffer.from([c - 0xdc00]) : Buffer.from(ch, "utf8"));
  }
  return Buffer.concat(parts);
}

/**
 * The path of a file git named under `cwd`, for node:fs. Node writes a string path as UTF-8, so a name
 * with bytes that are not UTF-8 goes as a Buffer of its exact bytes.
 */
export function namePath(cwd: string, name: string): string | Buffer {
  return hasRawBytes(name) ? Buffer.concat([Buffer.from(`${resolve(cwd)}/`), nameBytes(name)]) : join(cwd, name);
}

/**
 * git's NUL-separated output, one string per entry. Read as bytes with no size cap and split before
 * decoding: git status in a repo with hundreds of thousands of files can print more than any fixed buffer,
 * and a list cut off there read as no files at all. Undefined when git fails, unless `strict` is set:
 * then a failure inside a repository throws a GitReadError.
 */
function gitList(cwd: string, args: string[], env?: NodeJS.ProcessEnv, strict = false): string[] | undefined {
  let out: Buffer;
  try {
    out = execGit(args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity });
  } catch (e) {
    return strict ? failedRead(cwd, args, e) : undefined;
  }
  const entries: string[] = [];
  for (let start = 0; start < out.length; ) {
    const nul = out.indexOf(0, start);
    const end = nul === -1 ? out.length : nul;
    if (end > start) entries.push(decodeName(out.subarray(start, end)));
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

/**
 * Whether `cwd` is in a git working tree. False when git says it is not a repository, or when git cannot
 * run and no .git is at or above `cwd`. Any other failure is a GitReadError, as when git refuses a repository
 * another user owns or one a newer git wrote: read as "not a repository", evidence would record a run as
 * outside git, and drift and affected would see no changes.
 */
export function isGitRepo(cwd: string): boolean {
  const args = ["rev-parse", "--is-inside-work-tree"];
  try {
    return execGit(args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() === "true";
  } catch (e) {
    // spawn gives ENOENT for a working folder that does not exist, as for a git that is not installed.
    if (/not a git repository/i.test((e as { stderr?: Buffer | string }).stderr?.toString() ?? "") || !existsSync(cwd) || !gitFolderAbove(cwd)) return false;
    throw readError(cwd, args, e);
  }
}

/** Whether a .git folder or file is at or above `dir`. */
function gitFolderAbove(dir: string): boolean {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return true;
    if (dirname(d) === d) return false;
  }
}

/** The one path git printed, without its line end. A folder name can hold a newline, so only the last one goes. */
function onePath(out: string | undefined): string | undefined {
  return out?.replace(/\r?\n$/, "") || undefined;
}

/** A path with its links resolved, or the path itself when it cannot be resolved. */
function real(path: string): string {
  try {
    return realpathNative(path);
  } catch {
    return path;
  }
}

/**
 * The work tree of the repository at cwd. Throws when the repository's own config moves the work tree
 * with core.worktree: a project unpacked from an archive can carry a .git/config that points git at the
 * folder around it, and va would then survey that folder, write .verify/ there, and run checks in it.
 * A work tree counts as the repository's own when git, started there, finds the same git folder: that
 * holds for a plain repo, a linked worktree, and a submodule.
 */
export function gitTopLevel(cwd: string): string | undefined {
  const rawTop = onePath(git(cwd, ["rev-parse", "--show-toplevel"]));
  if (!rawTop) return undefined;
  // On Windows, git prints forward slashes (C:/Users/...); normalize to native OS separators.
  const top = process.platform === "win32" ? resolve(rawTop) : rawTop;
  const gitDir = onePath(git(cwd, ["rev-parse", "--absolute-git-dir"]));
  if (!gitDir || real(dirname(gitDir)) === real(top)) return top;
  const fromTop = onePath(git(top, ["rev-parse", "--absolute-git-dir"]));
  if (fromTop && real(fromTop) === real(gitDir)) return top;
  const repo = real(dirname(gitDir));
  throw new Error(
    `The git repository at ${escaped(repo)} has core.worktree in its config, which points git at ${escaped(top)}. ` +
      `va acts only on the folder it was given, so it stopped before reading or writing anything. ` +
      `If the setting is not meant to be there, remove it with: git -C ${escaped(repo)} config --unset core.worktree`,
  );
}

/**
 * The repo root for a path someone gave: the git top level when the path is inside a repository, or the
 * folder itself. Throws when the path does not exist or is a file, so a typo is never read as an empty
 * repo, and nothing gets written under it. Throws a GitReadError when git refuses the repository, as for
 * one another user owns or one a newer git wrote: gitTopLevel reads that as no repository, and va would
 * take a subfolder for the repo, find no checks there, pass with nothing run, and write .verify/ into it.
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
  const top = gitTopLevel(base);
  if (top !== undefined) return top;
  // isGitRepo throws git's refusal and is false outside a repository.
  if (isGitRepo(base)) throw new GitReadError("rev-parse", "it named no top folder for the work tree", base);
  return base;
}

export function headCommit(cwd: string): string | undefined {
  return git(cwd, ["rev-parse", "HEAD"])?.trim() || undefined;
}

export function resolveRef(cwd: string, ref: string): string | undefined {
  if (!ref || ref.startsWith("-")) return undefined;
  return git(cwd, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])?.trim() || undefined;
}

export function defaultBase(cwd: string): string | undefined {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    if (resolveRef(cwd, ref)) return ref;
  }
  return undefined;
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
function repoFilterDrivers(dir: string, env?: NodeJS.ProcessEnv, opts: { repo?: string; strict?: boolean } = {}): string[] {
  const names = new Set<string>();
  const driver = (key: string): string | undefined => /^filter\.([\s\S]*)\.[^.]+$/.exec(key)?.[1];
  // GIT_CONFIG makes `git config` read only that file instead of the repo's .git/config, which would hide
  // repo-local filters from discovery while git checkout/status still execute them.
  const base = env ?? process.env;
  let queryEnv = env;
  if (Object.keys(base).some((k) => /^GIT_CONFIG$/i.test(k))) {
    queryEnv = {};
    for (const [k, v] of Object.entries(base)) {
      if (!/^GIT_CONFIG$/i.test(k)) queryEnv[k] = v;
    }
  }
  const gitOpts = { cwd: dir, ...(opts.repo !== undefined ? { repo: opts.repo } : {}), env: queryEnv };
  let out: Buffer;
  try {
    out = execGit(["config", "--null", "--show-scope", "--name-only", "--get-regexp", "^filter\\."], { ...gitOpts, stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    // Exit 1: no filter is set. A git too old for --show-scope fails otherwise; then every driver counts.
    if ((e as { status?: number }).status === 1) return [];
    let fallback: Buffer;
    try {
      fallback = execGit(["config", "--null", "--name-only", "--get-regexp", "^filter\\."], { ...gitOpts, stdio: ["ignore", "pipe", "pipe"], maxBuffer: Infinity });
    } catch (e2) {
      if ((e2 as { status?: number }).status === 1) return [];
      if (opts.strict) throw e2;
      return [];
    }
    for (const key of fallback.toString("utf8").split("\0")) {
      if (!key) continue;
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
function workingTreeEnv(cwd: string, staged?: string[], baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv | undefined {
  const names = new Set<string>();
  const visit = (dir: string, depth: number, entries?: string[]): void => {
    for (const name of repoFilterDrivers(dir, baseEnv)) names.add(name);
    if (depth >= 8) return;
    // A gitlink's entry is "160000 <id> <stage>\t<path>". git status looks inside every one checked out.
    for (const entry of entries ?? gitList(dir, ["ls-files", "-s", "-z"], baseEnv) ?? []) {
      const tab = entry.indexOf("\t");
      if (!entry.startsWith("160000 ") || tab === -1) continue;
      const sub = join(dir, entry.slice(tab + 1));
      if (existsSync(join(sub, ".git"))) visit(sub, depth + 1);
    }
  };
  visit(cwd, 0, staged);
  if (!names.size) return baseEnv;
  // Passed as GIT_CONFIG_COUNT pairs, which take any driver name (-c cannot take one with "="), and which
  // git hands on to the git it starts inside a submodule. A clean program left empty with required set
  // would make git fail, so required is turned off too.
  const env: NodeJS.ProcessEnv = { ...(baseEnv ?? process.env) };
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

/** Tracked and untracked (not ignored) files, repo-relative. Undefined outside git; a GitReadError when git fails in a repository. */
export function listGitFiles(cwd: string): string[] | undefined {
  const out = gitList(cwd, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], undefined, true);
  return out && [...new Set(out)];
}

/**
 * Paths with uncommitted changes (staged, unstaged, or untracked; with `untracked` false, not untracked). A
 * rename lists both the old and the new path. None outside git. Throws a GitReadError when git status fails
 * in a repository.
 */
export function dirtyFiles(cwd: string, untracked = true): string[] {
  const out = gitList(cwd, ["status", "--porcelain=v1", "-z", `--untracked-files=${untracked ? "all" : "no"}`, "--no-renames", SUBMODULES], workingTreeEnv(cwd), true);
  // With --no-renames there are no rename or copy entries, so each entry is "XY path".
  return (out ?? []).map((entry) => entry.slice(3));
}

/**
 * Files changed on this branch since it left `from`, plus uncommitted changes. A rename counts as both paths.
 * Undefined when git cannot diff, for example when `from` and HEAD share no history. Throws a GitReadError
 * when git cannot read the uncommitted changes. In strict mode, also throw on a failed committed
 * diff unless Git confirms that the commits have no common ancestor.
 */
export function changedFilesSince(cwd: string, from: string, to = "HEAD", opts: { strict?: boolean } = {}): string[] | undefined {
  // `--` ends the revisions: without it, a file on disk named like one, such as HEAD, makes git stop with
  // "ambiguous argument".
  let committed: string[] | undefined;
  try {
    committed = gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES, `${from}...${to}`, "--"], undefined, opts.strict);
  } catch (error) {
    if (!(error instanceof GitReadError)) throw error;
    // A failed three-dot diff alone cannot tell an unrelated history from a bad diff configuration.
    try {
      execGit(["merge-base", from, to], { cwd, stdio: "ignore" });
    } catch (probe) {
      if ((probe as { status?: number }).status === 1) return undefined;
    }
    throw error;
  }
  if (committed === undefined) return undefined;
  const files = new Set(committed);
  for (const f of dirtyFiles(cwd)) files.add(f);
  return [...files].sort();
}

/** Files that differ between two commits. A rename counts as both paths. */
export function changedFilesBetween(cwd: string, from: string, to: string): string[] | undefined {
  return gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES, from, to, "--"])?.sort();
}

/** Files that differ between a ref and the working tree, including untracked ones. A rename counts as both paths. */
export function filesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const tracked = trackedFilesDifferentFromRef(cwd, ref);
  if (tracked === undefined) return undefined;
  return [...new Set([...tracked, ...untrackedFiles(cwd)])].sort();
}

/** Tracked files (committed or staged) that differ between a ref and the working tree. A rename counts as both paths. */
export function trackedFilesDifferentFromRef(cwd: string, ref: string): string[] | undefined {
  const out = gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", ref, "--"], workingTreeEnv(cwd));
  return out && [...new Set(out)].sort();
}

/** Untracked files that .gitignore does not exclude. None outside git; a GitReadError when git fails in a repository. */
export function untrackedFiles(cwd: string): string[] {
  return (gitList(cwd, ["ls-files", "-z", "--others", "--exclude-standard"], undefined, true) ?? []).sort();
}

/** The staged regular file's id. Null for a missing path, undefined for a conflict, link or read error. */
export function stagedFileId(cwd: string, path: string): string | null | undefined {
  const entries = gitList(cwd, ["ls-files", "--stage", "-z", "--", path]);
  if (!entries) return undefined;
  if (!entries.length) return null;
  if (entries.length !== 1) return undefined;
  const match = /^100(?:644|755) ([0-9a-f]+) 0\t/.exec(entries[0]!);
  return match && entries[0]!.slice(match[0].length) === path ? match[1] : undefined;
}

/** Read the pinned blob even if the index has changed since we inspected it. */
export function readBlob(cwd: string, id: string, maxBuffer: number): Buffer | undefined {
  if (!/^[0-9a-f]+$/.test(id)) return undefined;
  try {
    return execGit(["cat-file", "blob", id], { cwd, stdio: ["ignore", "pipe", "ignore"], maxBuffer });
  } catch {
    return undefined;
  }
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

/** The commits between two refs that touch `paths`, newest first. None outside git; a GitReadError when git log fails in a repository. */
export function commitSubjects(cwd: string, from: string, to: string, paths: string[]): { sha: string; subject: string }[] {
  // With log.showSignature set, log starts gpg.program for each signed commit, and the repo's config can name it.
  const args = ["log", "--no-show-signature", "--format=%H%x09%s", SUBMODULES, `${from}..${to}`, "--", ...paths];
  let out: string;
  try {
    out = execGit(args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });
  } catch (e) {
    return failedRead(cwd, args, e) ?? [];
  }
  return out
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [sha, ...rest] = line.split("\t");
      return { sha: sha!, subject: rest.join("\t") };
    });
}

/**
 * Every file in a commit's tree with its mode and blob id, from `git ls-tree`. Undefined when git cannot
 * read the tree, as for a commit a squash merge left behind. With `strict`, for a commit that must be
 * there, such as HEAD, that is a GitReadError instead.
 */
export function treeBlobs(cwd: string, ref: string, opts: { strict?: boolean; path?: string } = {}): { path: string; mode: string; id: string }[] | undefined {
  const out = gitList(cwd, ["ls-tree", "-r", "-z", "--full-tree", ref, ...(opts.path ? ["--", opts.path] : [])], undefined, opts.strict);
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

/**
 * A name in git's C-quoted form, which git unquotes when it reads a path from stdin: a quote and a
 * backslash escaped, and every other byte outside printable ASCII, a newline too, as an octal escape.
 */
function cQuoted(name: string): Buffer {
  const out: number[] = [0x22];
  for (const b of nameBytes(name)) {
    if (b === 0x22 || b === 0x5c) out.push(0x5c, b);
    else if (b < 0x20 || b >= 0x7f) out.push(0x5c, ...Buffer.from(b.toString(8).padStart(3, "0")));
    else out.push(b);
  }
  out.push(0x22);
  return Buffer.from(out);
}

/**
 * Blob ids for files on disk, in order. A file git cannot open gets UNREADABLE instead of failing the rest.
 * Paths go as arguments, so a name with a newline in it stays one path. Node passes arguments as UTF-8, so
 * a name that is not UTF-8 goes on stdin, C-quoted, which keeps every byte.
 */
function hashObjects(cwd: string, paths: string[], env?: NodeJS.ProcessEnv): string[] {
  const run = (args: string[], input?: Buffer): string[] => gitOrThrow(cwd, ["hash-object", ...args], input, env).trim().split("\n");
  const one = (path: string): string => {
    try {
      return hasRawBytes(path) ? run(["--stdin-paths"], Buffer.concat([cQuoted(path), Buffer.from("\n")]))[0]! : run(["--", path])[0]!;
    } catch {
      return UNREADABLE;
    }
  };
  if (paths.some(hasRawBytes)) return paths.map(one);
  try {
    return run(["--", ...paths]);
  } catch {
    return paths.map(one);
  }
}

/**
 * Every file git would track in the working tree that `wanted` keeps, with the mode and blob id `git add`
 * would record: the index entry for a file that matches it, `git hash-object` for a changed or untracked
 * one, and the checked-out commit for a submodule. A deleted file is left out, and one git cannot read
 * gets the id UNREADABLE. Undefined outside git. Throws a GitReadError when git cannot list the files, the
 * changed ones, or a changed submodule's commit: a file left at its index id would hash as unchanged.
 */
export function worktreeBlobs(cwd: string, wanted: (path: string) => boolean = () => true): { path: string; mode: string; id: string }[] | undefined {
  const staged = gitList(cwd, ["ls-files", "-s", "-z"], undefined, true);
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
  const changed = new Set([...(gitList(cwd, ["diff", "--name-only", "--no-renames", "-z", SUBMODULES], env, true) ?? []), ...untrackedFiles(cwd)].filter(wanted));
  const files: { path: string; mode: string }[] = [];
  for (const path of changed) {
    let stat;
    try {
      stat = lstatSync(namePath(cwd, path));
    } catch {
      byPath.delete(path);
      continue;
    }
    if (stat.isDirectory()) {
      // A submodule's entry is the commit it has checked out. One git lists as changed but cannot read
      // would otherwise keep the commit the index records.
      if (byPath.get(path)?.mode === "160000") {
        // va cannot run git in a folder whose name it cannot pass as text: its commit is unknown.
        if (hasRawBytes(path)) {
          byPath.set(path, { path, mode: "160000", id: UNREADABLE });
          continue;
        }
        const sub = join(cwd, path);
        const args = ["rev-parse", "--verify", "HEAD^{commit}"];
        let head: string;
        try {
          head = execGit(args, { cwd: sub, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
        } catch (e) {
          throw readError(sub, args, e);
        }
        byPath.set(path, { path, mode: "160000", id: head });
      }
      continue;
    }
    if (stat.isSymbolicLink()) {
      // Git stores a link's target text as its blob.
      const id = gitOrThrow(cwd, ["hash-object", "--stdin"], readlinkSync(namePath(cwd, path), { encoding: "buffer" })).trim();
      byPath.set(path, { path, mode: "120000", id });
      continue;
    }
    // git add records 100755 only when the owner may execute the file; a group or other bit alone gives 100644.
    const mode = diskModes ? (stat.mode & 0o100 ? "100755" : "100644") : (byPath.get(path)?.mode ?? "100644");
    if (!stat.isFile()) {
      // A FIFO, socket, or device in place of a tracked file. git hash-object would open it, and a FIFO
      // blocks until something writes to it, so va would hang with it. git cannot add one either.
      byPath.set(path, { path, mode, id: UNREADABLE });
      continue;
    }
    files.push({ path, mode });
  }
  for (let i = 0; i < files.length; i += 200) {
    const batch = files.slice(i, i + 200);
    const ids = hashObjects(cwd, batch.map((f) => f.path), env);
    batch.forEach((f, j) => byPath.set(f.path, { ...f, id: ids[j]! }));
  }
  return [...byPath.values()];
}

/** The best common ancestor of two refs, or undefined when they share no history or git cannot tell. */
export function mergeBase(cwd: string, a: string, b: string): string | undefined {
  return git(cwd, ["merge-base", a, b])?.trim() || undefined;
}

/** Whether `ancestor` is in the history of `descendant`. Throws a GitReadError when git cannot tell, as for a missing commit. */
export function isAncestor(cwd: string, ancestor: string, descendant: string): boolean {
  const args = ["merge-base", "--is-ancestor", ancestor, descendant];
  try {
    execGit(args, { cwd, stdio: ["ignore", "ignore", "pipe"] });
    return true;
  } catch (e) {
    // Exit 1 is git's "no". Any other failure is no answer.
    if ((e as { status?: number }).status === 1) return false;
    throw readError(cwd, args, e);
  }
}

/** Make folders (and on Windows, unshared files) under `root` writable so cleanup can remove read-only outputs; never follows symlinks or modifies hard-linked external files. */
function makeWritableTree(root: string): void {
  let st;
  try {
    st = lstatSync(root);
  } catch {
    return;
  }
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) {
    try {
      chmodSync(root, st.mode | 0o700);
    } catch {
      // Best-effort; fall through so children can still be visited.
    }
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      return;
    }
    for (const name of entries) makeWritableTree(join(root, name));
  } else if (process.platform === "win32" && st.nlink <= 1) {
    // On POSIX, unlinking a file requires write permission only on its parent directory, never on the file
    // itself. On Windows, clearing the read-only attribute is needed to delete, but only for unshared files
    // so cleanup never alters permissions on an external file reached via a hard link.
    try {
      chmodSync(root, st.mode | 0o600);
    } catch {
      // Best-effort.
    }
  }
}

/** Remove a temporary directory tree even when a command left read-only files or folders inside it. */
export function removeTempDir(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    makeWritableTree(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

/** Git environment variables that bind git commands to a specific repository, worktree, or index. */
const GIT_REPO_ENV = /^(?:GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_COMMON_DIR|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_NAMESPACE|GIT_SUPER_PREFIX|GIT_PREFIX|GIT_IMPLICIT_WORK_TREE)$/i;

/** A copy of `base` with repository-binding Git variables (and GIT_CONFIG) removed so linked-worktree calls stay bound to their own checkout and discover repo-local filters. */
function withoutGitRepoEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) {
    if (!GIT_REPO_ENV.test(k) && !/^GIT_CONFIG$/i.test(k)) out[k] = v;
  }
  return out;
}

/** Overrides that clear any repository-binding Git variables inherited from `base` when passed as `runCommand` `opts.env`. */
export function unsetGitRepoEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const k of Object.keys(base)) {
    if (GIT_REPO_ENV.test(k)) out[k] = undefined;
  }
  return out;
}

function isReadOnlyGitError(reason: string): boolean {
  return /read-only file system|EROFS|permission denied|operation not permitted/i.test(reason);
}

/**
 * Populate `dir` with the tracked files of `commit` without writing to `.git/`, used as a fallback when
 * `.git/` is mounted read-only (for example inside Codex's `workspace-write` sandbox). Uses
 * `read-tree --reset -u` with `GIT_WORK_TREE=dir` so `.gitattributes` (EOL/ident/etc.) comes from
 * `commit`'s tree rather than `cwd`'s working tree, while disabling repo-local filter drivers and
 * submodule recursion just like {@link createDetachedWorktree}.
 */
function populateReadOnlyTree(cwd: string, dir: string, commit: string, cleanEnv: NodeJS.ProcessEnv): void {
  const gitDir = resolve(cwd, execGit(["rev-parse", "--git-dir"], { cwd, env: cleanEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim());
  const names = repoFilterDrivers(cwd, cleanEnv, { repo: cwd, strict: true });
  const env: NodeJS.ProcessEnv = { ...cleanEnv, GIT_DIR: gitDir, GIT_WORK_TREE: dir };
  if (names.length) {
    let n = Number(env.GIT_CONFIG_COUNT) || 0;
    for (const name of names) {
      for (const [key, value] of [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const) {
        env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
        env[`GIT_CONFIG_VALUE_${n}`] = value;
        n += 1;
      }
    }
    env.GIT_CONFIG_COUNT = String(n);
  }
  const idx = join(dirname(dir), `.va-ro-index-${process.pid}`);
  env.GIT_INDEX_FILE = idx;
  mkdirSync(dir, { recursive: true });
  try {
    execGit(["-c", "submodule.recurse=false", "read-tree", "--reset", "-u", commit], { cwd: dir, repo: cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  } finally {
    rmSync(idx, { force: true });
  }
}

/**
 * Check out `commit` into a new detached temporary worktree at `dir`, with hooks, fsmonitor,
 * submodule recursion, repository-binding Git env vars, and repo-local filter drivers disabled —
 * including filters enabled only inside linked worktrees via conditional `includeIf.gitdir` rules.
 * Falls back to a read-only `read-tree --reset -u` tree when `.git/` is read-only.
 */
export function createDetachedWorktree(cwd: string, dir: string, commit: string): void {
  const cleanEnv = withoutGitRepoEnv();
  const addArgs = ["-c", "submodule.recurse=false", "worktree", "add", "--detach", "--no-checkout", "--", dir, commit];
  try {
    execGit(addArgs, { cwd, env: workingTreeEnv(cwd, undefined, cleanEnv), stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    const err = readError(cwd, addArgs, e);
    if (isReadOnlyGitError(err.reason)) {
      try {
        populateReadOnlyTree(cwd, dir, commit, cleanEnv);
        return;
      } catch (roErr) {
        removeTempDir(dir);
        const roRead = readError(cwd, ["read-tree"], roErr);
        throw new Error(`Could not create a temporary worktree for ${escaped(commit)}: ${roRead.reason}.`);
      }
    }
    throw new Error(`Could not create a temporary worktree for ${escaped(commit)}: ${err.reason}.`);
  }
  const checkoutArgs = ["-c", "submodule.recurse=false", "checkout", "--force", "--detach", "HEAD"];
  try {
    // Discover effective filter drivers inside the new linked worktree itself (where includeIf.gitdir
    // and worktree-scoped config apply) as well as the main checkout before populating files.
    // Exclude both the original checkout (`cwd`) and the linked worktree (`dir`) from PATH lookup,
    // and abort checkout if filter discovery fails rather than silently allowing filters to execute.
    const names = new Set([
      ...repoFilterDrivers(cwd, cleanEnv, { repo: cwd, strict: true }),
      ...repoFilterDrivers(dir, cleanEnv, { repo: cwd, strict: true }),
    ]);
    const env: NodeJS.ProcessEnv = { ...cleanEnv };
    if (names.size) {
      let n = Number(env.GIT_CONFIG_COUNT) || 0;
      for (const name of names) {
        for (const [key, value] of [["clean", ""], ["smudge", ""], ["process", ""], ["required", "false"]] as const) {
          env[`GIT_CONFIG_KEY_${n}`] = `filter.${name}.${key}`;
          env[`GIT_CONFIG_VALUE_${n}`] = value;
          n += 1;
        }
      }
      env.GIT_CONFIG_COUNT = String(n);
    }
    execGit(checkoutArgs, { cwd: dir, repo: cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  } catch (e) {
    removeWorktree(cwd, dir);
    const err = readError(dir, checkoutArgs, e);
    throw new Error(`Could not populate a temporary worktree for ${escaped(commit)}: ${err.reason}.`);
  }
}

function sameFsPath(a: string, b: string): boolean {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/**
 * Remove only the git administrative worktree entry under `<common-git-dir>/worktrees/` whose `gitdir`
 * file points to `dir/.git`, leaving any unrelated worktree registrations untouched.
 */
function removeWorktreeAdminEntry(cwd: string, dir: string): void {
  const commonRaw = onePath(git(cwd, ["rev-parse", "--git-common-dir"], { env: withoutGitRepoEnv() }));
  if (!commonRaw) return;
  const worktreesDir = join(resolve(cwd, commonRaw), "worktrees");
  let st;
  try {
    st = lstatSync(worktreesDir);
  } catch {
    return;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return;
  const targetResolved = resolve(dir);
  const targetReal = real(dir);
  let entries: string[];
  try {
    entries = readdirSync(worktreesDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const adminDir = join(worktreesDir, entry);
    let adminSt;
    try {
      adminSt = lstatSync(adminDir);
    } catch {
      continue;
    }
    if (adminSt.isSymbolicLink() || !adminSt.isDirectory()) continue;
    const gitdirFile = join(adminDir, "gitdir");
    let gitdirSt;
    try {
      gitdirSt = lstatSync(gitdirFile);
    } catch {
      continue;
    }
    if (gitdirSt.isSymbolicLink() || !gitdirSt.isFile()) continue;
    let recordedRaw: string;
    try {
      recordedRaw = readFileSync(gitdirFile, "utf8").replace(/\r?\n$/, "");
    } catch {
      continue;
    }
    if (!recordedRaw) continue;
    const recordedWorktree = dirname(resolve(adminDir, recordedRaw));
    if (sameFsPath(recordedWorktree, targetResolved) || sameFsPath(real(recordedWorktree), targetReal)) {
      removeTempDir(adminDir);
    }
  }
}

/** Remove a detached temporary worktree created by {@link createDetachedWorktree} and only its own git admin entry. */
export function removeWorktree(cwd: string, dir: string): void {
  const cleanEnv = withoutGitRepoEnv();
  const remove = (): void => {
    execGit(["worktree", "remove", "--force", "--", dir], { cwd, env: workingTreeEnv(cwd, undefined, cleanEnv), stdio: ["ignore", "pipe", "pipe"] });
  };
  try {
    remove();
    return;
  } catch {
    // A command may have left read-only directories or files in the worktree.
  }
  if (existsSync(dir)) {
    makeWritableTree(dir);
    try {
      remove();
      return;
    } catch {
      // Fall back to removing only this directory and its exact administrative entry.
    }
  }
  removeTempDir(dir);
  removeWorktreeAdminEntry(cwd, dir);
}
