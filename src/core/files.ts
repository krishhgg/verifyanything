import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { listGitFiles } from "./git.js";

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "bower_components",
  "vendor",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".nuxt",
  ".svelte-kit",
  ".turbo",
  ".cache",
  ".venv",
  "venv",
  "env",
  "__pycache__",
  ".mypy_cache",
  ".pytest_cache",
  ".tox",
  "coverage",
  ".gradle",
  "Pods",
  "DerivedData",
  ".build",
  ".dart_tool",
  ".expo",
  ".verify",
  ".e2e",
  "third_party",
]);

export interface RepoFiles {
  root: string;
  files: string[];
  truncated: boolean;
  viaGit: boolean;
}

function isIgnoredPath(rel: string): boolean {
  return rel.split("/").some((part) => IGNORED_DIRS.has(part));
}

/**
 * Outside git, the walk stops here: a folder this large with no git repository is more likely a home or downloads
 * folder than a project. Inside git there is no limit; listing 70,000 paths takes well under a second.
 */
export const MAX_WALK_FILES = 100_000;

export function listRepoFiles(root: string, max = MAX_WALK_FILES): RepoFiles {
  const fromGit = listGitFiles(root);
  if (fromGit) return { root, files: fromGit.filter((f) => !isIgnoredPath(f)), truncated: false, viaGit: true };
  const files: string[] = [];
  let truncated = false;
  const walk = (dir: string): void => {
    if (truncated) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= max) {
        truncated = true;
        return;
      }
      const abs = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        walk(abs);
      } else if (entry.isFile()) {
        files.push(relative(root, abs).split(sep).join("/"));
      }
    }
  };
  walk(root);
  return { root, files, truncated, viaGit: false };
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
    return JSON.parse(text) as T;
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
