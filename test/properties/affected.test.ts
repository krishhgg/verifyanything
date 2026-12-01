// Property tests for affected checks and drift, on real git repos. The test applies random edits on a
// feature branch (modify, add, delete, rename; committed, staged, or left in the working tree) and keeps
// its own record of every path it touched. Both sides of a rename count as touched.
import fc from "fast-check";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { affectedChecks, upsertCheck, verificationDrift } from "../../src/core/checks.js";
import { matchesAny } from "../../src/core/glob.js";
import { cleanupTemp, git, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS_SLOW ?? 20);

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
  for (const want of ["committed", "staged", "unstaged"] as const) {
    p.existing.forEach(({ kind, stage: s }, i) => {
      const f = EXISTING[i]!;
      if (kind === "none" || s !== want) return;
      if (kind === "modify") {
        write(f, readFileSync(join(repo, f), "utf8") + "edit\n");
        if (s !== "unstaged") git(repo, "add", "--", f);
      } else if (kind === "delete") {
        if (s === "unstaged") rmSync(join(repo, f));
        else git(repo, "rm", "-q", "--", f);
      } else {
        if (s === "unstaged") renameSync(join(repo, f), join(repo, moved(f)));
        else git(repo, "mv", "--", f, moved(f));
        touched.set(moved(f), s);
      }
      touched.set(f, s);
    });
    p.added.forEach(({ add, stage: s }, i) => {
      const f = ADDED[i]!;
      if (!add || s !== want) return;
      write(f, body(f));
      if (s !== "unstaged") git(repo, "add", "--", f);
      touched.set(f, s);
    });
    if (want === "committed" && git(repo, "diff", "--cached", "--name-only")) git(repo, "commit", "-q", "-m", "feature work");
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
  });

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
          const expected = committed ? "needs-review" : hits.length ? "uncommitted" : "in-sync";
          expect(item.status, `c${i} covers ${JSON.stringify(covers)}, touched ${JSON.stringify([...touched])}`).toBe(expected);
          expect(item.changedFiles).toEqual(hits.map(([f]) => f).sort().slice(0, 30));
        });
      }),
      { numRuns: RUNS },
    );
  });
});
