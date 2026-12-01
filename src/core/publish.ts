import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { currentRunId, loadRun, readEntries, withStateLock, type ArtifactEntry, type Entry, type RunInfo } from "./evidence.js";
import { isGitRepo, remoteUrl } from "./git.js";
import { renderReport, reportSubject, type ReportSubject } from "./report.js";

// Hosts that serve github.com repositories. ssh.github.com is GitHub's SSH over port 443.
const GITHUB_HOSTS = new Set(["github.com", "www.github.com", "ssh.github.com"]);

/** The host and path of a git remote URL, in URL form (`https://host/path`) or scp form (`user@host:path`). */
export function remoteHost(url: string): { host: string; path: string } | undefined {
  const u = url.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      return parsed.hostname ? { host: parsed.hostname.toLowerCase(), path: decodeURIComponent(parsed.pathname) } : undefined;
    } catch {
      return undefined;
    }
  }
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(u);
  return scp ? { host: scp[1]!.toLowerCase(), path: scp[2]! } : undefined;
}

/** Owner and repository for a github.com remote. Any other host, including GitHub Enterprise, gives undefined. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | undefined {
  const r = remoteHost(url);
  if (!r || !GITHUB_HOSTS.has(r.host)) return undefined;
  const m = /^\/*([^/]+)\/([^/]+?)(?:\.git)?\/*$/.exec(r.path);
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

/** One artifact a publish pushes, and the file it was copied from. */
export interface PlannedArtifact {
  /** The path pushed, relative to the run folder. */
  file: string;
  label: string;
  /** The file the bytes came from: repo-relative, or absolute when it is outside the repo. */
  source: string;
  bytes: number;
  /** Set when the source is outside the repo, so the person can check it is meant to be shared. */
  outsideRepo?: true;
}

export interface PublishPlan {
  runId: string;
  remote: string;
  remoteUrl: string;
  branch: string;
  /** Every file the push adds: REPORT.md, then each artifact. */
  files: string[];
  artifacts: PlannedArtifact[];
  /** Names this exact plan. A publish given it pushes nothing if the evidence changed since. */
  fingerprint: string;
  note: string;
  /** The commit an earlier publish of this run pushed. Publishing again adds a commit on top of it. */
  previous?: string;
}

export interface PublishResult extends PublishPlan {
  /** created: the branch's first push. updated: a new commit on top of `previous`. unchanged: nothing new, so `commit` is `previous`. */
  status: "created" | "updated" | "unchanged";
  commit: string;
  markdown: string;
  reportPath: string;
}

/** Where a run remembers the commit it last pushed, so the next publish can build on it. */
const PUBLISHED = "published.json";

/** The commit an earlier publish of this run pushed, if this repo still has that commit. */
function previousPush(repo: string, runDir: string): string | undefined {
  let commit: unknown;
  try {
    commit = (JSON.parse(readFileSync(join(runDir, PUBLISHED), "utf8")) as { commit?: unknown }).commit;
  } catch {
    return undefined;
  }
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
  try {
    execFileSync("git", ["cat-file", "-e", `${commit}^{commit}`], { cwd: repo, stdio: "ignore" });
    return commit;
  } catch {
    return undefined;
  }
}

/** git's rejection of a push that is not a fast-forward, as a message that says what to do. Other errors pass through. */
function pushError(e: unknown, remote: string, branch: string): unknown {
  const stderr = String((e as { stderr?: unknown }).stderr ?? "");
  if (!/\[rejected\]|non-fast-forward|fetch first/.test(stderr)) return e;
  return new Error(
    `${branch} on ${remote} has commits this repo did not push, so publish stopped instead of replacing them. To replace that branch, run git push ${remote} --delete ${branch}, then publish again.`,
  );
}

/** A plan and the evidence it was made from, so a publish pushes exactly what the plan showed. */
interface Snapshot {
  plan: PublishPlan;
  run: RunInfo;
  github: { owner: string; repo: string };
  entries: Entry[];
  /** REPORT.md as pushed, with links relative to the run folder. */
  report: string;
  /** The code the report vouches for, kept so the published copy names the same commit. */
  subject: ReportSubject;
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function snapshot(repo: string, runId: string | undefined, remote: string): Snapshot {
  if (!isGitRepo(repo)) throw new Error("Publishing evidence needs a git repository with a GitHub remote.");
  // Planning must not write anything, so it never starts a run.
  const id = runId ?? currentRunId(repo);
  if (!id) throw new Error("No evidence to publish yet. Record some first with va run, va attach, or va note.");
  const run = loadRun(repo, id);
  if (!run) throw new Error(`No run "${id}".`);
  const url = remoteUrl(repo, remote);
  if (!url) throw new Error(`No git remote named "${remote}".`);
  const github = parseGitHubRemote(url);
  if (!github) {
    const where = remoteHost(url)?.host ?? url;
    throw new Error(
      `Remote "${remote}" points at ${where}, not github.com, and publishing supports github.com only. Upload the files in ${run.dir} by hand, or pass a github.com remote.`,
    );
  }
  // The run's own records say what to push and where each file came from. A file in the folder that no
  // entry recorded is never pushed.
  // Under the state lock: another process writes an entry file while holding it, so a read without it can
  // catch a file half written.
  const entries = withStateLock(repo, () => readEntries(run));
  const artifacts: PlannedArtifact[] = entries
    .filter((e): e is ArtifactEntry => e.type === "artifact" && existsSync(join(run.dir, e.path)))
    .map((a) => ({ file: a.path, label: a.label, source: a.source, bytes: statSync(join(run.dir, a.path)).size, ...(isAbsolute(a.source) ? { outsideRepo: true as const } : {}) }));
  const subject = reportSubject(repo, run);
  const report = renderReport(run, entries, undefined, subject);
  const branch = `verify-evidence/${run.runId}`;
  const fingerprint = sha256(
    JSON.stringify([remote, url, branch, sha256(report), ...artifacts.map((a) => [a.file, a.source, sha256(readFileSync(join(run.dir, a.file)))])]),
  ).slice(0, 12);
  const previous = previousPush(repo, run.dir);
  const plan: PublishPlan = {
    runId: run.runId,
    remote,
    remoteUrl: url,
    branch,
    files: ["REPORT.md", ...artifacts.map((a) => a.file)],
    artifacts,
    fingerprint,
    note: "Only REPORT.md and the artifacts listed are pushed. Command logs stay local because they can contain secrets.",
    ...(previous ? { previous } : {}),
  };
  return { plan, run, github, entries, report, subject };
}

export function planPublish(repoInput: string, opts: { runId?: string; remote?: string } = {}): PublishPlan {
  return snapshot(resolve(repoInput), opts.runId, opts.remote ?? "origin").plan;
}

/**
 * Pushes the report and artifacts to the run's evidence branch without touching the working tree, then
 * rewrites links to point at the pushed commit. Publishing the same run again adds a commit on top.
 * With `fingerprint`, it pushes only if the evidence still matches the plan that carried it.
 */
export function publishEvidence(repoInput: string, opts: { runId?: string; remote?: string; fingerprint?: string } = {}): PublishResult {
  const repo = resolve(repoInput);
  const { plan, run, github, entries, report, subject } = snapshot(repo, opts.runId, opts.remote ?? "origin");
  if (opts.fingerprint !== undefined && opts.fingerprint !== plan.fingerprint) {
    throw new Error(
      `The evidence changed since the plan ${opts.fingerprint} was shown, so nothing was pushed. Show the person the new plan (${plan.fingerprint}) and publish with it once they agree.`,
    );
  }
  // The local copy matches what is pushed.
  writeFileSync(join(run.dir, "REPORT.md"), report);
  const indexFile = join(run.dir, `.publish-index-${process.pid}-${randomBytes(4).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    const add = (rel: string, blob: string): void => {
      execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${rel}`], { cwd: repo, env });
    };
    add("REPORT.md", execFileSync("git", ["hash-object", "-w", "--stdin"], { cwd: repo, input: report, encoding: "utf8" }).trim());
    for (const a of plan.artifacts) add(a.file, execFileSync("git", ["hash-object", "-w", join(run.dir, a.file)], { cwd: repo, encoding: "utf8" }).trim());
    const tree = execFileSync("git", ["write-tree"], { cwd: repo, env, encoding: "utf8" }).trim();
    // A run published before gets a new commit on top of the earlier one, so links into the earlier
    // commit keep working and the push is a fast-forward. Nothing new means nothing to commit.
    const prev = plan.previous;
    const unchanged = prev !== undefined && execFileSync("git", ["rev-parse", `${prev}^{tree}`], { cwd: repo, encoding: "utf8" }).trim() === tree;
    const commit = unchanged
      ? prev
      : execFileSync("git", ["commit-tree", tree, ...(prev ? ["-p", prev] : []), "-m", `Verification evidence for run ${plan.runId}`], { cwd: repo, encoding: "utf8" }).trim();
    try {
      execFileSync("git", ["push", plan.remote, `${commit}:refs/heads/${plan.branch}`], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw pushError(e, plan.remote, plan.branch);
    }
    writeFileSync(join(run.dir, PUBLISHED), JSON.stringify({ remote: plan.remote, branch: plan.branch, commit }, null, 2) + "\n");
    const status: PublishResult["status"] = !prev ? "created" : unchanged ? "unchanged" : "updated";
    const base = `https://github.com/${github.owner}/${github.repo}/blob/${commit}`;
    // The same entries the pushed REPORT.md was made from, so every link points at a file in the commit.
    const markdown = renderReport(run, entries, (p) => `${base}/${p}?raw=true`, subject);
    const publishedPath = join(run.dir, "REPORT.published.md");
    writeFileSync(publishedPath, markdown);
    return { ...plan, status, commit, markdown, reportPath: publishedPath };
  } finally {
    rmSync(indexFile, { force: true });
  }
}
