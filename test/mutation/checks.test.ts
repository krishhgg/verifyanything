// Rules from src/core/checks.ts that no test held until a mutation run planted breaks in them.
// docs/mutation.md lists the mutants each test kills and how to rerun the run.
import { readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  MAX_TIMEOUT_SECONDS,
  checkCovers,
  checkRegExp,
  checkTimeoutSeconds,
  getCheck,
  loadRegistry,
  recordFailFirst,
  removeCheck,
  runAndRecord,
  runChecksTogether,
  scratchCopyWarning,
  upsertCheck,
} from "../../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "../helpers.js";

afterAll(cleanupTemp);

/** A repo with a remote, so upsertCheck adds no scratch-copy warning and only the cover warnings are left. */
function repoWithRemote(files: Record<string, string>): string {
  const repo = makeRepo(files);
  git(repo, "remote", "add", "origin", "https://example.com/acme/app.git");
  return repo;
}

describe("a check's timeout", () => {
  it(`is a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}`, () => {
    expect(() => checkTimeoutSeconds(1)).not.toThrow();
    expect(() => checkTimeoutSeconds(MAX_TIMEOUT_SECONDS)).not.toThrow();
    for (const bad of [0, -5, MAX_TIMEOUT_SECONDS + 1]) {
      expect(() => checkTimeoutSeconds(bad), String(bad)).toThrow(`timeoutSeconds must be a whole number of seconds from 1 to ${MAX_TIMEOUT_SECONDS}.`);
    }
  });
});

describe("loading a hand-edited checks.json", () => {
  const load = (text: string): (() => unknown) => {
    const repo = makeRepo({ ".verify/checks.json": text });
    return () => loadRegistry(repo);
  };

  it("names a file with no checks list and says how to get the committed copy back", () => {
    expect(load('{"version": 1}\n')).toThrow(`has no "checks" list. Fix it, or put back the committed copy with: git checkout HEAD -- .verify/checks.json`);
    expect(load("null\n")).toThrow(`has no "checks" list.`);
  });

  it("names a check whose id is not a string", () => {
    expect(load(JSON.stringify({ version: 1, checks: [{ id: 5, lane: "unit", command: "true" }] }))).toThrow(`check 1 has no "id".`);
  });

  it("says covers is a list of globs when it is neither a list nor a string", () => {
    expect(load(JSON.stringify({ version: 1, checks: [{ id: "unit", lane: "unit", command: "true", covers: { src: true } }] }))).toThrow(
      `check "unit" has "covers": {"src":true}, which is not a list. Write it as a list of globs, such as "covers": ["src/**"].`,
    );
  });
});

describe("saving checks.json", () => {
  it("ends the file with a line break, as a hand edit in any editor leaves it", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true" });
    expect(readFileSync(join(repo, ".verify", "checks.json"), "utf8").endsWith("}\n")).toBe(true);
  });
});

describe("covers that can never match a repo path", () => {
  const files = { "src/a.ts": "a\n", "pages/[id].vue": "v\n" };
  const refusal = (repo: string, cover: string): string => {
    try {
      checkCovers(repo, [cover]);
    } catch (e) {
      return (e as Error).message;
    }
    return "accepted";
  };

  it("refuses a cover that is only spaces as empty", () => {
    expect(refusal(makeRepo(files), "   ")).toBe("A cover is empty. Remove it, or name the files the check is about, such as src/**.");
  });

  it("refuses a Windows drive path as outside the repo", () => {
    expect(refusal(makeRepo(files), "C:/work/other/**")).toBe('Cover "C:/work/other/**" is a path outside the repo, so it can never match a file in it. Covers are relative to the repo root, such as src/**.');
  });

  it("refuses an absolute path outside the repo, even one beside it whose name starts the same", () => {
    const repo = makeRepo(files);
    // The first folder of cwd's own path exists at the filesystem root (/ on the active drive), and not inside the repo.
    const fwd = repo.replace(/\\/g, "/");
    const top = process.cwd().replace(/\\/g, "/").replace(/^[A-Za-z]:/, "").split("/")[1]!;
    const outside = 'is a path outside the repo, so it can never match a file in it. Covers are relative to the repo root, such as src/**.';
    expect(refusal(repo, `/${top}/elsewhere/**`)).toBe(`Cover "/${top}/elsewhere/**" ${outside}`);
    expect(refusal(repo, `${repo}x/src/**`)).toBe(`Cover "${fwd}x/src/**" ${outside}`);
  });

  it("reads a leading / as the repo root when the repo has that folder", () => {
    const top = process.cwd().replace(/\\/g, "/").replace(/^[A-Za-z]:/, "").split("/")[1]!;
    const repo = makeRepo({ ...files, [`${top}/a.txt`]: "a\n" });
    expect(refusal(repo, `/${top}/**`)).toBe(`Cover "/${top}/**" starts with /. Covers are relative to the repo root: use "${top}/**".`);
    expect(refusal(repo, "//src/**")).toBe('Cover "//src/**" starts with /. Covers are relative to the repo root: use "src/**".');
    expect(refusal(repo, "/")).toBe('Cover "/" starts with /. Covers are relative to the repo root: use "**".');
  });

  it("names the relative glob for the repo's own absolute path", () => {
    const repo = makeRepo(files);
    const fwd = repo.replace(/\\/g, "/");
    expect(refusal(repo, `${repo}///src/**`)).toBe(`Cover "${fwd}///src/**" is an absolute path. Covers are relative to the repo root: use "src/**".`);
    expect(refusal(repo, `${repo}/`)).toBe(`Cover "${fwd}/" is an absolute path. Covers are relative to the repo root: use "**".`);
  });

  it("refuses ./././ as the repo folder itself", () => {
    expect(refusal(makeRepo(files), "./././")).toBe('Cover "./././" names the repo folder itself, which matches no file. Use "**" to cover every file.');
  });

  it("accepts a brace glob when one of its alternatives can match", () => {
    const repo = makeRepo(files);
    expect(refusal(repo, "{src,../other}/**")).toBe("accepted");
    expect(refusal(repo, "{src/**,.}")).toBe("accepted");
  });
});

describe("the warnings for covers that match no file", () => {
  it("lists none outside git, where it cannot list the files", () => {
    const dir = tempDir();
    writeFiles(dir, { "src/a.ts": "a\n" });
    expect(checkCovers(dir, ["lib/**"])).toEqual([]);
  });

  it("lists none when every cover matches a file", () => {
    expect(checkCovers(makeRepo({ "src/a.ts": "a\n" }), ["src/**"])).toEqual([]);
  });

  it("explains [ ] only when the cover's text names a file, also after a leading ./", () => {
    const repo = makeRepo({ "pages/[id].vue": "v\n", "lib/x.rs": "x\n" });
    expect(checkCovers(repo, ["././pages/[id].vue"])[0]).toBe(
      'Cover "././pages/[id].vue" matches no file in the repo. In a glob, [id] matches one character, not the text "[id]". To name the file pages/[id].vue, write "pages/[[]id].vue".',
    );
    expect(checkCovers(repo, ["lib/[ab].rs"])[0]).toBe('Cover "lib/[ab].rs" matches no file in the repo.');
  });
});

describe("registering a check", () => {
  const files = { "src/a.ts": "a\n" };

  it("refuses a lane va does not know", () => {
    expect(() => upsertCheck(makeRepo(files), { id: "x", lane: "fuzz" as never, command: "true" })).toThrow(/^Unknown lane "fuzz"\. Use one of: rules, e2e, unit, /);
  });

  it("refuses a command that is only spaces", () => {
    expect(() => upsertCheck(makeRepo(files), { id: "x", lane: "unit", command: "  " })).toThrow("A check needs a command.");
  });

  it("refuses an expect that is not a regular expression", () => {
    expect(() => upsertCheck(makeRepo(files), { id: "x", lane: "unit", command: "true", expect: "(" })).toThrow(/^expect is not a valid regular expression/);
  });

  it("refuses a sync commit git cannot resolve", () => {
    expect(() => upsertCheck(makeRepo(files), { id: "x", lane: "unit", command: "true", syncCommit: "no-such-ref" })).toThrow('Could not resolve sync commit "no-such-ref".');
  });

  it("keeps a check's description and proves when an update passes none, and replaces them when it passes new ones", () => {
    const repo = makeRepo(files);
    upsertCheck(repo, { id: "x", lane: "unit", command: "true", description: "first", proves: "one" });
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true" }).check).toMatchObject({ description: "first", proves: "one" });
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true", description: "second", proves: "two" }).check).toMatchObject({ description: "second", proves: "two" });
  });

  it("says whether it added the check or updated it", () => {
    const repo = makeRepo(files);
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true" }).created).toBe(true);
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true" }).created).toBe(false);
  });

  it("returns the cover warnings as lines, and none for an update that passes no covers", () => {
    const repo = repoWithRemote(files);
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true", covers: ["src/**"] }).warning).toBeUndefined();
    const warning = upsertCheck(repo, { id: "y", lane: "unit", command: "true", covers: ["scr/**"] }).warning!;
    expect(warning.split("\n")).toEqual([
      'Cover "scr/**" matches no file in the repo.',
      "Affected runs never select a check for a cover that matches nothing, and drift cannot see a change through it. A check whose covers all match nothing shows as unknown in drift. Fix the glob and register the check again, or ignore this if those files do not exist yet.",
    ]);
    expect(upsertCheck(repo, { id: "y", lane: "unit", command: "false" }).warning).toBeUndefined();
  });

  it("keeps the proof when the same expect is passed again, even if the proof ran with its own", () => {
    const repo = repoWithRemote(files);
    upsertCheck(repo, { id: "x", lane: "unit", command: "true", expect: "AssertionError" });
    recordFailFirst(repo, "x", { at: new Date().toISOString(), break: "a break", expect: "expected 1" });
    upsertCheck(repo, { id: "x", lane: "unit", command: "true", expect: "AssertionError" });
    expect(loadRegistry(repo).checks[0]!.failFirst?.break).toBe("a break");
  });

  it("sets a new expect on a check that has no proof yet", () => {
    const repo = repoWithRemote(files);
    upsertCheck(repo, { id: "x", lane: "unit", command: "true", expect: "first" });
    expect(upsertCheck(repo, { id: "x", lane: "unit", command: "true", expect: "second" }).check.expect).toBe("second");
  });
});

describe("the scratch-copy warning", () => {
  it("is decided by whole folders, so a folder whose name only starts with the temp folder's is not under it", () => {
    // Never created: the warning is decided from the path before anything is read.
    expect(scratchCopyWarning(`${tmpdir()}x/repo`)).toBeUndefined();
    expect(scratchCopyWarning(join(tmpdir(), "x", "repo"))).toMatch(/looks like a scratch copy/);
  });
});

describe("a check's expect", () => {
  it("reads ^ and $ at each line of the output, as grep does", () => {
    expect(checkRegExp("^FAIL$").test("RUN\nFAIL\ndone")).toBe(true);
  });
});

describe("recording a proof", () => {
  it("records it on the check named, not on the first one", () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "first", lane: "unit", command: "true" });
    upsertCheck(repo, { id: "second", lane: "unit", command: "true" });
    expect(recordFailFirst(repo, "second", { at: new Date().toISOString(), break: "a break" })).toBe(true);
    const checks = loadRegistry(repo).checks;
    expect(checks.find((c) => c.id === "first")!.failFirst).toBeUndefined();
    expect(checks.find((c) => c.id === "second")!.failFirst?.break).toBe("a break");
  });
});

describe("removing a check", () => {
  it("removes only the check named", () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "true" });
    upsertCheck(repo, { id: "b", lane: "unit", command: "true" });
    expect(removeCheck(repo, "a")).toBe(true);
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["b"]);
  });
});

describe("finding a check by id", () => {
  it("names the registry and how to list the checks when there is no such check", () => {
    expect(() => getCheck(makeRepo({ "a.txt": "a\n" }), "nope")).toThrow('No check "nope" in .verify/checks.json. List checks with `va checks`.');
  });

  it("refuses to run when given neither a command nor a check", async () => {
    await expect(runAndRecord(makeRepo({ "a.txt": "a\n" }), {})).rejects.toThrow("Pass a command or a registered check id.");
  });
});

describe("running affected checks together", () => {
  // A can-fail run that starts meanwhile reads this record: it names the run in its wait message, and it
  // waits until `until` before it calls the run stuck. So `until` must cover every check's own timeout.
  it("registers one run named for the checks, with time for all their timeouts", async () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    const a = upsertCheck(repo, { id: "a", lane: "unit", command: "true", timeoutSeconds: 300 }).check;
    const b = upsertCheck(repo, { id: "b", lane: "unit", command: "true" }).check;
    const dir = join(repo, ".verify", "can-fail.lock", "checks");
    const read = (): { what: string; until: string } => JSON.parse(readFileSync(join(dir, readdirSync(dir).find((n) => n.endsWith(".json"))!), "utf8"));
    const started = Date.now();
    const two = await runChecksTogether(repo, [a, b], async () => read());
    expect(two.what).toBe("2 affected checks");
    // 300 s and the default 600 s, 10 s more for each, and the minute every run gets.
    expect(Date.parse(two.until) - started).toBeGreaterThanOrEqual((300 + 600 + 20 + 60) * 1000 - 1000);
    expect(Date.parse(two.until) - started).toBeLessThan((300 + 600 + 20 + 60) * 1000 + 5000);
    expect((await runChecksTogether(repo, [a], async () => read())).what).toBe("1 affected check");
  });
});

describe("running a registered check", () => {
  it("says how long a repro run ran before it timed out", async () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "bug", lane: "unit", command: "sleep 5", reproduces: "the total is wrong", timeoutSeconds: 1 });
    expect((await runAndRecord(repo, { checkId: "bug" })).notReproduced).toBe("it timed out after 1s. Make it finish, or raise its timeout.");
  });

  it("judges only a failed repro run as the bug or not", async () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "plain", lane: "unit", command: "echo 'SyntaxError: Unexpected token'; exit 1" });
    expect((await runAndRecord(repo, { checkId: "plain" })).notReproduced).toBeUndefined();
    upsertCheck(repo, { id: "fixed", lane: "unit", command: "true", reproduces: "the total is wrong", expect: "total was \\d" });
    expect((await runAndRecord(repo, { checkId: "fixed" })).notReproduced).toBeUndefined();
  });

  it("names the run it started in only when that run was closed meanwhile", async () => {
    const repo = repoWithRemote({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "quick", lane: "unit", command: "true" });
    expect((await runAndRecord(repo, { checkId: "quick" })).startedIn).toBeUndefined();
  });
});
