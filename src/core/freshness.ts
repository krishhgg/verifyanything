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
//    (AGENTS.md and CLAUDE.md in any folder, the Markdown files under .agents/skills/ and .claude/skills/,
//    and .verify/PROMISES.md), unless the check's covers name them. A skill's scripts count like any file. Covers say which code a check is about, not every file its
//    result depends on, so a change to a check's own test file, package.json, or a lockfile counts.
//
// A result that is current is "here", or "uncommitted" when the files it ran on are not all committed in
// the commit the report names. A result that is not current says why: "redefined" (the check changed),
// "unborn" (recorded before the first commit), "elsewhere" (on another commit), or "changed" (on this
// commit, with other uncommitted files). A result or a report from a va that kept no fingerprints is
// judged by its commit and uncommitted changes.

import type { CheckShape, Checkout } from "./evidence.js";
import { matchesAny } from "./glob.js";

export type Standing = "here" | "uncommitted" | "redefined" | "unborn" | "elsewhere" | "changed";

/** What an entry records about the check and the code it ran on. */
export interface Recorded {
  type: string;
  checkId?: string;
  command?: string;
  /** For a proof: the regular expression its broken runs matched, and the finding a repro check reproduces. */
  expect?: string;
  reproduces?: string;
  head?: string;
  dirty?: number;
  changes?: string;
  code?: string;
  notes?: Record<string, string>;
}

/** Whether a result or proof counts as evidence for the code now. */
export const isCurrent = (s: Standing): boolean => s === "here" || s === "uncommitted";

/**
 * Rule 1, same check: whether a result or proof ran as the check is defined now. drift, `va checks`, and
 * verification_drift judge the proof in checks.json by it too.
 */
export function sameCheck(e: Recorded, check: Omit<CheckShape, "covers">): boolean {
  if (e.command !== check.command) return false;
  return e.type !== "can-fail" || ((e.reproduces ?? "") === (check.reproduces ?? "") && (check.expect === undefined || check.expect === e.expect));
}

export function standing(e: Recorded, now: Checkout): Standing {
  const check = e.checkId !== undefined ? now.checks?.[e.checkId] : undefined;
  if (check && !sameCheck(e, check)) return "redefined";
  const covers = check?.covers ?? [];
  if (sameFiles(e, now, covers)) return now.head && onTopOfCommit(now, covers) ? "uncommitted" : "here";
  if (!e.head && now.head) return "unborn";
  return e.head !== now.head ? "elsewhere" : "changed";
}

/** A key that is the same for two entries recorded on the same files, as `standing` compares them. */
export function filesKey(e: Recorded, covers: string[] = []): string {
  if (e.code === undefined) return `legacy ${e.head ?? ""} ${e.dirty ? (e.changes ?? "uncommitted") : "clean"}`;
  return JSON.stringify([e.code, countedNotes(e.notes, undefined, covers).map((p) => [p, e.notes?.[p] ?? null])]);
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
    return e.code === now.code && countedNotes(e.notes, now.notes, covers).every((p) => e.notes?.[p] === now.notes?.[p]);
  }
  // No fingerprint on one side: the commit and the uncommitted changes decide. Outside git there is neither.
  if (e.head !== now.head || !e.dirty !== !now.dirtyFiles) return false;
  return !e.dirty || e.changes === undefined || now.changes === undefined || e.changes === now.changes;
}

/** Whether the files now, as the check counts them, differ from the files the commit holds. */
function onTopOfCommit(now: Checkout, covers: string[]): boolean {
  if (now.code === undefined || now.base === undefined) return now.dirtyFiles > 0;
  return now.code !== now.base || countedNotes(now.notes, now.baseNotes, covers).some((p) => now.notes?.[p] !== now.baseNotes?.[p]);
}
