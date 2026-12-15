import { createHash, randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { closedBefore, currentRunId, loadRun, noRun, readEntries, readRunFile, withFileLockAsync, withStateLock, writeRunFile, type ArtifactEntry, type DeterminismEntry, type Entry, type RunInfo } from "./evidence.js";
import { execGit, GIT_NO_HOOKS, runProgram } from "./exec.js";
import { isGitRepo, redactUrl } from "./git.js";
import { HEAD_BYTES, keepingOf, maskedText, nameRefusal, type Refusal } from "./keep.js";
import { presentEntries, renderReport, reportSubject, type ReportSubject } from "./report.js";
import { maskSecrets } from "./secrets.js";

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
  /**
   * What va did to the bytes it pushes. masked: it replaced credentials with ***. read: it read the text and
   * found nothing to mask, and its rules cover common formats, not every one. not-read: an image or a
   * video, whose text va cannot read.
   */
  masking: "masked" | "read" | "not-read";
  /** How many values were replaced with ***, when va knows. */
  maskedValues?: number;
}

export interface PublishPlan {
  runId: string;
  remote: string;
  remoteUrl: string;
  branch: string;
  /** The base ref REPORT.md compared test and check file changes against, when applicable. */
  base?: string;
  /** Every file the push adds: REPORT.md, then each artifact. */
  files: string[];
  artifacts: PlannedArtifact[];
  /** Names this exact plan. A publish given it pushes nothing if the evidence changed since. */
  fingerprint: string;
  note: string;
  /** Set when the remote pushes to another repository than it fetches from. */
  warning?: string;
  /** The commit an earlier publish of this run pushed to this remote. Publishing again adds a commit on top of it. */
  previous?: string;
  /** Labels of artifacts recorded in the run whose file is gone. They are left out of the push and the report. */
  missing?: string[];
  /**
   * The files va cannot vouch for, so the person decides whether each can be shared: images and video,
   * whose text va cannot read, and text, whose masking covers common credential formats, not every one,
   * including text in which it masked some values. REPORT.md is first when it quotes program output. Each
   * says what va did to it.
   */
  unmasked: { file: string; label: string; why: string }[];
  /** Artifacts attach would refuse today, such as an archive an older va kept. They are left out of the push and the report. */
  refused?: { file: string; label: string; why: string }[];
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

/** Whether this repo has the commit. */
function haveCommit(repo: string, commit: string): boolean {
  try {
    execGit(["cat-file", "-e", `${commit}^{commit}`], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

/** The GitHub repositories a list of remote URLs pushes to, as owner/repo in lowercase, sorted. */
function pushTargets(urls: unknown): string[] | undefined {
  if (!Array.isArray(urls) || !urls.length) return undefined;
  const targets = urls.map((u) => (typeof u === "string" ? parseGitHubRemote(u) : undefined));
  if (targets.some((t) => !t)) return undefined;
  return [...new Set(targets.map((t) => `${t!.owner}/${t!.repo}`.toLowerCase()))].sort();
}

/**
 * The commit an earlier publish of this run pushed to the same GitHub repository, whatever remote name or
 * URL form (with or without .git, ssh or https) it went through then. A push to another repository never
 * counts: building on it would send that repository's history here. The commit may be gone from this
 * repo, since nothing here names it and git gc prunes it; publish fetches it back.
 */
function previousPush(run: RunInfo, urls: string[]): string | undefined {
  let record: { remote?: unknown; urls?: unknown; commit?: unknown };
  try {
    record = JSON.parse(readRunFile(run, PUBLISHED)?.toString("utf8") ?? "") as typeof record;
  } catch {
    return undefined;
  }
  const { commit } = record;
  if (typeof commit !== "string" || !/^[0-9a-f]{40,64}$/.test(commit)) return undefined;
  const was = pushTargets(record.urls);
  if (!was || JSON.stringify(was) !== JSON.stringify(pushTargets(urls))) return undefined;
  return commit;
}

/**
 * The run a publish with no run id means: the current run, or, while it is still empty, the run that
 * va report --close closed when it started it. So report --close followed by publish publishes the run
 * just reported.
 */
function defaultRun(repo: string): string | undefined {
  const id = currentRunId(repo);
  return closedBefore(repo, id ? loadRun(repo, id) : undefined)?.runId ?? id;
}

/** A remote's URLs, with insteadOf rules applied: where git fetches from, and every URL a push goes to. */
function remoteUrls(repo: string, remote: string): { fetch?: string; push: string[] } {
  const get = (args: string[]): string[] => {
    try {
      return execGit(["remote", "get-url", ...args, remote], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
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
    return execGit(["config", "--get", key], { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim() || undefined;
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

/**
 * Text from git or a remote as shown: color codes removed, credentials in URLs redacted, and credentials
 * masked across the whole block, so a key printed over several lines is masked whole, not line by line.
 */
function shownText(text: string): string {
  return maskSecrets(text.replace(/\x1b\[[0-9;]*[A-Za-z]/g, "").replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]+/gi, (u) => redactUrl(u)));
}

/** Progress a remote prints while it works, which says nothing about why a push failed. */
const REMOTE_PROGRESS = /^(?:Resolving deltas|Counting objects|Compressing objects|Enumerating objects|Total \d|Create a pull request|To create a merge request|https:\/\/github\.com\/[^\s]+\/pull\/new\/)/i;

/**
 * What the remote said, from git's "remote:" lines: GitHub's push protection names the secret it found and
 * the file, and a ruleset says why the branch is blocked. Lines of only rules and blank lines are dropped.
 */
function remoteSaid(stderr: string): string {
  const remote = stderr
    .split(/\r?\n|\r/)
    .filter((l) => /^remote:/i.test(l))
    .map((l) => l.replace(/^remote: ?/i, ""));
  const lines = shownText(remote.join("\n"))
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => /[A-Za-z0-9]/.test(l) && !REMOTE_PROGRESS.test(l))
    .map((l) => l.replace(/[—─━=_-]{3,}/g, "").trim())
    .filter(Boolean);
  const joined = lines.slice(0, 20).join(" ");
  return joined.length > 1500 ? `${joined.slice(0, 1500)}...` : joined;
}

/** A failed push as a message that says what to do. Credentials in git's output and the remote's are masked. */
export function pushFailure(stderr: string, remote: string, branch: string): Error {
  if (/\[rejected\]|non-fast-forward|fetch first/.test(stderr)) {
    return new Error(
      `${branch} on ${remote} has commits this repo did not push, so publish stopped instead of replacing them. To replace that branch, run git push ${remote} --delete ${branch}, then publish again.`,
    );
  }
  const reason = remoteSaid(stderr);
  if (/\[remote rejected\]/.test(stderr)) {
    const bracketed = /\[remote rejected\][^\n(]*\(([^)\n]*)\)/.exec(stderr)?.[1];
    const why = reason || (bracketed && shownText(bracketed).trim()) || "no reason given";
    return new Error(
      `${remote} refused the push: ${why}. Nothing was published. If it names a secret in a file, remove that artifact or the secret, then publish again; otherwise fix what it names, then publish again.`,
    );
  }
  const said = shownText(stderr)
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^(hint|remote):/i.test(l))
    .slice(-3)
    .join(" ");
  if (/terminal prompts disabled|could not read (Username|Password)|Permission denied|Host key verification failed|Authentication failed|publickey|passphrase/i.test(stderr)) {
    return new Error(
      `git could not sign in to ${remote}, and publish never waits for a prompt. Run git push ${remote} once in a terminal to sign in, or set up a credential helper or ssh-agent, then publish again. git said: ${said}${reason ? ` ${remote} said: ${reason}` : ""}`,
    );
  }
  return new Error(`git push to ${remote} failed: ${said || "no output"}${reason ? ` ${remote} said: ${reason}` : ""}`);
}

/** A plan and the evidence it was made from, so a publish pushes exactly what the plan showed. */
interface Snapshot {
  plan: PublishPlan;
  run: RunInfo;
  github: { owner: string; repo: string };
  /** The first push URL, with its credentials, for asking the remote where the branch is. */
  pushUrl: string;
  /** Every push URL as shown, credentials masked: published.json keeps them to match a later publish. */
  shown: string[];
  entries: Entry[];
  /** REPORT.md as pushed, with links relative to the run folder. */
  report: string;
  /** Each artifact's bytes as the plan hashed them. The push sends these, never a later read of the file. */
  bytes: Map<string, Buffer>;
  /** The code the report vouches for, kept so the published copy names the same commit. */
  subject: ReportSubject;
}

/**
 * The bytes a publish pushes for an artifact, judged again by attach's policy (src/core/keep.ts): an older
 * va may have kept a file attach refuses now, and text is masked with the rules as they are now.
 */
function vet(a: ArtifactEntry, raw: Buffer): ({ data: Buffer } & Pick<PlannedArtifact, "masking" | "maskedValues">) | { refuse: Refusal } {
  const byName = nameRefusal(a.source);
  if (byName) return { refuse: byName };
  const keeping = keepingOf(raw.subarray(0, HEAD_BYTES), a.path);
  if ("refuse" in keeping) return keeping;
  if ("media" in keeping) return { data: raw, masking: "not-read" };
  const out = maskedText(raw, a.path);
  if ("refuse" in out) return out;
  const values = (a.maskedValues ?? 0) + out.masked;
  return { data: out.data, masking: a.masked || out.masked ? "masked" : "read", ...(values ? { maskedValues: values } : {}) };
}

function sha256(data: string | Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function snapshot(repo: string, runId: string | undefined, remote: string, base?: string): Snapshot {
  if (!isGitRepo(repo)) throw new Error("Publishing evidence needs a git repository with a GitHub remote.");
  // Planning must not write anything, so it never starts a run.
  const id = runId ?? defaultRun(repo);
  if (!id) throw new Error("No evidence to publish yet. Record some first with va run, va attach, or va note.");
  const run = loadRun(repo, id);
  if (!run) throw new Error(noRun(repo, id));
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
  const recorded = withStateLock(repo, () => readEntries(run));
  if (!recorded.length) {
    throw new Error(`Run ${run.runId} has no evidence to publish. Record some first with va run, va attach, or va note, or pass the id of a run that has some.`);
  }
  // An artifact whose file was deleted is left out of the push and of the report, so no link points at nothing.
  const present = presentEntries(run, recorded);
  const missing = recorded.filter((e): e is ArtifactEntry => e.type === "artifact" && !present.includes(e)).map((a) => a.label);
  const bytes = new Map<string, Buffer>();
  const artifacts: PlannedArtifact[] = [];
  const refused: { file: string; label: string; why: string }[] = [];
  for (const a of present.filter((e): e is ArtifactEntry => e.type === "artifact")) {
    // presentEntries kept only artifacts whose file is in the run folder, reached through no link.
    const raw = readRunFile(run, a.path);
    if (!raw) {
      missing.push(a.label);
      continue;
    }
    const vetted = vet(a, raw);
    if ("refuse" in vetted) {
      refused.push({ file: a.path, label: a.label, why: vetted.refuse.why });
      continue;
    }
    bytes.set(a.path, vetted.data);
    const { data, ...masking } = vetted;
    artifacts.push({ file: a.path, label: a.label, source: a.source, bytes: data.length, ...(isAbsolute(a.source) ? { outsideRepo: true as const } : {}), ...masking });
  }
  // The report leaves out what the push leaves out, so no link points at nothing.
  const entries = present.filter((e) => e.type !== "artifact" || bytes.has(e.path));
  // A file with one value masked can hold another in a format va does not know, so every artifact is listed.
  const unmasked = artifacts.map((a) => ({
    file: a.file,
    label: a.label,
    why:
      a.masking === "not-read"
        ? "an image or a video, whose text va cannot read"
        : a.masking === "read"
          ? "text in which va found no credential to mask"
          : `text in which va masked ${a.maskedValues ?? "some"} value${a.maskedValues === 1 ? "" : "s"}, with rules for common formats, not every one`,
  }));
  // REPORT.md quotes the lines where va same's runs differ. That is program output, masked by the same
  // rules, so the person looks at the report too.
  const quoting = [
    ...new Set(entries.filter((e): e is DeterminismEntry => e.type === "determinism" && e.verdict === "nondeterministic" && Boolean(e.divergence)).map((e) => maskSecrets(e.name))),
  ];
  if (quoting.length) {
    unmasked.unshift({
      file: "REPORT.md",
      label: "REPORT.md",
      why: `the report, which quotes lines of program output from ${quoting.join(", ")}, with credentials masked by rules for common formats, not every one`,
    });
  }
  const subject = reportSubject(repo, run, entries, base);
  const report = renderReport(run, entries, undefined, subject);
  const branch = `verify-evidence/${run.runId}`;
  const previous = previousPush(run, shown);
  // The commit the push builds on is part of what the person approves.
  const fingerprint = sha256(
    JSON.stringify([remote, shown, branch, previous ?? null, sha256(report), ...artifacts.map((a) => [a.file, a.source, sha256(bytes.get(a.file)!)])]),
  ).slice(0, 12);
  const plan: PublishPlan = {
    runId: run.runId,
    remote,
    remoteUrl: url,
    branch,
    ...(subject.diffChecks?.base ? { base: subject.diffChecks.base } : {}),
    files: ["REPORT.md", ...artifacts.map((a) => a.file)],
    artifacts,
    fingerprint,
    note: "Only REPORT.md and the artifacts listed are pushed. Command logs stay local because they can contain secrets. va masks credentials in REPORT.md and in text artifacts, in common formats, not every one; unmasked lists each file with what va did to it, for the person to look at, REPORT.md too when it quotes program output.",
    unmasked,
    ...(refused.length ? { refused } : {}),
    ...(previous ? { previous } : {}),
    ...(missing.length ? { missing } : {}),
    ...(warning ? { warning } : {}),
  };
  return { plan, run, github, pushUrl: urls.push[0]!, shown, entries, report, bytes, subject };
}

export function planPublish(repoInput: string, opts: { runId?: string; remote?: string; base?: string } = {}): PublishPlan {
  return snapshot(resolve(repoInput), opts.runId, opts.remote ?? "origin", opts.base).plan;
}

/**
 * Pushes the report and artifacts to the run's evidence branch without touching the working tree, then
 * rewrites links to point at the pushed commit. Publishing the same run again adds a commit on top.
 * With `fingerprint`, it pushes only if the evidence still matches the plan that carried it. git runs
 * as a child process the call can cancel (see withCancel), so a cancelled publish stops the push.
 */
export async function publishEvidence(repoInput: string, opts: { runId?: string; remote?: string; base?: string; fingerprint?: string } = {}): Promise<PublishResult> {
  const repo = resolve(repoInput);
  // Pick the run once: a new run started meanwhile must not be published under this run's lock.
  const runId = opts.runId ?? defaultRun(repo);
  const run = runId ? loadRun(repo, runId) : undefined;
  if (!run) return publishLocked(repo, opts); // Says what is missing.
  // One publish of a run at a time: two would race to build and push the branch.
  return withFileLockAsync(join(run.dir, ".publish.lock"), `Another publish of run ${run.runId} is running. Wait for it to finish, then publish again if anything changed.`, () =>
    publishLocked(repo, { ...opts, runId: run.runId }),
  );
}

/** Runs git in the repo with the push environment, failing with a message that says what to do. */
async function gitRemote(repo: string, args: string[], remote: string, branch: string): Promise<string> {
  const r = await runProgram("git", [...GIT_NO_HOOKS, ...args], { cwd: repo, env: gitPushEnv(repo), timeoutMs: PUSH_TIMEOUT_MS });
  if (r.timedOut) throw new Error(`git ${args[0]} to ${remote} did not finish in ${PUSH_TIMEOUT_MS / 60000} minutes, so publish stopped it. Check the network and the remote, then publish again.`);
  if (r.exitCode !== 0) throw pushFailure(r.stderr || r.spawnError || "", remote, branch);
  return r.stdout;
}

async function publishLocked(repo: string, opts: { runId?: string; remote?: string; base?: string; fingerprint?: string }): Promise<PublishResult> {
  const { plan, run, github, pushUrl, shown, entries, report, bytes, subject } = snapshot(repo, opts.runId, opts.remote ?? "origin", opts.base);
  if (opts.fingerprint !== undefined && opts.fingerprint !== plan.fingerprint) {
    throw new Error(
      `The evidence changed since the plan ${opts.fingerprint} was shown, so nothing was pushed. Show the person the new plan (${plan.fingerprint}) and publish with it once they agree.`,
    );
  }
  // The local copy matches what is pushed.
  writeRunFile(run, "REPORT.md", report);
  const indexFile = join(run.dir, `.publish-index-${process.pid}-${randomBytes(4).toString("hex")}`);
  const env = { ...process.env, GIT_INDEX_FILE: indexFile };
  try {
    const add = (rel: string, blob: string): void => {
      execGit(["update-index", "--add", "--cacheinfo", `100644,${blob},${rel}`], { cwd: repo, env });
    };
    // Bytes go in on stdin, which git hashes as they are: no .gitattributes filter, line ending change, or LFS.
    const store = (data: string | Buffer): string => execGit(["hash-object", "-w", "--stdin"], { cwd: repo, input: data, encoding: "utf8", maxBuffer: 1024 * 1024 }).trim();
    add("REPORT.md", store(report));
    for (const a of plan.artifacts) add(a.file, store(bytes.get(a.file)!));
    const tree = execGit(["write-tree"], { cwd: repo, env, encoding: "utf8" }).trim();

    // Build on what the remote branch holds now, never on a commit the remote lacks: git would send that
    // commit's whole history, files the plan does not list. A branch that is gone starts a fresh history.
    const listed = await gitRemote(repo, ["ls-remote", "--heads", pushUrl, `refs/heads/${plan.branch}`], plan.remote, plan.branch);
    const tip = /^([0-9a-f]{40,64})\s/m.exec(listed)?.[1];
    if (tip && tip === plan.previous && !haveCommit(repo, tip)) {
      // This repo pushed that commit, and git gc removed it here, since no local ref names it. Fetch it back.
      await gitRemote(repo, ["fetch", "--no-tags", "--no-write-fetch-head", pushUrl, `refs/heads/${plan.branch}`], plan.remote, plan.branch);
    }
    if (tip && !haveCommit(repo, tip)) throw pushFailure("[rejected]", plan.remote, plan.branch);
    if (opts.fingerprint !== undefined && tip && tip !== plan.previous) {
      // The approved plan named another commit to build on, or none: an earlier push of this run that
      // published.json does not record, such as one whose publish stopped after the push landed. Record it,
      // so the next plan names it, and push nothing now.
      writeRunFile(run, PUBLISHED, JSON.stringify({ remote: plan.remote, urls: shown, branch: plan.branch, commit: tip }, null, 2) + "\n");
      throw new Error(
        `${plan.branch} on ${plan.remote} is at ${tip.slice(0, 10)}, an earlier push of this run that the plan ${plan.fingerprint} did not show${plan.previous ? ` (it showed ${plan.previous.slice(0, 10)})` : ""}, so nothing was pushed. Show the person the new plan, which builds on it, and publish with its fingerprint once they agree.`,
      );
    }
    const unchanged = tip !== undefined && execGit(["rev-parse", `${tip}^{tree}`], { cwd: repo, encoding: "utf8" }).trim() === tree;
    const commit = unchanged
      ? tip
      : execGit(["commit-tree", tree, ...(tip ? ["-p", tip] : []), "-m", `Verification evidence for run ${plan.runId}`], { cwd: repo, encoding: "utf8" }).trim();
    if (!unchanged) {
      // The lease makes the push fail if the branch moved since ls-remote, instead of replacing it.
      await gitRemote(repo, ["push", `--force-with-lease=refs/heads/${plan.branch}:${tip ?? ""}`, plan.remote, `${commit}:refs/heads/${plan.branch}`], plan.remote, plan.branch);
    }
    writeRunFile(run, PUBLISHED, JSON.stringify({ remote: plan.remote, urls: shown, branch: plan.branch, commit }, null, 2) + "\n");
    const status: PublishResult["status"] = !tip ? "created" : unchanged ? "unchanged" : "updated";
    const base = `https://github.com/${github.owner}/${github.repo}/blob/${commit}`;
    // The same entries the pushed REPORT.md was made from, so every link points at a file in the commit.
    const markdown = renderReport(run, entries, (p) => `${base}/${p}?raw=true`, subject);
    const publishedPath = writeRunFile(run, "REPORT.published.md", markdown);
    const { previous: _planned, ...rest } = plan;
    return { ...rest, ...(tip ? { previous: tip } : {}), status, commit, markdown, reportPath: publishedPath };
  } finally {
    rmSync(indexFile, { force: true });
  }
}
