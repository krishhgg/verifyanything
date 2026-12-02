// Rules from src/core/glob.ts that no test held until a mutation run planted breaks in them.
// docs/mutation.md lists the mutants each test kills and how to rerun the run.
import { afterAll, describe, expect, it } from "vitest";
import { checkCovers } from "../../src/core/checks.js";
import { MAX_BRACE_PATTERNS, MAX_GLOB_LENGTH, globProblem, matchesAny, matchesGlob, shortGlob, splitGlobList } from "../../src/core/glob.js";
import { cleanupTemp, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

describe("splitGlobList keeps a comma inside a [...] class in its glob", () => {
  it.each([
    // A class of more than one character, with the comma past its first.
    ["x/[a,b]y,z", ["x/[a,b]y", "z"]],
    // After ! or ^, the class's first character is part of it, even ].
    ["a[!],b],c", ["a[!],b]", "c"]],
    ["a[^],b],c", ["a[^],b]", "c"]],
  ])("%j is %j", (list, globs) => {
    expect(splitGlobList(list)).toEqual(globs);
  });

  it("splits a negated class the way the matcher reads it: one character that is not ], a comma, or b", () => {
    const [glob] = splitGlobList("a[!],b],c");
    expect(matchesGlob("ax", glob!)).toBe(true);
    expect(matchesGlob("a,", glob!)).toBe(false);
  });
});

describe("several folders between two **", () => {
  // The property test reaches this only on some seeds, so it caught the mutant in one run and not the next.
  it.each([
    ["x/a/b/y.ts", "**/a/b/**", true],
    ["a/b/c/d", "**/a/b/c/**", true],
    ["src/m/a/b/c/z.ts", "src/**/a/b/c/**/*.ts", true],
    ["x/a/y/b/z", "**/a/b/**", false],
  ])("%s vs %s is %s", (path, pattern, want) => {
    expect(matchesGlob(path, pattern)).toBe(want);
  });
});

describe("the warning for a cover that matches no file", () => {
  const files = { "src/a.ts": "a\n" };
  const warningFor = (cover: string): string => checkCovers(makeRepo(files), [cover])[0] ?? "";

  it("says nothing about braces when every { is closed", () => {
    expect(warningFor("lib/{x,y}.rs")).toBe('Cover "lib/{x,y}.rs" matches no file in the repo.');
    expect(warningFor("scr/**")).toBe('Cover "scr/**" matches no file in the repo.');
  });

  it("names an unclosed { even after a closed one", () => {
    expect(warningFor("lib/{x,y}/*.{rs")).toBe('Cover "lib/{x,y}/*.{rs" matches no file in the repo. Its { has no closing }, so the braces are read as plain text.');
  });
});

describe("the size limits on a glob", () => {
  it(`matches a glob of exactly ${MAX_GLOB_LENGTH} characters and refuses one longer`, () => {
    const longest = "a".repeat(MAX_GLOB_LENGTH);
    expect(globProblem(longest)).toBeUndefined();
    expect(matchesGlob(longest, longest)).toBe(true);
    expect(globProblem(`${longest}a`)).toBe(`is ${MAX_GLOB_LENGTH + 1} characters long. A glob can be at most ${MAX_GLOB_LENGTH}.`);
  });

  it("refuses to match a glob that is too long, naming it and its length", () => {
    // A can-fail keep glob reaches the matcher without the registry's check, so the matcher refuses it.
    expect(() => matchesGlob("a", "a".repeat(5000))).toThrow(`The glob "${"a".repeat(60)}..." is 5000 characters long. A glob can be at most ${MAX_GLOB_LENGTH}.`);
  });

  it("refuses to match a glob whose braces expand too far, naming the glob", () => {
    const glob = "{a,b}".repeat(9);
    expect(() => matchesAny("a", [glob])).toThrow(`The glob "${glob}" expands to more than ${MAX_BRACE_PATTERNS} patterns.`);
  });

  // 256 patterns of 256 characters each: 240 a's and eight two-letter picks. That is 65,536 characters in all.
  it("accepts braces that expand to exactly 65,536 characters and refuses one more a", () => {
    expect(globProblem("a".repeat(240) + "{xx,yy}".repeat(8))).toBeUndefined();
    expect(globProblem("a".repeat(241) + "{xx,yy}".repeat(8))).toBe("expands to more than 65536 characters. Split it into smaller covers, or list fewer alternatives in its braces.");
  });

  it("shows a short glob whole when it is refused, and cuts only a long one", () => {
    const short = "{a,b,c,d,e,f,g,h,i}{a,b,c,d,e,f,g,h,i}{a,b,c,d}";
    expect(() => matchesGlob("a", short)).toThrow(`The glob "${short}" expands to more than ${MAX_BRACE_PATTERNS} patterns.`);
    expect(shortGlob("b".repeat(60))).toBe("b".repeat(60));
    expect(shortGlob("b".repeat(61))).toBe(`${"b".repeat(60)}...`);
  });
});
