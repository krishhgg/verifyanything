// Property tests for publishing evidence: GitHub remote parsing, credentials kept out of output,
// and planning or pushing that leaves HEAD, the index, the working tree, and local branches alone.
import fc from "fast-check";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, recordArtifact, recordNote, startRun, withStateLock } from "../../src/core/evidence.js";
import { redactUrl, remoteUrl } from "../../src/core/git.js";
import { parseGitHubRemote, planPublish, publishEvidence } from "../../src/core/publish.js";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "../helpers.js";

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

  it("never moves HEAD, touches the index or working tree, or changes local branches", () => {
    fc.assert(
      fc.property(state, (s) => {
        const repo = makeRepo({ "src/a.ts": "a\n", "src/b.ts": "b\n", "shot.png": "png", "run.webm": "webm", "log.txt": "log" });
        const bare = tempDir("va-remote-");
        git(bare, "init", "-q", "--bare");
        git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
        git(repo, "config", "remote.origin.pushurl", bare);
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
        const res = publishEvidence(repo);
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

  it("cleans up its temporary index and changes nothing when the push fails", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "config", "remote.origin.pushurl", join(repo, "does-not-exist.git"));
    recordNote(repo, "note", "x");
    const before = snapshot(repo);
    expect(() => publishEvidence(repo)).toThrow();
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
      note: "Only REPORT.md and the artifacts listed are pushed. Command logs stay local because they can contain secrets.",
    });
  });

  it("publishes an older run by id, links images to the pushed commit, and keeps the local report's relative links", () => {
    const repo = makeRepo({ "shot.png": "png" });
    const bare = tempDir("va-remote-");
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "config", "remote.origin.pushurl", bare);
    recordArtifact(repo, { path: "shot.png", label: "Old shot" });
    const old = currentRun(repo);
    startRun(repo);
    recordNote(repo, "note", "newer run");

    const res = publishEvidence(repo, { runId: old.runId });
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
    const bare = tempDir("va-remote-");
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "config", "remote.origin.pushurl", bare);
    recordArtifact(repo, { path: "shot.png", label: "Before" });
    return { repo, bare };
  }

  it("adds a commit on top of the earlier push, so links to the earlier commit keep working", () => {
    const { repo, bare } = setup();
    const first = publishEvidence(repo);
    expect(first.status).toBe("created");
    recordArtifact(repo, { path: "after.png", label: "After" });
    recordNote(repo, "finding", "found after the first push");

    expect(planPublish(repo).previous).toBe(first.commit);
    const second = publishEvidence(repo);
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

  it("pushes nothing new when the evidence has not changed", () => {
    const { repo, bare } = setup();
    const first = publishEvidence(repo);
    const again = publishEvidence(repo);
    expect(again).toMatchObject({ status: "unchanged", commit: first.commit, previous: first.commit });
    expect(git(bare, "rev-list", "--count", `refs/heads/${first.branch}`)).toBe("1");
  });

  it("stops with the command to run when the remote branch has commits it did not push", () => {
    const { repo, bare } = setup();
    const first = publishEvidence(repo);
    // Someone else's commit lands on the evidence branch.
    const other = makeRepo({ "x.txt": "x\n" });
    git(other, "push", "-q", bare, `HEAD:refs/heads/${first.branch}`, "--force");
    const before = snapshot(repo);
    let message = "";
    try {
      publishEvidence(repo);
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
    const bare = tempDir("va-remote-");
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "config", "remote.origin.pushurl", bare);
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
      { file: "artifacts/01-cart.png", label: "Cart", source: "shot.png", bytes: 3 },
      { file: "artifacts/02-home.png", label: "Home", source: join(outside, "home.png"), bytes: 11, outsideRepo: true },
      { file: "artifacts/03-home-again.png", label: "Home again", source: join(outside, "home.png"), bytes: 11, outsideRepo: true },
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

  it("pushes nothing when the evidence changed after the plan was shown", () => {
    const repo = makeRepo({ "shot.png": "png", "other.png": "other" });
    const bare = remote(repo);
    recordArtifact(repo, { path: "shot.png", label: "Cart" });
    const plan = planPublish(repo);
    expect(planPublish(repo).fingerprint).toBe(plan.fingerprint);
    recordArtifact(repo, { path: "other.png", label: "Added after the plan" });

    expect(() => publishEvidence(repo, { fingerprint: plan.fingerprint })).toThrow(/changed since the plan/);
    expect(git(bare, "for-each-ref")).toBe("");
    const res = publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint });
    expect(git(bare, "ls-tree", "-r", "--name-only", res.commit).split("\n")).toEqual(["REPORT.md", "artifacts/01-cart.png", "artifacts/02-added-after-the-plan.png"]);
  });
});

