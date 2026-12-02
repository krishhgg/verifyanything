// Property tests for the covers-glob matcher. The oracle is minimatch with dot: true.
// What we promise (see src/core/glob.ts): standard `*`, `?`, `**`, `{a,b}`, `[abc]`, `[!abc]`, `[a-z]`;
// `*` also matches names that start with a dot; a pattern with no slash matches the file name at any depth;
// a pattern ending in `/` matches everything under that directory; a leading `./` is ignored.
import fc from "fast-check";
import { braceExpand, minimatch } from "minimatch";
import { describe, expect, it } from "vitest";
import { globToRegExps, matchesAny, matchesGlob } from "../../src/core/glob.js";

const RUNS = Number(process.env.FC_RUNS ?? 2000);

function oracle(path: string, pattern: string): boolean {
  let p = pattern.replace(/^(?:\.\/)+/, "");
  if (p.endsWith("/")) p += "**";
  return minimatch(path, p, { dot: true, matchBase: !p.includes("/"), nonegate: true, nocomment: true, noext: true });
}

const char = fc.constantFrom("a", "b", "x", ".", "-", "_");
// File names may hold glob characters too; a pattern only matches them through literal text or wildcards.
const nameChar = fc.oneof({ weight: 12, arbitrary: char }, { weight: 1, arbitrary: fc.constantFrom("{", "}", ",", "[", "]", "!") });
// Git never reports "." or ".." as a path segment.
const segment = fc
  .array(nameChar, { minLength: 1, maxLength: 4 })
  .map((cs) => cs.join(""))
  .filter((s) => s !== "." && s !== "..");
const path = fc.array(segment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));
// Names with no glob characters, for patterns that must be read literally.
const plainSegment = segment.filter((s) => !/[{}[\],!]/.test(s));
const plainPath = fc.array(plainSegment, { minLength: 1, maxLength: 4 }).map((s) => s.join("/"));

const token = fc.oneof(
  { weight: 6, arbitrary: char },
  { weight: 3, arbitrary: fc.constant("*") },
  { weight: 2, arbitrary: fc.constant("?") },
  { weight: 1, arbitrary: fc.constantFrom("[ab]", "[a-b]", "[!a]", "[!.x]", "[.-]", "[]a]") },
  { weight: 1, arbitrary: fc.constantFrom("{a,b}", "{a,bx}", "{,a}", "{a,{b,x}}", "{a.b,*}") },
  { weight: 1, arbitrary: fc.constantFrom("{a", "a}", "{a}", "[a", "**") },
);
const patternSegment = fc.oneof(
  { weight: 5, arbitrary: fc.array(token, { minLength: 1, maxLength: 4 }).map((t) => t.join("")) },
  { weight: 1, arbitrary: fc.constant("**") },
);
const randomPattern = fc
  .tuple(fc.array(patternSegment, { minLength: 1, maxLength: 4 }), fc.boolean(), fc.boolean())
  .map(([segs, dotSlash, trailing]) => `${dotSlash ? "./" : ""}${segs.join("/")}${trailing ? "/" : ""}`);

// Patterns made from a path by swapping some characters for wildcards, so that matches are common.
const derivedFrom = (p: string): fc.Arbitrary<string> =>
  fc.tuple(fc.array(fc.nat(), { minLength: 1, maxLength: 3 }), fc.constantFrom("*", "?", "**", "[ab]", "[!a]", "{a,b}")).map(([spots, wild]) => {
    const chars = [...p];
    for (const s of spots) {
      const i = s % chars.length;
      if (chars[i] !== "/") chars[i] = wild;
    }
    return chars.join("");
  });

// Out of scope: `.` and `..` segments (git never reports them; minimatch resolves them), `{a..c}` ranges, and
// bash's rule that reads `{a},b}` as `{a\},b}` (a group with no comma, then a comma and a closing brace later),
// and a range that ends in `[` such as `[a-[`. We keep a group with no comma literal, as glob.ts documents.
const inScope = (g: string): boolean =>
  !/\{[^}]*\.\./.test(g) &&
  !/\{[^{},]*\}[\s\S]*,[\s\S]*\}/.test(g) &&
  !/\[[^\]]*-\[/.test(g) &&
  braceExpand(g.replace(/^(?:\.\/)+/, "")).every((e) => !e.split("/").some((s) => s === "." || s === ".."));
const pattern = fc.oneof(randomPattern, path.chain(derivedFrom)).filter(inScope);
// Half the pairs use a pattern made from the same path.
const pathAndPattern = fc.oneof(
  fc.tuple(path, pattern),
  path.chain((p) => fc.tuple(fc.constant(p), fc.oneof(derivedFrom(p), derivedFrom(p).map((g) => g.replace(/[^/]*$/, "")))).filter(([, g]) => inScope(g))),
);

describe("matchesGlob agrees with minimatch on the promised syntax", () => {
  it("matches exactly when minimatch does", () => {
    const seen = { match: 0, miss: 0 };
    fc.assert(
      fc.property(pathAndPattern, ([p, g]) => {
        const want = oracle(p, g);
        seen[want ? "match" : "miss"] += 1;
        expect(matchesGlob(p, g)).toBe(want);
      }),
      { numRuns: RUNS },
    );
    // Guard the generator: both outcomes must be common, or the comparison proves little.
    expect(seen.match).toBeGreaterThan(RUNS / 5);
    expect(seen.miss).toBeGreaterThan(RUNS / 5);
  });

  it.each([
    ["src/a.ts", "{src", false],
    ["{src", "{src", true],
    ["a,b", "{a,b", false],
    ["a.ts", "{a}.ts", false],
    ["{a}.ts", "{a}.ts", true],
    ["b", "[!a]", true],
    ["a", "[!a]", false],
    ["!", "[!a]", true],
    ["src", "src/**", false],
    ["xy", "x**/y", false],
    ["src/a/b.ts", "src/**.ts", false],
    ["z", "[z-a]", false],
    ["[z-a]", "[z-a]", false],
    ["a", "[a-a]", true],
    ["-", "[a-]", true],
    ["b", "[a-c]", true],
    ["]", "[]a]", true],
    ["x", "{a,{b,x}}", true],
    ["b,x", "{a,{b,x}}", false],
    ["a/b/c", "a//b/c", true],
    ["a/b", "**//**", true],
    ["src/a/b/c.ts", "src/**/**/*.ts", true],
    ["b", "[^a]", true],
    ["a", "[^a]", false],
    ["c", "{a,{b,x},c}", true],
    ["x", "x[z-a]", false],
  ])("%s vs %s is %s", (p, g, want) => {
    expect(oracle(p, g)).toBe(want);
    expect(matchesGlob(p, g)).toBe(want);
  });
});

describe("matchesGlob promises", () => {
  it("never throws, whatever the pattern", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 12 }), fc.string({ maxLength: 12 }), (p, g) => {
        expect(typeof matchesGlob(p, g)).toBe("boolean");
        for (const re of globToRegExps(g)) expect(re).toBeInstanceOf(RegExp);
      }),
      { numRuns: RUNS },
    );
  });

  it("a pattern without a slash matches the file name at any depth", () => {
    const flat = pattern.filter((g) => !g.replace(/^(?:\.\/)+/, "").includes("/"));
    fc.assert(
      fc.property(fc.array(segment, { maxLength: 3 }), segment, flat, (dirs, name, g) => {
        expect(matchesGlob([...dirs, name].join("/"), g)).toBe(matchesGlob(name, g));
      }),
      { numRuns: RUNS },
    );
  });

  it("a pattern ending in / matches every path under that directory and nothing beside it", () => {
    fc.assert(
      fc.property(fc.array(plainSegment, { minLength: 1, maxLength: 3 }), path, segment, (dir, rest, other) => {
        const d = dir.join("/");
        expect(matchesGlob(`${d}/${rest}`, `${d}/`)).toBe(true);
        fc.pre(!`${other}/${rest}`.startsWith(`${d}/`));
        expect(matchesGlob(`${other}/${rest}`, `${d}/`)).toBe(false);
      }),
      { numRuns: RUNS },
    );
  });

  it("a leading ./ on the pattern or the path changes nothing", () => {
    fc.assert(
      fc.property(path, pattern, (p, g) => {
        const bare = g.replace(/^(?:\.\/)+/, "");
        expect(matchesGlob(`./${p}`, g)).toBe(matchesGlob(p, bare));
        expect(matchesGlob(p, `./${bare}`)).toBe(matchesGlob(p, bare));
      }),
      { numRuns: RUNS },
    );
  });

  it("every path matches its own literal spelling, and ** matches everything", () => {
    fc.assert(
      fc.property(plainPath, path, (plain, p) => {
        expect(matchesGlob(plain, plain)).toBe(true);
        expect(matchesGlob(p, "**")).toBe(true);
        expect(matchesGlob(p, "**/*")).toBe(true);
      }),
      { numRuns: RUNS },
    );
  });

  it("matchesAny is true exactly when one pattern matches", () => {
    fc.assert(
      fc.property(path, fc.array(pattern, { maxLength: 4 }), (p, gs) => {
        expect(matchesAny(p, gs)).toBe(gs.some((g) => matchesGlob(p, g)));
      }),
      { numRuns: 500 },
    );
  });
});

describe("paths as callers pass them", () => {
  it.each([
    ["src\\sim\\b.ts", "src/sim/*.ts", true],
    ["././src/a.ts", "src/*.ts", true],
    ["./src/a.ts", "./src/a.ts", true],
    ["src/a.ts", "././src/", true],
  ])("%s vs %s is %s", (p, g, want) => {
    expect(matchesGlob(p, g)).toBe(want);
    expect(matchesAny(p, [g])).toBe(want);
  });

  it("matchesAny gives the same answer for a list it has seen before", () => {
    const covers = ["docs/", "*.md", "src/{a,b}/**"];
    const paths = ["docs/x", "a/b.md", "src/a/c.ts", "src/c/d.ts", "lib/x"];
    for (let round = 0; round < 2; round++) for (const p of paths) expect(matchesAny(p, covers)).toBe(covers.some((g) => matchesGlob(p, g)));
    expect(matchesAny("x", [])).toBe(false);
  });
});
