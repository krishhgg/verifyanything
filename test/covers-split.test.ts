// `va checks add --covers` takes a comma list, so `--covers 'a/**,b/**'` is two globs. A brace glob such
// as `src/**/*.{ts,tsx}` has commas of its own. Splitting on those stored two dead halves, so the check
// was never affected and drift called it in sync forever. Covers that can never match a repo path, or
// that match no file, used to be stored without a word, with the same result.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { splitGlobList } from "../src/core/glob.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const coversOf = (repo: string, id: string): string[] => loadRegistry(repo).checks.find((c) => c.id === id)!.covers;

describe("splitGlobList", () => {
  it.each([
    ["src/**/*.{ts,tsx}", ["src/**/*.{ts,tsx}"]],
    ["src/{api,web}/**", ["src/{api,web}/**"]],
    ["a/**,b/**", ["a/**", "b/**"]],
    [" a/** , b/** ,", ["a/**", "b/**"]],
    ["{a,{b,c}}/**,d", ["{a,{b,c}}/**", "d"]],
    ["x/[,]y,z", ["x/[,]y", "z"]],
    ["x/[!,]y,z", ["x/[!,]y", "z"]],
    ["x/[]],y", ["x/[]]", "y"]],
    // An unclosed { or [ is plain text, so the comma after it still splits.
    ["src/{a,b", ["src/{a", "b"]],
    ["src/[a,b", ["src/[a", "b"]],
    ["src/[a/,b]", ["src/[a/", "b]"]],
  ])("%j is %j", (list, globs) => {
    expect(splitGlobList(list)).toEqual(globs);
  });
});

describe("va checks add --covers with a brace glob", () => {
  it("keeps commas inside {} in the glob and still splits a comma list", () => {
    const repo = makeRepo({ "src/api/a.ts": "a\n", "src/web/b.tsx": "b\n", "test/a.test.ts": "t\n" });
    expect(va(repo, "checks", "add", "ui", "--lane", "unit", "--covers", "src/**/*.{ts,tsx}", "--", "true").code).toBe(0);
    expect(va(repo, "checks", "add", "api", "--lane", "unit", "--covers", "src/{api,web}/**", "--", "true").code).toBe(0);
    expect(va(repo, "checks", "add", "both", "--lane", "unit", "--covers", "src/**/*.{ts,tsx}, test/**", "--covers", "*.{md,json}", "--", "true").code).toBe(0);
    expect(coversOf(repo, "ui")).toEqual(["src/**/*.{ts,tsx}"]);
    expect(coversOf(repo, "api")).toEqual(["src/{api,web}/**"]);
    expect(coversOf(repo, "both")).toEqual(["src/**/*.{ts,tsx}", "test/**", "*.{md,json}"]);
  });

  it("selects the check in va affected and flags it in va drift when a covered file changes", () => {
    const repo = makeRepo({ "src/api/a.ts": "a\n", "src/web/b.tsx": "b\n" });
    va(repo, "checks", "add", "ui", "--lane", "unit", "--covers", "src/**/*.{ts,tsx}", "--sync", "--", "true");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    git(repo, "checkout", "-q", "-b", "feat");
    writeFiles(repo, { "src/web/b.tsx": "changed\n" });
    git(repo, "commit", "-qam", "change b");

    const affected = va(repo, "affected", "--base", "main", "--json");
    expect(JSON.parse(affected.out).affected.map((a: { check: { id: string } }) => a.check.id)).toEqual(["ui"]);
    const drift = va(repo, "drift", "--json");
    expect(JSON.parse(drift.out).checks[0]).toMatchObject({ id: "ui", status: "needs-review", changedFiles: ["src/web/b.tsx"] });
  });
});

describe("covers checked when a check is registered", () => {
  const files = { "src/a.ts": "a\n", "pages/[id].vue": "v\n", "lib/b.ts": "b\n" };

  it.each([
    ["/src/**", /Cover "\/src\/\*\*" starts with \/\. Covers are relative to the repo root: use "src\/\*\*"\./],
    ["../other/**", /Cover "\.\.\/other\/\*\*" points outside the repo/],
    [".", /Cover "\." names the repo folder itself, which matches no file\. Use "\*\*" to cover every file\./],
    ["./", /Cover "\.\/" names the repo folder itself/],
    ["", /A cover is empty/],
  ])("refuses %j, which can never match a repo path", (cover, message) => {
    const repo = makeRepo(files);
    expect(() => upsertCheck(repo, { id: "x", lane: "unit", command: "true", covers: ["src/**", cover] })).toThrow(message);
    expect(loadRegistry(repo).checks).toEqual([]);
  });

  it("refuses an absolute path and names the repo-relative glob to use instead", () => {
    const repo = makeRepo(files);
    expect(() => upsertCheck(repo, { id: "x", lane: "unit", command: "true", covers: [join(repo, "src", "**")] })).toThrow(
      `Cover "${join(repo, "src", "**").replace(/\\/g, "/")}" is an absolute path. Covers are relative to the repo root: use "src/**".`,
    );
    expect(() => upsertCheck(repo, { id: "x", lane: "unit", command: "true", covers: ["/elsewhere/src/**"] })).toThrow(/starts with \//);
  });

  it("warns about a cover that matches no file, and says how to name a file with [ ] in it", () => {
    const repo = makeRepo(files);
    const res = upsertCheck(repo, { id: "route", lane: "unit", command: "true", covers: ["pages/[id].vue", "scr/**", "lib/**"] });
    expect(res.check.covers).toEqual(["pages/[id].vue", "scr/**", "lib/**"]);
    expect(res.warning).toContain(`Cover "pages/[id].vue" matches no file in the repo. In a glob, [id] matches one character, not the text "[id]". To name the file pages/[id].vue, write "pages/[[]id].vue".`);
    expect(res.warning).toContain(`Cover "scr/**" matches no file in the repo.`);
    expect(res.warning).not.toContain("lib/**");
  });

  it("warns about an unclosed brace, which reads as plain text", () => {
    const repo = makeRepo(files);
    const res = upsertCheck(repo, { id: "half", lane: "unit", command: "true", covers: ["src/**/*.{ts"] });
    expect(res.warning).toContain(`Cover "src/**/*.{ts" matches no file in the repo. Its { has no closing }, so the braces are read as plain text.`);
  });

  it("says nothing when every cover matches a file, and the escaped route file is selected", () => {
    const repo = makeRepo(files);
    const res = upsertCheck(repo, { id: "route", lane: "unit", command: "true", covers: ["pages/[[]id].vue", "src/**"] });
    expect(res.warning ?? "").not.toMatch(/matches no file/);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    writeFiles(repo, { "pages/[id].vue": "changed\n" });
    expect(affectedChecks(repo).affected.map((a) => a.check.id)).toEqual(["route"]);
  });

  it("prints the warning from the CLI", () => {
    const repo = makeRepo(files);
    const r = va(repo, "checks", "add", "typo", "--lane", "unit", "--covers", "scr/**", "--", "true");
    expect(r.code).toBe(0);
    expect(r.out + r.err).toContain(`Cover "scr/**" matches no file in the repo.`);
  });

  it("checks only the covers an update passes, so an update without --covers stays quiet", () => {
    const repo = makeRepo(files);
    upsertCheck(repo, { id: "typo", lane: "unit", command: "true", covers: ["scr/**"] });
    expect(upsertCheck(repo, { id: "typo", lane: "unit", command: "false" }).warning ?? "").not.toMatch(/matches no file/);
    expect(verificationDrift(repo).checks[0]!.id).toBe("typo");
  });
});
