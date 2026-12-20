// Property tests for affected checks and drift, on real git repos. The test applies random edits on a
// feature branch (modify, add, delete, rename; committed, staged, or left in the working tree) and keeps
// its own record of every path it touched. Both sides of a rename count as touched.
import fc from "fast-check";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, defaultBase, loadRegistry, saveRegistry, syncCheck, upsertCheck, verificationDrift, type DriftItem } from "../../src/core/checks.js";
import { matchesAny } from "../../src/core/glob.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS_SLOW ?? 20);
// Each run builds a real repo with a few dozen git calls, which a loaded machine slows a lot.
const PROPERTY_TIMEOUT = 300_000;

const EXISTING = ["src/a.ts", "src/sim/b.ts", "src/sim/c.ts", "docs/x.md", "test/a.test.ts", "lib/u v.js", "ünï/code.ts", "README.md"];
const ADDED = ["src/new.ts", "src/sim/new.ts", "docs/new.md", "other/new.txt"];
const moved = (p: string): string => p.replace(/([^/]+)$/, "moved-$1");
const PATTERNS = ["src/**", "src/sim/", "*.md", "docs/", "nothing/**", "src/a.ts", "moved-*", "lib/u v.js", "ünï/**", "**/*.test.ts", "main-only.txt", "other/*"];

type Stage = "committed" | "staged" | "unstaged";
const stage = fc.constantFrom<Stage>("committed", "staged", "unstaged");
const plan = fc.record({
  existing: fc.tuple(...EXISTING.map(() => fc.record({ kind: fc.constantFrom("none", "none", "modify", "delete", "rename"), stage }))),
  added: fc.tuple(...ADDED.map(() => fc.record({ add: fc.boolean(), stage }))),
  mainMovesOn: fc.boolean(),
  checks: fc.array(fc.array(fc.constantFrom(...PATTERNS), { maxLength: 3 }), { minLength: 1, maxLength: 5 }),
});

// A big file, so git sees an unchanged move as a rename.
const body = (p: string): string => Array.from({ length: 40 }, (_, i) => `${p} line ${i}`).join("\n") + "\n";

type Plan = typeof plan extends fc.Arbitrary<infer T> ? T : never;

function setUp(p: Plan): { repo: string; touched: Map<string, Stage> } {
  const repo = makeRepo(Object.fromEntries(EXISTING.map((f) => [f, body(f)])));
  p.checks.forEach((covers, i) => upsertCheck(repo, { id: `c${i}`, lane: "unit", command: "true", covers, syncCommit: "HEAD" }));
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "register checks");
  git(repo, "checkout", "-q", "-b", "feature");
  if (p.mainMovesOn) {
    // Commits on main after the branch point are not part of this change.
    git(repo, "checkout", "-q", "main");
    writeFileSync(join(repo, "main-only.txt"), "main\n");
    writeFileSync(join(repo, "src/a.ts"), "changed on main\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "main moves on");
    git(repo, "checkout", "-q", "feature");
  }

  const touched = new Map<string, Stage>();
  const write = (f: string, text: string): void => {
    mkdirSync(dirname(join(repo, f)), { recursive: true });
    writeFileSync(join(repo, f), text);
  };
  // Each stage edits the working tree, then stages exactly the paths it touched with one git add -A, which
  // records a modify, delete, or rename in the index as git add, git rm, or git mv would.
  for (const want of ["committed", "staged", "unstaged"] as const) {
    const paths: string[] = [];
    const touch = (f: string): void => {
      touched.set(f, want);
      paths.push(f);
    };
    p.existing.forEach(({ kind, stage: s }, i) => {
      const f = EXISTING[i]!;
      if (kind === "none" || s !== want) return;
      if (kind === "modify") write(f, readFileSync(join(repo, f), "utf8") + "edit\n");
      else if (kind === "delete") rmSync(join(repo, f));
      else {
        renameSync(join(repo, f), join(repo, moved(f)));
        touch(moved(f));
      }
      touch(f);
    });
    p.added.forEach(({ add, stage: s }, i) => {
      const f = ADDED[i]!;
      if (!add || s !== want) return;
      write(f, body(f));
      touch(f);
    });
    if (want === "unstaged" || paths.length === 0) continue;
    git(repo, "add", "-A", "--", ...paths);
    if (want === "committed") git(repo, "commit", "-q", "-m", "feature work");
  }
  return { repo, touched };
}

describe("affected checks", () => {
  it("selects every check whose covers match a touched file, and every check with empty covers", () => {
    fc.assert(
      fc.property(plan, (p) => {
        const { repo, touched } = setUp(p);
        const res = affectedChecks(repo, "main");
        expect(res.changed).toEqual([...touched.keys()].sort());
        expect(res.unmapped).toEqual(res.changed.filter((file) => p.checks.every((covers) => !covers.length || !matchesAny(file, covers))));
        const affected = new Map(res.affected.map((a) => [a.check.id, a.because]));
        expect(res.affected.length + res.unaffected.length).toBe(p.checks.length);
        p.checks.forEach((covers, i) => {
          const hits = [...touched.keys()].filter((f) => matchesAny(f, covers));
          const selected = covers.length === 0 || hits.length > 0;
          expect(affected.has(`c${i}`), `c${i} covers ${JSON.stringify(covers)}, touched ${JSON.stringify([...touched.keys()])}`).toBe(selected);
          if (covers.length && selected) for (const f of affected.get(`c${i}`)!) expect(hits).toContain(f);
        });
      }),
      { numRuns: RUNS },
    );
  }, PROPERTY_TIMEOUT);

  it("runs every check when the base shares no history with HEAD, as in a shallow clone", () => {
    const repo = makeRepo({ "src/sim/b.ts": body("b") });
    upsertCheck(repo, { id: "sim", lane: "unit", command: "true", covers: ["src/sim/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    git(repo, "checkout", "-q", "--orphan", "other");
    git(repo, "rm", "-rqf", ".");
    writeFileSync(join(repo, "z.txt"), "z\n");
    git(repo, "add", "z.txt");
    git(repo, "commit", "-q", "-m", "unrelated");
    git(repo, "checkout", "-q", "main");
    const res = affectedChecks(repo, "other");
    expect(res.affected.map((a) => a.check.id)).toEqual(["sim"]);
    expect(res.affected[0]!.because.join(" ")).toMatch(/no common history|every check runs/);
  });
});

describe("drift", () => {
  it("never calls a check in sync when a covered file changed since its sync commit", () => {
    fc.assert(
      fc.property(plan, (p) => {
        const { repo, touched } = setUp(p);
        const drift = verificationDrift(repo);
        p.checks.forEach((covers, i) => {
          const item = drift.checks.find((c) => c.id === `c${i}`)!;
          if (covers.length === 0) return expect(item.status).toBe("unknown");
          const hits = [...touched].filter(([f]) => matchesAny(f, covers));
          const committed = hits.some(([, s]) => s === "committed");
          // A check whose covers match no file in the repo cannot be called in sync: nothing it names can change.
          const files = git(repo, "ls-files", "-z", "--cached", "--others", "--exclude-standard").split("\0").filter(Boolean);
          const live = covers.some((c) => files.some((f) => matchesAny(f, [c])));
          const expected = committed ? "needs-review" : hits.length ? "uncommitted" : live ? "in-sync" : "unknown";
          expect(item.status, `c${i} covers ${JSON.stringify(covers)}, touched ${JSON.stringify([...touched])}`).toBe(expected);
          expect(item.changedFiles).toEqual(hits.map(([f]) => f).sort().slice(0, 30));
        });
      }),
      { numRuns: RUNS },
    );
  }, PROPERTY_TIMEOUT);
});

describe("affected checks, examples", () => {
  it("runs every check outside git, and refuses a base it cannot resolve", () => {
    const plain = makeRepo({ "a.txt": "a\n" }, { git: false });
    upsertCheck(plain, { id: "u", lane: "unit", command: "true", covers: ["src/**"] });
    expect(affectedChecks(plain)).toEqual({ changed: [], unmapped: [], fallback: "not a git repo, so every check runs", affected: [{ check: expect.objectContaining({ id: "u" }), because: ["not a git repo, so every check runs"] }], unaffected: [] });
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(() => affectedChecks(repo, "no-such-base")).toThrow('Could not resolve base "no-such-base".');
  });

  it("explains empty covers, caps the reasons at ten files, and ignores run evidence", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "all", lane: "unit", command: "true" });
    upsertCheck(repo, { id: "src", lane: "unit", command: "true", covers: ["src/**", ".verify/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "checks");
    git(repo, "checkout", "-q", "-b", "f");
    writeFiles(repo, Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/f${String(i).padStart(2, "0")}.ts`, "x\n"])));
    // A repo that does not ignore run evidence still never counts it as a change.
    rmSync(join(repo, ".verify", ".gitignore"));
    writeFiles(repo, { ".verify/runs/r1/entries/1.json": "{}\n" });
    const res = affectedChecks(repo, "main");
    expect(res.base).toBe("main");
    expect(res.changed).toEqual([".verify/.gitignore", ...Array.from({ length: 12 }, (_, i) => `src/f${String(i).padStart(2, "0")}.ts`)]);
    const by = new Map(res.affected.map((a) => [a.check.id, a.because]));
    expect(by.get("all")).toEqual(["always runs (no paths specified)"]);
    expect(by.get("src")).toEqual(res.changed.slice(0, 10));
    expect(res.unmapped).toEqual([]);
    const registry = loadRegistry(repo);
    saveRegistry(repo, { ...registry, checks: registry.checks.filter((c) => c.id !== "all") });
    expect(affectedChecks(repo, "main").unmapped).toEqual([]);
  });

  it("runs every check when there is no base branch, since committed work cannot be told from the base", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    git(repo, "branch", "-m", "trunk");
    upsertCheck(repo, { id: "src", lane: "unit", command: "true", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "checks");
    expect(defaultBase(repo)).toBeUndefined();
    expect(affectedChecks(repo)).toMatchObject({ base: undefined, changed: [], affected: [{ check: { id: "src" }, because: [expect.stringMatching(/^no base branch to compare with/)] }] });
    // Passing HEAD as the base selects by uncommitted changes only.
    expect(affectedChecks(repo, "HEAD")).toMatchObject({ base: "HEAD", changed: [], affected: [] });
    writeFiles(repo, { "src/a.ts": "b\n" });
    expect(affectedChecks(repo, "HEAD")).toMatchObject({ base: "HEAD", changed: ["src/a.ts"], affected: [{ because: ["src/a.ts"] }] });
  });

  it("picks the default base in order: origin/HEAD, origin/main, origin/master, main, master", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "branch", "-m", "trunk");
    const steps: [string, string][] = [
      ["master", "master"],
      ["main", "main"],
      ["refs/remotes/origin/master", "origin/master"],
      ["refs/remotes/origin/main", "origin/main"],
    ];
    expect(defaultBase(repo)).toBeUndefined();
    for (const [ref, want] of steps) {
      git(repo, "update-ref", ref.startsWith("refs/") ? ref : `refs/heads/${ref}`, "HEAD");
      expect(defaultBase(repo)).toBe(want);
    }
    git(repo, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    expect(defaultBase(repo)).toBe("origin/HEAD");
  });
});

describe("drift, examples", () => {
  it("says why a check's drift is unknown", () => {
    const plain = makeRepo({ "a.txt": "a\n" }, { git: false });
    upsertCheck(plain, { id: "u", lane: "unit", command: "true", covers: ["a.txt"] });
    expect(verificationDrift(plain).checks).toEqual([{ id: "u", lane: "unit", syncCommit: undefined, failFirst: "never", status: "unknown", reason: "not a git repository", changedFiles: [], commits: [] }]);

    const repo = makeRepo({ "a.txt": "a\n" });
    upsertCheck(repo, { id: "nosync", lane: "unit", command: "true", covers: ["a.txt"] });
    upsertCheck(repo, { id: "nocovers", lane: "unit", command: "true", syncCommit: "HEAD" });
    upsertCheck(repo, { id: "gone", lane: "unit", command: "true", covers: ["a.txt"] });
    const reg = loadRegistry(repo);
    reg.checks.find((c) => c.id === "gone")!.syncCommit = "0123456789abcdef0123456789abcdef01234567";
    reg.checks.find((c) => c.id === "nosync")!.failFirst = { at: "now", break: "x" };
    saveRegistry(repo, reg);
    const by = new Map(verificationDrift(repo).checks.map((c) => [c.id, c]));
    expect(by.get("nosync")).toMatchObject({ status: "unknown", failFirst: "seen", reason: "no sync commit recorded; confirm the check describes the code, then set one with `va checks sync`", changedFiles: [], commits: [] });
    expect(by.get("nocovers")).toMatchObject({ status: "unknown", failFirst: "never", reason: "the check lists no covered files, so drift cannot be computed", changedFiles: [], commits: [] });
    expect(by.get("gone")).toMatchObject({ status: "unknown", reason: "sync commit 0123456789ab is not in this clone. A squash merge or rebase leaves behind the commit the check was synced on, and a shallow clone may not have it. Rerun the check, then record a new sync commit with `va checks sync gone`.", changedFiles: [], commits: [] });
  });

  it("gives the reason, files, and commits for each status, and caps them", () => {
    const repo = makeRepo({ "src/a.ts": "a\n" });
    upsertCheck(repo, { id: "src", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "checks");
    syncCheck(repo, "src");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "sync");
    const at = (): DriftItem => verificationDrift(repo).checks[0]!;
    expect(at()).toMatchObject({ status: "in-sync", reason: "no covered file changed since the sync commit", changedFiles: [], commits: [] });

    writeFiles(repo, { "src/a.ts": "b\n" });
    expect(at()).toMatchObject({
      status: "uncommitted",
      reason: "1 covered file(s) have uncommitted changes. After committing, rerun the check and move its sync commit with `va checks sync src`.",
      changedFiles: ["src/a.ts"],
      commits: [],
    });

    const subjects: string[] = [];
    for (let i = 0; i < 22; i++) {
      writeFiles(repo, Object.fromEntries(Array.from({ length: 2 }, (_, j) => [`src/c${String(i * 2 + j).padStart(2, "0")}.ts`, `${i}\n`])));
      git(repo, "add", "-A");
      subjects.push(`change ${i}`);
      git(repo, "commit", "-q", "-m", `change ${i}`);
    }
    const d = at();
    expect(d.status).toBe("needs-review");
    expect(d.reason).toBe("45 covered file(s) changed in commits since the sync commit. Decide whether each change leaves the check describing the code, then rerun and re-sync.");
    expect(d.changedFiles).toHaveLength(30);
    expect(d.changedFiles[0]).toBe("src/a.ts");
    expect(d.commits.map((c) => c.subject)).toEqual(subjects.reverse().slice(0, 20));
  });

  it("checks the structure of every verify skill and its feature map", () => {
    const sections = "## Launch\n## Doctor\n### Drive the app\n# Evidence\n## Cleanup\n";
    const good = `---\nname: verify-x\ndescription: d\n---\n${sections}`;
    const feature = "# F\n## Sub-features\n## How to get to it\n## Driving it with a browser\n## Gotchas\n";
    const repo = makeRepo({
      ".agents/skills/verify-good/SKILL.md": good,
      ".agents/skills/verify-good/features/README.md": "- [A](./a.md)\n- [B](b.md#part)\n- [Deep](sub/c.md)\n",
      ".agents/skills/verify-good/features/a.md": feature,
      ".agents/skills/verify-good/features/b.md": feature,
      ".agents/skills/verify-good/features/notes.txt": "not a feature\n",
      ".agents/skills/verify-anything/SKILL.md": "broken on purpose\n",
      ".agents/skills/other/SKILL.md": "not a verify skill\n",
      ".agents/skills/verify-file.md": "a file, not a skill directory\n",
      ".cursor/skills/verify-nomd/notes.txt": "x\n",
      ".claude/skills/verify-bare/SKILL.md": "# Title\nNo frontmatter, no sections.\n",
      ".codex/skills/verify-noreadme/SKILL.md": good,
      ".codex/skills/verify-noreadme/features/x.md": feature,
      ".agents/skills/verify-links/SKILL.md": good,
      ".agents/skills/verify-links/features/README.md": "- [Gone](gone.md)\n- [Abs](/abs.md)\n",
      ".agents/skills/verify-links/features/orphan.md": "# Orphan\n## Gotchas\n",
    });
    const issues = verificationDrift(repo).featureMaps.map((f) => `${f.skill}: ${f.issue}`).sort();
    expect(issues).toEqual(
      [
        ".cursor/skills/verify-nomd: SKILL.md is missing",
        ".claude/skills/verify-bare: SKILL.md has no frontmatter with a name, so agents will not discover it",
        ...["Launch", "Doctor", "Drive", "Evidence", "Cleanup"].map((s) => `.claude/skills/verify-bare: SKILL.md has no ${s} section`),
        ".claude/skills/verify-bare: no features/ map",
        ".codex/skills/verify-noreadme: features/README.md index is missing",
        ".agents/skills/verify-links: features/orphan.md is not listed in features/README.md",
        ".agents/skills/verify-links: features/README.md links gone.md, which does not exist",
        ".agents/skills/verify-links: features/README.md links abs.md, which does not exist",
        ...["Sub-features", "How to get to it", "Driving it with"].map((h) => `.agents/skills/verify-links: features/orphan.md has no "${h}" section`),
      ].sort(),
    );
  });
});
