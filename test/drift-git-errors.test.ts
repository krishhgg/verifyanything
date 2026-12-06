// When git cannot read the working tree, as when a submodule's git folder is gone or its HEAD names a
// missing object, `git status` and `git diff` exit 128. Drift and affected used to read that as "no
// uncommitted changes": drift called a check in sync and `va drift --strict` passed while a covered file
// held a change that broke the check, and affected ruled the check out. A failed git read is unknown, never
// clean.
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, allCurrent, recordFailFirst, runAndRecord, upsertCheck, verificationDrift, workingContent } from "../src/core/checks.js";
import { changedFilesSince, dirtyFiles, untrackedFiles, worktreeBlobs } from "../src/core/git.js";
import { surveyRepo } from "../src/core/survey.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** An app with a submodule and a check on src/** that is synced and proven on the committed code. */
function appWithCheck(): string {
  const lib = makeRepo({ "lib.c": "v1\n" });
  const app = makeRepo({ "src/a.txt": "good\n" });
  git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "vendor/lib");
  git(app, "commit", "-q", "-m", "add submodule");
  upsertCheck(app, { id: "t", lane: "unit", command: "grep -q good src/a.txt", covers: ["src/**"], syncCommit: "HEAD" });
  recordFailFirst(app, "t", { at: new Date().toISOString(), break: "edited src/a.txt" }, { content: workingContent(app, ["src/**"]) });
  git(app, "add", "-A");
  git(app, "commit", "-q", "-m", "register check");
  expect(verificationDrift(app).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
  return app;
}

const breaks = {
  "the submodule's git folder is gone": (app: string) => rmSync(join(app, ".git", "modules", "vendor", "lib"), { recursive: true, force: true }),
  "the submodule's HEAD names a missing object": (app: string) => writeFileSync(join(app, ".git", "modules", "vendor", "lib", "HEAD"), `${"0123456789".repeat(4)}\n`),
};

describe.each(Object.entries(breaks))("when %s, so git status fails", (_, breakGit) => {
  /** The app with git unable to read its working tree, and an uncommitted change that breaks the check. */
  function broken(): string {
    const app = appWithCheck();
    breakGit(app);
    writeFileSync(join(app, "src", "a.txt"), "bad\n");
    expect(spawnSync("git", ["status"], { cwd: app }).status).not.toBe(0);
    return app;
  }

  it("the git helpers throw an error that names the command and git's reason", () => {
    const app = broken();
    expect(() => dirtyFiles(app)).toThrow(/git status failed: .*(not a git repository|failed in submodule|bad object|unable to read)/);
    expect(() => worktreeBlobs(app)).toThrow(/git (diff|status|rev-parse) failed/);
    expect(() => changedFilesSince(app, "HEAD")).toThrow(/git status failed/);
  });

  it("drift calls the check unknown, says why, and --strict fails", () => {
    const app = broken();
    const d = verificationDrift(app);
    const item = d.checks[0]!;
    expect(item.status).toBe("unknown");
    expect(item.reason).toMatch(/git (status|diff) failed/);
    expect(item.failFirstOn).toBeUndefined();
    expect(allCurrent(d)).toBe(false);
    const r = va(app, "drift", "--strict");
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/^unknown +t \[unit\]/m);
    expect(r.out).not.toContain("in sync");
  });

  it("affected rules nothing out and says why", () => {
    const app = broken();
    const res = affectedChecks(app, "HEAD");
    expect(res.affected.map((a) => a.check.id)).toEqual(["t"]);
    expect(res.affected[0]!.because.join(" ")).toMatch(/git status failed.*every check runs/);
  });

  it("va run refuses to file a result under the commit it did not run on", async () => {
    const app = broken();
    await expect(runAndRecord(app, { checkId: "t" })).rejects.toThrow(/git status failed/);
  });

  it("the survey still runs and says the uncommitted count is unknown", () => {
    const app = broken();
    const s = surveyRepo(app);
    expect(s.git.dirtyFiles).toBeUndefined();
    expect(s.unknowns.join("\n")).toMatch(/git status failed/);
  });
});

describe("untracked files", () => {
  it("is an error, not an empty list, when git cannot list them", () => {
    const app = makeRepo({ "a.txt": "x\n" });
    // A corrupt index makes every listing fail.
    writeFileSync(join(app, ".git", "index"), "not an index");
    expect(() => untrackedFiles(app)).toThrow(/git ls-files failed: .*index/);
  });
});
