// Rules from the affected, drift, feature-map, and content-hash half of src/core/checks.ts that no test held
// until a mutation run planted breaks in them. docs/mutation.md lists the mutants each test kills.
import { chmodSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  affectedChecks,
  allCurrent,
  changedBetween,
  coveredContent,
  coveredFilesNow,
  recordFailFirst,
  syncCheck,
  type DriftItem,
  type DriftReport,
  upsertCheck,
  verificationDrift,
  workingContent,
} from "../../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "../helpers.js";

const locked: string[] = [];
afterAll(() => {
  for (const f of locked) chmodSync(f, 0o600);
  cleanupTemp();
});

/** A repo with a remote, so registering a check adds no scratch-copy warning. */
function repoWithRemote(files: Record<string, string>): string {
  const repo = makeRepo(files);
  git(repo, "remote", "add", "origin", "https://example.com/acme/app.git");
  return repo;
}

const commitAll = (repo: string, message: string): void => {
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", message);
};

const many = (prefix: string, n: number): Record<string, string> =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${String(i).padStart(2, "0")}.ts`, `${i}\n`]));

describe("affected checks when nothing can be ruled out", () => {
  it("runs every check and leaves none unaffected when HEAD is at the base", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n", "lib/b.ts": "b\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    const res = affectedChecks(repo);
    expect(res.affected.map((a) => a.check.id)).toEqual(["unit"]);
    expect(res.unaffected).toEqual([]);
  });
});

describe("va drift --strict", () => {
  const item = (over: Partial<DriftItem>): DriftItem => ({ id: "unit", lane: "unit", status: "in-sync", reason: "", changedFiles: [], commits: [], failFirst: "seen", failFirstOn: "current-code", ...over });
  const report = (checks: DriftItem[], featureMaps: DriftReport["featureMaps"] = []): DriftReport => ({ checks, featureMaps });

  // allCurrent's comment: every check in sync and seen failing on the current code, and no verify skill problems.
  it("passes only when every check is in sync, proven, and proven on the current code, with no skill problems", () => {
    expect(allCurrent(report([item({}), item({ id: "two" })]))).toBe(true);
    expect(allCurrent(report([item({})], [{ skill: ".claude/skills/verify-app", issue: "SKILL.md is missing" }]))).toBe(false);
    expect(allCurrent(report([item({}), item({ id: "two", status: "needs-review" })]))).toBe(false);
    expect(allCurrent(report([item({ failFirst: "never", failFirstOn: undefined })]))).toBe(false);
    expect(allCurrent(report([item({ failFirstOn: "older-code" })]))).toBe(false);
  });
});

describe("drift for covers that match no file", () => {
  it("names every dead cover, and lists no changed file or commit", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["scr/**", "lbi/**"], syncCommit: "HEAD" });
    expect(verificationDrift(repo).checks[0]).toMatchObject({
      status: "unknown",
      reason: "No cover matches a file in the repo (scr/**, lbi/**), so drift cannot see the code change. Fix the covers with `va checks add unit --covers <glob>` and the check's other flags, then rerun and sync it.",
      changedFiles: [],
      commits: [],
    });
  });

  it("names each dead cover beside a live one, and lists no changed file or commit", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**", "scr/**", "lbi/**"], syncCommit: "HEAD" });
    expect(verificationDrift(repo).checks[0]).toMatchObject({
      status: "in-sync",
      reason: 'no covered file changed since the sync commit. Cover "scr/**" matches no file in the repo. Cover "lbi/**" matches no file in the repo.',
      changedFiles: [],
      commits: [],
    });
  });
});

describe("drift after a squash merge", () => {
  /** Check unit, synced on a PR branch that main then squash-merged, so its sync commit is not in main's history. */
  function squashed(onBranch: Record<string, string> = {}): string {
    const repo = repoWithRemote({ "src/a.ts": "a\n", "lib/x.ts": "x\n" });
    git(repo, "checkout", "-q", "-b", "pr");
    writeFiles(repo, { "src/a.ts": "pr\n", ...onBranch });
    commitAll(repo, "pr");
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "checkout", "-q", "main");
    git(repo, "merge", "-q", "--squash", "pr");
    git(repo, "commit", "-q", "-m", "squash pr");
    return repo;
  }

  it("stays in sync when only a file the check does not cover has uncommitted changes", () => {
    const repo = squashed();
    writeFiles(repo, { "lib/x.ts": "changed\n" });
    expect(verificationDrift(repo).checks[0]!.status).toBe("in-sync");
  });

  it("says what to do about a covered file with uncommitted changes, and lists no commits", () => {
    const repo = squashed();
    writeFiles(repo, { "src/a.ts": "changed\n" });
    expect(verificationDrift(repo).checks[0]).toMatchObject({
      status: "uncommitted",
      reason: "1 covered file(s) have uncommitted changes. After committing, rerun the check and move its sync commit with `va checks sync unit`.",
      changedFiles: ["src/a.ts"],
      commits: [],
    });
  });

  it("lists at most 30 uncommitted files", () => {
    const repo = squashed();
    writeFiles(repo, many("src/new", 31));
    expect(verificationDrift(repo).checks[0]!.changedFiles).toHaveLength(30);
  });

  it("lists committed and uncommitted changes in one sorted list of at most 30, with no commits", () => {
    const repo = squashed();
    writeFiles(repo, many("src/m", 31));
    commitAll(repo, "more");
    writeFiles(repo, { "src/a.ts": "changed\n" });
    const item = verificationDrift(repo).checks[0]!;
    expect(item.status).toBe("needs-review");
    expect(item.commits).toEqual([]);
    expect(item.changedFiles).toEqual(["src/a.ts", ...Object.keys(many("src/m", 29))]);
  });
});

describe("drift with uncommitted files", () => {
  it("lists at most 30 of them", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    writeFiles(repo, many("src/new", 31));
    expect(verificationDrift(repo).checks[0]!.changedFiles).toHaveLength(30);
  });
});

describe("whether a proof ran on the current code", () => {
  it("is decided per check, so two proven checks on different files are both current", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n", "lib/b.ts": "b\n" });
    for (const [id, cover] of [["front", "src/**"], ["back", "lib/**"]] as const) {
      upsertCheck(repo, { id, lane: "unit", command: "true", covers: [cover], syncCommit: "HEAD" });
      recordFailFirst(repo, id, { at: new Date().toISOString(), break: "a break" });
    }
    expect(verificationDrift(repo).checks.map((c) => [c.id, c.failFirstOn])).toEqual([
      ["back", "current-code"],
      ["front", "current-code"],
    ]);
  });

  it("stays current after a new file the proof ran with is committed", () => {
    const repo = repoWithRemote({ "src/b.ts": "b\n" });
    writeFiles(repo, { "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    recordFailFirst(repo, "unit", { at: new Date().toISOString(), break: "a break" });
    commitAll(repo, "add a.ts");
    expect(verificationDrift(repo).checks[0]!.failFirstOn).toBe("current-code");
  });
});

// Root reads any file, and Windows has no mode bits to take away.
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("drift with covered files git cannot read", () => {
  /** A proven check on src/** with no sync commit, and these untracked files under src/ that nobody can read. */
  function unreadable(names: string[], sync: boolean): string {
    const repo = repoWithRemote({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"], ...(sync ? { syncCommit: "HEAD" } : {}) });
    recordFailFirst(repo, "unit", { at: new Date().toISOString(), break: "a break" });
    for (const name of names) {
      writeFiles(repo, { [`src/${name}`]: "data\n" });
      chmodSync(join(repo, "src", name), 0);
      locked.push(join(repo, "src", name));
    }
    return repo;
  }

  it("adds a period before naming them when the reason has none, and says their content", () => {
    const repo = unreadable(["u1.db", "u2.db"], false);
    expect(verificationDrift(repo).checks[0]!.reason).toBe(
      "no sync commit recorded; confirm the check describes the code, then set one with `va checks sync`. Git could not read src/u1.db, src/u2.db, so drift cannot tell whether their content changed since the proof.",
    );
  });

  it("names five files, and the first five and how many more past that", () => {
    const five = unreadable(["u1.db", "u2.db", "u3.db", "u4.db", "u5.db"], true);
    expect(verificationDrift(five).checks[0]!.reason).toMatch(/\. Git could not read src\/u1\.db, src\/u2\.db, src\/u3\.db, src\/u4\.db, src\/u5\.db, so drift/);
    const six = unreadable(["u1.db", "u2.db", "u3.db", "u4.db", "u5.db", "u6.db"], true);
    expect(verificationDrift(six).checks[0]!.reason).toMatch(/\(s\) have uncommitted changes\. After committing, rerun the check and move its sync commit with `va checks sync unit`\. Git could not read src\/u1\.db, src\/u2\.db, src\/u3\.db, src\/u4\.db, src\/u5\.db and 1 more, so drift/);
  });
});

const SECTIONS = "\n# Verify App\n\n## Launch\n## Doctor\n## Drive\n## Evidence\n## Cleanup\n";
const FEATURE = "# F\n\n## Sub-features\n## How to get to it (user POV)\n## Driving it with Playwright\n## Gotchas\n";
const issuesOf = (repo: string): string[] => verificationDrift(repo).featureMaps.map((f) => `${f.skill}: ${f.issue}`);

describe("a verify skill's frontmatter name", () => {
  const nameIssue = (skill: string): boolean => {
    const repo = makeRepo({ ".agents/skills/verify-app/SKILL.md": skill, ".agents/skills/verify-app/features/README.md": "# Map\n" });
    return issuesOf(repo).some((i) => i.includes("no frontmatter with a name"));
  };

  it("is read from frontmatter at the top of the file only", () => {
    expect(nameIssue(`Intro\n---\nname: verify-app\n---\n${SECTIONS}`)).toBe(true);
  });

  it("allows spaces after the --- lines, and a file that ends at the closing ---", () => {
    expect(nameIssue(`--- \nname: verify-app\n---\t\n${SECTIONS}`)).toBe(false);
    expect(nameIssue("---\nname: verify-app\n---")).toBe(false);
  });

  it("is missing when no line starts with name:, without crashing", () => {
    expect(nameIssue(`---\ndescription: Drive the app.\n---\n${SECTIONS}`)).toBe(true);
    expect(nameIssue(`---\nnickname: verify-app\n---\n${SECTIONS}`)).toBe(true);
  });

  it("reads a quoted name, and a quoted blank as no name", () => {
    expect(nameIssue(`---\nname: "verify-app"\n---\n${SECTIONS}`)).toBe(false);
    expect(nameIssue(`---\nname: " "\n---\n${SECTIONS}`)).toBe(true);
  });
});

describe("feature map links, in the forms Markdown reads", () => {
  const SKILL = `---\nname: verify-app\n---\n${SECTIONS}`;
  const mapIssues = (readme: string, features: string[]): string[] =>
    issuesOf(
      makeRepo({
        ".agents/skills/verify-app/SKILL.md": SKILL,
        ".agents/skills/verify-app/features/README.md": readme,
        ...Object.fromEntries(features.map((f) => [`.agents/skills/verify-app/features/${f}`, FEATURE])),
      }),
    );

  it("matches reference labels with spaces inside the brackets, and a definition with no space after the colon", () => {
    expect(mapIssues("[Search][ search ]\n[Cart][cart]\n\n[search]: search.md\n[cart]:cart.md\n", ["search.md", "cart.md"])).toEqual([]);
  });

  it("reads paths with spaces in angle brackets, inline and in a definition", () => {
    expect(mapIssues("[Search](<my search.md>)\n[Cart][c]\n\n[c]: <my cart.md>\n", ["my search.md", "my cart.md"])).toEqual([]);
  });

  it("uses the first definition of a label", () => {
    expect(mapIssues("[Search][s]\n\n[s]: search.md\n[s]: gone.md\n", ["search.md"])).toEqual([]);
  });

  it("reads a link title in double quotes after two spaces, in single quotes, or in parentheses, and a space before the )", () => {
    expect(mapIssues('[A](a.md  "Ay")\n[B](b.md \'Bee\')\n[C](c.md (Sea))\n[D](d.md "Dee" )\n', ["a.md", "b.md", "c.md", "d.md"])).toEqual([]);
  });

  it("leaves text in brackets that is not a link alone", () => {
    expect(mapIssues("- [ ] check the [TODO] list\n[Search](search.md)\n", ["search.md"])).toEqual([]);
  });

  it("leaves links to pictures and web pages out", () => {
    expect(mapIssues("[Search](search.md)\n![flow](diagram.png)\n[Guide](https://example.com/guide.md)\n", ["search.md"])).toEqual([]);
  });
});

describe("which verify skills are held to the e2e sections", () => {
  const FULL = `---\nname: verify-app\n---\n${SECTIONS}`;

  it("skips a skill a check in another lane names by its folder, and still checks one an e2e check names", () => {
    const repo = makeRepo({
      ".claude/skills/verify-pricing/SKILL.md": "---\nname: verify-pricing\n---\n# Pricing model\n",
      ".claude/skills/verify-shop/SKILL.md": "---\nname: verify-shop\n---\n# Shop\n",
    });
    upsertCheck(repo, { id: "model", lane: "formal", command: "true", skill: ".claude/skills/verify-pricing" });
    upsertCheck(repo, { id: "shop", lane: "e2e", command: "true", skill: ".claude/skills/verify-shop" });
    const issues = issuesOf(repo);
    expect(issues.filter((i) => i.includes("verify-pricing"))).toEqual([]);
    expect(issues).toContain(".claude/skills/verify-shop: SKILL.md has no Launch section");
  });
});

describe("the covered-content hashes", () => {
  it("are undefined for a check with no covers", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    expect(coveredContent(repo, "HEAD", [])).toBeUndefined();
    expect(workingContent(repo, [])).toBeUndefined();
    expect(coveredFilesNow(repo, [])).toBeUndefined();
  });

  it("list only the covered files, and never va's own state", () => {
    const repo = makeRepo({ "src/a.ts": "a\n", "lib/b.ts": "b\n", ".verify/checks.json": '{"version":1,"checks":[]}\n' });
    expect(coveredFilesNow(repo, ["src/**"])!.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(coveredFilesNow(repo, ["**"])!.map((f) => f.path).sort()).toEqual(["lib/b.ts", "src/a.ts"]);
  });

  it("report the changed paths in sorted order", () => {
    const f = (path: string, id: string): { path: string; mode: string; id: string } => ({ path, mode: "100644", id });
    expect(changedBetween([f("src/b.ts", "1")], [f("src/a.ts", "2")])).toEqual(["src/a.ts", "src/b.ts"]);
  });
});

describe("syncing a check", () => {
  it("names a ref git cannot resolve", () => {
    const repo = repoWithRemote({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "true", covers: ["src/**"] });
    expect(() => syncCheck(repo, "unit", "no-such-ref")).toThrow('Could not resolve "no-such-ref".');
  });
});
