// Whether a recorded result or fail-first proof still describes the code a report names. The report uses
// this one rule for every row, line, and header note, and the skill states it (references/verify-change.md).
//
// The rule: a result or proof describes the code now when both of these hold.
//
// 1. Same check. A registered check's result ran the command the check has now. A proof also had the
//    check's reproduces, and, when the check has an expect now, it matched that expect. A run with no
//    registered check (va run -- <command>) is its command, which its row names.
// 2. Same files. Every file git does not ignore has the same content and mode as when the command started,
//    on any commit: a commit that changes no file, or a squash merge, keeps a result. Two kinds of file do
//    not count: va's own state under .verify/ (checks.json, the plan, runs/), and notes for agents
//    (AGENTS.md, CLAUDE.md, and GEMINI.md in any folder, the Markdown files under .agents/skills/, .claude/skills/, and .gemini/skills/,
//    and .verify/PROMISES.md), unless the check's covers name them. A skill's scripts count like any file.
//    Covers say which code a check is about, not every file its result depends on, so a change to a
//    check's own test file, package.json, or a lockfile counts.
//    An untracked file (one git does not ignore and nobody added) that changed while a command va ran in
//    the run does not count either, unless the check's covers name it: a test report, a screenshot, or a
//    log a check writes on every run would otherwise keep every result stale. va cannot tell who changed
//    it, so a person editing an untracked input outside the covers while a check runs goes unnoticed.
//    Every other untracked file counts, since a command can find one by a glob. Once an output is added
//    to git, it counts like any file. Whether git tracks a file does not change it otherwise, so adding a
//    file to git without changing it keeps a result.
//    "The covers" are the check's covers now and when the result was recorded, together: an edit to the
//    covers can add files a result counts, never drop one.
//
// A result that is current is "here", or "uncommitted" when the files it ran on are not all committed in
// the commit the report names. A result that is not current says why: "redefined" (the check changed),
// "unborn" (recorded before the first commit), "elsewhere" (on another commit), or "changed" (on this
// commit, with other uncommitted files). A result or a report from a va that kept no fingerprints is
// judged by its commit and uncommitted changes.

import { createHash } from "node:crypto";
import type { CheckShape, Checkout } from "./evidence.js";
import { nameBytes } from "./git.js";
import { matchesAny } from "./glob.js";

const SUM_MOD = 1n << 256n;

/** One file's share of a fingerprint: a hash of its path and its state (mode, blob id, and what a submodule adds). */
export function fileShare(path: string, state: string): bigint {
  return BigInt(`0x${createHash("sha256").update(nameBytes(path)).update(`\0${state}`).digest("hex")}`);
}

/**
 * A fingerprint of files: the sum of their shares. A sum lets an untracked file a check counts be added to
 * the tracked files' fingerprint, so adding a file to git without changing it leaves the fingerprint as it was.
 */
export function shareSum(shares: Iterable<bigint>, start = 0n): string {
  let n = start;
  for (const s of shares) n = (n + s) % SUM_MOD;
  return `sum:${n.toString(16).padStart(64, "0")}`;
}

export type Standing = "here" | "uncommitted" | "redefined" | "unborn" | "elsewhere" | "changed";

/** What an entry records about the check and the code it ran on. */
export interface Recorded {
  type: string;
  checkId?: string;
  command?: string;
  /** For a proof: the regular expression its broken runs matched, and the finding a repro check reproduces. */
  expect?: string;
  reproduces?: string;
  lane?: string;
  bounds?: string;
  timeoutSeconds?: number;
  head?: string;
  dirty?: number;
  changes?: string;
  code?: string;
  notes?: Record<string, string>;
  untrackedBlobs?: Record<string, string>;
  /** The check's covers when the result was recorded. */
  covers?: string[];
}

/** Whether a result or proof counts as evidence for the code now. */
export const isCurrent = (s: Standing): boolean => s === "here" || s === "uncommitted";

/**
 * Rule 1, same check: whether a result or proof ran as the check is defined now. drift, `va checks`, and
 * verification_drift judge the proof in checks.json by it too.
 */
export function sameCheck(e: Recorded, check: Omit<CheckShape, "covers">): boolean {
  if (e.command !== check.command) return false;
  if (e.type !== "can-fail") return true;
  if ((e.reproduces ?? "") !== (check.reproduces ?? "")) return false;
  if (check.expect !== undefined && check.expect !== e.expect) return false;
  if (e.lane !== undefined && check.lane !== undefined && e.lane !== check.lane) return false;
  if ((e.bounds || undefined) !== (check.bounds || undefined)) return false;
  if (e.timeoutSeconds !== undefined && e.timeoutSeconds > (check.timeoutSeconds ?? 600)) return false;
  return true;
}

export function standing(e: Recorded, now: Checkout): Standing {
  const check = e.checkId !== undefined ? now.checks?.[e.checkId] : undefined;
  if (check && !sameCheck(e, check)) return "redefined";
  const covers = coversOf(e, check?.covers ?? []);
  if (sameFiles(e, now, covers)) return now.head && onTopOfCommit(now, covers) ? "uncommitted" : "here";
  if (!e.head && now.head) return "unborn";
  return e.head !== now.head ? "elsewhere" : "changed";
}

/** A key that is the same for two entries recorded on the same files, as `standing` compares them. */
export function filesKey(e: Recorded, now: string[] = [], outputs: Iterable<string> = []): string {
  const covers = coversOf(e, now);
  if (e.code === undefined) return `legacy ${e.head ?? ""} ${e.dirty ? (e.changes ?? "uncommitted") : "clean"}`;
  return JSON.stringify([counted(e, new Set(outputs), covers), countedNotes(e.notes, undefined, covers).map((p) => [p, e.notes?.[p] ?? null])]);
}

/** The covers a result is judged by: the check's covers now and when the result was recorded. */
function coversOf(e: Recorded, now: string[]): string[] {
  return e.covers?.length ? [...new Set([...now, ...e.covers])] : now;
}

/**
 * The fingerprint a result is judged by: the tracked files', with the share of each untracked file added,
 * but for the run's outputs the covers do not name. A fingerprint from a va that summed nothing (sha256:)
 * is compared as it is.
 */
function counted(e: Pick<Recorded, "code" | "untrackedBlobs">, outputs: Set<string>, covers: string[]): string | undefined {
  if (e.code === undefined) return undefined;
  const m = /^sum:([0-9a-f]{64})(.*)$/s.exec(e.code);
  const loose = Object.keys(e.untrackedBlobs ?? {}).filter((p) => !outputs.has(p) || covered(p, covers));
  if (!m || !loose.length) return e.code;
  return shareSum(loose.map((p) => fileShare(p, e.untrackedBlobs![p]!)), BigInt(`0x${m[1]}`)) + m[2];
}

function covered(path: string, covers: string[]): boolean {
  try {
    return covers.length > 0 && matchesAny(path, covers);
  } catch {
    return false; // A cover va checks would refuse names no file.
  }
}

/** The notes for agents, in either listing, that the covers name. */
function countedNotes(a: Record<string, string> | undefined, b: Record<string, string> | undefined, covers: string[]): string[] {
  if (!covers.length) return [];
  const paths = [...new Set([...Object.keys(a ?? {}), ...Object.keys(b ?? {})])].sort();
  try {
    return paths.filter((p) => matchesAny(p, covers));
  } catch {
    return []; // A cover va checks would refuse names no file.
  }
}

function sameFiles(e: Recorded, now: Checkout, covers: string[]): boolean {
  if (e.code !== undefined && now.code !== undefined) {
    const outputs = new Set(now.outputs);
    // A result from a va before fingerprint sums matches the fingerprint that va took, as it was taken.
    const same = counted(e, outputs, covers) === counted(now, outputs, covers) || e.code === now.oldCode;
    return same && countedNotes(e.notes, now.notes, covers).every((p) => e.notes?.[p] === now.notes?.[p]);
  }
  // No fingerprint on one side: the commit and the uncommitted changes decide. Outside git there is neither.
  if (e.head !== now.head || !e.dirty !== !now.dirtyFiles) return false;
  return !e.dirty || e.changes === undefined || now.changes === undefined || e.changes === now.changes;
}

/** Whether the files now, as the check counts them, differ from the files the commit holds. */
function onTopOfCommit(now: Checkout, covers: string[]): boolean {
  if (now.code === undefined || now.base === undefined) return now.dirtyFiles > 0;
  return counted(now, new Set(now.outputs), covers) !== now.base || countedNotes(now.notes, now.baseNotes, covers).some((p) => now.notes?.[p] !== now.baseNotes?.[p]);
}
