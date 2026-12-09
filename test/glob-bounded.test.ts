// A cover glob can come from a committed checks.json, so it is input from whoever wrote the commit. The
// matcher used to turn each `*` into `[^/]*` and each `**/` into `(?:.*/)?` in one backtracking regex, so
// `*a*a*a...*b` against a long name of a's, or `**/a/**/a/**/b` against a deep path, tried every way to
// split the name and ran for minutes at full CPU. Braces like `{a,b}{a,b}...` expanded to millions of
// patterns. In the MCP server that blocked every other tool call. Every glob must now match in time that
// grows with the path and the pattern, not with their power, and a glob too big to match quickly is refused
// with a message that names the check.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkCovers, loadRegistry } from "../src/core/checks.js";
import { globProblem, matchesGlob } from "../src/core/glob.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** Runs va with a time limit, so a matcher that backtracks for minutes fails the test instead of hanging it. */
function va(cwd: string, ...args: string[]): { code: number | null; signal: NodeJS.Signals | null; out: string; err: string; ms: number } {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 15_000, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, signal: r.signal, out: r.stdout, err: r.stderr, ms: Date.now() - t0 };
}

const stars = "*a".repeat(14) + "*b";
const deep = "**/a/".repeat(8) + "**/b";

/** A repo whose committed checks.json has these covers on one check, with files that make them slow. */
function crafted(covers: string[]): string {
  const repo = makeRepo({ [`${"a".repeat(65)}`]: "x\n", [`${"a/".repeat(100)}a.txt`]: "x\n" });
  writeFiles(repo, { ".verify/checks.json": JSON.stringify({ version: 1, checks: [{ id: "unit", lane: "unit", command: "true", covers, syncCommit: git(repo, "rev-parse", "HEAD") }] }) });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "checks");
  return repo;
}

describe("a crafted cover glob", () => {
  it.each([
    ["many stars in one name", stars],
    ["many ** between folders", deep],
  ])("with %s finishes va checks and va drift quickly", (_, cover) => {
    const repo = crafted([cover]);
    for (const cmd of ["checks", "drift"]) {
      const r = va(repo, cmd);
      expect(r.signal, `va ${cmd} was killed after ${r.ms} ms`).toBeNull();
      expect(r.code, r.err).toBe(0);
    }
  });

  it("is refused when its braces expand to too many patterns, naming the check", () => {
    const cover = "{a,b}".repeat(30);
    const repo = crafted([cover]);
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(`${file}: check "unit" has the cover "${cover.slice(0, 60)}...", which expands to more than 256 patterns.`);
    const r = va(repo, "drift");
    expect(r.signal).toBeNull();
    expect(r.code).toBe(1);
    expect(r.err).toContain("which expands to more than 256 patterns");
  });

  it("is refused when its patterns are too long in all, and says which limit it passed", () => {
    expect(globProblem("a".repeat(300) + "{x,y}".repeat(8))).toBe("expands to more than 65536 characters. Split it into smaller covers, or list fewer alternatives in its braces.");
    expect(globProblem("src/**/*.{ts,tsx,js,jsx}")).toBeUndefined();
  });

  it("is refused by checks add when it is too long", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(() => checkCovers(repo, ["a".repeat(5000)])).toThrow(/^Cover "a{60}\.\.\." is 5000 characters long\. A glob can be at most 4096\./);
  });
});

describe("the matcher on patterns that used to backtrack", () => {
  /** matchesGlob from the build, in a child process with a time limit, so a slow match fails instead of hanging. */
  function timedMatch(path: string, pattern: string): string {
    const glob = pathToFileURL(join(import.meta.dirname, "..", "dist", "core", "glob.js")).href;
    const script = `import(${JSON.stringify(glob)}).then((m) => process.stdout.write(String(m.matchesGlob(${JSON.stringify(path)}, ${JSON.stringify(pattern)}))))`;
    const r = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", timeout: 10_000 });
    return r.signal ? `killed by ${r.signal}` : r.stdout;
  }

  it.each([
    ["a".repeat(65), stars, "false"],
    ["a".repeat(64) + "b", stars, "true"],
    [`${"a/".repeat(100)}a.txt`, deep, "false"],
    [`${"a/".repeat(100)}b`, deep, "true"],
    ["x/a/y/a/b", "**/a/**/a/**/b", "true"],
    ["a/b", "**/a/**/a/**/b", "false"],
  ])("%s vs %s is %s", (path, pattern, want) => {
    expect(timedMatch(path, pattern)).toBe(want);
  });
});

describe("a glob whose braces and stars together make a large regex", () => {
  // One regex for all 256 patterns held 23,040 lookahead groups, past what V8 compiles.
  it("still matches, one pattern at a time", () => {
    const cover = "{a,b}".repeat(8) + "*a".repeat(90);
    expect(globProblem(cover)).toBeUndefined();
    expect(matchesGlob("a".repeat(98), cover)).toBe(true);
    expect(matchesGlob("a".repeat(97), cover)).toBe(false);
  });
});

describe("a name with a line break in it", () => {
  // `.` in a regex stops at a line break, so `**` used to stop there too and leave such a file uncovered.
  it.each([
    ["src/a\nb.ts", "src/**", true],
    ["src/a\nb/c.ts", "src/**/*.ts", true],
    ["a/b\n/c", "**/c", true],
  ])("%j vs %s is %s", (path, pattern, want) => {
    expect(matchesGlob(path, pattern)).toBe(want);
  });
});

// Each cover had its own limits, but nothing bounded the covers of a whole registry. Four covers within
// every limit ("*a" 120 times, then "{a,b}" 8 times) each expand to 256 patterns of 121 pieces, and drift
// tests each piece against each file: 117 s of CPU for 2000 files with long names. The registry as a
// whole now has a budget of glob pieces, far above what real registries use (this repo's is about 360).
describe("the covers of a whole registry", () => {
  const heavy = (k: number): string => "*a".repeat(120) + "{a,b}".repeat(8) + "x".repeat(k);

  it("are refused when they expand past the budget, naming the costliest cover", () => {
    const checks = [0, 1, 2, 3].map((k) => ({ id: `c${k}`, lane: "unit", command: "true", covers: [heavy(k)] }));
    const repo = makeRepo({ ".verify/checks.json": JSON.stringify({ version: 1, checks }), "a.txt": "a\n" });
    expect(() => loadRegistry(repo)).toThrow(/expand to \d+ glob pieces together, and va matches at most 8192\. The largest is check "c0"/);
    const r = va(repo, "drift");
    expect(r.code).toBe(1);
    expect(r.ms).toBeLessThan(10_000);
  });

  it("refuses va checks add when the new cover would take the registry past the budget", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(va(repo, "checks", "add", "c0", "--lane", "unit", "--covers", heavy(0), "--", "true").code).toBe(1);
    expect(loadRegistry(repo).checks).toEqual([]);
  });

  it("are counted once for a cover many checks share", () => {
    const cover = "{a,b,c,d}/**/*.{ts,tsx,js,jsx}";
    const checks = Array.from({ length: 2000 }, (_, i) => ({ id: `c${i}`, lane: "unit", command: "true", covers: [cover] }));
    const repo = makeRepo({ ".verify/checks.json": JSON.stringify({ version: 1, checks }), "a.txt": "a\n" });
    expect(loadRegistry(repo).checks).toHaveLength(2000);
  });
});
