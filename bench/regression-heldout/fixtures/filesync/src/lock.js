import { randomBytes } from "node:crypto";
import { linkSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

function read(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/**
 * Takes the destination's lock, or throws LockedError while another sync holds it. The lock appears in one step
 * (written under a temporary name, then hard-linked into place), so another sync never reads half of it, and a lock
 * that cannot be read counts as held. A lock whose process is gone (a killed sync) is taken over. Returns a function
 * that releases the lock if it is still this sync's.
 */
export function acquire(dest) {
  const file = join(dest, LOCK_NAME);
  const token = `${process.pid}-${randomBytes(6).toString("hex")}`;
  const tmp = `${file}.${token}.tmp`;
  writeFileSync(tmp, JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString() }));
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        linkSync(tmp, file);
        return () => {
          if (read(file)?.token === token) rmSync(file, { force: true });
        };
      } catch (err) {
        if (err.code !== "EEXIST") throw err;
      }
      const held = read(file);
      if (!held || alive(held.pid)) throw new LockedError(dest, held?.pid ?? "unknown");
      // The holder is gone. Move its lock aside under a name only this sync uses, and delete it only if it is
      // still the lock just read: another sync may have taken over in between.
      const aside = `${file}.${token}.stale`;
      try {
        renameSync(file, aside);
      } catch {
        continue;
      }
      const moved = read(aside);
      if (moved && moved.pid === held.pid && moved.token === held.token) {
        rmSync(aside, { force: true });
        continue;
      }
      try {
        linkSync(aside, file);
      } catch {}
      rmSync(aside, { force: true });
      throw new LockedError(dest, moved?.pid ?? "unknown");
    }
    throw new LockedError(dest, "unknown");
  } finally {
    rmSync(tmp, { force: true });
  }
}
