// Drift calls a check in sync when no covered file changed since its sync commit. Two cases made that
// answer wrong. A cover such as ** or **/*.json matches .verify/checks.json, which every sync rewrites, so
// the check could never reach in sync. And a check whose covers match no file at all, after a typo or a
// folder rename, was in sync forever, since nothing it names can change.
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, recordFailFirst, syncCheck, upsertCheck, verificationDrift, type DriftItem } from "../src/core/checks.js";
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

// The skill has agents write and commit .verify/PROMISES.md, so a rules check over it is natural. Only the
// files va writes itself under .verify/ are left out of drift; a file people write there is code like any other.
describe("drift and files people write under .verify/", () => {
  const PROMISES = "| promise | check |\n| a | t |\n";

  function promisesCheck(): string {
    const repo = makeRepo({ ".verify/PROMISES.md": PROMISES, ".gitignore": ".verify/runs/\n" });
    upsertCheck(repo, { id: "promises", lane: "rules", command: "grep -q '| a | t |' .verify/PROMISES.md", covers: [".verify/PROMISES.md"], syncCommit: "HEAD" });
    expect(recordFailFirst(repo, "promises", { commit: git(repo, "rev-parse", "HEAD"), at: new Date().toISOString(), break: "row a names another check" })).toBe(true);
    commitAll(repo, "register promises");
    expect(driftOf(repo, "promises")).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
    return repo;
  }

  it("sees a committed change to .verify/PROMISES.md", () => {
    const repo = promisesCheck();
    writeFiles(repo, { ".verify/PROMISES.md": `${PROMISES}| b | not covered |\n` });
    commitAll(repo, "add a promise");
    expect(driftOf(repo, "promises")).toMatchObject({ status: "needs-review", changedFiles: [".verify/PROMISES.md"], failFirstOn: "older-code" });
    expect(affectedChecks(repo, "HEAD~1").affected.map((a) => a.check.id)).toEqual(["promises"]);
  });

  it("sees an uncommitted change to .verify/PROMISES.md", () => {
    const repo = promisesCheck();
    writeFiles(repo, { ".verify/PROMISES.md": `${PROMISES}| b | not covered |\n` });
    expect(driftOf(repo, "promises")).toMatchObject({ status: "uncommitted", changedFiles: [".verify/PROMISES.md"] });
  });

  it("still leaves out the registry and the plan va writes", () => {
    const repo = makeRepo({ "src/a.ts": "a\n", ".verify/PROMISES.md": PROMISES });
    upsertCheck(repo, { id: "all", lane: "rules", command: "true", covers: ["**"], syncCommit: "HEAD" });
    commitAll(repo, "register");
    writeFiles(repo, { ".verify/PLAN.md": "# plan\n", ".verify/plan.json": "{}\n" });
    syncCheck(repo, "all");
    commitAll(repo, "plan and sync");
    expect(driftOf(repo, "all")).toMatchObject({ status: "in-sync", changedFiles: [] });
  });

  it("calls a check that covers only va's own files unknown, and says why", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    const res = upsertCheck(repo, { id: "registry", lane: "rules", command: "true", covers: [".verify/checks.json"], syncCommit: "HEAD" });
    expect(res.warning).toContain(`Cover ".verify/checks.json" matches only files va writes itself`);
    commitAll(repo, "register");
    const d = driftOf(repo, "registry");
    expect(d.status).toBe("unknown");
    expect(d.reason).toContain(`Cover ".verify/checks.json" matches only files va writes itself`);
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
