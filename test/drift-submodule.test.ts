// A check can cover a submodule, such as vendor/lib. A bump changes the commit the superproject records
// for it. Git hides that change from `git diff` and `git status` when .gitmodules sets
// submodule.<name>.ignore=all or the config sets diff.ignoreSubmodules=all, and many repos set one to keep
// status quiet. va's own diffs must still see the bump, or drift calls the check in sync and affected
// skips it while the code under it changed.
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

/** An app with vendor/lib checked out at lib's first commit, and a synced check on vendor/lib. */
function appWithSubmodule(quiet: "gitmodules" | "config"): { app: string; lib: string } {
  const lib = makeRepo({ "lib.c": "v1\n" });
  writeFiles(lib, { "lib.c": "v2\n" });
  git(lib, "commit", "-qam", "v2");
  const app = makeRepo({ "README.md": "x\n" });
  git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
  git(`${app}/vendor/lib`, "checkout", "-q", "HEAD~1");
  // Stage the downgraded gitlink before setting submodule.<name>.ignore=all, since newer git skips ignored submodules in `git add -A`.
  git(app, "add", "vendor/lib");
  if (quiet === "gitmodules") git(app, "config", "-f", ".gitmodules", "submodule.vendor/lib.ignore", "all");
  else git(app, "config", "diff.ignoreSubmodules", "all");
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "add lib at v1");
  expect(git(app, "rev-parse", "HEAD:vendor/lib")).toBe(git(lib, "rev-parse", "HEAD~1"));
  upsertCheck(app, { id: "lib", lane: "unit", command: "true", covers: ["vendor/lib"], syncCommit: "HEAD" });
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "register lib check");
  return { app, lib };
}

function bump(app: string): void {
  git(`${app}/vendor/lib`, "checkout", "-q", "main");
}

describe.each(["gitmodules", "config"] as const)("a submodule bump with submodule changes hidden by %s", (quiet) => {
  it("is a change drift reports", () => {
    const { app } = appWithSubmodule(quiet);
    bump(app);
    git(app, "add", "--force", "vendor/lib");
    git(app, "commit", "-q", "-m", "bump lib to v2");
    expect(git(app, "diff", "--name-only", "HEAD~1", "HEAD")).toBe("");
    const item = verificationDrift(app).checks[0]!;
    expect(item).toMatchObject({ id: "lib", status: "needs-review", changedFiles: ["vendor/lib"] });
    expect(item.commits.map((c) => c.subject)).toEqual(["bump lib to v2"]);
  });

  it("selects the check in affected", () => {
    const { app } = appWithSubmodule(quiet);
    bump(app);
    git(app, "add", "--force", "vendor/lib");
    git(app, "commit", "-q", "-m", "bump lib to v2");
    const res = affectedChecks(app, "HEAD~1");
    expect(res.changed).toEqual(["vendor/lib"]);
    expect(res.affected.map((a) => a.check.id)).toEqual(["lib"]);
  });

  it("counts as an uncommitted change before it is committed", () => {
    const { app } = appWithSubmodule(quiet);
    bump(app);
    expect(verificationDrift(app).checks[0]).toMatchObject({ status: "uncommitted", changedFiles: ["vendor/lib"] });
    expect(affectedChecks(app, "HEAD").affected.map((a) => a.check.id)).toEqual(["lib"]);
  });
});

describe("a submodule with no ignore setting", () => {
  it("still reads in sync when nothing changed", () => {
    const lib = makeRepo({ "lib.c": "v1\n" });
    const app = makeRepo({ "README.md": "x\n" });
    git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
    git(app, "commit", "-q", "-m", "add lib");
    upsertCheck(app, { id: "lib", lane: "unit", command: "true", covers: ["vendor/lib"], syncCommit: "HEAD" });
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "register lib check");
    expect(verificationDrift(app).checks[0]).toMatchObject({ status: "in-sync" });
  });
});

// A build file inside a submodule's working tree does not change the commit the superproject records,
// and nothing in the superproject can commit it. It must not read as an uncommitted change to the
// submodule, or drift asks for a commit that cannot be made. An edit to a tracked file still counts.
describe("a submodule with files of its own that are not committed", () => {
  function synced(): string {
    const lib = makeRepo({ "lib.c": "v1\n" });
    const app = makeRepo({ "README.md": "x\n" });
    git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
    git(app, "commit", "-q", "-m", "add lib");
    upsertCheck(app, { id: "lib", lane: "unit", command: "true", covers: ["vendor/lib"], syncCommit: "HEAD" });
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "register lib check");
    return app;
  }

  it("reads in sync with an untracked build file in the submodule", () => {
    const app = synced();
    writeFiles(app, { "vendor/lib/lib.o": "obj\n" });
    expect(verificationDrift(app).checks[0]).toMatchObject({ status: "in-sync", changedFiles: [] });
    expect(affectedChecks(app, "HEAD").affected).toEqual([]);
  });

  it("still counts an edit to a tracked file in the submodule as uncommitted", () => {
    const app = synced();
    writeFiles(app, { "vendor/lib/lib.c": "v1 edited\n" });
    expect(verificationDrift(app).checks[0]).toMatchObject({ status: "uncommitted", changedFiles: ["vendor/lib"] });
    expect(affectedChecks(app, "HEAD").affected.map((a) => a.check.id)).toEqual(["lib"]);
  });
});
