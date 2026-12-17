// A publish pushes a commit, and git pushes every commit behind it that the remote lacks. The person
// approves a plan that lists files, so the push must carry nothing else: no earlier evidence commit the
// remote no longer has, no artifact deleted since, nothing from another remote, and the bytes the plan
// hashed. A push must also stop when the call is cancelled.
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, currentRunId, recordArtifact, recordNote, startRun } from "../src/core/evidence.js";
import { CommandCancelled, withCancel } from "../src/core/exec.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

/** Every object a remote branch reaches: commits, trees, and blobs. */
const reachable = (bare: string, branch: string): string => git(bare, "rev-list", "--objects", `refs/heads/${branch}`);
/** The blob id git gives this text. */
function hash(repo: string, text: string): string {
  const tmp = join(repo, ".verify", "runs", "blob.tmp");
  writeFileSync(tmp, text);
  try {
    return git(repo, "hash-object", "--no-filters", tmp);
  } finally {
    unlinkSync(tmp);
  }
}

describe("publishing a run again", () => {
  it("starts a fresh history when the remote branch was deleted, so a deleted artifact is not pushed again", async () => {
    const repo = makeRepo({ "admin.png": "customer-emails-visible", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    const art = recordArtifact(repo, { path: "admin.png", label: "admin panel" });
    const first = await publishEvidence(repo);
    // The person wants the screenshot gone: they delete the branch and the artifact.
    git(bare, "branch", "-D", first.branch);
    rmSync(join(currentRun(repo).dir, art.path));

    const plan = planPublish(repo);
    expect(plan.files).toEqual(["REPORT.md"]);
    const again = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(again.status).toBe("created");
    expect(git(bare, "rev-list", "--count", `refs/heads/${again.branch}`)).toBe("1");
    expect(reachable(bare, again.branch)).not.toContain(hash(repo, "customer-emails-visible"));
    // The report no longer links the deleted file.
    expect(git(bare, "show", `${again.commit}:REPORT.md`)).not.toContain("admin");
  });

  it("starts a fresh history on a remote the run was never pushed to", async () => {
    const repo = makeRepo({ "shot.png": "fork-only", ".gitignore": ".verify/\n" });
    const fork = fakeGitHub(repo, { remote: "fork", ownerRepo: "me/leap" });
    const art = recordArtifact(repo, { path: "shot.png", label: "fork shot" });
    const toFork = await publishEvidence(repo, { remote: "fork" });
    rmSync(join(currentRun(repo).dir, art.path));
    recordNote(repo, "note", "for upstream");
    // core.sshCommand now leads to the new fake, so the fork's fake is out of reach from here on.
    const origin = fakeGitHub(repo, { remote: "origin", ownerRepo: "acme/leap" });

    const plan = planPublish(repo);
    expect(plan.previous).toBeUndefined();
    const up = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(up.status).toBe("created");
    expect(git(origin, "rev-list", "--count", `refs/heads/${up.branch}`)).toBe("1");
    expect(reachable(origin, up.branch)).not.toContain(toFork.commit);
    expect(reachable(origin, up.branch)).not.toContain(hash(repo, "fork-only"));
    expect(git(fork, "rev-parse", `refs/heads/${toFork.branch}`)).toBe(toFork.commit);
  });

  it("builds on a push that reached the remote but was never recorded, instead of calling it someone else's", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    recordNote(repo, "note", "first");
    const first = await publishEvidence(repo);
    // A publish killed after git push landed never writes published.json.
    unlinkSync(join(currentRun(repo).dir, "published.json"));
    recordNote(repo, "note", "second");
    const second = await publishEvidence(repo);
    expect(second.status).toBe("updated");
    expect(git(bare, "rev-parse", `${second.commit}^`)).toBe(first.commit);
  });

  it("names the earlier push in the plan when the remote's URL is written another way for the same repository", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    recordNote(repo, "note", "one");
    const first = await publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint });
    git(repo, "remote", "set-url", "origin", "git@github.com:acme/leap");
    recordNote(repo, "note", "two");
    const plan = planPublish(repo);
    expect(plan.previous).toBe(first.commit);
    const second = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(second.status).toBe("updated");
    expect(git(bare, "rev-parse", `${second.commit}^`)).toBe(first.commit);
  });

  it("pushes nothing when the remote holds a push of this run the approved plan did not show, and names it in the next plan", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    recordNote(repo, "note", "first");
    const first = await publishEvidence(repo);
    // A publish stopped after git push landed never wrote published.json.
    unlinkSync(join(currentRun(repo).dir, "published.json"));
    recordNote(repo, "note", "second");
    const stale = planPublish(repo);
    expect(stale.previous).toBeUndefined();
    await expect((async () => publishEvidence(repo, { fingerprint: stale.fingerprint }))()).rejects.toThrow(
      `${stale.branch} on origin is at ${first.commit.slice(0, 10)}, an earlier push of this run that the plan ${stale.fingerprint} did not show, so nothing was pushed.`,
    );
    expect(git(bare, "rev-parse", `refs/heads/${stale.branch}`)).toBe(first.commit);
    const plan = planPublish(repo);
    expect(plan.previous).toBe(first.commit);
    const second = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(git(bare, "rev-parse", `${second.commit}^`)).toBe(first.commit);
  });

  it("needs a new approval when the commit it builds on changed since the plan", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    recordNote(repo, "note", "first");
    const plan = planPublish(repo);
    await publishEvidence(repo, { fingerprint: plan.fingerprint });
    await expect((async () => publishEvidence(repo, { fingerprint: plan.fingerprint }))()).rejects.toThrow(/changed since the plan/);
    expect(git(bare, "rev-list", "--count", `refs/heads/${plan.branch}`)).toBe("1");
  });
});

describe("what a publish pushes", () => {
  it("pushes each artifact byte for byte, whatever the repo's .gitattributes say", async () => {
    const repo = makeRepo({ ".gitattributes": "* text=auto\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    writeFileSync(join(repo, "drive.txt"), "line SHOWN\r\nline2\r\n");
    const art = recordArtifact(repo, { path: "drive.txt", label: "transcript" });
    const res = await publishEvidence(repo);
    // git would turn CRLF into LF for a path under `* text=auto`, so the pushed blob would be shorter.
    expect(git(bare, "rev-parse", `${res.commit}:${art.path}`)).toBe(git(repo, "hash-object", "--no-filters", join(currentRun(repo).dir, art.path)));
  });

  it("refuses an empty run and says how to record evidence", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    startRun(repo);
    expect(() => planPublish(repo)).toThrow(/has no evidence to publish/);
    await expect((async () => publishEvidence(repo))()).rejects.toThrow(/has no evidence to publish/);
    expect(git(bare, "for-each-ref")).toBe("");
  });
});

// The skill's order is: report with close, then publish. Close starts a new, empty run, so publish must
// still find the run that was just reported.
describe("publish right after report --close", () => {
  it("publishes the run the report closed while the new run is empty", async () => {
    const repo = makeRepo({ "shot.png": "png", ".gitignore": ".verify/\n" });
    fakeGitHub(repo);
    recordArtifact(repo, { path: "shot.png", label: "home page" });
    const closed = buildReport(repo, { close: true });
    expect(currentRunId(repo)).toBe(closed.next);

    const plan = planPublish(repo);
    expect(plan.runId).toBe(closed.run.runId);
    expect(plan.files).toEqual(["REPORT.md", "artifacts/01-home-page.png"]);
    const res = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(res.runId).toBe(closed.run.runId);
    expect(res.markdown).toBe(readFileSync(res.reportPath, "utf8"));
    expect(existsSync(join(closed.run.dir, "published.json"))).toBe(true);
  });

  it("publishes the new run once it has evidence", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    fakeGitHub(repo);
    recordNote(repo, "note", "old");
    const closed = buildReport(repo, { close: true });
    recordNote(repo, "note", "new");
    expect(planPublish(repo).runId).toBe(closed.next);
  });
});

describe("a cancelled publish", () => {
  it("stops git, pushes nothing, and keeps answering while the push runs", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const dir = tempDir("va-push-");
    // The fake ssh says it started and gives its pid, then waits for a go file before it talks to the
    // remote. So the test acts on events, not on timing: the push is in flight until the test says go.
    const shDir = dir.replace(/\\/g, "/");
    const bare = fakeGitHub(repo, {
      ssh: `(cat /proc/$$/winpid 2>/dev/null || echo $$) > "${shDir}/ssh.pid"\ntouch "${shDir}/started"\nn=0; while [ ! -f "${shDir}/go" ] && [ $n -lt 600 ]; do sleep 0.05; n=$((n+1)); done\nfor a; do last="$a"; done\ncd "$(dirname "$0")" && exec sh -c "$(printf %s "$last" | sed 's/^git-/git /')"\n`,
    });
    recordNote(repo, "note", "hello");
    const ac = new AbortController();
    let settled = false;
    const publish = withCancel(ac.signal, async () => publishEvidence(repo));
    publish.then(() => (settled = true), () => (settled = true));
    // Wait for the fake ssh to start, yielding to the event loop at least once. A publish that held the event
    // loop until git finished has settled by then, and its handlers have run, so settled says so.
    do await new Promise((r) => setTimeout(r, 20));
    while (!existsSync(join(dir, "started")));
    expect(settled, "publish settled before it could be cancelled, so it held the event loop while git ran").toBe(false);
    const pid = Number(readFileSync(join(dir, "ssh.pid"), "utf8"));
    ac.abort();
    await expect(publish).rejects.toBeInstanceOf(CommandCancelled);
    // git and the ssh it started are gone, so nothing can reach the remote once the ssh is let go. A killed
    // process can linger a moment until it is reaped, so wait for it to go.
    const gone = (): boolean => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    for (let i = 0; i < 200 && !gone(); i++) await new Promise((r) => setTimeout(r, 50));
    expect(gone()).toBe(true);
    writeFileSync(join(dir, "go"), "");
    expect(git(bare, "for-each-ref")).toBe("");
    expect(existsSync(join(currentRun(repo).dir, ".publish.lock"))).toBe(false);
  }, 60_000);
});
