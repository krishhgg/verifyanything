import { execGit } from "./exec.js";
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { isGitRepo } from "./git.js";

/**
 * Folders only tools write (dependency installs, caches, virtualenvs) and folders of someone else's code (vendor,
 * third_party). Skipped at any depth.
 */
export const TOOL_DIRS = new Set([
  ".git",
  "node_modules",
  "bower_components",
  "vendor",
  "third_party",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".tox",
  ".gradle",
  "Pods",
  "DerivedData",
  ".build",
  ".dart_tool",
  ".expo",
  ".verify",
  ".e2e",
]);

/**
 * Names build tools give their output: target/ beside Cargo.toml, dist/ beside package.json, env/ for a virtualenv.
 * Source uses these names too (packages/env, src/build), so a folder with one of them is skipped only at the root or
 * beside a manifest.
 */
export const OUTPUT_DIRS = new Set(["dist", "build", "out", "target", "env", "coverage"]);

const MANIFEST_NAME = /^(package\.json|Cargo\.toml|go\.mod|pyproject\.toml|setup\.py|setup\.cfg|requirements[^/]*\.txt|Pipfile|[^/]+\.gemspec|pom\.xml|build\.gradle(\.kts)?|settings\.gradle(\.kts)?|composer\.json|Gemfile|mix\.exs|pubspec\.yaml|deno\.jsonc?|Package\.swift|[^/]+\.csproj)$/;

export interface RepoFiles {
  root: string;
  files: string[];
  truncated: boolean;
  viaGit: boolean;
  /** Set when the folder is a git repository but git could not list its files, so the folder was walked instead. */
  gitError?: string;
}

/** Whether a folder named `name`, inside `parent` ("" for the root), holds tools' output rather than source. */
function isOutputDir(name: string, parent: string, manifestDirs: Set<string>): boolean {
  return TOOL_DIRS.has(name) || (OUTPUT_DIRS.has(name) && (parent === "" || manifestDirs.has(parent)));
}

/**
 * Whether a listed file sits in a folder of tools' output, or in a virtualenv, which holds pyvenv.cfg whatever its
 * name. Only folders count: a file named build is a file.
 */
function inOutputDir(rel: string, manifestDirs: Set<string>, venvDirs: Set<string>): boolean {
  const parts = rel.split("/");
  for (let i = 0; i < parts.length - 1; i++) {
    const dir = parts.slice(0, i + 1).join("/");
    if (venvDirs.has(dir) || isOutputDir(parts[i]!, parts.slice(0, i).join("/"), manifestDirs)) return true;
  }
  return false;
}

/**
 * Tracked and untracked (not ignored) files that are on disk. A tracked file deleted without staging, or left out of
 * a sparse checkout, is listed by `git ls-files --cached` but has nothing to read, so `-t` tags let it be dropped:
 * R for a deleted file, S for one outside the sparse checkout. There is no size limit on the listing.
 */
function gitListing(root: string): { files: string[] } | { error: string } | undefined {
  let out: string;
  try {
    out = execGit(["ls-files", "-z", "-t", "--cached", "--deleted", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: Infinity,
    });
  } catch (e) {
    if (!isGitRepo(root)) return undefined;
    const err = e as NodeJS.ErrnoException & { stderr?: string };
    return { error: (err.stderr?.trim().split("\n")[0] || err.code || err.message).slice(0, 200) };
  }
  const listed = new Set<string>();
  const gone = new Set<string>();
  for (const entry of out.split("\0")) {
    if (entry.length < 3) continue;
    const path = entry.slice(2);
    // Skip-worktree usually means outside a sparse checkout, but `git update-index --skip-worktree` keeps the file.
    if (entry[0] === "R" || (entry[0] === "S" && !existsSync(join(root, path)))) gone.add(path);
    else listed.add(path);
  }
  return { files: [...listed].filter((f) => !gone.has(f)) };
}

/**
 * Outside git, the walk stops here: a folder this large with no git repository is more likely a home or downloads
 * folder than a project. Inside git there is no limit; listing 70,000 paths takes well under a second.
 */
export const MAX_WALK_FILES = 100_000;

export function listRepoFiles(root: string, max = MAX_WALK_FILES): RepoFiles {
  const fromGit = gitListing(root);
  if (fromGit && "files" in fromGit) {
    const dirOf = (f: string): string => (f.includes("/") ? f.slice(0, f.lastIndexOf("/")) : "");
    const manifestDirs = new Set(fromGit.files.filter((f) => MANIFEST_NAME.test(f.slice(f.lastIndexOf("/") + 1))).map(dirOf));
    const venvDirs = new Set(fromGit.files.filter((f) => f.endsWith("/pyvenv.cfg")).map(dirOf));
    return { root, files: fromGit.files.filter((f) => !inOutputDir(f, manifestDirs, venvDirs)), truncated: false, viaGit: true };
  }
  const files: string[] = [];
  let truncated = false;
  const walk = (dir: string, rel: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const hasManifest = entries.some((e) => e.isFile() && MANIFEST_NAME.test(e.name));
    for (const entry of entries) {
      if (files.length >= max) {
        truncated = true;
        return;
      }
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (TOOL_DIRS.has(entry.name) || (OUTPUT_DIRS.has(entry.name) && (rel === "" || hasManifest)) || existsSync(join(abs, "pyvenv.cfg"))) continue;
        walk(abs, rel ? `${rel}/${entry.name}` : entry.name);
      } else if (entry.isFile()) {
        files.push(relative(root, abs).split(sep).join("/"));
      }
    }
  };
  walk(root, "");
  return { root, files, truncated, viaGit: false, ...(fromGit ? { gitError: fromGit.error } : {}) };
}

export function readText(root: string, rel: string, maxBytes = 512 * 1024): string | undefined {
  const abs = join(root, rel);
  try {
    const st = statSync(abs);
    if (!st.isFile() || st.size > maxBytes) return undefined;
    const buf = readFileSync(abs);
    // Skip binary files.
    if (buf.subarray(0, 8000).includes(0)) return undefined;
    return buf.toString("utf8");
  } catch {
    return undefined;
  }
}

export function readJson<T = unknown>(root: string, rel: string): T | undefined {
  const text = readText(root, rel);
  if (text === undefined) return undefined;
  try {
    // Some Windows editors start a UTF-8 file with a byte order mark, which JSON.parse rejects.
    return JSON.parse(text.replace(/^\uFEFF/, "")) as T;
  } catch {
    return undefined;
  }
}

export function exists(root: string, rel: string): boolean {
  return existsSync(join(root, rel));
}

export function basename(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function dirname(path: string): string {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
}

export function extname(path: string): string {
  const base = basename(path);
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i).toLowerCase();
}
