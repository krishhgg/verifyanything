// publish builds each evidence commit with commit-tree and gives it no local ref, so when the fetch
// refspec does not cover verify-evidence/* (git clone --single-branch or --depth sets that), git gc
// prunes it. Publishing the run again must still add a commit on top of the earlier push, so earlier
// links keep working, and never call this repo's own push someone else's.
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { recordNote } from "../src/core/evidence.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

describe("publishing a run again after git gc", () => {
  it("fetches the commit it pushed before and builds on it", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    git(repo, "config", "remote.origin.fetch", "+refs/heads/main:refs/remotes/origin/main");
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    const first = await publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint });
    git(repo, "gc", "-q", "--prune=now");
    expect(() => git(repo, "cat-file", "-e", `${first.commit}^{commit}`)).toThrow();

    recordNote(repo, "note", "second pass");
    const plan = planPublish(repo);
    expect(plan.previous).toBe(first.commit);
    const again = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(again.status).toBe("updated");
    expect(again.previous).toBe(first.commit);
    expect(git(bare, "rev-parse", `${again.commit}^`)).toBe(first.commit);
  });

  it("still refuses to build on commits another repo pushed", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    await runAndRecord(repo, { command: "node -e 0", name: "unit" });
    const first = await publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint });
    // Someone else adds a commit to the branch.
    const other = git(bare, "commit-tree", `${first.commit}^{tree}`, "-p", first.commit, "-m", "elsewhere");
    git(bare, "update-ref", `refs/heads/${first.branch}`, other);
    recordNote(repo, "note", "second pass");
    await expect(publishEvidence(repo, { fingerprint: planPublish(repo).fingerprint })).rejects.toThrow(/has commits this repo did not push/);
  });
});
