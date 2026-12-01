// Shared by the bench scripts: loading the build, and pinned checkouts of other repos kept in a cache folder.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const DIST_CORE = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "core");

/** A file URL for a module in dist/core. On Windows, import() refuses a plain C:\ path. */
export function distModule(name) {
  return pathToFileURL(join(DIST_CORE, name)).href;
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** The commit checked out in `dir`, or undefined when there is no clone or HEAD does not resolve. */
function headOf(dir) {
  if (!existsSync(join(dir, ".git"))) return undefined;
  try {
    return git(dir, "rev-parse", "--verify", "-q", "HEAD^{commit}");
  } catch {
    return undefined;
  }
}

/** A shallow checkout of `sha` in `dir`. Fetches only when the clone is missing, half-made, or at another commit. */
export function checkout(dir, repo, sha, { fetch = true, url = `https://github.com/${repo}.git` } = {}) {
  const head = headOf(dir);
  if (head === sha) return dir;
  if (!fetch) throw new Error(`${repo} is not checked out at ${sha.slice(0, 12)} in ${dir}. Run without --no-fetch.`);
  if (!head) {
    // No clone yet, or one a stopped first run left after `git init`: start the folder over.
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    git(dir, "init", "-q");
    git(dir, "remote", "add", "origin", url);
  }
  git(dir, "fetch", "-q", "--depth", "1", "origin", sha);
  git(dir, "checkout", "-q", "--detach", sha);
  return dir;
}
