import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { currentRun, loadRun } from "./evidence.js";
import { isGitRepo, remoteUrl } from "./git.js";
import { buildReport } from "./report.js";

export function parseGitHubRemote(url: string): { owner: string; repo: string } | undefined {
  const m = /github\.com[:/]+([^/]+)\/([^/]+?)(\.git)?\/?$/.exec(url.trim());
  return m ? { owner: m[1]!, repo: m[2]! } : undefined;
}

export interface PublishPlan {
  runId: string;
  remote: string;
  remoteUrl: string;
  branch: string;
  files: string[];
  note: string;
}

export interface PublishResult extends PublishPlan {
  commit: string;
  markdown: string;
  reportPath: string;
}

function planFor(repo: string, runId: string | undefined, remote: string): PublishPlan & { dir: string; github: { owner: string; repo: string } } {
  if (!isGitRepo(repo)) throw new Error("Publishing evidence needs a git repository with a GitHub remote.");
  const run = runId ? loadRun(repo, runId) : currentRun(repo);
  if (!run) throw new Error(`No run "${runId}".`);
  const url = remoteUrl(repo, remote);
  if (!url) throw new Error(`No git remote named "${remote}".`);
  const github = parseGitHubRemote(url);
  if (!github) throw new Error(`Remote "${remote}" (${url}) is not a GitHub URL. Upload the files in ${run.dir} by hand instead.`);
  const artifactsDir = join(run.dir, "artifacts");
  const artifacts = existsSync(artifactsDir) ? readdirSync(artifactsDir).map((f) => `artifacts/${f}`) : [];
  return {
    runId: run.runId,
    dir: run.dir,
    github,
    remote,
    remoteUrl: url,
    branch: `verify-evidence/${run.runId}`,
    files: ["REPORT.md", ...artifacts],
    note: "Only REPORT.md and recorded artifacts are pushed. Command logs stay local because they can contain secrets.",
  };
}

export function planPublish(repoInput: string, opts: { runId?: string; remote?: string } = {}): PublishPlan {
  const { dir: _dir, github: _github, ...plan } = planFor(resolve(repoInput), opts.runId, opts.remote ?? "origin");
  return plan;
}

/** Pushes the report and artifacts to a new branch without touching the working tree, then rewrites links to point at it. */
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
    const commit = execFileSync("git", ["commit-tree", tree, "-m", `Verification evidence for run ${plan.runId}`], { cwd: repo, encoding: "utf8" }).trim();
    execFileSync("git", ["push", plan.remote, `${commit}:refs/heads/${plan.branch}`], { cwd: repo, stdio: ["ignore", "pipe", "pipe"] });
    const base = `https://github.com/${plan.github.owner}/${plan.github.repo}/blob/${commit}`;
    const report = buildReport(repo, { runId: plan.runId, linkFor: (p) => `${base}/${p}?raw=true` });
    const publishedPath = join(plan.dir, "REPORT.published.md");
    writeFileSync(publishedPath, report.markdown);
    // Restore the local copy with relative links.
    buildReport(repo, { runId: plan.runId });
    const { dir: _dir, github: _github, ...rest } = plan;
    return { ...rest, commit, markdown: report.markdown, reportPath: publishedPath };
  } finally {
    rmSync(indexFile, { force: true });
  }
}
