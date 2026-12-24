import { affectedChecks, emptyRunReason, loadRegistry, runAndRecord, runChecksTogether, type AffectedResult, type CheckDef } from "./checks.js";
import { CHECKS_REGISTRY, parseDefinitions, readCommittedRegistry, substantiveSignature } from "./diffChecks.js";
import { checkedOut, gatePassed, showsBug, type CheckEntry } from "./evidence.js";
import { isCurrent, standing } from "./freshness.js";
import { changedFilesSince, mergeBase, readBlob, stagedFileId, treeBlobs } from "./git.js";
import { REGISTRY_MAX_BYTES } from "./registry.js";
import { isVerifyState } from "./verifyDir.js";

interface Issue {
  code: "base-unavailable" | "missing-registry" | "invalid-registry" | "empty-registry" | "removed-check" | "changed-check"
    | "unmapped" | "no-selection" | "failed" | "no-tests" | "unconfirmed-tests" | "incomplete-output" | "reproduction" | "changed-during-run";
  message: string;
  checkId?: string;
}

function definitions(repo: string, sha: string, where: string, issues: Issue[]) {
  const blobs = treeBlobs(repo, sha, { path: CHECKS_REGISTRY });
  const saved = readCommittedRegistry(repo, sha, blobs && new Map(blobs.map((b) => [b.path, b.mode])));
  if (saved.status !== "ok") {
    const missing = saved.status === "absent";
    const next = missing && where === "the merge base"
      ? "Run the full project checks. Merge the registry into the base branch first, then use --strict on later changes."
      : "Restore it before using --strict.";
    issues.push({ code: missing ? "missing-registry" : "invalid-registry",
      message: `${CHECKS_REGISTRY} ${missing ? "is missing" : "could not be read"} at ${where} (${sha}). ${next}` });
  } else if (!saved.checks.length) {
    issues.push({ code: "empty-registry", message: `No checks registered at ${where} (${sha}). Register a check before using --strict.` });
  } else return { checks: saved.checks, id: blobs?.find((b) => b.path === CHECKS_REGISTRY)?.id };
}

/** Permit additional paths, but do not let a changed command or smaller set of paths replace a base check. */
function compareChecks(base: CheckDef[], current: CheckDef[], where: string, issues: Issue[]): void {
  const byId = new Map(current.map((c) => [c.id, c]));
  for (const before of base) {
    const checkId = before.id;
    const after = byId.get(checkId);
    if (!after) {
      issues.push({ code: "removed-check", checkId, message: `${where} removed check "${checkId}". Restore it or review the replacement separately.` });
      continue;
    }
    const paths = new Set(after.covers);
    const narrowed = before.covers.length ? before.covers.some((p) => !paths.has(p)) : paths.size > 0;
    if (narrowed || substantiveSignature(before) !== substantiveSignature({ ...after, covers: before.covers })) {
      issues.push({ code: "changed-check", checkId, message: `${where} changed check "${checkId}" or dropped a path. Review its definition against the base.` });
    }
  }
}

function validateSelection(repo: string, res: AffectedResult, issues: Issue[]) {
  const head = res.commits?.head;
  const base = res.commits && mergeBase(repo, res.commits.from, res.commits.head);
  if (!head || !base) {
    issues.push({ code: "base-unavailable", message: res.fallback ?? "Cannot establish the base policy. Fetch the base branch and pass --base <ref>." });
    return;
  }
  const before = definitions(repo, base, "the merge base", issues);
  const staged = stagedFileId(repo, CHECKS_REGISTRY);
  const current = [...res.affected.map((a) => a.check), ...res.unaffected];
  if (!current.length) issues.push({ code: "empty-registry", message: emptyRunReason(res)! });
  if (before && current.length) {
    // A local edit can put a check back that the proposed commit removed.
    if (head !== base && res.changed.includes(CHECKS_REGISTRY)) {
      const committed = definitions(repo, head, "HEAD", issues);
      if (committed) compareChecks(before.checks, committed.checks, "HEAD", issues);
    }
    // The index can drop a check even when the working copy puts it back.
    if (staged === null) {
      issues.push({ code: "missing-registry", message: `${CHECKS_REGISTRY} is missing from the index. Restore the staged file.` });
    } else if (!staged || staged !== before.id) {
      const bytes = staged && readBlob(repo, staged, REGISTRY_MAX_BYTES);
      const checks = bytes && parseDefinitions(repo, bytes);
      if (!checks) issues.push({ code: "invalid-registry", message: `Cannot read staged ${CHECKS_REGISTRY}. Resolve conflicts and stage a valid file.` });
      else compareChecks(before.checks, checks, "The staged registry", issues);
    }
    compareChecks(before.checks, current, "The working tree", issues);
  }
  if (before && res.unmapped.length) issues.push({ code: "unmapped", message: "No commands ran. Run the full project checks and add the missing paths to the checks that cover them." });
  if (!res.affected.length && !issues.length) issues.push({ code: "no-selection", message: "No checks selected. Choose an earlier base or run the full project checks." });
  return { head, base, current, staged };
}

function registryMatches(repo: string, checks: CheckDef[]): boolean {
  const original = new Map(checks.map((c) => [c.id, substantiveSignature(c)]));
  try {
    const registry = loadRegistry(repo);
    return registry.checks.length === original.size && registry.checks.every((c) => original.get(c.id) === substantiveSignature(c));
  } catch {
    return false;
  }
}

// Local freshness deliberately ignores some files, such as agent notes. Selection still counts them.
function pathsMatch(repo: string, before: AffectedResult): boolean {
  if (!before.commits) return false;
  const expected = before.changed.filter((f) => !isVerifyState(f));
  const after = changedFilesSince(repo, before.commits.from, before.commits.head)?.filter((f) => !isVerifyState(f));
  return after?.length === expected.length && after.every((f, i) => f === expected[i]);
}

interface Request {
  base?: string;
  strict?: boolean;
  run: boolean;
  onSelection?: (result: AffectedResult) => void;
  onResult?: (entry: CheckEntry) => void;
  wrap?: (run: () => Promise<CheckEntry>) => Promise<CheckEntry>;
}

/** One selection and execution policy for the CLI and MCP. A preview never executes a check. */
export async function performAffected(repo: string, opts: Request) {
  const issues: Issue[] = [];
  let res: AffectedResult;
  try {
    res = affectedChecks(repo, opts.base, { pin: opts.strict });
  } catch (error) {
    if (!opts.strict) throw error;
    const message = (error as Error).message;
    issues.push({ code: message.startsWith("Could not resolve base") ? "base-unavailable" : "invalid-registry", message });
    res = { base: opts.base, changed: [], unmapped: [], affected: [], unaffected: [] };
  }
  if (!issues.length) opts.onSelection?.(res);
  const policy = opts.strict && !issues.length ? validateSelection(repo, res, issues) : undefined;
  const results: CheckEntry[] = [];
  const empty = opts.run && !opts.strict ? emptyRunReason(res) : undefined;
  if (opts.run && !empty && !issues.length) {
    await runChecksTogether(repo, res.affected.map((a) => a.check), async () => {
      const strictFailure = (entry: CheckEntry): string | undefined => {
        if (!policy) return;
        const checkId = entry.checkId!;
        const firstIssue = issues.length;
        if (entry.incompleteOutput) issues.push({ code: "incomplete-output", checkId, message: `Output truncated for "${checkId}". Reduce logging and rerun so the test summary can be checked.` });
        else if (entry.noTests) issues.push({ code: "no-tests", checkId, message: `Check "${checkId}" reported no tests. Check its filters and test paths.` });
        else if (entry.unconfirmedTests) issues.push({ code: "unconfirmed-tests", checkId, message: `Check "${checkId}" reported skips without test details. Use verbose output to confirm a test ran.` });
        else if (showsBug(entry)) issues.push({ code: "reproduction", checkId, message: `Check "${checkId}" still reproduces a known bug.` });
        else if (!gatePassed(entry)) issues.push({ code: "failed", checkId, message: `Check "${checkId}" failed. Rerun it on its own. If it still fails, compare the same command with the base.` });
        // Complete the post-run checks before publishing the last result. A
        // caller may close the report as soon as it receives that result.
        if (results.length + 1 === res.affected.length) {
          const now = checkedOut(repo);
          if (now.head !== policy.head || !now.code || !isCurrent(standing(entry, now)) ||
              results.some((earlier) => !isCurrent(standing(earlier, now))) ||
              !pathsMatch(repo, res) || stagedFileId(repo, CHECKS_REGISTRY) !== policy.staged || !registryMatches(repo, policy.current)) {
            issues.push({ code: "changed-during-run", message: "The checkout or check definitions changed during verification. Rerun on stable files." });
          }
        }
        if (issues.length > firstIssue) {
          return `Strict verification failed on ${policy.head.slice(0, 12)}. ${issues.slice(firstIssue).map((i) => i.message).join(" ")}`;
        }
      };
      for (const { check } of res.affected) {
        const run = () => runAndRecord(repo, {
          checkId: check.id,
          ...(policy ? { selectedCheck: check, strictFailure } : {}),
        });
        const entry = await (opts.wrap ? opts.wrap(run) : run());
        results.push(entry);
        opts.onResult?.(entry);
      }
    });
  }
  const error = issues[0]?.message ?? empty;
  return {
    ...res, selected: res.affected.length, ...(opts.run ? { results } : {}),
    ...(opts.strict ? { issues, mergeBase: policy?.base } : {}), ...(error ? { error } : {}),
  };
}
