import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const LOCK_NAME = ".filesync.lock";

export class LockedError extends Error {
  constructor(dest, pid) {
    super(`another sync into ${dest} is running (pid ${pid}); try again when it finishes`);
    this.pid = pid;
  }
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

/**
 * Takes the destination's lock, or throws LockedError while another live sync holds it. A lock left by a sync
 * that was killed (its process is gone) is taken over. Returns a function that releases the lock.
 */
export function acquire(dest) {
  const file = join(dest, LOCK_NAME);
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(file, body, { flag: "wx" });
      return () => rmSync(file, { force: true });
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    let holder = null;
    try {
      holder = JSON.parse(readFileSync(file, "utf8")).pid;
    } catch {}
    if (alive(holder)) throw new LockedError(dest, holder);
    rmSync(file, { force: true });
  }
  throw new LockedError(dest, "unknown");
}
