import { describe, expect, it } from "vitest";
import { matchesGlob } from "../src/core/glob.js";

describe("matchesGlob", () => {
  it.each([
    ["src/sim/physics.ts", "src/sim/**", true],
    ["src/sim/physics.ts", "src/**/*.ts", true],
    ["src/physics.ts", "src/**/*.ts", true],
    ["src/sim/physics.ts", "src/*.ts", false],
    ["lib/a.test.ts", "**/*.test.*", true],
    ["a.test.ts", "**/*.test.*", true],
    ["deep/x/y/z.py", "*.py", true],
    ["src/a.ts", "src/{a,b}.ts", true],
    ["src/c.ts", "src/{a,b}.ts", false],
    ["docs/readme.md", "docs/", true],
    ["src/sim/file.ts", "./src/sim/*.ts", true],
    ["test/tests/x.js", "**/tests/**", true],
  ])("%s vs %s", (path, pattern, expected) => {
    expect(matchesGlob(path, pattern)).toBe(expected);
  });
});
