import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { currentRunId, loadRun, readEntries, withFileLock, withStateLock, type ArtifactEntry, type Entry, type RunInfo } from "./evidence.js";
import { isGitRepo, redactUrl } from "./git.js";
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
  /** Set when the remote pushes to another repository than it fetches from. */
  warning?: string;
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

/** A remote's URLs, with insteadOf rules applied: where git fetches from, and every URL a push goes to. */
function remoteUrls(repo: string, remote: string): { fetch?: string; push: string[] } {
  const get = (args: string[]): string[] => {
    try {
      return execFileSync("git", ["remote", "get-url", ...args, remote], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
        .split("\n")
        .map((u) => u.trim())
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  return { fetch: get([])[0], push: get(["--push", "--all"]) };
}

/** git's own setting, or undefined. */
function gitConfig(repo: string, key: string): string | undefined {
  try {
    return execFileSync("git", ["config", "--get", key], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The flag that stops an ssh program from prompting, chosen the way git picks the ssh variant: from
 * GIT_SSH_VARIANT or ssh.variant, else from the program's name. OpenSSH takes -o BatchMode=yes, PuTTY's
 * plink takes -batch, and a "simple" ssh takes no options, so it gets none.
 */
function batchFlag(command: string, variant: string | undefined): string | undefined {
  const program = (/^\s*(?:"([^"]+)"|'([^']+)'|(\S+))/.exec(command) ?? []).slice(1).find(Boolean) ?? "";
  const name = program.split(/[\\/]/).pop()!.toLowerCase().replace(/\.exe$/, "");
  const kind = variant && variant !== "auto" ? variant.toLowerCase() : ["plink", "putty", "tortoiseplink"].includes(name) ? name : "ssh";
  if (kind === "simple") return undefined;
  return ["plink", "putty", "tortoiseplink"].includes(kind) ? "-batch" : "-o BatchMode=yes";
}

/**
 * The environment for git push. publish runs inside an MCP server that no one can answer, so git must
 * never wait on a prompt: no terminal prompt for a user name or password, no Git Credential Manager
 * window, and ssh in batch mode, which fails instead of asking for a passphrase or a new host key. A
 * credential helper or a key in ssh-agent still works. The person's own ssh command is kept, with the
 * batch flag its variant takes added; a GIT_SSH program, which may not take options, is left alone.
 */
export function gitPushEnv(repo: string, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
  if (!base.GIT_SSH_COMMAND && base.GIT_SSH) return env;
  const command = base.GIT_SSH_COMMAND || gitConfig(repo, "core.sshCommand") || "ssh";
  const flag = batchFlag(command, base.GIT_SSH_VARIANT || gitConfig(repo, "ssh.variant"));
  env.GIT_SSH_COMMAND = flag ? `${command} ${flag}` : command;
  return env;
}

/** How long a push may take before publish gives up on it. */
const PUSH_TIMEOUT_MS = 10 * 60 * 1000;

/** A failed push as a message that says what to do. Credentials in URLs in git's output are masked. */
export function pushFailure(stderr: string, remote: string, branch: string): Error {
  if (/\[rejected\]|non-fast-forward|fetch first/.test(stderr)) {
    return new Error(
      `${branch} on ${remote} has commits this repo did not push, so publish stopped instead of replacing them. To replace that branch, run git push ${remote} --delete ${branch}, then publish again.`,
    );
  }
  const said = stderr
    .split("\n")
    .map((l) => l.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, (u) => redactUrl(u)).trim())
    .filter((l) => l && !/^(hint|remote):/i.test(l))
    .slice(-3)
    .join(" ");
  if (/terminal prompts disabled|could not read (Username|Password)|Permission denied|Host key verification failed|Authentication failed|publickey|passphrase/i.test(stderr)) {
    return new Error(
      `git could not sign in to ${remote}, and publish never waits for a prompt. Run git push ${remote} once in a terminal to sign in, or set up a credential helper or ssh-agent, then publish again. git said: ${said}`,
    );
  }
  return new Error(`git push to ${remote} failed: ${said || "no output"}`);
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
  // A push goes to the push URLs, which can differ from the fetch URL. The plan, the github.com check,
  // and the links all follow the push.
  const urls = remoteUrls(repo, remote);
  if (!urls.push.length) throw new Error(`No git remote named "${remote}".`);
  const shown = urls.push.map((u) => redactUrl(u));
  const targets = urls.push.map((u) => parseGitHubRemote(u));
  const notGitHub = urls.push.findIndex((_, i) => !targets[i]);
  if (notGitHub !== -1) {
    const u = urls.push[notGitHub]!;
    const where = u === urls.fetch ? remoteHost(u)?.host ?? shown[notGitHub] : shown[notGitHub];
    throw new Error(
      `Remote "${remote}" ${u === urls.fetch ? "points at" : "pushes to"} ${where}, not github.com, and publishing supports github.com only. Upload the files in ${run.dir} by hand, or pass a github.com remote.`,
    );
  }
  const name = (g: { owner: string; repo: string }): string => `${g.owner}/${g.repo}`.toLowerCase();
  if (new Set(targets.map((g) => name(g!))).size > 1) {
    throw new Error(`Remote "${remote}" pushes to more than one repository (${shown.join(", ")}). Pass a remote that pushes to one GitHub repository.`);
  }
  const github = targets[0]!;
  const url = shown[0]!;
  const fetched = urls.fetch ? parseGitHubRemote(urls.fetch) : undefined;
  const warning =
    fetched && name(fetched) !== name(github)
      ? `${remote} fetches from ${fetched.owner}/${fetched.repo} but pushes to ${github.owner}/${github.repo}. The evidence goes to ${github.owner}/${github.repo}, and the links point there.`
      : undefined;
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
    JSON.stringify([remote, shown, branch, sha256(report), ...artifacts.map((a) => [a.file, a.source, sha256(readFileSync(join(run.dir, a.file)))])]),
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
    ...(warning ? { warning } : {}),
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
  // Pick the run once: a new run started meanwhile must not be published under this run's lock.
  const runId = opts.runId ?? currentRunId(repo);
  const run = runId ? loadRun(repo, runId) : undefined;
  if (!run) return publishLocked(repo, opts); // Says what is missing.
  // One publish of a run at a time: two would race to build and push the branch.
  return withFileLock(join(run.dir, ".publish.lock"), `Another publish of run ${run.runId} is running. Wait for it to finish, then publish again if anything changed.`, () =>
    publishLocked(repo, { ...opts, runId: run.runId }),
  );
}

function publishLocked(repo: string, opts: { runId?: string; remote?: string; fingerprint?: string }): PublishResult {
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
      execFileSync("git", ["push", plan.remote, `${commit}:refs/heads/${plan.branch}`], {
        cwd: repo,
        env: gitPushEnv(repo),
        stdio: ["ignore", "pipe", "pipe"],
        timeout: PUSH_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
    } catch (e) {
      const err = e as { stderr?: unknown; signal?: unknown };
      if (err.signal === "SIGKILL") throw new Error(`git push to ${plan.remote} did not finish in ${PUSH_TIMEOUT_MS / 60000} minutes, so publish stopped it. Check the network and the remote, then publish again.`);
      throw pushFailure(String(err.stderr ?? ""), plan.remote, plan.branch);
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
