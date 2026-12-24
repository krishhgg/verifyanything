import { lstatSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readFile } from "./files.js";
import { changedFilesBetween, defaultBase, dirtyFiles, fileAtRef, GitReadError, headCommit, isAncestor, isGitRepo, mergeBase, namePath, resolveRef, treeBlobs } from "./git.js";
import { matchesAny } from "./glob.js";
import { parseRegistryBytes, REGISTRY, REGISTRY_MAX_BYTES, type CheckDef } from "./registry.js";
import { isTestFile } from "./survey.js";
import { VERIFY_DIR } from "./verifyDir.js";

export const CHECKS_REGISTRY = `${VERIFY_DIR}/${REGISTRY}`;

const GATE_SCRIPT_RE = /^verify\.(sh|bash|zsh|mjs|cjs|js|ts|py|ps1|bat|cmd)$/i;
const FORMAL_SPEC_RE = /\.(tla|qnt|lean|dfy|als)$/i;
const FORMAL_CFG_RE = /(^|\/)(specs?|formal|tla|models?)\/.*\.cfg$/i;
const VERIFY_SKILL_SCRIPT_RE = /^\.(agents|claude|cursor|codex|gemini)\/skills\/verify-[^/]+\//;
const TEST_RUNNER_CONFIG_RE =
  /(^|\/)(?:(?:vitest|jest|playwright|cypress|stryker)\.config\.[^/]+|stryker\.conf\.[^/]+|pytest\.ini|conftest\.py|\.mocharc(?:\.[^/]+)?|mutants\.toml|\.cargo\/mutants\.toml)$/i;
const CI_WORKFLOW_RE = /^\.github\/workflows\/[^/]+\.(?:yml|yaml)$/i;
const MARKDOWN_RE = /\.(?:md|markdown)$/i;

/** A test or check file modified in the diff, with deletion, type-replacement, and registry-diff detail. */
export interface DiffCheckFile {
  path: string;
  /** Missing on disk now (deleted). */
  deleted?: true;
  /** Deleted in committed HEAD on this branch even though recreated locally (uncommitted). */
  committedDeleted?: true;
  /** Replaced on disk by a symbolic link or non-regular file (directory, FIFO, etc.). */
  replacedWith?: "symlink" | "non-file";
  /** Replaced in committed HEAD by a symbolic link or non-regular entry even if restored locally. */
  committedReplacedWith?: "symlink" | "non-file";
  /** Modified in committed HEAD and also modified locally (uncommitted), so local proofs did not run on the committed copy. */
  committedDiffersFromLocal?: true;
  /** For .verify/checks.json: check IDs added, substantively modified, or removed compared to base. */
  checks?: {
    added: string[];
    modified: string[];
    removed: string[];
    /** Working-tree checks.json could not be parsed/validated. */
    unreadable?: true;
    /** Committed HEAD checks.json on this branch is deleted even if restored locally. */
    committedDeleted?: true;
    /** Committed HEAD checks.json on this branch could not be parsed/validated even if fixed locally. */
    committedUnreadable?: true;
    /** Baseline checks.json existed at compareRef but could not be read or validated. */
    baselineUnreadable?: true;
    /** Check IDs removed in committed HEAD even if restored locally (uncommitted). */
    committedRemoved?: string[];
    /** Check IDs substantively modified in committed HEAD differently from local working tree. */
    committedModified?: string[];
    /** Check IDs added in committed HEAD that are missing or altered in local working tree. */
    committedAdded?: string[];
  };
}

/** Test and check files modified since `base`, or in uncommitted changes when `base` is absent. */
export interface DiffChecks {
  base?: string;
  files: DiffCheckFile[];
  /** Warning when committed branch changes could not be inspected (shallow clone or git read failure). */
  note?: string;
}

// Bare node --test does not discover *.spec.js or every file under tests/.
// Keep setup and comparisons aligned on the oldest supported Node runtime.
export function nodeDiscovers(path: string): boolean {
  return /\.(?:[cm]?js)$/.test(path) && (/(?:^|\/)test\//.test(path) ||
    /(?:^|\/)(?:test(?:-[^/]*)?|[^/]*[._-]test)\.[cm]?js$/.test(path));
}

/**
 * Whether a repo-relative path defines a test, gate script, check registry, formal spec, or verify-skill script.
 * Changes here can weaken checks (ImpossibleBench), so the report surfaces them alongside fail-first proof status.
 */
export function isTestOrCheckFile(path: string): boolean {
  if (path.startsWith(`${VERIFY_DIR}/runs/`)) return false;
  if (path === CHECKS_REGISTRY) return true;
  if (GATE_SCRIPT_RE.test(path) || nodeDiscovers(path)) return true;
  if (isTestFile(path) && !MARKDOWN_RE.test(path)) return true;
  if (FORMAL_SPEC_RE.test(path) || FORMAL_CFG_RE.test(path)) return true;
  if (TEST_RUNNER_CONFIG_RE.test(path) || CI_WORKFLOW_RE.test(path)) return true;
  if (VERIFY_SKILL_SCRIPT_RE.test(path) && !MARKDOWN_RE.test(path)) return true;
  return false;
}

/** What sits at `path` in `repo`, without following symlinks and without throwing on ENOENT or ENOTDIR. */
function pathKind(repo: string, path: string): "file" | "symlink" | "other" | "missing" {
  try {
    const st = lstatSync(namePath(repo, path));
    if (st.isSymbolicLink()) return "symlink";
    if (st.isFile()) return "file";
    return "other";
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return "missing";
    throw e;
  }
}

/** Canonical substantive signature of a CheckDef, ignoring routine syncCommit/failFirst/description/proves metadata. */
export function substantiveSignature(c: CheckDef): string {
  return JSON.stringify({
    lane: c.lane,
    command: c.command,
    covers: [...new Set(c.covers)].sort(),
    expect: c.expect ?? null,
    reproduces: c.reproduces ?? null,
    bounds: c.bounds || null,
    timeoutSeconds: c.timeoutSeconds ?? null,
  });
}

export function parseDefinitions(repo: string, bytes: Buffer): CheckDef[] | undefined {
  if (bytes.length > REGISTRY_MAX_BYTES) return undefined;
  try {
    return parseRegistryBytes(repo, CHECKS_REGISTRY, bytes).checks;
  } catch {
    return undefined;
  }
}

function signatures(checks: CheckDef[]): Map<string, string> {
  return new Map(checks.map((c) => [c.id, substantiveSignature(c)]));
}

function diffMaps(previous: Map<string, string>, current: Map<string, string>): { added: string[]; modified: string[]; removed: string[] } {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];
  for (const [id, sig] of current) {
    const prev = previous.get(id);
    if (prev === undefined) added.push(id);
    else if (prev !== sig) modified.push(id);
  }
  for (const id of previous.keys()) if (!current.has(id)) removed.push(id);
  return { added: added.sort(), modified: modified.sort(), removed: removed.sort() };
}

type CommittedBlob = { status: "absent" } | { status: "unreadable" } | { status: "ok"; checks: CheckDef[] };

/**
 * Reads and validates .verify/checks.json from a commit tree, checking tree membership first so an
 * inaccessible, oversized, or non-regular blob is never mistaken for an absent registry.
 */
export function readCommittedRegistry(repo: string, ref: string, treeModes: Map<string, string> | undefined): CommittedBlob {
  if (!treeModes) return { status: "unreadable" };
  const mode = treeModes.get(CHECKS_REGISTRY);
  if (mode === undefined) return { status: "absent" };
  if (mode !== "100644" && mode !== "100755") return { status: "unreadable" };
  const bytes = fileAtRef(repo, ref, CHECKS_REGISTRY);
  if (bytes === undefined) return { status: "unreadable" };
  const checks = parseDefinitions(repo, bytes);
  return checks ? { status: "ok", checks } : { status: "unreadable" };
}

/**
 * Compares .verify/checks.json in the working tree (and, when on a branch diff, in committed HEAD)
 * against `compareRef` (merge-base or HEAD). Compares committed and working definitions directly so
 * committed removals, edits, or additions can never be concealed by uncommitted local changes, and
 * distinguishes an absent baseline from an unreadable one.
 */
function diffChecksRegistry(
  repo: string,
  compareRef: string | undefined,
  baseModes: Map<string, string> | undefined,
  inspectCommitted: boolean,
  headModes: Map<string, string> | undefined,
): DiffCheckFile | undefined {
  let baseline: Map<string, string> | undefined;
  let baselineUnreadable = false;
  if (!compareRef) {
    baseline = new Map();
  } else {
    const baseReg = readCommittedRegistry(repo, compareRef, baseModes);
    if (baseReg.status === "absent") baseline = new Map();
    else if (baseReg.status === "ok") baseline = signatures(baseReg.checks);
    else baselineUnreadable = true;
  }

  let committedDeleted = false;
  let committedUnreadable = false;
  let headMap: Map<string, string> | undefined;
  let headDiff: { added: string[]; modified: string[]; removed: string[] } | undefined;
  if (inspectCommitted) {
    const headReg = readCommittedRegistry(repo, "HEAD", headModes);
    if (headReg.status === "absent") {
      // Only a committed deletion if the registry existed in the baseline (or baseline was unreadable).
      if (baselineUnreadable || (baseline && baseline.size > 0) || baseModes?.has(CHECKS_REGISTRY)) committedDeleted = true;
    } else if (headReg.status === "unreadable") {
      committedUnreadable = true;
    } else {
      headMap = signatures(headReg.checks);
      if (baseline) headDiff = diffMaps(baseline, headMap);
    }
  }

  const kind = pathKind(repo, CHECKS_REGISTRY);
  if (kind === "missing") {
    return { path: CHECKS_REGISTRY, deleted: true };
  }
  if (kind === "symlink" || kind === "other") {
    return { path: CHECKS_REGISTRY, replacedWith: kind === "symlink" ? "symlink" : "non-file", ...(committedDeleted ? { committedDeleted: true } : {}) };
  }

  const abs = join(repo, CHECKS_REGISTRY);
  const read = readFile(abs, REGISTRY_MAX_BYTES, { inside: repo });
  const definitions = "bytes" in read ? parseDefinitions(repo, read.bytes) : undefined;
  const current = definitions && signatures(definitions);
  if (!current) {
    return {
      path: CHECKS_REGISTRY,
      checks: {
        added: [],
        modified: [],
        removed: [],
        unreadable: true,
        ...(committedDeleted ? { committedDeleted: true } : {}),
        ...(committedUnreadable ? { committedUnreadable: true } : {}),
        ...(baselineUnreadable ? { baselineUnreadable: true } : {}),
      },
    };
  }

  const workDiff = baseline ? diffMaps(baseline, current) : { added: [...current.keys()].sort(), modified: [], removed: [] };
  // Compare committed HEAD definitions directly against working-tree definitions so a local edit or revert
  // cannot conceal a different committed definition (e.g., committed `command: "true"` vs locally proven command).
  const committedRemoved = (headDiff?.removed ?? []).filter((id) => current.has(id));
  const committedModified = (headDiff?.modified ?? []).filter((id) => headMap?.get(id) !== current.get(id));
  const committedAdded = (headDiff?.added ?? []).filter((id) => headMap?.get(id) !== current.get(id));

  const hasChanges =
    workDiff.added.length > 0 ||
    workDiff.modified.length > 0 ||
    workDiff.removed.length > 0 ||
    committedDeleted ||
    committedUnreadable ||
    baselineUnreadable ||
    committedRemoved.length > 0 ||
    committedModified.length > 0 ||
    committedAdded.length > 0;

  if (!hasChanges) return undefined;
  return {
    path: CHECKS_REGISTRY,
    checks: {
      ...workDiff,
      ...(committedDeleted ? { committedDeleted: true } : {}),
      ...(committedUnreadable ? { committedUnreadable: true } : {}),
      ...(baselineUnreadable ? { baselineUnreadable: true } : {}),
      ...(committedRemoved.length ? { committedRemoved } : {}),
      ...(committedModified.length ? { committedModified } : {}),
      ...(committedAdded.length ? { committedAdded } : {}),
    },
  };
}

/** isAncestor, returning false when git cannot tell (such as an unborn HEAD). */
function isAncestorSafe(repo: string, ancestor: string, descendant: string): boolean {
  try {
    return isAncestor(repo, ancestor, descendant);
  } catch (e) {
    if (e instanceof GitReadError) return false;
    throw e;
  }
}

/**
 * Finds test and check files changed on this branch since `baseInput` (defaulting to the repo's default base
 * branch when HEAD has commits beyond it, or uncommitted files otherwise). Undefined outside git or when none changed
 * and no base ref was compared. Preserves `base` even for an empty diff so closed runs remember their base.
 */
export function collectDiffChecks(repo: string, baseInput?: string): DiffChecks | undefined {
  const explicit = baseInput?.trim() ? baseInput.trim() : undefined;
  let inGit: boolean;
  try {
    inGit = isGitRepo(repo);
  } catch (e) {
    if (e instanceof GitReadError) {
      if (explicit) throw e;
      return { files: [], note: `Could not inspect changed test and check files (${e.message}).` };
    }
    throw e;
  }
  if (!inGit) {
    if (explicit) throw new Error(`${repo} is not a git repository, so --base ${explicit} cannot be compared.`);
    return undefined;
  }

  let ref: string | undefined;
  let baseCommit: string | undefined;
  let committedChanged: string[] = [];
  let note: string | undefined;

  if (explicit) {
    if (!resolveRef(repo, explicit)) throw new Error(`Could not resolve base "${explicit}".`);
    const mb = mergeBase(repo, explicit, "HEAD");
    if (!mb) throw new Error(`Could not compare with "${explicit}": no common history.`);
    const between = changedFilesBetween(repo, mb, "HEAD");
    if (between === undefined) throw new Error(`Could not compare with "${explicit}": no common history.`);
    ref = explicit;
    baseCommit = mb;
    committedChanged = between;
  } else {
    const candidate = defaultBase(repo);
    const head = headCommit(repo);
    if (candidate && head && !isAncestorSafe(repo, "HEAD", candidate)) {
      const mb = mergeBase(repo, candidate, "HEAD");
      const between = mb ? changedFilesBetween(repo, mb, "HEAD") : undefined;
      if (mb && between !== undefined) {
        ref = candidate;
        baseCommit = mb;
        committedChanged = between;
      } else {
        note = `Could not compare committed branch changes against ${candidate} (no common history, such as in a shallow clone); showing uncommitted changes only. Fetch ${candidate} or pass --base <ref>.`;
      }
    } else if (!candidate && head) {
      note = "Could not find a default base branch (origin/HEAD, origin/main, main, or master) to compare committed changes; showing uncommitted changes only. Pass --base <ref> to include committed branch changes.";
    }
  }

  let dirtyChanged: string[];
  try {
    dirtyChanged = dirtyFiles(repo);
  } catch (e) {
    if (e instanceof GitReadError) {
      if (explicit) throw e;
      return { ...(ref ? { base: ref } : {}), files: [], note: `Could not inspect changed test and check files (${e.message}).` };
    }
    throw e;
  }

  const committedSet = new Set(committedChanged);
  const dirtySet = new Set(dirtyChanged);
  const allChanged = [...new Set([...committedChanged, ...dirtyChanged])].sort();
  // Collect formal-lane covers from the current registry so any `.cfg` or formal artifact they guard is tracked
  // regardless of directory name.
  let formalCovers: string[] = [];
  const regRead = readFile(join(repo, CHECKS_REGISTRY), REGISTRY_MAX_BYTES, { inside: repo });
  if ("bytes" in regRead) {
    try {
      const reg = parseRegistryBytes(repo, CHECKS_REGISTRY, regRead.bytes);
      formalCovers = reg.checks.filter((c) => c.lane === "formal").flatMap((c) => c.covers);
    } catch {
      // Unreadable registry is reported separately below.
    }
  }

  const compareRef = baseCommit ?? headCommit(repo);
  const hasExtraCfg = allChanged.some((p) => /\.cfg$/i.test(p) && !isTestOrCheckFile(p));
  const preliminaryMatched = allChanged.filter(isTestOrCheckFile);
  const needsHeadTree = Boolean((ref && preliminaryMatched.some((p) => committedSet.has(p))) || (headCommit(repo) && hasExtraCfg));
  const headBlobs = needsHeadTree ? treeBlobs(repo, "HEAD") : undefined;
  if (ref && preliminaryMatched.some((p) => committedSet.has(p)) && headBlobs === undefined) {
    return {
      ...(ref ? { base: ref } : {}),
      files: [],
      note: "Could not read committed HEAD tree to inspect changed test and check files.",
    };
  }
  const headModes = headBlobs ? new Map(headBlobs.map((b) => [b.path, b.mode])) : undefined;
  const needsBaseTree = Boolean(compareRef && (preliminaryMatched.includes(CHECKS_REGISTRY) || hasExtraCfg));
  const baseBlobs = needsBaseTree ? treeBlobs(repo, compareRef!) : undefined;
  const baseModes = baseBlobs ? new Map(baseBlobs.map((b) => [b.path, b.mode])) : undefined;

  const isFormalCfgWithSiblingTla = (p: string): boolean => {
    if (!/\.cfg$/i.test(p)) return false;
    const mod = basename(p).split(".")[0];
    if (!mod) return false;
    const dir = dirname(p);
    const tla = dir === "." ? `${mod}.tla` : `${dir}/${mod}.tla`;
    return pathKind(repo, tla) === "file" || Boolean(headModes?.has(tla)) || Boolean(baseModes?.has(tla));
  };

  const matched = allChanged.filter((p) => {
    if (isTestOrCheckFile(p)) return true;
    if (p.startsWith(`${VERIFY_DIR}/runs/`)) return false;
    if (isFormalCfgWithSiblingTla(p)) return true;
    if (formalCovers.length && !MARKDOWN_RE.test(p)) {
      try {
        if (matchesAny(p, formalCovers)) return true;
      } catch {
        // Ignore malformed globs here.
      }
    }
    return false;
  });

  // If newly matched committed files need HEAD tree info and we hadn't loaded it yet, read it now.
  const finalHeadModes =
    headModes ?? (ref && matched.some((p) => committedSet.has(p)) ? (() => { const b = treeBlobs(repo, "HEAD"); return b ? new Map(b.map((x) => [x.path, x.mode])) : undefined; })() : undefined);
  if (ref && matched.some((p) => committedSet.has(p)) && finalHeadModes === undefined) {
    return {
      ...(ref ? { base: ref } : {}),
      files: [],
      note: "Could not read committed HEAD tree to inspect changed test and check files.",
    };
  }

  const files: DiffCheckFile[] = [];
  for (const path of matched) {
    const inCommittedDiff = Boolean(ref && committedSet.has(path));
    if (path === CHECKS_REGISTRY) {
      const entry = diffChecksRegistry(repo, compareRef, baseModes, inCommittedDiff, finalHeadModes);
      if (entry) files.push(entry);
      continue;
    }
    const kind = pathKind(repo, path);
    const headMode = inCommittedDiff ? finalHeadModes?.get(path) : undefined;
    const committedDeleted = Boolean(inCommittedDiff && finalHeadModes && headMode === undefined);
    const committedReplacedWith: "symlink" | "non-file" | undefined =
      headMode === "120000" ? "symlink" : headMode !== undefined && headMode !== "100644" && headMode !== "100755" ? "non-file" : undefined;

    if (kind === "missing") {
      files.push({ path, deleted: true });
    } else if (kind === "symlink" || kind === "other") {
      files.push({
        path,
        replacedWith: kind === "symlink" ? "symlink" : "non-file",
        ...(committedDeleted ? { committedDeleted: true } : {}),
        ...(committedReplacedWith ? { committedReplacedWith } : {}),
      });
    } else {
      const committedDiffersFromLocal = Boolean(inCommittedDiff && !committedDeleted && !committedReplacedWith && dirtySet.has(path));
      files.push({
        path,
        ...(committedDeleted ? { committedDeleted: true } : {}),
        ...(committedReplacedWith ? { committedReplacedWith } : {}),
        ...(committedDiffersFromLocal ? { committedDiffersFromLocal: true } : {}),
      });
    }
  }
  if (!files.length && !note && !ref) return undefined;
  return { ...(ref ? { base: ref } : {}), files, ...(note ? { note } : {}) };
}
