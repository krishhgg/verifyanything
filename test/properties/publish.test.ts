// Property tests for publishing evidence: GitHub remote parsing, credentials kept out of output,
// and planning or pushing that leaves HEAD, the index, the working tree, and local branches alone.
import fc from "fast-check";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, recordArtifact, recordNote, startRun, withStateLock } from "../../src/core/evidence.js";
import { redactUrl, remoteUrl } from "../../src/core/git.js";
import { gitPushEnv, parseGitHubRemote, planPublish, publishEvidence, pushFailure } from "../../src/core/publish.js";
import { fakeGitHub, cleanupTemp, git, makeRepo, tempDir, writeFiles } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS ?? 2000);
const SLOW = Number(process.env.FC_RUNS_SLOW ?? 12);
// The SLOW properties build real repos and push to a bare remote, a few dozen git calls per case.
// A loaded machine slows that a lot.
const PROPERTY_TIMEOUT = 300_000;

// GitHub owner names: letters, digits, single hyphens. Repo names: letters, digits, `.`, `-`, `_`, not ending in .git.
const alnum = fc.constantFrom(..."abcxyzABZ0189");
const owner = fc
  .array(fc.oneof({ weight: 5, arbitrary: alnum }, { weight: 1, arbitrary: fc.constant("-") }), { minLength: 1, maxLength: 10 })
  .map((c) => c.join(""))
  .filter((s) => /^[A-Za-z0-9](?:-?[A-Za-z0-9])*$/.test(s));
const repoName = fc
  .array(fc.oneof({ weight: 5, arbitrary: alnum }, { weight: 1, arbitrary: fc.constantFrom(".", "-", "_") }), { minLength: 1, maxLength: 12 })
  .map((c) => c.join(""))
  .filter((s) => s !== "." && s !== ".." && !/\.git$/i.test(s));
const token = fc.array(alnum, { minLength: 8, maxLength: 20 }).map((c) => `ghp_${c.join("")}`);

const githubForms = (o: string, r: string): string[] => [
  `git@github.com:${o}/${r}.git`,
  `git@github.com:${o}/${r}`,
  `github.com:${o}/${r}.git`,
  `https://github.com/${o}/${r}.git`,
  `https://github.com/${o}/${r}`,
  `https://github.com/${o}/${r}/`,
  `https://github.com/${o}/${r}.git/`,
  `http://github.com/${o}/${r}.git`,
  `https://www.github.com/${o}/${r}`,
  `https://GitHub.com/${o}/${r}.git`,
  `ssh://git@github.com/${o}/${r}.git`,
  `ssh://git@github.com/${o}/${r}`,
  `ssh://git@ssh.github.com:443/${o}/${r}.git`,
  `git://github.com/${o}/${r}.git`,
  `  https://github.com/${o}/${r}.git\n`,
];
const otherForms = (o: string, r: string): string[] => [
  `https://gitlab.com/${o}/${r}.git`,
  `git@bitbucket.org:${o}/${r}.git`,
  `https://notgithub.com/${o}/${r}.git`,
  `git@mygithub.com:${o}/${r}.git`,
  `https://github.com.evil.example/${o}/${r}.git`,
  `https://evil.example/github.com/${o}/${r}.git`,
  `https://github.mycorp.com/${o}/${r}.git`,
  `git@github.mycorp.com:${o}/${r}.git`,
  `https://github.com/${o}`,
  `https://github.com/${o}/${r}/tree/main`,
  `/srv/git/${o}/${r}.git`,
  `file:///srv/git/github.com/${o}/${r}.git`,
];

describe("parseGitHubRemote", () => {
  it("reads owner and repo from every github.com remote form", () => {
    fc.assert(
      fc.property(owner, repoName, token, (o, r, t) => {
        for (const url of [...githubForms(o, r), `https://x-access-token:${t}@github.com/${o}/${r}.git`, `https://${t}@github.com/${o}/${r}`]) {
          expect(parseGitHubRemote(url), url).toEqual({ owner: o, repo: r });
        }
      }),
      { numRuns: RUNS },
    );
  });

  it("refuses hosts that are not github.com, even when the URL contains github.com", () => {
    fc.assert(
      fc.property(owner, repoName, (o, r) => {
        for (const url of otherForms(o, r)) expect(parseGitHubRemote(url), url).toBeUndefined();
      }),
      { numRuns: RUNS },
    );
  });
});

describe("publish output", () => {
  it("never shows the credentials in a remote URL", () => {
    fc.assert(
      fc.property(token, fc.constantFrom("x-access-token:", "oauth2:", ""), fc.constantFrom("github.com", "gitlab.com", "github.mycorp.com"), (t, user, host) => {
        const repo = makeRepo({ "a.txt": "a\n" });
        git(repo, "remote", "add", "origin", `https://${user}${t}@${host}/o/r.git`);
        recordNote(repo, "note", "evidence");
        const shown = remoteUrl(repo);
        expect(shown).not.toContain(t);
        expect(shown).toContain(host);
        let text: string;
        try {
          text = JSON.stringify(planPublish(repo));
        } catch (e) {
          text = (e as Error).message;
        }
        expect(text).not.toContain(t);
      }),
      { numRuns: SLOW },
    );
  }, PROPERTY_TIMEOUT);

  it("names the host and says what to do when the remote is not github.com", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "remote", "add", "origin", "git@github.mycorp.com:acme/leap.git");
    recordNote(repo, "note", "evidence");
    expect(() => planPublish(repo)).toThrow(/github\.mycorp\.com.*github\.com.*by hand/s);
  });

  it("refuses to plan when there is no evidence run, and writes nothing", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    expect(() => planPublish(repo)).toThrow(/no evidence/i);
    expect(existsSync(join(repo, ".verify"))).toBe(false);
  });
});

/** Everything a publish must not change: HEAD, the index file, tracked and untracked files, and local refs. */
function snapshot(repo: string): string {
  const index = join(repo, ".git", "index");
  return JSON.stringify({
    head: git(repo, "rev-parse", "HEAD"),
    symbolic: git(repo, "rev-parse", "--abbrev-ref", "HEAD"),
    index: existsSync(index) ? createHash("sha256").update(readFileSync(index)).digest("hex") : "none",
    status: git(repo, "status", "--porcelain=v1", "--untracked-files=all"),
    refs: git(repo, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"),
  });
}

describe("planning and publishing", () => {
  const state = fc.record({
    staged: fc.boolean(),
    unstaged: fc.boolean(),
    untracked: fc.boolean(),
    detached: fc.boolean(),
    artifacts: fc.array(fc.constantFrom("shot.png", "run.webm", "log.txt"), { maxLength: 3 }),
  });

  it("never moves HEAD, touches the index or working tree, or changes local branches", async () => {
    await fc.assert(
      fc.asyncProperty(state, async (s) => {
        const repo = makeRepo({ "src/a.ts": "a\n", "src/b.ts": "b\n", "shot.png": "png", "run.webm": "webm", "log.txt": "log" });
        const bare = fakeGitHub(repo);
        if (s.detached) git(repo, "checkout", "-q", "--detach");
        if (s.staged) {
          writeFiles(repo, { "src/a.ts": "staged\n" });
          git(repo, "add", "src/a.ts");
        }
        if (s.unstaged) writeFiles(repo, { "src/b.ts": "unstaged\n" });
        if (s.untracked) writeFiles(repo, { "new.txt": "untracked\n" });
        recordNote(repo, "not-verified", "Safari");
        s.artifacts.forEach((a, i) => recordArtifact(repo, { path: a, label: `artifact ${i}` }));
        // Run evidence is gitignored, so the snapshot is taken after it exists.
        const before = snapshot(repo);

        const plan = planPublish(repo);
        expect(snapshot(repo)).toBe(before);
        const res = await publishEvidence(repo);
        expect(snapshot(repo)).toBe(before);

        // The pushed branch holds the report and the artifacts, and nothing else.
        expect(res.files).toEqual(plan.files);
        expect(git(bare, "rev-parse", `refs/heads/${plan.branch}`)).toBe(res.commit);
        expect(git(bare, "ls-tree", "-r", "--name-only", res.commit).split("\n").sort()).toEqual([...plan.files].sort());
        expect(plan.files.filter((f) => f.startsWith("artifacts/"))).toHaveLength(s.artifacts.length);
        expect(readdirSync(join(repo, ".verify", "runs", plan.runId)).filter((f) => f.startsWith(".publish-index"))).toEqual([]);
      }),
      { numRuns: SLOW },
    );
  }, PROPERTY_TIMEOUT);

  it("cleans up its temporary index and changes nothing when the push fails", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    // The remote is on github.com, but the repository is gone, so the push fails.
    rmSync(fakeGitHub(repo), { recursive: true, force: true });
    recordNote(repo, "note", "x");
    const before = snapshot(repo);
    await expect(publishEvidence(repo)).rejects.toThrow();
    expect(snapshot(repo)).toBe(before);
    const runs = join(repo, ".verify", "runs");
    const id = readFileSync(join(runs, "CURRENT"), "utf8").trim();
    expect(readdirSync(join(runs, id)).filter((f) => f.startsWith(".publish-index"))).toEqual([]);
  });
});

describe("redactUrl", () => {
  it.each([
    ["https://x-access-token:tok@github.com/o/r.git", "https://***@github.com/o/r.git"],
    ["https://tok@github.com/o/r", "https://***@github.com/o/r"],
    ["HTTP://u:p@host/r", "HTTP://***@host/r"],
    ["ftp://u:p@host/r", "ftp://***@host/r"],
    ["git+https://tok@github.com/o/r", "git+https://***@github.com/o/r"],
    ["ssh://u:secret@host/r", "ssh://***@host/r"],
    ["ssh://git@github.com/o/r.git", "ssh://git@github.com/o/r.git"],
    ["git+ssh://git@github.com/o/r.git", "git+ssh://git@github.com/o/r.git"],
    ["git@github.com:o/r.git", "git@github.com:o/r.git"],
    ["https://github.com/o/r?x=a@b", "https://github.com/o/r?x=a@b"],
    ["/srv/git/r.git", "/srv/git/r.git"],
  ])("%s is shown as %s", (url, shown) => {
    expect(redactUrl(url)).toBe(shown);
  });
});

describe("planPublish errors and plan", () => {
  it("says what is missing", () => {
    const plain = tempDir();
    expect(() => planPublish(plain)).toThrow("Publishing evidence needs a git repository with a GitHub remote.");
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "note", "x");
    expect(() => planPublish(repo)).toThrow('No git remote named "origin".');
    expect(() => planPublish(repo, { remote: "upstream" })).toThrow('No git remote named "upstream".');
    git(repo, "remote", "add", "origin", "/srv/git/leap.git");
    expect(() => planPublish(repo)).toThrow(/^Remote "origin" points at \/srv\/git\/leap\.git, not github\.com/);
    git(repo, "remote", "set-url", "origin", "https://github.com/acme/leap.git");
    expect(() => planPublish(repo, { runId: "no-such-run" })).toThrow('No run "no-such-run".');
    const plan = planPublish(repo);
    expect(plan).toEqual({
      runId: currentRun(repo).runId,
      remote: "origin",
      remoteUrl: "https://github.com/acme/leap.git",
      branch: `verify-evidence/${currentRun(repo).runId}`,
      files: ["REPORT.md"],
      artifacts: [],
      fingerprint: expect.stringMatching(/^[0-9a-f]{12}$/),
      note: "Only REPORT.md and the artifacts listed are pushed. Command logs stay local because they can contain secrets. va masks credentials in REPORT.md and in text artifacts, in common formats, not every one; unmasked lists each file with what va did to it, for the person to look at, REPORT.md too when it quotes program output.",
      unmasked: [],
    });
  });

  it("publishes an older run by id, links images to the pushed commit, and keeps the local report's relative links", async () => {
    const repo = makeRepo({ "shot.png": "png" });
    const bare = fakeGitHub(repo);
    recordArtifact(repo, { path: "shot.png", label: "Old shot" });
    const old = currentRun(repo);
    startRun(repo);
    recordNote(repo, "note", "newer run");

    const res = await publishEvidence(repo, { runId: old.runId });
    expect(res.runId).toBe(old.runId);
    expect(git(bare, "log", "-1", "--format=%s", res.commit)).toBe(`Verification evidence for run ${old.runId}`);
    const pushed = git(bare, "show", `${res.commit}:REPORT.md`);
    expect(pushed).toContain("![Old shot](artifacts/01-old-shot.png)");
    expect(pushed).not.toContain("newer run");
    const link = `https://github.com/acme/leap/blob/${res.commit}/artifacts/01-old-shot.png?raw=true`;
    expect(res.markdown).toContain(`![Old shot](${link})`);
    expect(res.reportPath).toBe(join(old.dir, "REPORT.published.md"));
    expect(readFileSync(res.reportPath, "utf8")).toBe(res.markdown);
    expect(readFileSync(join(old.dir, "REPORT.md"), "utf8")).toContain("![Old shot](artifacts/01-old-shot.png)");
    expect(res).not.toHaveProperty("dir");
    expect(res).not.toHaveProperty("github");
  });
});

describe("publishing the same run again", () => {
  function setup(): { repo: string; bare: string } {
    const repo = makeRepo({ "shot.png": "png", "after.png": "after" });
    const bare = fakeGitHub(repo);
    recordArtifact(repo, { path: "shot.png", label: "Before" });
    return { repo, bare };
  }

  it("adds a commit on top of the earlier push, so links to the earlier commit keep working", async () => {
    const { repo, bare } = setup();
    const first = await publishEvidence(repo);
    expect(first.status).toBe("created");
    recordArtifact(repo, { path: "after.png", label: "After" });
    recordNote(repo, "finding", "found after the first push");

    expect(planPublish(repo).previous).toBe(first.commit);
    const second = await publishEvidence(repo);
    expect(second).toMatchObject({ status: "updated", previous: first.commit, branch: first.branch });
    expect(second.commit).not.toBe(first.commit);
    expect(git(bare, "rev-parse", `refs/heads/${first.branch}`)).toBe(second.commit);
    expect(git(bare, "rev-parse", `${second.commit}^`)).toBe(first.commit);
    expect(git(bare, "ls-tree", "-r", "--name-only", second.commit).split("\n")).toEqual(["REPORT.md", "artifacts/01-before.png", "artifacts/02-after.png"]);
    expect(git(bare, "show", `${second.commit}:REPORT.md`)).toContain("found after the first push");
    expect(second.markdown).toContain(`https://github.com/acme/leap/blob/${second.commit}/artifacts/02-after.png?raw=true`);
    // The earlier commit's files are still on the branch's history.
    expect(git(bare, "show", `${first.commit}:artifacts/01-before.png`)).toBe("png");
  });

  it("pushes nothing new when the evidence has not changed", async () => {
    const { repo, bare } = setup();
    const first = await publishEvidence(repo);
    const again = await publishEvidence(repo);
    expect(again).toMatchObject({ status: "unchanged", commit: first.commit, previous: first.commit });
    expect(git(bare, "rev-list", "--count", `refs/heads/${first.branch}`)).toBe("1");
  });

  it("stops with the command to run when the remote branch has commits it did not push", async () => {
    const { repo, bare } = setup();
    const first = await publishEvidence(repo);
    // Someone else's commit lands on the evidence branch.
    const other = makeRepo({ "x.txt": "x\n" });
    git(other, "push", "-q", bare, `HEAD:refs/heads/${first.branch}`, "--force");
    const before = snapshot(repo);
    let message = "";
    try {
      await publishEvidence(repo);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain(`${first.branch} on origin has commits this repo did not push`);
    expect(message).toContain(`git push origin --delete ${first.branch}`);
    expect(message).not.toMatch(/hint:|Command failed/);
    expect(snapshot(repo)).toBe(before);
    expect(git(bare, "rev-parse", `refs/heads/${first.branch}`)).toBe(git(other, "rev-parse", "HEAD"));
  });
});

// Publishing pushes files to GitHub. The plan the person approves must name every file that leaves the
// machine and where it came from, and a publish must push nothing that plan did not show.
describe("what the person approves before a push", () => {
  function remote(repo: string): string {
    const bare = fakeGitHub(repo);
    return bare;
  }

  it("refuses to attach files that look like secrets", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".env.example": "STRIPE_SECRET_KEY=\n", "notes/server.log": "-----BEGIN OPENSSH PRIVATE KEY-----\nFAKE\n-----END OPENSSH PRIVATE KEY-----\n" });
    const home = tempDir("va-home-");
    writeFiles(home, { ".aws/credentials": "[default]\naws_secret_access_key=FAKE\n", ".ssh/id_ed25519": "key\n", "deploy.pem": "pem\n" });
    writeFiles(repo, { ".env": "STRIPE_SECRET_KEY=sk_live_abc123\n", "config/.env.production": "X=1\n" });
    mkdirSync(join(repo, "docs"));
    // A repo path that looks like a screenshot but leads to a private key.
    symlinkSync(join(home, ".ssh", "id_ed25519"), join(repo, "docs", "screenshot.png"));
    for (const path of [".env", "config/.env.production", join(home, ".aws", "credentials"), join(home, ".ssh", "id_ed25519"), join(home, "deploy.pem"), "docs/screenshot.png", "notes/server.log"]) {
      expect(() => recordArtifact(repo, { path, label: "Checkout page" }), path).toThrow(/looks like a secret/);
    }
    expect(existsSync(join(repo, ".verify")) ? readdirSync(join(currentRun(repo).dir, "artifacts")) : []).toEqual([]);
    // An example file holds no secret values.
    expect(recordArtifact(repo, { path: ".env.example", label: "Env template" }).source).toBe(".env.example");
  });

  it("lists every artifact with the file it came from, resolving links, and only the run's recorded artifacts", () => {
    const repo = makeRepo({ "shot.png": "png", "docs/.keep": "" });
    const outside = tempDir("va-outside-");
    writeFiles(outside, { "home.png": "outside png" });
    symlinkSync(join(outside, "home.png"), join(repo, "docs", "home.png"));
    remote(repo);
    recordArtifact(repo, { path: "shot.png", label: "Cart" });
    recordArtifact(repo, { path: join(outside, "home.png"), label: "Home" });
    recordArtifact(repo, { path: "docs/home.png", label: "Home again" });
    // A file in the folder that no entry recorded, such as one left by a crash, is not pushed.
    writeFileSync(join(currentRun(repo).dir, "artifacts", "99-stray.txt"), "stray");

    const plan = planPublish(repo);
    expect(plan.artifacts).toEqual([
      { file: "artifacts/01-cart.png", label: "Cart", source: "shot.png", bytes: 3, masking: "read" },
      { file: "artifacts/02-home.png", label: "Home", source: join(outside, "home.png"), bytes: 11, outsideRepo: true, masking: "read" },
      { file: "artifacts/03-home-again.png", label: "Home again", source: join(outside, "home.png"), bytes: 11, outsideRepo: true, masking: "read" },
    ]);
    expect(plan.files).toEqual(["REPORT.md", "artifacts/01-cart.png", "artifacts/02-home.png", "artifacts/03-home-again.png"]);
    expect(plan.fingerprint).toMatch(/^[0-9a-f]{12}$/);
  });

  it("reads the run's entries under the state lock, never half of one being written", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    remote(repo);
    recordNote(repo, "note", "x");
    const run = currentRun(repo);
    const cli = join(import.meta.dirname, "..", "..", "dist", "cli.js");
    // A writer holds the lock and has written half of an entry file.
    const r = withStateLock(repo, () => {
      writeFileSync(join(run.dir, "entries", "000099-half.json"), '{"type": "note", "kind"');
      return spawnSync(process.execPath, [cli, "publish", "--json"], { cwd: repo, encoding: "utf8", env: { ...process.env, VA_LOCK_TIMEOUT_MS: "800" } });
    });
    expect(r.stderr).not.toMatch(/JSON/);
    expect(r.stderr).toMatch(/state\.lock/);
  });

  it("pushes nothing when the evidence changed after the plan was shown", async () => {
    const repo = makeRepo({ "shot.png": "png", "other.png": "other" });
    const bare = remote(repo);
    recordArtifact(repo, { path: "shot.png", label: "Cart" });
    const plan = planPublish(repo);
    expect(planPublish(repo).fingerprint).toBe(plan.fingerprint);
    recordArtifact(repo, { path: "other.png", label: "Added after the plan" });

    await expect(publishEvidence(repo, { fingerprint: plan.fingerprint })).rejects.toThrow(/changed since the plan/);
    expect(git(bare, "for-each-ref")).toBe("");
    const res = await publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint });
    expect(git(bare, "ls-tree", "-r", "--name-only", res.commit).split("\n")).toEqual(["REPORT.md", "artifacts/01-cart.png", "artifacts/02-added-after-the-plan.png"]);
  });
});

// The plan names where the push goes, and the links point at the repository that receives the commit.
// git asks for nothing: an MCP server has no one to answer a prompt, and a prompt would stall it.
describe("where publish pushes, and asking for nothing", () => {
  const CLI = join(import.meta.dirname, "..", "..", "dist", "cli.js");

  it("plans and links against the push URL, and says when it differs from the fetch URL", async () => {
    const repo = makeRepo({ "shot.png": "png" });
    const fork = fakeGitHub(repo, { ownerRepo: "me/app-fork" });
    git(repo, "remote", "set-url", "origin", "https://github.com/upstream/app.git");
    git(repo, "remote", "set-url", "--push", "origin", "git@github.com:me/app-fork.git");
    recordArtifact(repo, { path: "shot.png", label: "Home" });
    const plan = planPublish(repo);
    expect(plan.remoteUrl).toBe("git@github.com:me/app-fork.git");
    expect(plan.warning).toBe("origin fetches from upstream/app but pushes to me/app-fork. The evidence goes to me/app-fork, and the links point there.");
    const res = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(git(fork, "rev-parse", `refs/heads/${plan.branch}`)).toBe(res.commit);
    expect(res.markdown).toContain(`https://github.com/me/app-fork/blob/${res.commit}/artifacts/01-home.png?raw=true`);
  });

  it("refuses a push URL that is not on github.com, or several that name different repositories", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "note", "x");
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "remote", "set-url", "--push", "origin", "https://x-access-token:SECRET123@gitlab.com/acme/leap.git");
    expect(() => planPublish(repo)).toThrow(/^Remote "origin" pushes to https:\/\/\*\*\*@gitlab\.com\/acme\/leap\.git, not github\.com/);
    git(repo, "remote", "set-url", "--push", "origin", "git@github.com:acme/leap.git");
    git(repo, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/other.git");
    expect(() => planPublish(repo)).toThrow(/pushes to more than one repository/);
  });

  it("runs git with no terminal prompt and ssh in batch mode, keeping the person's own ssh command", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const env = gitPushEnv(repo, { PATH: "/bin" });
    expect(env).toMatchObject({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_SSH_COMMAND: "ssh -o BatchMode=yes" });
    expect(gitPushEnv(repo, { GIT_SSH_COMMAND: "ssh -i ~/.ssh/work" }).GIT_SSH_COMMAND).toBe("ssh -i ~/.ssh/work -o BatchMode=yes");
    git(repo, "config", "core.sshCommand", "ssh -F /etc/team_ssh");
    expect(gitPushEnv(repo, {}).GIT_SSH_COMMAND).toBe("ssh -F /etc/team_ssh -o BatchMode=yes");
    // GIT_SSH names a program, such as plink, that may not take -o. It is left alone.
    expect(gitPushEnv(repo, { GIT_SSH: "plink" })).not.toHaveProperty("GIT_SSH_COMMAND");
    // PuTTY's plink takes -batch, not -o, whether git learns the variant from the name or from ssh.variant.
    expect(gitPushEnv(repo, { GIT_SSH_COMMAND: "plink -P 2222" }).GIT_SSH_COMMAND).toBe("plink -P 2222 -batch");
    expect(gitPushEnv(repo, { GIT_SSH_COMMAND: '"C:/Program Files/PuTTY/plink.exe"' }).GIT_SSH_COMMAND).toBe('"C:/Program Files/PuTTY/plink.exe" -batch');
    expect(gitPushEnv(repo, { GIT_SSH_COMMAND: "my-ssh", GIT_SSH_VARIANT: "putty" }).GIT_SSH_COMMAND).toBe("my-ssh -batch");
    git(repo, "config", "ssh.variant", "plink");
    expect(gitPushEnv(repo, {}).GIT_SSH_COMMAND).toBe("ssh -F /etc/team_ssh -batch");
    // A simple ssh takes no options at all, so nothing is added.
    expect(gitPushEnv(repo, { GIT_SSH_COMMAND: "my-ssh", GIT_SSH_VARIANT: "simple" }).GIT_SSH_COMMAND).toBe("my-ssh");
  });

  it("needs a new approval when the push destination changes after the plan", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const bare = fakeGitHub(repo);
    recordNote(repo, "note", "x");
    const plan = planPublish(repo);
    git(repo, "remote", "set-url", "--push", "origin", "git@github.com:acme/other.git");
    await expect(publishEvidence(repo, { fingerprint: plan.fingerprint })).rejects.toThrow(/changed since the plan/);
    expect(git(bare, "for-each-ref")).toBe("");
  });

  it("stops at once when ssh would ask for a passphrase or a host key, and says how to sign in", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const prompted = join(tempDir("va-ssh-"), "prompted");
    // With BatchMode=yes this ssh gives up at once, as real ssh does. Without it, real ssh would wait for a
    // prompt: this one leaves a mark instead, so the test needs no clock.
    fakeGitHub(repo, { ssh: `case " $* " in *" BatchMode=yes "*) echo "git@github.com: Permission denied (publickey)." >&2; exit 255;; esac\ntouch "${prompted.replace(/\\/g, "/")}"\necho "ssh: waiting for a passphrase" >&2\nexit 255\n` });
    recordNote(repo, "note", "x");
    await expect(publishEvidence(repo)).rejects.toThrow(/git could not sign in to origin, and publish never waits for a prompt/);
    expect(existsSync(prompted), "publish ran ssh without BatchMode=yes, so a real ssh would have waited for a prompt").toBe(false);
  });

  it("never shows a credential from git's error", () => {
    const stderr = "fatal: unable to access 'https://x-access-token:ghs_SECRET@github.com/acme/leap.git/': The requested URL returned error: 500";
    const message = pushFailure(stderr, "origin", "verify-evidence/r1").message;
    expect(message).not.toContain("ghs_SECRET");
    expect(message).toContain("https://***@github.com/acme/leap.git/");
  });

  it("runs one publish of a run at a time: a second one stops and says why, and the first pushes every file", async () => {
    const repo = makeRepo(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`s${i}.txt`, `shot ${i}`])));
    const dir = tempDir("va-push-");
    const started = join(dir, "started");
    const go = join(dir, "go");
    // A push that says when it starts, then waits for the go file before it talks to the remote. So the second
    // publish starts while the first is pushing, however slowly each Node starts on a busy machine.
    const bare = fakeGitHub(repo, {
      ssh: `touch "${started.replace(/\\/g, "/")}"\nn=0; while [ ! -f "${go.replace(/\\/g, "/")}" ] && [ $n -lt 1200 ]; do sleep 0.05; n=$((n+1)); done\nfor a; do last="$a"; done\ncd "$(dirname "$0")" && exec sh -c "$(printf %s "$last" | sed 's/^git-/git /')"\n`,
    });
    for (let i = 0; i < 20; i++) recordArtifact(repo, { path: `s${i}.txt`, label: `shot ${i}` });
    const plan = planPublish(repo);
    const publish = (): Promise<{ code: number | null; err: string }> =>
      new Promise((done) => {
        const p = spawn(process.execPath, [CLI, "publish", "--yes", "--plan", plan.fingerprint], { cwd: repo, env: { ...process.env, NO_COLOR: "1" } });
        let err = "";
        p.stderr.on("data", (d: Buffer) => (err += d.toString()));
        p.on("close", (code) => done({ code, err }));
      });
    const first = publish();
    while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20));
    const second = await publish();
    writeFileSync(go, "");
    const a = await first;
    expect(a).toMatchObject({ code: 0, err: "" });
    expect(second.code).toBe(1);
    expect(second.err).toMatch(/Another publish of run \S+ is running/);
    const branch = git(bare, "for-each-ref", "--format=%(refname)", "refs/heads/verify-evidence");
    expect(git(bare, "ls-tree", "-r", "--name-only", branch).split("\n")).toHaveLength(21);
  });
});

