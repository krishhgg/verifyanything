import { createHash } from "node:crypto";
import { existsSync, readdirSync, readlinkSync, realpathSync, statSync, type Dirent } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, resolve, sep } from "node:path";
import { addEntryToCurrentRun, checkedOut, ensureVerifyDir, entryCode, currentRun, newEntryId, saveOutputs, withStateLock, writeFileAtomic, type CheckEntry } from "./evidence.js";
import { passed, runCommand, type CommandResult } from "./exec.js";
import { loadCrash } from "./crash.js";
import { changedFilesBetween, changedFilesSince, commitSubjects, dirtyFiles, GitReadError, hasRemote, headCommit, isAncestor, isGitRepo, listGitFiles, resolveRef, treeBlobs, UNREADABLE, worktreeBlobs } from "./git.js";
import { readFile } from "./files.js";
import { bracesClosed, expandBraces, forwardSlashes, globPieces, globProblem, matchesAny, MAX_REGISTRY_PIECES, shortGlob } from "./glob.js";
import { assertNoBreakOnDisk, guardCheckRun } from "./canFail.js";
import { sameCheck } from "./freshness.js";
import { escaped } from "./text.js";
import { LANES, type Lane } from "./types.js";
import { isVerifyState, VERIFY_DIR } from "./verifyDir.js";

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

const REGISTRY = "checks.json";

/** The largest checks.json va reads. Thousands of checks fit in a fraction of it. */
const REGISTRY_MAX_BYTES = 16 * 1024 * 1024;

/** The largest verify skill file drift reads: a SKILL.md, a feature map, or a feature file. */
const SKILL_FILE_MAX_BYTES = 1024 * 1024;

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
const ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ID_RULE = "A check id is 1 to 64 lowercase letters, digits, dots, dashes, or underscores, and starts with a letter or digit.";

function registryPath(repo: string): string {
  return join(repo, VERIFY_DIR, REGISTRY);
}

export function loadRegistry(repoInput: string): Registry {
  const repo = resolve(repoInput);
  const file = registryPath(repo);
  // From HEAD, not the index: mid-merge the index holds the conflicting sides, and git refuses to check out
  // an unmerged path from it.
  const committed = `put back the committed copy with: git checkout HEAD -- ${VERIFY_DIR}/${REGISTRY}`;
  const restore = `Fix it, or ${committed}`;
  // The file may come from someone else's commit: a link to /dev/zero, to a file outside the repo, or a
  // folder is named, never read.
  const read = readFile(file, REGISTRY_MAX_BYTES, { inside: repo });
  if (!("bytes" in read)) {
    if (read.missing) return { version: 1, checks: [] };
    throw new Error(`${file} ${read.problem}. ${restore}`);
  }
  let parsed: Partial<Registry> | null;
  try {
    // Some Windows editors start a UTF-8 file with a byte order mark, which JSON.parse rejects.
    parsed = JSON.parse(read.bytes.toString("utf8").replace(/^\uFEFF/, "")) as Partial<Registry> | null;
  } catch (e) {
    if (/^<{7}(?: |$)/m.test(read.bytes.toString("utf8"))) {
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

/**
 * When the covers of all checks together expand past MAX_REGISTRY_PIECES, the problem and the costliest
 * cover. A cover many checks share counts once, since drift matches each distinct cover once.
 */
function piecesProblem(checks: CheckDef[]): string | undefined {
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

/** A full commit id, SHA-1 or SHA-256. A ref such as HEAD or main moves with each commit. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/** A value from checks.json as an error message quotes it, escaped. */
function shown(value: unknown): string {
  return escaped(JSON.stringify(value) ?? String(value));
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

/** Throws when a check's failFirst is not a proof record as can-fail writes it. `at` names the file and the check. */
function checkedProof(at: string, id: string, proof: unknown): void {
  const again = `Remove "failFirst" and prove the check again with: va can-fail --check ${id}`;
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) throw new Error(`${at} has "failFirst": ${shown(proof)}, which is not a proof record. ${again}`);
  const record = proof as Record<string, unknown>;
  for (const key of ["at", "break", "expect", "crash", "fix", "content", "command", "reproduces"]) {
    const value = record[key];
    if (value !== undefined && typeof value !== "string") throw new Error(`${at} has "failFirst" with "${key}": ${shown(value)}, which is not text. ${again}`);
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
 * Saves checks.json whole, through a temp file and a rename, so a reader never sees half of it. To
 * change one check, load and save under withStateLock, or a process saving at the same time drops it.
 */
export function saveRegistry(repoInput: string, reg: Registry): void {
  const repo = resolve(repoInput);
  ensureVerifyDir(repo);
  // Sorted by id, so two branches that each add a check change different lines and merge cleanly.
  const checks = [...reg.checks].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  writeFileAtomic(repo, registryPath(repo), JSON.stringify({ ...reg, checks }, null, 2) + "\n");
}

export interface CheckInput {
  id: string;
  lane: Lane;
  command: string;
  description?: string;
  covers?: string[];
  proves?: string;
  /** For a formal check: the bounds it checks, e.g. "2 workers, 3 retries". An empty string clears it. */
  bounds?: string;
  skill?: string;
  timeoutSeconds?: number;
  /** A regular expression for the failure the check exists to report. An empty string clears it. */
  expect?: string;
  /** The finding this check reproduces, for a check that fails until a bug is fixed. An empty string clears it. */
  reproduces?: string;
  /** A commit, a ref such as HEAD, or undefined to leave unchanged. */
  syncCommit?: string;
}

/**
 * Covers are matched against repo-relative paths from git. Throws for a cover that can never match one:
 * an absolute path, a leading `/`, a `..` segment, or the repo folder itself. Returns a warning for each
 * cover that matches no file now. Either kind would leave the check out of affected runs, and hide its
 * changes from drift, with nothing to say why.
 */
/**
 * Why a cover can never match a file in the repo, with its fix, or undefined. `va checks add` refuses such
 * a cover, and loadRegistry does too, for a checks.json written by hand or committed by someone else:
 * affected would leave the check out with no word, and drift would say nothing until it was synced.
 */
function coverProblem(repo: string, raw: string): string | undefined {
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

export function checkCovers(repoInput: string, covers: string[]): string[] {
  const repo = resolve(repoInput);
  for (const raw of covers) {
    const problem = coverProblem(repo, raw);
    if (problem) throw new Error(problem);
  }
  let listed: string[] | undefined;
  try {
    listed = listGitFiles(repo);
  } catch (e) {
    if (!(e instanceof GitReadError)) throw e;
    return [`va could not check that the covers match files: git ${e.command} failed (${e.reason}). Run git ${e.command} to see why.`];
  }
  if (!listed) return [];
  // Drift leaves out the files va writes itself, so a cover that matches only those can never show a change.
  const files = listed.filter((f) => !isVerifyState(f));
  const own = listed.filter(isVerifyState);
  const matchesSome = (glob: string, among = files): boolean => {
    const list = [glob];
    return among.some((f) => matchesAny(f, list));
  };
  const warnings: string[] = [];
  const ownOnly: string[] = [];
  for (const raw of covers) {
    const cover = forwardSlashes(raw);
    if (matchesSome(cover)) continue;
    if (matchesSome(cover, own)) {
      ownOnly.push(`${ownFilesOnly(cover)} Cover the files the check reads instead.`);
      continue;
    }
    let why = "";
    const literal = cover.replace(/^(?:\.\/)+/, "");
    const cls = /\[[^\]/]+\]/.exec(literal)?.[0];
    const escaped = literal.replace(/\[/g, "[[]");
    if (cls && matchesSome(escaped)) {
      const fix = files.includes(literal) ? `To name the file ${literal}, write "${escaped}".` : `To match the text, write "${escaped}".`;
      why = ` In a glob, ${cls} matches one character, not the text "${cls}". ${fix}`;
    } else if (!bracesClosed(cover)) {
      why = " Its { has no closing }, so the braces are read as plain text.";
    }
    warnings.push(`Cover "${cover}" matches no file in the repo.${why}`);
  }
  if (warnings.length) {
    warnings.push(
      "Affected runs never select a check for a cover that matches nothing, and drift cannot see a change through it. A check whose covers all match nothing shows as unknown in drift. Fix the glob and register the check again, or ignore this if those files do not exist yet.",
    );
  }
  return [...warnings, ...ownOnly];
}

export function upsertCheck(repoInput: string, input: CheckInput): { check: CheckDef; created: boolean; warning?: string } {
  const repo = resolve(repoInput);
  if (!ID_RE.test(input.id)) throw new Error(`Check id ${JSON.stringify(input.id)} is not valid. ${ID_RULE}`);
  if (!LANES.includes(input.lane)) throw new Error(`Unknown lane "${input.lane}". Use one of: ${LANES.join(", ")}.`);
  if (!input.command.trim()) throw new Error("A check needs a command.");
  if (input.expect) checkRegExp(input.expect);
  checkTimeoutSeconds(input.timeoutSeconds);
  // The covers are checked against the files on disk, and a proof is moved onto new covers by hashing them.
  assertNoBreakOnDisk(repo, "register");
  const coverWarnings = input.covers ? checkCovers(repo, input.covers) : [];
  let resolvedSync: string | undefined;
  if (input.syncCommit) {
    resolvedSync = isGitRepo(repo) ? resolveRef(repo, input.syncCommit) : undefined;
    if (!resolvedSync) throw new Error(`Could not resolve sync commit "${input.syncCommit}".`);
  }
  return withStateLock(repo, () => {
    const reg = loadRegistry(repo);
    const idx = reg.checks.findIndex((c) => c.id === input.id);
    const prev = idx >= 0 ? reg.checks[idx] : undefined;
    const syncCommit = resolvedSync ?? prev?.syncCommit;
    const covers = input.covers?.map(forwardSlashes) ?? prev?.covers ?? [];
    // Recorded with each sync, and again when the covers change, since it hashes the files they name.
    // Repeating the same covers, in any order, keeps it: the sync commit may be gone, with nothing left to
    // hash again, and the hash sorts the files by path.
    const sameCovers = input.covers === undefined || sameSet(covers, prev?.covers ?? []);
    const sameSync = !resolvedSync && sameCovers;
    let syncContent = sameSync ? prev?.syncContent : syncCommit ? coveredContent(repo, syncCommit, covers) : undefined;
    const warnings: string[] = [];
    if (!sameSync && !resolvedSync && syncCommit && prev?.syncContent && !syncContent && covers.length) {
      // The sync commit is gone, as after a squash merge. Covers that only narrow name files the old hash
      // holds: when those are as they were at the sync, the new covers' files at HEAD are the sync's too.
      const head = narrows(prev.covers, covers) ? treeBlobs(repo, "HEAD") : undefined;
      if (head && hashCovered(head, prev.covers) === prev.syncContent) syncContent = hashCovered(head, covers);
      else warnings.push(`The sync commit ${syncCommit.slice(0, 12)} is not in this clone, as after a squash merge, so the new covers cannot be hashed there and the check is no longer synced. Once it describes the code, run: va checks sync ${input.id}`);
    }
    const reproduces = input.reproduces === "" ? undefined : (input.reproduces ?? prev?.reproduces);
    const expect = input.expect === "" ? undefined : (input.expect ?? prev?.expect);
    const bounds = input.bounds === "" ? undefined : (input.bounds ?? prev?.bounds);
    // A new command, a switch between a repro check and a regular one, or an expect the proof did not
    // match has not been proven yet.
    const unproven = prev && (prev.command !== input.command || prev.reproduces !== reproduces || (expect !== undefined && expect !== prev.expect && expect !== prev.failFirst?.expect));
    let failFirst = unproven ? undefined : prev?.failFirst;
    if (failFirst && !sameCovers && isGitRepo(repo)) {
      const moved = proofOnCovers(repo, failFirst, prev!.covers, covers);
      if (moved.lost) warnings.push(`The new covers name files the proof cannot be shown to have run on, so drift shows the proof on older code. Prove it again with: va can-fail --check ${input.id}`);
      failFirst = moved.proof;
    }
    const check: CheckDef = {
      id: input.id,
      lane: input.lane,
      command: input.command,
      description: input.description ?? prev?.description,
      // Stored with `/`, so a cover typed on Windows as src\** reads the same on every OS.
      covers,
      proves: input.proves ?? prev?.proves,
      bounds,
      skill: input.skill ?? prev?.skill,
      timeoutSeconds: input.timeoutSeconds ?? prev?.timeoutSeconds,
      expect,
      reproduces,
      syncCommit,
      syncContent,
      failFirst,
    };
    for (const k of Object.keys(check) as (keyof CheckDef)[]) if (check[k] === undefined) delete check[k];
    if (idx >= 0) reg.checks[idx] = check;
    else reg.checks.push(check);
    const costly = piecesProblem(reg.checks);
    if (costly) throw new Error(costly);
    saveRegistry(repo, reg);
    const warning = [...coverWarnings, ...warnings, scratchCopyWarning(repo)].filter(Boolean).join("\n");
    return { check, created: idx < 0, ...(warning ? { warning } : {}) };
  });
}

/**
 * A proof moved onto a check's new covers. Its content hash names the files the old covers matched when it
 * ran. It moves onto the files the new covers match only when they are the code it ran on: the old covers'
 * files still hash to it, and each file only the new covers match is as the proof's commit has it. Covers
 * that only narrow add no such file, so the old hash is enough, even when a squash merge left the proof's
 * commit out of the clone. Any other proof stays on older code until can-fail runs again; `lost` says
 * whether it was on the current code before. A proof recorded with no covers, or with covers that matched
 * nothing, hashed no files, so every file its new covers match must be as its commit has it. The commit
 * cannot show a newly covered file that was uncommitted while the proof ran and has been put back since;
 * that file reads as unchanged.
 */
function proofOnCovers(repo: string, proof: FailFirstRecord, before: string[], after: string[]): { proof: FailFirstRecord; lost: boolean } {
  const { content, ...rest } = proof;
  // A check with no covers has no proof hash; drift gives no verdict for it.
  if (!after.length) return { proof: rest, lost: false };
  const older: FailFirstRecord = { ...rest, content: content ?? NO_FILES };
  // A proof with covers but no hash was recorded before the hash existed. Nothing says which code it ran on.
  if (content === undefined && before.length) return { proof: older, lost: false };
  let now: { path: string; mode: string; id: string }[] | undefined;
  try {
    now = worktreeBlobs(repo, (p) => !isVerifyState(p) && (matchesAny(p, before) || matchesAny(p, after)));
  } catch (e) {
    if (e instanceof GitReadError) return { proof: older, lost: false };
    throw e;
  }
  if (!now || hashCovered(now, before) !== (content ?? NO_FILES)) return { proof: older, lost: false };
  const moved = { proof: { ...rest, content: hashCovered(now, after) }, lost: false };
  if (before.length && narrows(before, after)) return moved;
  const atProof = proof.commit ? treeBlobs(repo, proof.commit) : undefined;
  if (!atProof) return { proof: older, lost: true };
  const added = (path: string): boolean => !isVerifyState(path) && matchesAny(path, after) && !matchesAny(path, before);
  const key = (b: { mode: string; id: string }): string => `${b.mode} ${b.id}`;
  const then = new Map(atProof.filter((b) => added(b.path)).map((b) => [b.path, key(b)]));
  const fresh = now.filter((b) => added(b.path));
  // A file deleted since the proof is in `then` only, and a file created since is in `fresh` only.
  if (fresh.length !== then.size || fresh.some((b) => then.get(b.path) !== key(b))) return { proof: older, lost: true };
  return moved;
}

/** Whether two lists of covers hold the same globs, in any order. */
function sameSet(a: string[], b: string[]): boolean {
  const x = new Set(a);
  const y = new Set(b);
  return x.size === y.size && [...x].every((c) => y.has(c));
}

/**
 * Whether the globs alone show that every file `after` matches is one `before` matches: each cover in
 * `after` is one of `before`, or the path of one file in a folder, a path `before` matches. A glob is not
 * compared with another, and a bare name such as Makefile or ./Makefile matches that name in every folder.
 */
function narrows(before: string[], after: string[]): boolean {
  return after.every((c) => before.includes(c) || (onePath(c) && matchesAny(c, before)));
}

/** Whether a cover names one file in a folder. The matcher drops a leading ./, so ./Makefile is a bare name. */
function onePath(cover: string): boolean {
  const p = forwardSlashes(cover).replace(/^(?:\.\/)+/, "");
  return /^[^*?[\]{}\\]+$/.test(p) && p.includes("/") && !p.endsWith("/");
}

function tempRoots(): string[] {
  const roots = new Set<string>();
  for (const dir of [tmpdir(), "/tmp", "/var/tmp"]) {
    roots.add(dir);
    try {
      roots.add(realpathSync(dir));
    } catch {
      // Not on this system.
    }
  }
  return [...roots];
}

/**
 * A warning when the repo looks like a scratch copy: it sits under a temp directory and has no git
 * remote. Checks and proofs recorded there never reach the real repo. Decided from the path first, so a
 * repo elsewhere is never read.
 */
export function scratchCopyWarning(repoInput: string): string | undefined {
  const repo = resolve(repoInput);
  if (!tempRoots().some((t) => repo.startsWith(t.endsWith(sep) ? t : t + sep))) return undefined;
  if (isGitRepo(repo) && hasRemote(repo)) return undefined;
  return "This repo is under the temp directory and has no git remote, so it looks like a scratch copy. A proof recorded here does not reach the real repo's .verify/checks.json. Run can-fail on the real repo: it restores every file byte for byte.";
}

/** Throws a plain error when `source` is not a valid regular expression. */
export function checkRegExp(source: string): RegExp {
  try {
    return new RegExp(source, "m");
  } catch (e) {
    throw new Error(`expect is not a valid regular expression: ${(e as Error).message}`);
  }
}

export function removeCheck(repoInput: string, id: string): boolean {
  return withStateLock(repoInput, () => {
    const reg = loadRegistry(repoInput);
    const before = reg.checks.length;
    reg.checks = reg.checks.filter((c) => c.id !== id);
    if (reg.checks.length === before) return false;
    saveRegistry(repoInput, reg);
    return true;
  });
}

export function getCheck(repoInput: string, id: string): CheckDef {
  const check = loadRegistry(repoInput).checks.find((c) => c.id === id);
  if (!check) throw new Error(`No check "${id}" in ${VERIFY_DIR}/${REGISTRY}. List checks with \`va checks\`.`);
  return check;
}

/**
 * Records that a check was seen failing. A can-fail run reads the check, runs it for a while, then records
 * the result. Pass the command it ran, the `reproduces` it judged by (empty for a regular check), and the
 * check's `expect` as the run read it (empty for none), so a proof is never stored on a check that changed
 * in the meantime: a new command, a switch between a repro check and a regular one, or a new expect that
 * the proof's own expect is not. Pass `content`, the covered files' hash when the run started, so the
 * proof names the code it ran on. Returns whether the record was stored.
 */
export function recordFailFirst(repoInput: string, id: string, record: FailFirstRecord, opts: { command?: string; reproduces?: string; expect?: string; content?: string } = {}): boolean {
  return withStateLock(repoInput, () => {
    const reg = loadRegistry(repoInput);
    const check = reg.checks.find((c) => c.id === id);
    if (!check || (opts.command !== undefined && check.command !== opts.command)) return false;
    if (opts.reproduces !== undefined && (check.reproduces ?? "") !== opts.reproduces) return false;
    // As upsertCheck keeps a proof: a new expect clears it unless the proof matched that expect.
    if (opts.expect !== undefined && check.expect !== undefined && check.expect !== opts.expect && check.expect !== record.expect) return false;
    const content = opts.content ?? (isGitRepo(repoInput) ? workingContent(repoInput, check.covers) : undefined);
    const { command, reproduces } = check;
    check.failFirst = { ...record, ...(content ? { content } : {}), command, ...(reproduces !== undefined ? { reproduces } : {}) };
    saveRegistry(repoInput, reg);
    return true;
  });
}

/**
 * Why a repro check's failure is not the bug showing, if it is not: it timed out, could not start, missed
 * the check's expect, or, with no expect, crashed while loading. Each says what to do next.
 */
function failureNotTheBug(result: CommandResult, expect: string | undefined, timeoutSeconds: number): string | undefined {
  if (result.timedOut) return `it timed out after ${timeoutSeconds}s. Make it finish, or raise its timeout.`;
  if (result.spawnError) return `it could not start (${result.spawnError}). Fix its command.`;
  const output = `${result.stdout}\n${result.stderr}`;
  if (expect !== undefined) {
    return checkRegExp(expect).test(output) ? undefined : `its output does not match expect /${expect}/, so it may not fail because of the bug. Read the output, then fix the check or its expect.`;
  }
  const crash = loadCrash("", output);
  return crash ? `it crashed before the check could run: "${crash}". If that crash is the bug, add expect matching it. Otherwise fix the check.` : undefined;
}

export async function runAndRecord(
  repoInput: string,
  opts: { command?: string; checkId?: string; name?: string; timeoutSeconds?: number; env?: NodeJS.ProcessEnv },
): Promise<CheckEntry> {
  const repo = resolve(repoInput);
  let command = opts.command;
  let lane: string | undefined;
  let timeoutSeconds = opts.timeoutSeconds;
  let reproduces: string | undefined;
  let expect: string | undefined;
  let bounds: string | undefined;
  // Running the registered command in place of the one given would file proof for a command that never ran.
  if (opts.checkId && opts.command) throw new Error("Pass a check id or a command, not both. To label a command's run, pass a name.");
  if (opts.checkId) {
    const check = getCheck(repo, opts.checkId);
    command = check.command;
    lane = check.lane;
    timeoutSeconds ??= check.timeoutSeconds;
    reproduces = check.reproduces;
    expect = check.expect;
    bounds = check.bounds;
  }
  // A registered check's own timeout was checked when the registry was read.
  checkTimeoutSeconds(opts.timeoutSeconds);
  if (!command) throw new Error("Pass a command or a registered check id.");
  const timeoutMs = (timeoutSeconds ?? 600) * 1000;
  const name = opts.name ?? opts.checkId ?? command;
  // Registered while it runs, so a can-fail run waits for it before it breaks anything, and refused while
  // a can-fail run is active.
  return guardCheckRun(repo, { what: opts.checkId ? `check ${opts.checkId}` : name, budgetMs: timeoutMs }, async () => {
    const startedIn = currentRun(repo).runId;
    // The result is evidence for the code the command started on, even if HEAD or the files change while it runs.
    const code = entryCode(checkedOut(repo));
    const result = await runCommand(command!, { cwd: repo, timeoutMs, env: opts.env });
    const notReproduced = reproduces && !passed(result) ? failureNotTheBug(result, expect, timeoutSeconds ?? 600) : undefined;
    // The run may have been closed while the command ran; the result goes to the run that is current now.
    return addEntryToCurrentRun(
      repo,
      (run): CheckEntry => ({
        type: "check",
        id: newEntryId(),
        at: new Date().toISOString(),
        name,
        checkId: opts.checkId,
        lane,
        command: command!,
        ...code,
        result: saveOutputs(run, name, result),
        ...(bounds ? { bounds } : {}),
        ...(reproduces ? { reproduces } : {}),
        ...(notReproduced ? { notReproduced } : {}),
        ...(run.runId !== startedIn ? { startedIn } : {}),
      }),
    ).entry;
  });
}

/**
 * Runs `fn`, which runs several registered checks one after another, as one check run: a can-fail run that
 * starts between two of them waits for the last one, instead of making the next one refuse.
 */
export function runChecksTogether<T>(repoInput: string, checks: CheckDef[], fn: () => Promise<T>): Promise<T> {
  const budgetMs = checks.reduce((sum, c) => sum + (c.timeoutSeconds ?? 600) * 1000 + 10_000, 0);
  return guardCheckRun(repoInput, { what: `${checks.length} affected check${checks.length === 1 ? "" : "s"}`, budgetMs }, fn);
}

export function defaultBase(repo: string): string | undefined {
  for (const ref of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    const sha = resolveRef(repo, ref);
    if (sha) return ref;
  }
  return undefined;
}

export interface AffectedResult {
  base?: string;
  changed: string[];
  affected: { check: CheckDef; because: string[] }[];
  unaffected: CheckDef[];
}

/** An empty or blank ref means it was left out: some MCP clients send "" for an argument the model omitted. */
function given(ref: string | undefined): string | undefined {
  return ref?.trim() ? ref : undefined;
}

/** isAncestor, with false when git cannot tell, as for a HEAD with no commit yet. */
function isAncestorOrUnknown(repo: string, ancestor: string, descendant: string): boolean {
  try {
    return isAncestor(repo, ancestor, descendant);
  } catch (e) {
    if (e instanceof GitReadError) return false;
    throw e;
  }
}

export function affectedChecks(repoInput: string, baseInput?: string): AffectedResult {
  const repo = resolve(repoInput);
  const base = given(baseInput);
  const reg = loadRegistry(repo);
  let gitFailed: string | undefined;
  let inGit: boolean;
  try {
    inGit = isGitRepo(repo);
  } catch (e) {
    if (!(e instanceof GitReadError)) throw e;
    // Running every check is the safe answer when git cannot say what changed.
    [inGit, gitFailed] = [false, `git ${e.command} failed (${e.reason}), so every check runs`];
  }
  if (!inGit) {
    return { changed: [], affected: reg.checks.map((check) => ({ check, because: [gitFailed ?? "not a git repo, so every check runs"] })), unaffected: [] };
  }
  const ref = base ?? defaultBase(repo);
  // Counting only uncommitted changes would leave out every commit on the branch, so a check those commits
  // broke would never run. With no base to compare with, nothing can be ruled out.
  const everyCheck = (because: string): AffectedResult => ({ base: ref, changed: [], affected: reg.checks.map((check) => ({ check, because: [because] })), unaffected: [] });
  if (!ref) {
    return everyCheck(
      "no base branch to compare with (no origin/HEAD, origin/main, origin/master, main, or master), so every check runs. Pass a base ref to select checks by changed files. A shallow checkout needs the base fetched first, as in git fetch origin main.",
    );
  }
  // Compared by commit, not by name: on main with a remote the base is origin/main, and a detached HEAD has
  // no branch name, yet both can sit on the base's own commit. A HEAD behind the base has no commits of its own either.
  if (!base && isAncestorOrUnknown(repo, "HEAD", ref)) {
    const where = resolveRef(repo, "HEAD") === resolveRef(repo, ref) ? `at ${ref}, the base itself` : `behind ${ref}, the base`;
    return everyCheck(
      `HEAD is ${where}, so commits on it cannot be told from the base and every check runs. Pass a base ref to compare with an earlier commit, or HEAD to select by uncommitted changes only.`,
    );
  }
  if (!resolveRef(repo, ref)) throw new Error(`Could not resolve base "${ref}".`);
  let since: string[] | undefined;
  try {
    since = changedFilesSince(repo, ref);
  } catch (e) {
    // git could not read the uncommitted changes. Read as none, a check on a broken file would be skipped.
    if (!(e instanceof GitReadError)) throw e;
    return everyCheck(`git ${e.command} failed (${e.reason}), so no check can be ruled out and every check runs. Run git ${e.command} to see why`);
  }
  // No merge base, as in a shallow clone: nothing can be ruled out.
  if (!since) return everyCheck(`could not compare with ${ref}: no common history (in a shallow clone, fetch more history), so every check runs`);
  const changed = since.filter((f) => !f.startsWith(`${VERIFY_DIR}/runs/`));
  const affected: AffectedResult["affected"] = [];
  const unaffected: CheckDef[] = [];
  for (const check of reg.checks) {
    if (check.covers.length === 0) {
      affected.push({ check, because: ["covers every file"] });
      continue;
    }
    const hits = changed.filter((f) => matchesAny(f, check.covers));
    if (hits.length) affected.push({ check, because: hits.slice(0, 10) });
    else unaffected.push(check);
  }
  return { base: ref, changed, affected, unaffected };
}

export interface DriftItem {
  id: string;
  lane: Lane;
  status: "in-sync" | "needs-review" | "uncommitted" | "unknown";
  reason: string;
  syncCommit?: string;
  changedFiles: string[];
  commits: { sha: string; subject: string }[];
  /**
   * "seen" when the check has a fail-first proof that ran as the check is now, "redefined" when its proof
   * ran with another command, expect, or reproduces (see proofOf), and "never" with no proof.
   */
  failFirst: FailFirst;
  /** For a proof that recorded the covered content: whether the covered files on disk are still that content. */
  failFirstOn?: "current-code" | "older-code";
  /** Covers that match no file in the repo. When all of them match nothing, the status is unknown. */
  unmatchedCovers?: string[];
}

export interface FeatureMapIssue {
  skill: string;
  issue: string;
}

export interface DriftReport {
  head?: string;
  checks: DriftItem[];
  featureMaps: FeatureMapIssue[];
}

/**
 * What `va drift --strict` holds a repo to: every check in sync and seen failing on the code it covers now,
 * and no verify skill problems. A check synced after its code changed but never proven again is in sync,
 * yet its only proof ran on older code.
 */
export type FailFirst = "seen" | "never" | "redefined";

/**
 * Whether the check's fail-first proof counts for the check as checks.json defines it now, by the rule the
 * report judges proofs by (sameCheck in freshness.ts): a hand edit or a merge can swap the command and leave
 * the proof. A proof from a va that did not record its command is judged as before, by its presence.
 */
export function proofOf(check: CheckDef): FailFirst {
  const proof = check.failFirst;
  if (!proof) return "never";
  if (proof.command === undefined) return "seen";
  return sameCheck({ type: "can-fail", ...proof }, check) ? "seen" : "redefined";
}

export function allCurrent(d: DriftReport): boolean {
  return d.featureMaps.length === 0 && d.checks.every((c) => c.status === "in-sync" && c.failFirst === "seen" && c.failFirstOn !== "older-code");
}

export function verificationDrift(repoInput: string): DriftReport {
  const repo = resolve(repoInput);
  const reg = loadRegistry(repo);
  const git = isGitRepo(repo);
  const head = git ? headCommit(repo) : undefined;
  // Each git read runs once, the first time a check needs it. A read that fails throws a GitReadError for
  // every check that needs it, and that check's drift is unknown: read as an empty answer, a failed git
  // status would mean no uncommitted changes, and a broken covered file would read as in sync.
  // va's own state is not code a check is about. Every sync rewrites checks.json, so a cover such as **
  // or *.json that counted it would never reach in sync.
  const dirtyNow = once(() => (git ? dirtyFiles(repo).filter((f) => !isVerifyState(f)) : []));
  const unmatched = unmatchedCoversIn(repo);
  const proved = reg.checks.filter((c) => c.failFirst?.content && c.covers.length && proofOf(c) === "seen");
  // Only the files some proof covers are hashed.
  const worktreeNow = once(() => worktreeBlobs(repo, (p) => !isVerifyState(p) && proved.some((c) => matchesAny(p, c.covers))) ?? []);
  // For the checks whose sync commit a squash merge left behind.
  const headTreeNow = once(() => treeBlobs(repo, "HEAD", { strict: true }) ?? []);
  // Per check, the covered files git could not read while hashing them for the proof.
  const unreadable: string[][] = [];
  const checks: DriftItem[] = reg.checks.map((check, index) => {
    try {
      return driftOf(check, index);
    } catch (e) {
      if (!(e instanceof GitReadError)) throw e;
      delete unreadable[index];
      return {
        id: check.id,
        lane: check.lane,
        syncCommit: check.syncCommit,
        failFirst: proofOf(check),
        status: "unknown",
        reason: `git ${e.command} failed (${e.reason}), so drift cannot tell whether the covered files changed. Run git ${e.command} to see why, fix it, then rerun drift.`,
        changedFiles: [],
        commits: [],
      };
    }
  });

  function driftOf(check: CheckDef, index: number): DriftItem {
    const failFirst = proofOf(check);
    let failFirstOn: DriftItem["failFirstOn"];
    if (git && failFirst === "seen" && check.failFirst?.content && check.covers.length) {
      const worktree = worktreeNow();
      failFirstOn = workingContent(repo, check.covers, worktree) === check.failFirst.content ? "current-code" : "older-code";
      unreadable[index] = worktree.filter((b) => b.id === UNREADABLE && matchesAny(b.path, check.covers)).map((b) => b.path);
    }
    const base = { id: check.id, lane: check.lane, syncCommit: check.syncCommit, failFirst, ...(failFirstOn ? { failFirstOn } : {}) } as const;
    // Nothing covered changed. That only means in sync when the covers name files that could change.
    const quiet = (reason: string): DriftItem => {
      const dead = unmatched.dead(check.covers);
      if (dead.length === check.covers.length) {
        const own = dead.filter(unmatched.ownOnly).map(ownFilesOnly);
        const none = dead.filter((c) => !unmatched.ownOnly(c));
        const why = [...(none.length ? [`No cover matches a file in the repo (${none.join(", ")}), so drift cannot see the code change.`] : []), ...own].join(" ");
        return {
          ...base,
          status: "unknown",
          reason: `${why} Fix the covers with \`va checks add ${check.id} --covers <glob>\` and the check's other flags, then rerun and sync it.`,
          changedFiles: [],
          commits: [],
          unmatchedCovers: dead,
        };
      }
      if (!dead.length) return { ...base, status: "in-sync", reason, changedFiles: [], commits: [] };
      const note = dead.map((c) => ` ${unmatched.ownOnly(c) ? ownFilesOnly(c) : `Cover "${c}" matches no file in the repo.`}`).join("");
      return { ...base, status: "in-sync", reason: `${reason}.${note}`, changedFiles: [], commits: [], unmatchedCovers: dead };
    };
    if (!git) return { ...base, status: "unknown", reason: "not a git repository", changedFiles: [], commits: [] };
    if (!check.syncCommit) return { ...base, status: "unknown", reason: "no sync commit recorded; confirm the check describes the code, then set one with `va checks sync`", changedFiles: [], commits: [] };
    // A squash merge or rebase copies a PR branch's commits, so a sync commit recorded on the branch is
    // left out of HEAD's history, and dropped from the clone once the branch is deleted. The commits since
    // it mean nothing then, so drift compares the covered files' content with the hash taken at the sync.
    // A check synced before that hash existed has nothing to compare, so its drift is unknown.
    const short = check.syncCommit.slice(0, 12);
    const present = Boolean(resolveRef(repo, check.syncCommit));
    if (!present || !isAncestor(repo, check.syncCommit, "HEAD")) {
      const where = present ? "is not in the history of HEAD" : "is not in this clone";
      if (check.syncContent && check.covers.length) {
        const covered = (f: string): boolean => !isVerifyState(f) && matchesAny(f, check.covers);
        const uncommitted = dirtyNow().filter(covered);
        const lost = `sync commit ${short} ${where}, as after a squash merge or rebase`;
        if (coveredContent(repo, "HEAD", check.covers, headTreeNow()) === check.syncContent) {
          if (uncommitted.length) {
            return {
              ...base,
              status: "uncommitted",
              reason: `${uncommitted.length} covered file(s) have uncommitted changes. After committing, rerun the check and move its sync commit with \`va checks sync ${check.id}\`.`,
              changedFiles: uncommitted.sort().slice(0, 30),
              commits: [],
            };
          }
          return quiet(`${lost}, and the covered files have the same content as at that sync`);
        }
        const committed = present ? (changedFilesBetween(repo, check.syncCommit, "HEAD") ?? []).filter(covered) : [];
        return {
          ...base,
          status: "needs-review",
          reason: `${lost}, and the covered files changed since that sync. Decide whether each change leaves the check describing the code, then rerun and re-sync.`,
          changedFiles: [...new Set([...committed, ...uncommitted])].sort().slice(0, 30),
          commits: [],
        };
      }
      const resync = `Rerun the check, then record a new sync commit with \`va checks sync ${check.id}\`.`;
      const left = "A squash merge or rebase leaves behind the commit the check was synced on";
      const shallow = present ? "" : ", and a shallow clone may not have it";
      return { ...base, status: "unknown", reason: `sync commit ${short} ${where}. ${left}${shallow}. ${resync}`, changedFiles: [], commits: [] };
    }
    if (check.covers.length === 0) return { ...base, status: "unknown", reason: "the check lists no covered files, so drift cannot be computed", changedFiles: [], commits: [] };
    const between = changedFilesBetween(repo, check.syncCommit, "HEAD");
    if (!between) return { ...base, status: "unknown", reason: `git could not diff ${check.syncCommit.slice(0, 12)} against HEAD`, changedFiles: [], commits: [] };
    const committed = between.filter((f) => !isVerifyState(f) && matchesAny(f, check.covers));
    const uncommitted = dirtyNow().filter((f) => matchesAny(f, check.covers));
    const changedFiles = [...new Set([...committed, ...uncommitted])].sort();
    if (changedFiles.length === 0) return quiet("no covered file changed since the sync commit");
    if (committed.length === 0) {
      return {
        ...base,
        status: "uncommitted",
        reason: `${uncommitted.length} covered file(s) have uncommitted changes. After committing, rerun the check and move its sync commit with \`va checks sync ${check.id}\`.`,
        changedFiles: changedFiles.slice(0, 30),
        commits: [],
      };
    }
    // The subjects only help a reader review: when git log fails, say so, and the status stands.
    let commits: { sha: string; subject: string }[] = [];
    let unlisted = "";
    try {
      commits = commitSubjects(repo, check.syncCommit, "HEAD", committed).slice(0, 20);
    } catch (e) {
      if (!(e instanceof GitReadError)) throw e;
      unlisted = ` git log failed (${e.reason}), so the commits are not listed: run git log ${check.syncCommit.slice(0, 12)}..HEAD to see them.`;
    }
    return {
      ...base,
      status: "needs-review",
      reason: `${committed.length} covered file(s) changed in commits since the sync commit. Decide whether each change leaves the check describing the code, then rerun and re-sync.${unlisted}`,
      changedFiles: changedFiles.slice(0, 30),
      commits,
    };
  }

  checks.forEach((item, index) => {
    const files = unreadable[index]?.sort();
    if (files?.length) {
      const named = files.length > 5 ? `${files.slice(0, 5).join(", ")} and ${files.length - 5} more` : files.join(", ");
      item.reason += `${/[.!?]$/.test(item.reason) ? "" : "."} Git could not read ${named}, so drift cannot tell whether ${files.length === 1 ? "its" : "their"} content changed since the proof.`;
    }
  });
  const featureMaps = verifySkillIssues(repo, reg.checks);
  return { head, checks, featureMaps };
}

/** A function that calls fn the first time, then returns its value, or throws its error, every time. */
function once<T>(fn: () => T): () => T {
  let result: { value: T } | { error: unknown } | undefined;
  return () => {
    if (!result) {
      try {
        result = { value: fn() };
      } catch (error) {
        result = { error };
      }
    }
    if ("error" in result) throw result.error;
    return result.value;
  };
}

/** The frontmatter `name` of a skill file, or undefined when it has none or it is empty. */
function frontmatterName(text: string): string | undefined {
  const block = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  const value = block === undefined ? undefined : /^name:[ \t]*(.*)$/m.exec(block)?.[1];
  return value?.trim().replace(/^(["'])(.*)\1$/, "$2").trim() || undefined;
}

/**
 * The .md files a feature map links to, as paths from features/. Reads inline links with or without a
 * title, paths in angle brackets, and reference links in full (`[Search][search]`), collapsed
 * (`[search][]`), and shortcut (`[search]`) form. A reference definition counts only when a link uses it,
 * as Markdown renders it. An anchor is dropped, and web links are left out.
 *
 * The map is a repo file, so its size and content are not ours to choose. Each pattern stops at the
 * first character that would end its part, such as the next bracket of a label, the next angle bracket
 * or line break of a <path>, and the next parenthesis of a path or a (title), so matching takes time in
 * proportion to the map's size. A label or path that ran on to the end of the text from every [ or ](
 * took time that grew with the square of it: 100 KB of [ took 9 seconds.
 */
export function linkedMarkdown(readme: string): Set<string> {
  const label = (text: string): string => text.trim().replace(/\s+/g, " ").toLowerCase();
  const definitions = new Map<string, string>();
  // As in Markdown, a label holds no unescaped bracket, and \[ does not open one. Each match then stops at
  // the next bracket that could open another, so the time stays linear in the map's size.
  const body = readme.replace(/^ {0,3}\[((?:[^\\[\]]|\\[\s\S])+)\]:[ \t]*(<[^<>\n]*>|\S+).*$/gm, (_, name: string, target: string) => {
    if (!definitions.has(label(name))) definitions.set(label(name), target);
    return "";
  });
  const targets = [...body.matchAll(/\]\(\s*(<[^<>\n]*>|[^()\s]+)(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)/g)].map((m) => m[1]!);
  // [text][name] and [name][] use the second label, or the text when it is empty; [name] alone uses itself.
  for (const m of body.matchAll(/(?<!\\)\[((?:[^\\[\]]|\\[\s\S])+)\](?:\[((?:[^\\[\]]|\\[\s\S])*)\]|(?![(:[]))/g)) {
    const target = definitions.get(label(m[2] || m[1]!));
    if (target) targets.push(target);
  }
  const linked = new Set<string>();
  for (const target of targets) {
    const path = target.replace(/^<(.*)>$/, "$1").replace(/#.*$/, "");
    if (!path.endsWith(".md") || /^[a-z][a-z0-9+.-]*:/i.test(path)) continue;
    // From features/, ./search.md and /search.md are search.md, and ../SKILL.md stays outside.
    linked.add(posix.normalize(path.replace(/^\//, "")));
  }
  return linked;
}

/**
 * Problems in the repo's verify skills and their feature maps. A verify-* folder is an e2e verify skill,
 * held to the Launch, Doctor, Drive, Evidence, and Cleanup sections and a features/ map, unless it is a
 * formal skill: named verify-<area>-formal, as references/formal.md teaches, or named by a check in another
 * lane. A symlinked folder is followed, and one whose target is gone is reported.
 */
function verifySkillIssues(repo: string, checks: CheckDef[]): FeatureMapIssue[] {
  const real = (path: string): string | undefined => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  const otherLanes = new Set(
    checks
      .filter((c) => c.skill && c.lane !== "e2e")
      .map((c) => real(join(repo, c.skill!.endsWith(".md") ? posix.dirname(forwardSlashes(c.skill!)) : c.skill!)))
      .filter(Boolean),
  );
  const issues: FeatureMapIssue[] = [];
  // A skill file may be a dangling link, a folder, a link to a device, or not readable at all. Each is a
  // problem with that skill, not a reason to drop the drift report for every check.
  for (const root of [".agents/skills", ".cursor/skills", ".claude/skills", ".codex/skills"]) {
    const dir = join(repo, root);
    // A root that is missing, a file, or a dangling link holds no skills.
    const entries = listFolder(dir);
    if (!entries) continue;
    for (const entry of entries) {
      if (!entry.name.startsWith("verify-") || entry.name === "verify-anything") continue;
      const skillDir = join(dir, entry.name);
      const rel = `${root}/${entry.name}`;
      if (entry.isSymbolicLink()) {
        const target = real(skillDir);
        if (!target) {
          issues.push({ skill: rel, issue: `links to ${readlinkSync(skillDir)}, which does not exist, so agents cannot load the skill` });
          continue;
        }
        if (!statSync(target).isDirectory()) continue;
      } else if (!entry.isDirectory()) continue;
      const skill = readFile(join(skillDir, "SKILL.md"), SKILL_FILE_MAX_BYTES, { inside: repo });
      if (!("bytes" in skill)) {
        issues.push({ skill: rel, issue: skill.missing ? "SKILL.md is missing" : `SKILL.md ${skill.problem}` });
        continue;
      }
      const skillText = skill.bytes.toString("utf8");
      if (!frontmatterName(skillText)) issues.push({ skill: rel, issue: "SKILL.md has no frontmatter with a name, so agents will not discover it" });
      if (entry.name.endsWith("-formal") || otherLanes.has(real(skillDir))) continue;
      for (const section of ["Launch", "Doctor", "Drive", "Evidence", "Cleanup"]) {
        if (!new RegExp(`^#+\\s+.*\\b${section}\\b`, "mi").test(skillText)) issues.push({ skill: rel, issue: `SKILL.md has no ${section} section` });
      }
      const featuresDir = join(skillDir, "features");
      if (!existsSync(featuresDir)) {
        issues.push({ skill: rel, issue: "no features/ map" });
        continue;
      }
      const featureEntries = listFolder(featuresDir);
      if (!featureEntries) {
        issues.push({ skill: rel, issue: "features is not a folder, so there is no features/ map" });
        continue;
      }
      const files = featureEntries.map((e) => e.name).filter((f) => f.endsWith(".md") && f !== "README.md");
      const readme = readFile(join(featuresDir, "README.md"), SKILL_FILE_MAX_BYTES, { inside: repo });
      if (!("bytes" in readme)) {
        issues.push({ skill: rel, issue: readme.missing ? "features/README.md index is missing" : `features/README.md ${readme.problem}` });
        continue;
      }
      const linked = linkedMarkdown(readme.bytes.toString("utf8"));
      for (const f of files) if (!linked.has(f)) issues.push({ skill: rel, issue: `features/${f} is not listed in features/README.md` });
      for (const l of [...linked].sort()) if (!files.includes(l) && !l.includes("/")) issues.push({ skill: rel, issue: `features/README.md links ${l}, which does not exist` });
      for (const f of files) {
        const feature = readFile(join(featuresDir, f), SKILL_FILE_MAX_BYTES, { inside: repo });
        if (!("bytes" in feature)) {
          issues.push({ skill: rel, issue: `features/${f} ${feature.problem}` });
          continue;
        }
        const text = feature.bytes.toString("utf8");
        for (const h2 of ["Sub-features", "How to get to it", "Driving it with", "Gotchas"]) {
          if (!new RegExp(`^##\\s+${h2}`, "m").test(text)) issues.push({ skill: rel, issue: `features/${f} has no "${h2}" section` });
        }
      }
    }
  }
  return issues;
}

/** The entries of a folder, or undefined when it is missing, not a folder, or cannot be read. */
function listFolder(dir: string): Dirent[] | undefined {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return undefined;
  }
}

/** Why a cover that matches only files va writes can never show a change. */
function ownFilesOnly(cover: string): string {
  return `Cover "${cover}" matches only files va writes itself under ${VERIFY_DIR}/, which drift leaves out: every sync rewrites ${VERIFY_DIR}/checks.json.`;
}

/**
 * Returns a function that lists the covers matching no file in the repo (tracked, or untracked and not
 * ignored), other than the files va writes itself, and whether a cover matches only those. Each glob is
 * tested once, however many checks share it. Outside git it finds none.
 */
function unmatchedCoversIn(repo: string): { dead: (covers: string[]) => string[]; ownOnly: (cover: string) => boolean } {
  let listed = false;
  let files: string[] | undefined;
  let own: string[] = [];
  const list = (): string[] | undefined => {
    if (!listed) {
      const all = listGitFiles(repo);
      files = all?.filter((f) => !isVerifyState(f));
      own = all?.filter(isVerifyState) ?? [];
      listed = true;
    }
    return files;
  };
  const seen = new Map<string, boolean>();
  const live = (cover: string, among: string[]): boolean => {
    const globs = [cover];
    return among.some((f) => matchesAny(f, globs));
  };
  return {
    dead: (covers) => {
      const all = list();
      if (!all) return [];
      return covers.filter((cover) => {
        let found = seen.get(cover);
        if (found === undefined) {
          found = live(cover, all);
          seen.set(cover, found);
        }
        return !found;
      });
    },
    ownOnly: (cover) => {
      const all = list();
      return Boolean(all) && !live(cover, all!) && live(cover, own);
    },
  };
}

/**
 * A sha256 over the sorted path, mode, and blob id of every file the covers match at a commit, leaving out
 * .verify/. It names the covered content, so it survives a squash merge that drops the commit itself. The
 * mode counts, so a script that loses its executable bit is a change, as it is in a commit diff.
 * Undefined for a check with no covers, or when git cannot read the commit.
 */
export function coveredContent(repo: string, ref: string, covers: string[], tree?: { path: string; mode: string; id: string }[]): string | undefined {
  if (!covers.length) return undefined;
  const blobs = tree ?? treeBlobs(repo, ref);
  return blobs && hashCovered(blobs, covers);
}

/** The covered files on disk now, as workingContent hashes them. Undefined for no covers or outside git. */
export function coveredFilesNow(repo: string, covers: string[]): { path: string; mode: string; id: string }[] | undefined {
  if (!covers.length) return undefined;
  return worktreeBlobs(resolve(repo), (p) => !isVerifyState(p) && matchesAny(p, covers));
}

/** The paths whose content or mode differs between two listings from coveredFilesNow. */
export function changedBetween(a: { path: string; mode: string; id: string }[], b: { path: string; mode: string; id: string }[]): string[] {
  const key = (f: { path: string; mode: string; id: string }): string => `${f.mode} ${f.id}`;
  const before = new Map(a.map((f) => [f.path, key(f)]));
  const after = new Map(b.map((f) => [f.path, key(f)]));
  return [...new Set([...before.keys(), ...after.keys()])].filter((p) => before.get(p) !== after.get(p)).sort();
}

/** The covered files on disk now, hashed as coveredContent hashes a commit. Undefined for no covers or outside git. */
export function workingContent(repo: string, covers: string[], files?: { path: string; mode: string; id: string }[]): string | undefined {
  if (!covers.length) return undefined;
  const blobs = files ?? worktreeBlobs(resolve(repo), (p) => !isVerifyState(p) && matchesAny(p, covers));
  return blobs && hashCovered(blobs, covers);
}

/** The hash of no files: what a proof names when its covers matched nothing, or it had none. */
const NO_FILES = `sha256:${createHash("sha256").digest("hex")}`;

function hashCovered(blobs: { path: string; mode: string; id: string }[], covers: string[]): string {
  const hash = createHash("sha256");
  const covered = blobs.filter((b) => !isVerifyState(b.path) && matchesAny(b.path, covers)).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  for (const b of covered) hash.update(`${b.path}\0${b.mode} ${b.id}\n`);
  return `sha256:${hash.digest("hex")}`;
}

export function syncCheck(repoInput: string, id: string, refInput?: string): CheckDef {
  const repo = resolve(repoInput);
  const ref = given(refInput) ?? "HEAD";
  const sha = resolveRef(repo, ref);
  return withStateLock(repo, () => {
    const reg = loadRegistry(repo);
    const check = reg.checks.find((c) => c.id === id);
    if (!check) throw new Error(`No check "${id}".`);
    if (!sha) throw new Error(`Could not resolve "${ref}".`);
    check.syncCommit = sha;
    const content = coveredContent(repo, sha, check.covers);
    if (content) check.syncContent = content;
    else delete check.syncContent;
    saveRegistry(repo, reg);
    return check;
  });
}
