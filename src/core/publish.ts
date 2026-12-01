import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentRunId, loadRun } from "./evidence.js";
import { isGitRepo, remoteUrl } from "./git.js";
import { buildReport } from "./report.js";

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

export interface PublishPlan {
  runId: string;
  remote: string;
  remoteUrl: string;
  branch: string;
  files: string[];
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

function planFor(repo: string, runId: string | undefined, remote: string): PublishPlan & { dir: string; github: { owner: string; repo: string } } {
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
  const artifactsDir = join(run.dir, "artifacts");
  const artifacts = existsSync(artifactsDir) ? readdirSync(artifactsDir).map((f) => `artifacts/${f}`) : [];
  const previous = previousPush(repo, run.dir);
  return {
    runId: run.runId,
    dir: run.dir,
    github,
    remote,
    remoteUrl: url,
    branch: `verify-evidence/${run.runId}`,
    files: ["REPORT.md", ...artifacts],
    note: "Only REPORT.md and recorded artifacts are pushed. Command logs stay local because they can contain secrets.",
    ...(previous ? { previous } : {}),
  };
}

export function planPublish(repoInput: string, opts: { runId?: string; remote?: string } = {}): PublishPlan {
  const { dir: _dir, github: _github, ...plan } = planFor(resolve(repoInput), opts.runId, opts.remote ?? "origin");
  return plan;
}

/**
 * Pushes the report and artifacts to the run's evidence branch without touching the working tree, then
 * rewrites links to point at the pushed commit. Publishing the same run again adds a commit on top.
 */
export function publishEvidence(repoInput: string, opts: { runId?: string; remote?: string } = {}): PublishResult {
  const repo = resolve(repoInput);
  const plan = planFor(repo, opts.runId, opts.remote ?? "origin");
  // Write a fresh local report first so the pushed copy is current.
  buildReport(repo, { runId: plan.runId });
  const indexFile = join(plan.dir, ".publish-index");
  rmSync(indexFile, { force: true });
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    for (const rel of plan.files) {
      const blob = execFileSync("git", ["hash-object", "-w", join(plan.dir, rel)], { cwd: repo, encoding: "utf8" }).trim();
      execFileSync("git", ["update-index", "--add", "--cacheinfo", `100644,${blob},${rel}`], { cwd: repo, env });
    }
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
    writeFileSync(join(plan.dir, PUBLISHED), JSON.stringify({ remote: plan.remote, branch: plan.branch, commit }, null, 2) + "\n");
    const status: PublishResult["status"] = !prev ? "created" : unchanged ? "unchanged" : "updated";
    const base = `https://github.com/${plan.github.owner}/${plan.github.repo}/blob/${commit}`;
    const report = buildReport(repo, { runId: plan.runId, linkFor: (p) => `${base}/${p}?raw=true` });
    const publishedPath = join(plan.dir, "REPORT.published.md");
    writeFileSync(publishedPath, report.markdown);
    // Restore the local copy with relative links.
    buildReport(repo, { runId: plan.runId });
    const { dir: _dir, github: _github, ...rest } = plan;
    return { ...rest, status, commit, markdown: report.markdown, reportPath: publishedPath };
  } finally {
    rmSync(indexFile, { force: true });
  }
}
