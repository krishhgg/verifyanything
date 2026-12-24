// .verify/checks.json is meant to be edited by hand (references/maintain.md says so), so a check may
// arrive without covers, with covers as a string, or the file may not parse. A missing covers means the
// check always runs, as CheckDef documents. Anything else must name the file, the check, and the fix,
// never crash with a TypeError from deep inside affected or drift.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, loadRegistry, recordFailFirst, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const registry = (checks: unknown): Record<string, string> => ({ ".verify/checks.json": JSON.stringify({ version: 1, checks }, null, 2) + "\n", "src/a.ts": "a\n" });

describe("loading .verify/checks.json", () => {
  it("always selects a check with no covers without claiming it covers every file", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    expect(loadRegistry(repo).checks[0]!.covers).toEqual([]);
    writeFiles(repo, { "src/a.ts": "changed\n" });
    expect(affectedChecks(repo, "HEAD")).toMatchObject({ unmapped: ["src/a.ts"], affected: [{ check: { id: "unit" }, because: ["always runs (no paths specified)"] }] });
    git(repo, "commit", "-qam", "change");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ id: "unit", status: "unknown" });
  });

  it("lists and runs a check with no covers from the CLI", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    const list = va(repo, "checks");
    expect(list.code, list.err).toBe(0);
    expect(list.out).toContain("unit");
    const run = va(repo, "affected", "--run");
    expect(run.code, run.err).toBe(0);
    expect(run.out).toMatch(/pass\s+unit/);
  });

  it("names the file, the check, and the fix when covers is not a list", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: "src/**" }]));
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file}: check "unit" has "covers": "src/**", which is not a list. Write it as "covers": ["src/**"].`);
    const r = va(repo, "affected");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`check "unit" has "covers": "src/**", which is not a list.`);
    expect(r.err).not.toMatch(/is not a function|Cannot read/);
  });

  it("names a cover that is not a string", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: ["src/**", 3] }]));
    expect(() => loadRegistry(repo)).toThrow(`check "unit" has a cover that is not a string: 3. Each cover is a glob in quotes, such as "src/**".`);
  });

  it.each([
    [{ lane: "unit", command: "true" }, `check 1 has no "id"`],
    [{ id: "unit", lane: "unit" }, `check "unit" has no "command"`],
    ["unit", `check 1 is not an object`],
  ])("names a check that is missing what every check needs: %j", (check, message) => {
    const repo = makeRepo(registry([check]));
    expect(() => loadRegistry(repo)).toThrow(message);
  });

  it("says which file is not valid JSON and how to get it back", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true" }]));
    writeFiles(repo, { ".verify/checks.json": '{"version":1,"checks":[\n' });
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file} is not valid JSON`);
    const r = va(repo, "checks");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`${file} is not valid JSON`);
    expect(r.err).toContain("Fix it, or put back the committed copy with: git checkout HEAD -- .verify/checks.json");
  });
});

// Every field is checked when the file is read, so a hand edit or a merge that kept both sides of a
// conflict gets an error that names the check, the field, and the fix, never a TypeError later or a
// verdict about the wrong check.
describe("each field of a check in .verify/checks.json", () => {
  const file = (repo: string): string => join(repo, ".verify", "checks.json");
  const bare = (r: { err: string }): void => expect(r.err).not.toMatch(/is not a function|Cannot read|is not iterable/);

  it("refuses two checks with one id, and runs neither", () => {
    const repo = makeRepo(
      registry([
        { id: "unit", lane: "unit", command: "echo first-passes", covers: ["src/**"] },
        { id: "unit", lane: "unit", command: "echo second-fails; exit 1", covers: ["src/**"] },
      ]),
    );
    expect(() => loadRegistry(repo)).toThrow(`${file(repo)}: checks 1 and 2 both have the id "unit"`);
    writeFiles(repo, { "src/a.ts": "changed\n" });
    const r = va(repo, "affected", "--base", "HEAD", "--run");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`checks 1 and 2 both have the id "unit"`);
    expect(r.out).not.toContain("pass");
  });

  it.each([["HEAD"], ["main"], ["origin/main"], ["403766a"], [1234567]])("refuses a syncCommit that is not a full commit id: %j", (value) => {
    const repo = makeRepo(registry([{ id: "t", lane: "unit", command: "true", covers: ["src/**"], syncCommit: value }]));
    const message = `${file(repo)}: check "t" has "syncCommit": ${JSON.stringify(value)}, which is not a commit id.`;
    expect(() => loadRegistry(repo)).toThrow(message);
    const r = va(repo, "drift");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
    bare(r);
  });

  it("reads a full commit id as the sync commit", () => {
    const repo = makeRepo(registry([{ id: "t", lane: "unit", command: "true", covers: ["src/**"] }]));
    const head = git(repo, "rev-parse", "HEAD");
    writeFiles(repo, registry([{ id: "t", lane: "unit", command: "true", covers: ["src/**"], syncCommit: head }]));
    expect(loadRegistry(repo).checks[0]!.syncCommit).toBe(head);
  });

  it.each([
    ["lane", 3, `has "lane": 3. Use one of: rules, e2e, unit,`],
    ["lane", "unti", `has "lane": "unti". Use one of: rules, e2e, unit,`],
    ["lane", undefined, `has no "lane". Use one of: rules, e2e, unit,`],
    ["skill", ["docs"], `has "skill": ["docs"], which is not text.`],
    ["skill", 1, `has "skill": 1, which is not text.`],
    ["proves", { en: "x" }, `has "proves": {"en":"x"}, which is not text.`],
    ["reproduces", 1, `has "reproduces": 1, which is not text.`],
    ["description", false, `has "description": false, which is not text.`],
    ["syncContent", 5, `has "syncContent": 5, which is not text.`],
    ["command", "  ", `has an empty "command".`],
  ])("names %s when it holds %j", (field, value, message) => {
    const check: Record<string, unknown> = { id: "t", lane: "unit", command: "exit 1", covers: ["src/**"], [field]: value };
    if (value === undefined) delete check[field];
    const repo = makeRepo(registry([check]));
    expect(() => loadRegistry(repo)).toThrow(`${file(repo)}: check "t" ${message}`);
    for (const args of [["checks"], ["drift"], ["run", "--check", "t"]]) {
      const r = va(repo, ...args);
      expect(r.code, args.join(" ")).toBe(1);
      expect(r.err, args.join(" ")).toContain(`check "t" ${message}`);
      bare(r);
    }
    // va run refused before it ran the command, so no run holds the bad value for the report to trip on.
    bare(va(repo, "report"));
  });

  it("refuses an expect that is not a regular expression before any check runs", () => {
    const repo = makeRepo(
      registry([
        { id: "bug", lane: "unit", command: "echo ran > bug-ran.txt; exit 1", covers: ["src/**"], reproduces: "a is wrong", expect: "(" },
        { id: "unit", lane: "unit", command: "true", covers: ["src/**"] },
      ]),
    );
    expect(() => loadRegistry(repo)).toThrow(`${file(repo)}: check "bug" has "expect": "(", which is not a valid regular expression`);
    writeFiles(repo, { "src/a.ts": "changed\n" });
    const r = va(repo, "affected", "--base", "HEAD", "--run");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`check "bug" has "expect": "(", which is not a valid regular expression`);
    expect(existsSync(join(repo, "bug-ran.txt"))).toBe(false);
  });

  it.each([
    ["yes", `has "failFirst": "yes", which is not a proof record.`],
    [{ at: "2026-12-01T00:00:00.000Z", break: "b", commit: "HEAD" }, `has "failFirst" with "commit": "HEAD", which is not a commit id.`],
    [{ at: "2026-12-01T00:00:00.000Z", break: "b", times: "3" }, `has "failFirst" with "times": "3", which is not a whole number of runs.`],
    [{ at: "2026-12-01T00:00:00.000Z", break: 7 }, `has "failFirst" with "break": 7, which is not text.`],
    [{ at: "2026-12-01T00:00:00.000Z", break: "b", content: 5 }, `has "failFirst" with "content": 5, which is not text.`],
  ])("names a proof record va did not write: %j", (failFirst, message) => {
    const repo = makeRepo(registry([{ id: "t", lane: "unit", command: "true", covers: ["src/**"], failFirst }]));
    expect(() => loadRegistry(repo)).toThrow(`${file(repo)}: check "t" ${message}`);
    expect(() => loadRegistry(repo)).toThrow("va can-fail --check t");
  });

  it("refuses a registry in a version this va does not read", () => {
    const repo = makeRepo({ ".verify/checks.json": JSON.stringify({ version: 2, checks: [] }), "src/a.ts": "a\n" });
    expect(() => loadRegistry(repo)).toThrow(`${file(repo)} has "version": 2, and this va reads version 1.`);
  });

  it("reads back every field va writes", () => {
    const repo = makeRepo(registry([]));
    upsertCheck(repo, {
      id: "t",
      lane: "unit",
      command: "grep -q a src/a.ts",
      description: "d",
      covers: ["src/**"],
      proves: "p",
      skill: ".agents/skills/verify-x/SKILL.md",
      timeoutSeconds: 30,
      expect: "^fail",
      reproduces: "a is wrong",
      syncCommit: "HEAD",
    });
    expect(recordFailFirst(repo, "t", { commit: git(repo, "rev-parse", "HEAD"), at: new Date().toISOString(), break: "the current code", fix: "f", expect: "^fail", crash: "c", times: 3 })).toBe(true);
    const saved = JSON.parse(readFileSync(file(repo), "utf8")) as { checks: unknown[] };
    expect(loadRegistry(repo).checks).toEqual(saved.checks);
  });
});

// The loader checked each cover only for size, so a checks.json written by hand or committed by someone
// else could hold a cover `va checks add` refuses. affected then left the check out with no word and passed,
// while `va run --check` failed.
describe("a cover in checks.json that can never match a file", () => {
  it.each([
    ["/src/**", 'starts with /. Covers are relative to the repo root: use "src/**"'],
    ["", "A cover is empty"],
    ["../other/**", "points outside the repo with .."],
    ["./", "names the repo folder itself"],
  ])("refuses %j and names the fix", (cover, says) => {
    const repo = makeRepo({ ...registry([{ id: "unit", lane: "unit", command: "grep -q x=1 src/a.ts", covers: [cover] }]), "src/a.ts": "x=1\n" });
    expect(() => loadRegistry(repo)).toThrow('check "unit": ');
    expect(() => loadRegistry(repo)).toThrow(says);
    writeFiles(repo, { "src/a.ts": "x=2\n" });
    const r = va(repo, "affected", "--run");
    expect(r.code).toBe(1);
    expect(r.err).toContain(says);
    // va checks add loads the same file first, so only an edit to the file can fix it.
    expect(r.err).toContain("Fix the cover in .verify/checks.json");
    expect(r.err).not.toContain("va checks add");
  });

  it("shows control characters in the cover as escapes", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: ["/\u001b[8mHIDDEN\u202e/**"] }]));
    let said = "";
    try {
      loadRegistry(repo);
    } catch (e) {
      said = (e as Error).message;
    }
    expect(said).toContain("starts with /");
    expect(said).not.toMatch(/[\u001b\u202e]/);
    expect(said).toContain("\\u001b[8mHIDDEN");
  });
});

// Mid-merge, `git checkout -- <path>` restores from the index, which holds the conflicting sides, so git
// refuses ("is unmerged"). A conflict is the usual way checks.json stops being valid JSON.
describe("checks.json with merge conflict markers", () => {
  it("says to resolve the markers, and names a restore command that works mid-merge", () => {
    const repo = makeRepo({ "a.txt": "x\n" });
    upsertCheck(repo, { id: "b", lane: "unit", command: "true", covers: [] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "checkout", "-q", "-b", "one");
    upsertCheck(repo, { id: "c", lane: "unit", command: "echo one", covers: [] });
    git(repo, "commit", "-q", "-a", "-m", "one");
    git(repo, "checkout", "-q", "-");
    upsertCheck(repo, { id: "c", lane: "unit", command: "echo two", covers: [] });
    git(repo, "commit", "-q", "-a", "-m", "two");
    expect(spawnSync("git", ["merge", "one"], { cwd: repo }).status).not.toBe(0);
    expect(() => loadRegistry(repo)).toThrow(/has merge conflict markers\. Keep the checks from both sides/);
    const said = (() => {
      try {
        loadRegistry(repo);
      } catch (e) {
        return (e as Error).message;
      }
    })()!;
    const restore = /put back the committed copy with: (git .*)$/.exec(said)![1]!.split(" ");
    expect(spawnSync(restore[0]!, restore.slice(1), { cwd: repo }).status).toBe(0);
    expect(loadRegistry(repo).checks.map((c) => c.command)).toEqual(["true", "echo two"]);
  });
});
