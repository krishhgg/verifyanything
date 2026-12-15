import { existsSync } from "node:fs";
import { join } from "node:path";
import { expandBraces, forwardSlashes, globPieces, globProblem, MAX_REGISTRY_PIECES, shortGlob } from "./glob.js";
import { escaped } from "./text.js";
import { LANES, type Lane } from "./types.js";
import { VERIFY_DIR } from "./verifyDir.js";

export interface FailFirstRecord {
  commit?: string;
  at: string;
  break: string;
  /** The regular expression the broken output matched. */
  expect?: string;
  /** The broken run crashed while loading or compiling, so the failure may not be the check's assertion. */
  crash?: string;
  /** Each side ran this many times and agreed every time. */
  times?: number;
  /** For a repro check: the candidate fix that made it pass. `break` is then "the current code". */
  fix?: string;
  /**
   * A hash of the covered files on disk when the proof ran, as `syncContent` hashes them. After a squash
   * merge drops `commit`, drift compares it with the covered files now.
   */
  content?: string;
  /**
   * The check's command and reproduces when the proof ran. A hand edit or a merge can change the check in
   * checks.json and leave the proof, which then is not about the check (provenFor). A proof from a va that
   * did not record them has no command here.
   */
  command?: string;
  reproduces?: string;
  lane?: Lane;
  bounds?: string;
  timeoutSeconds?: number;
}

export interface CheckDef {
  id: string;
  lane: Lane;
  command: string;
  description?: string;
  /** Globs for the files this check is about. Empty means it always runs. */
  covers: string[];
  /** One sentence: what a pass shows. */
  proves?: string;
  /** For a formal check: the bounds it checks, e.g. "2 workers, 3 retries". Shown next to the result in reports. */
  bounds?: string;
  /** Project-local skill that explains the check, if any. */
  skill?: string;
  timeoutSeconds?: number;
  /** A regular expression the output must match when the check fails for the reason it exists. */
  expect?: string;
  /** A repro check fails on purpose: it reproduces this finding until the bug is fixed. */
  reproduces?: string;
  /** Last commit at which someone confirmed the check still describes the covered code. */
  syncCommit?: string;
  /**
   * A hash of the covered files' content at the sync commit. A squash merge leaves the sync commit out of
   * HEAD's history; drift then compares this with the covered content at HEAD.
   */
  syncContent?: string;
  failFirst?: FailFirstRecord;
}

export interface Registry {
  version: 1;
  checks: CheckDef[];
}

export const REGISTRY = "checks.json";

/** The largest checks.json va reads. Thousands of checks fit in a fraction of it. */
export const REGISTRY_MAX_BYTES = 16 * 1024 * 1024;

/** The longest timeout a check can have. setTimeout holds at most 2^31-1 ms, and Node fires a longer one after 1 ms. */
export const MAX_TIMEOUT_SECONDS = 2_147_483;

/** Throws when `seconds` is set but is not a whole number of seconds a timer can hold. */
export function checkTimeoutSeconds(seconds: number | undefined, where = "timeoutSeconds"): void {
  if (seconds === undefined) return;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_TIMEOUT_SECONDS) {
    throw new Error(`${where} must be a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}.`);
  }
}

// An id goes into commands va tells agents to paste, such as `va checks sync <id>`, so it never holds shell syntax.
export const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ID_RULE = "A check id is 1 to 64 lowercase letters, digits, dots, dashes, or underscores, and starts with a letter or digit.";

/** A full commit id, SHA-1 or SHA-256. A ref such as HEAD or main moves with each commit. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** A value from checks.json as an error message quotes it, escaped. */
function shown(value: unknown): string {
  return escaped(JSON.stringify(value) ?? String(value));
}

/**
 * Why a cover can never match a file in the repo, with its fix, or undefined. `va checks add` refuses such
 * a cover, and loadRegistry does too, for a checks.json written by hand or committed by someone else:
 * affected would leave the check out with no word, and drift would say nothing until it was synced.
 */
export function coverProblem(repo: string, raw: string): string | undefined {
  const root = forwardSlashes(repo).replace(/\/+$/, "");
  const sameCase = (s: string): string => (process.platform === "win32" ? s.toLowerCase() : s);
  const relative = "Covers are relative to the repo root";
  const cover = forwardSlashes(raw);
  if (!cover.trim()) return "A cover is empty. Remove it, or name the files the check is about, such as src/**.";
  const problem = globProblem(cover);
  if (problem) return `Cover "${shortGlob(cover)}" ${problem}`;
  if (cover.startsWith("/") || /^[A-Za-z]:\//.test(cover)) {
    if (sameCase(cover).startsWith(sameCase(root) + "/")) {
      const rel = cover.slice(root.length + 1).replace(/^\/+/, "");
      return `Cover "${cover}" is an absolute path. ${relative}: use "${rel || "**"}".`;
    }
    const stripped = cover.replace(/^\/+/, "");
    const first = stripped.split("/")[0]!;
    // `/src/**` in a repo with src/ means src/**. `/home/me/other/**` names a folder outside the repo.
    if (/^[A-Za-z]:\//.test(cover) || (!existsSync(join(repo, first)) && first && existsSync(`/${first}`))) {
      return `Cover "${cover}" is a path outside the repo, so it can never match a file in it. ${relative}, such as src/**.`;
    }
    return `Cover "${cover}" starts with /. ${relative}: use "${stripped || "**"}".`;
  }
  const parts = expandBraces(cover).map((p) => p.replace(/^(?:\.\/)+/, ""));
  if (parts.every((p) => p.split("/").includes(".."))) {
    return `Cover "${cover}" points outside the repo with .., so it can never match a file in it. ${relative}, such as src/**.`;
  }
  if (parts.every((p) => /^\.?\/*$/.test(p))) return `Cover "${cover}" names the repo folder itself, which matches no file. Use "**" to cover every file.`;
  return undefined;
}

/**
 * When the covers of all checks together expand past MAX_REGISTRY_PIECES, the problem and the costliest
 * cover. A cover many checks share counts once, since drift matches each distinct cover once.
 */
export function piecesProblem(checks: CheckDef[]): string | undefined {
  const pieces = new Map<string, { id: string; n: number }>();
  for (const check of checks) for (const cover of check.covers) if (!pieces.has(cover)) pieces.set(cover, { id: check.id, n: globPieces(cover) });
  let total = 0;
  let top: [string, { id: string; n: number }] | undefined;
  for (const entry of pieces) {
    total += entry[1].n;
    if (!top || entry[1].n > top[1].n) top = entry;
  }
  if (total <= MAX_REGISTRY_PIECES || !top) return undefined;
  return `the covers of its checks expand to ${total} glob pieces together, and va matches at most ${MAX_REGISTRY_PIECES}. The largest is check "${top[1].id}"'s cover ${shown(shortGlob(top[0]))} (${top[1].n} pieces). Use fewer braces and * in it, or split it into plain covers such as src/**.`;
}

/** Throws when a check's failFirst is not a proof record as can-fail writes it. `at` names the file and the check. */
function checkedProof(at: string, id: string, proof: unknown): void {
  const again = `Remove "failFirst" and prove the check again with: va can-fail --check ${id}`;
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) throw new Error(`${at} has "failFirst": ${shown(proof)}, which is not a proof record. ${again}`);
  const record = proof as Record<string, unknown>;
  for (const key of ["at", "break", "expect", "crash", "fix", "content", "command", "reproduces", "bounds"]) {
    const value = record[key];
    if (value !== undefined && typeof value !== "string") throw new Error(`${at} has "failFirst" with "${key}": ${shown(value)}, which is not text. ${again}`);
  }
  if (record.lane !== undefined && !LANES.includes(record.lane as Lane)) {
    throw new Error(`${at} has "failFirst" with "lane": ${shown(record.lane)}, which is not a valid lane. ${again}`);
  }
  if (record.timeoutSeconds !== undefined) {
    checkTimeoutSeconds(record.timeoutSeconds as number, `${at} has "failFirst" with "timeoutSeconds": ${shown(record.timeoutSeconds)}, but timeoutSeconds`);
  }
  // The commit the proof ran on. A ref such as HEAD would name whatever is checked out now.
  if (record.commit !== undefined && (typeof record.commit !== "string" || !COMMIT_ID.test(record.commit))) {
    throw new Error(`${at} has "failFirst" with "commit": ${shown(record.commit)}, which is not a commit id. ${again}`);
  }
  if (record.times !== undefined && !(Number.isInteger(record.times) && (record.times as number) >= 1)) {
    throw new Error(`${at} has "failFirst" with "times": ${shown(record.times)}, which is not a whole number of runs. ${again}`);
  }
}

/**
 * One entry of checks.json, read by hand-editing agents and people. A missing covers means the check
 * always runs. Every field va reads is checked here, so a value that would crash affected, drift, or
 * `va checks` later, or make one of them say the wrong thing, is named with its fix instead. The file may
 * come from someone else's commit, so an id that could carry shell syntax is refused.
 */
function checkedEntry(repo: string, file: string, entry: unknown, index: number): CheckDef {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error(`${file}: check ${index + 1} is not an object.`);
  const check = entry as Partial<CheckDef> & Record<string, unknown>;
  if (typeof check.id !== "string" || !check.id) throw new Error(`${file}: check ${index + 1} has no "id".`);
  if (!ID_RE.test(check.id)) throw new Error(`${file}: check ${index + 1} has the id ${shown(check.id)}. ${ID_RULE}`);
  const name = `check "${check.id}"`;
  const at = `${file}: ${name}`;
  if (typeof check.command !== "string") throw new Error(`${at} has no "command".`);
  if (!check.command.trim()) throw new Error(`${at} has an empty "command". Write the command that runs the check.`);
  if (!LANES.includes(check.lane as Lane)) {
    const has = check.lane === undefined ? `has no "lane"` : `has "lane": ${shown(check.lane)}`;
    throw new Error(`${at} ${has}. Use one of: ${LANES.join(", ")}.`);
  }
  for (const key of ["description", "proves", "bounds", "skill", "reproduces", "syncContent"] as const) {
    const value = check[key];
    if (value !== undefined && typeof value !== "string") throw new Error(`${at} has "${key}": ${shown(value)}, which is not text. Write it in quotes, or remove it.`);
  }
  if (check.bounds === "") delete check.bounds;
  if (check.expect !== undefined) {
    if (typeof check.expect !== "string") throw new Error(`${at} has "expect": ${shown(check.expect)}, which is not text. Write the regular expression in quotes, or remove it.`);
    try {
      new RegExp(check.expect, "m");
    } catch (e) {
      throw new Error(`${at} has "expect": ${shown(check.expect)}, which is not a valid regular expression (${escaped((e as Error).message)}). Fix it, or remove it.`);
    }
  }
  // Drift diffs the sync commit against HEAD. A ref such as HEAD or main resolves again on every run, so it
  // would never show a change. va checks sync records the full id.
  if (check.syncCommit !== undefined && (typeof check.syncCommit !== "string" || !COMMIT_ID.test(check.syncCommit))) {
    throw new Error(
      `${at} has "syncCommit": ${shown(check.syncCommit)}, which is not a commit id. A ref such as HEAD or a branch name moves with each commit, so drift would never see a change. Write the full commit id, or remove "syncCommit" and, once the check is confirmed to describe the code, run: va checks sync ${check.id}`,
    );
  }
  if (check.failFirst !== undefined) checkedProof(at, check.id, check.failFirst);
  // can-fail and run read the timeout from here, and setTimeout fires a longer one after 1 ms.
  if (check.timeoutSeconds !== undefined) checkTimeoutSeconds(check.timeoutSeconds as number, `${at} has "timeoutSeconds": ${shown(check.timeoutSeconds)}, but timeoutSeconds`);
  if (check.covers === undefined) return { ...check, covers: [] } as CheckDef;
  if (!Array.isArray(check.covers)) {
    const given = shown(check.covers);
    const fix = typeof check.covers === "string" ? ` Write it as "covers": [${given}].` : ` Write it as a list of globs, such as "covers": ["src/**"].`;
    throw new Error(`${file}: ${name} has "covers": ${given}, which is not a list.${fix}`);
  }
  const bad = check.covers.find((c) => typeof c !== "string");
  if (bad !== undefined) throw new Error(`${file}: ${name} has a cover that is not a string: ${shown(bad)}. Each cover is a glob in quotes, such as "src/**".`);
  for (const cover of check.covers as string[]) {
    // A glob this big would take minutes to match against every file.
    const big = globProblem(forwardSlashes(cover));
    if (big) throw new Error(`${file}: ${name} has the cover ${shown(shortGlob(cover))}, which ${big}`);
    const problem = coverProblem(repo, cover);
    // Escaped: the cover comes from the file, which may hold terminal control characters. va checks add
    // loads this same file first, so only an edit to the file can fix it.
    if (problem) throw new Error(`${file}: ${name}: ${escaped(problem)} Fix the cover in ${VERIFY_DIR}/${REGISTRY}.`);
  }
  return check as CheckDef;
}

/**
 * Parses and validates a checks.json buffer using the exact rules `loadRegistry` enforces.
 * Shared by `checks.ts` and `diffChecks.ts` so omitted covers, version checks, duplicate IDs,
 * and malformed entries are judged identically everywhere.
 */
export function parseRegistryBytes(repo: string, file: string, bytes: Buffer): Registry {
  // From HEAD, not the index: mid-merge the index holds the conflicting sides, and git refuses to check out
  // an unmerged path from it.
  const committed = `put back the committed copy with: git checkout HEAD -- ${VERIFY_DIR}/${REGISTRY}`;
  const restore = `Fix it, or ${committed}`;
  let parsed: Partial<Registry> | null;
  try {
    // Some Windows editors start a UTF-8 file with a byte order mark, which JSON.parse rejects.
    parsed = JSON.parse(bytes.toString("utf8").replace(/^\uFEFF/, "")) as Partial<Registry> | null;
  } catch (e) {
    if (/^<{7}(?: |$)/m.test(bytes.toString("utf8"))) {
      throw new Error(`${file} has merge conflict markers. Keep the checks from both sides, give each id one entry, and remove the markers. Or ${committed}`);
    }
    throw new Error(`${file} is not valid JSON (${escaped((e as Error).message)}). ${restore}`);
  }
  if (!parsed || !Array.isArray(parsed.checks)) throw new Error(`${file} has no "checks" list. ${restore}`);
  if (parsed.version !== undefined && parsed.version !== 1) throw new Error(`${file} has "version": ${shown(parsed.version)}, and this va reads version 1. Update va, or ${committed}`);
  const checks = parsed.checks.map((check, i) => checkedEntry(repo, file, check, i));
  // va finds a check by id, so a second entry with the same id would never run, be proven, or be synced.
  // A merge that keeps both sides of a conflict in checks.json leaves one.
  const first = new Map<string, number>();
  checks.forEach((check, i) => {
    const j = first.get(check.id);
    if (j !== undefined) {
      throw new Error(`${file}: checks ${j + 1} and ${i + 1} both have the id "${check.id}", so va would run, prove, and sync only the first. Keep one of them, or give the other its own id.`);
    }
    first.set(check.id, i);
  });
  const costly = piecesProblem(checks);
  if (costly) throw new Error(`${file}: ${costly}`);
  return { version: 1, checks };
}
