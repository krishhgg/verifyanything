// Drift calls a check in sync when no covered file changed since its sync commit. Two cases made that
// answer wrong. A cover such as ** or **/*.json matches .verify/checks.json, which every sync rewrites, so
// the check could never reach in sync. And a check whose covers match no file at all, after a typo or a
// folder rename, was in sync forever, since nothing it names can change.
import { afterAll, describe, expect, it } from "vitest";
import { syncCheck, upsertCheck, verificationDrift, type DriftItem } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const driftOf = (repo: string, id: string): DriftItem => verificationDrift(repo).checks.find((c) => c.id === id)!;

function commitAll(repo: string, message: string): void {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
}

describe("drift and va's own state files", () => {
  it.each([["**/*.json"], ["**"], ["*.json"]])("reaches in sync for a check covering %s once the sync is committed", (cover) => {
    const repo = makeRepo({ "config/app.json": "{}\n" });
    upsertCheck(repo, { id: "config", lane: "rules", command: "true", covers: [cover], syncCommit: "HEAD" });
    commitAll(repo, "register config check");
    syncCheck(repo, "config");
    expect(driftOf(repo, "config").status).toBe("in-sync");
    commitAll(repo, "sync config check");
    expect(driftOf(repo, "config")).toMatchObject({ status: "in-sync", changedFiles: [] });
    syncCheck(repo, "config");
    commitAll(repo, "sync again");
    expect(driftOf(repo, "config")).toMatchObject({ status: "in-sync", changedFiles: [] });
  });

  it("still sees a change to a covered file next to the registry", () => {
    const repo = makeRepo({ "config/app.json": "{}\n" });
    upsertCheck(repo, { id: "config", lane: "rules", command: "true", covers: ["**/*.json"], syncCommit: "HEAD" });
    commitAll(repo, "register");
    writeFiles(repo, { "config/app.json": '{"a":1}\n' });
    commitAll(repo, "change config");
    expect(driftOf(repo, "config")).toMatchObject({ status: "needs-review", changedFiles: ["config/app.json"] });
  });
});

describe("drift for covers that match no file", () => {
  it("says so after a folder rename and a re-sync, instead of in sync forever", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    commitAll(repo, "register");
    git(repo, "mv", "src", "lib");
    git(repo, "commit", "-q", "-m", "move src to lib");
    expect(driftOf(repo, "unit")).toMatchObject({ status: "needs-review", changedFiles: ["src/a.ts"] });

    syncCheck(repo, "unit");
    commitAll(repo, "sync unit");
    writeFiles(repo, { "lib/a.ts": "changed\n" });
    commitAll(repo, "change lib");
    const d = driftOf(repo, "unit");
    expect(d.status).toBe("unknown");
    expect(d.reason).toBe(
      'No cover matches a file in the repo (src/**), so drift cannot see the code change. Fix the covers with `va checks add unit --covers <glob>` and the check\'s other flags, then rerun and sync it.',
    );
    expect(d.unmatchedCovers).toEqual(["src/**"]);
  });

  it("names a cover that matches nothing while the others still work", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**", "tset/**"], syncCommit: "HEAD" });
    commitAll(repo, "register");
    const d = driftOf(repo, "unit");
    expect(d.status).toBe("in-sync");
    expect(d.reason).toBe('no covered file changed since the sync commit. Cover "tset/**" matches no file in the repo.');
    expect(d.unmatchedCovers).toEqual(["tset/**"]);
  });

  it("leaves a check whose covers all match alone", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    commitAll(repo, "register");
    const d = driftOf(repo, "unit");
    expect(d).toMatchObject({ status: "in-sync", reason: "no covered file changed since the sync commit" });
    expect(d.unmatchedCovers).toBeUndefined();
  });
});
