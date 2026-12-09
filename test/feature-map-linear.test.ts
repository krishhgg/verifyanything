// drift reads each verify skill's features/README.md, a repo file of any size, and finds the files it links.
// The link patterns ran on to the end of the text from every [ or ]( that had no closing match, so the time
// grew with the square of the map's size: 100 KB of [ took 9 seconds, and a megabyte would take minutes.
// A committed map like that stalled va drift, va checks, and MCP verification_drift.
import { describe, expect, it } from "vitest";
import { linkedMarkdown } from "../src/core/checks.js";
import { expectLinear } from "./growth.js";

const shapes: Record<string, (n: number) => string> = {
  "a run of [": (n) => "[".repeat(n),
  "lines that open a label and never close it": (n) => "[x\n".repeat(n / 3),
  "reference definitions with an unclosed <path>": (n) => "[a]: <x\n".repeat(n / 8),
  "links with an unclosed <path>": (n) => "](<".repeat(n / 3),
  "links with an unclosed (title)": (n) => "](x (".repeat(n / 5),
  "links with an unclosed quoted title": (n) => '](x "'.repeat(n / 5),
  "unclosed reference labels": (n) => "[a][".repeat(n / 4),
  "escaped [": (n) => "\\[".repeat(n / 2),
  "labels with an escaped [": (n) => "[a\\[".repeat(n / 4),
  "titles in ( that wrap": (n) => "](x (\n".repeat(n / 6),
};

describe("a feature map's links are found in linear time", () => {
  for (const [name, make] of Object.entries(shapes)) {
    it(`on ${name}`, () => {
      expectLinear(name, make, 4000, linkedMarkdown);
    });
  }

  it("finds a label with an escaped bracket, and a title in ( that wraps onto the next line", () => {
    const readme = ["[Search][search\\[v2]", "[g](g.md (G", "wrapped))", "", "[search\\[v2]: search.md"].join("\n");
    expect([...linkedMarkdown(readme)].sort()).toEqual(["g.md", "search.md"]);
  });

  it("still finds every link form", () => {
    const readme = ['[a](a.md "A")', "[b](<b.md#x>)", "[c][c]", "[d][]", "[e]", "", "[c]: c.md", "[d]: <d.md>", "[e]: ./e.md 'E'", "[f](f.md (F))"].join("\n");
    expect([...linkedMarkdown(readme)].sort()).toEqual(["a.md", "b.md", "c.md", "d.md", "e.md", "f.md"]);
  });
});
