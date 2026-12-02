// Where va keeps its own files in a repo. This module imports nothing, so a module can read these at load
// time even while checks.ts, canFail.ts, and evidence.ts, which import each other, are still loading.

/** The folder in a repo where va keeps its registry, plan, can-fail lock, and evidence runs. */
export const VERIFY_DIR = ".verify";

/** The files va writes itself under .verify/: the registry, the plan, the .gitignore it creates, and the can-fail lock. */
const VA_FILES = new Set(["checks.json", "PLAN.md", "plan.json", ".gitignore", "can-fail.lock"]);

/**
 * Whether a repo-relative path, written with `/`, is a file va writes itself under .verify/, evidence runs
 * included. None is code a check covers: every sync rewrites checks.json, so a cover such as ** that
 * counted it would never reach in sync. A file people write there, such as the promise table PROMISES.md,
 * counts like any other file.
 */
export function isVerifyState(path: string): boolean {
  if (!path.startsWith(`${VERIFY_DIR}/`)) return false;
  const rest = path.slice(VERIFY_DIR.length + 1);
  return VA_FILES.has(rest) || rest.startsWith("runs/") || rest.startsWith("can-fail.lock/");
}
