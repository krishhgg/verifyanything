// Stripping a trailing run with an end-anchored regex such as /\s+$/ costs time that grows with the square
// of a run that does not reach the end: V8 starts a match at every position in it. Check output and
// checks.json text are not ours to bound, so a long run of spaces or blank lines must not stall va.
import { describe, expect, it } from "vitest";
import { tail } from "../src/core/exec.js";
import { normalizeOutput } from "../src/core/determinism.js";
import { mdText } from "../src/core/report.js";
import { bare, clause } from "../src/core/text.js";

/** A run of `n` copies of `fill` between two words, so the run does not reach the end of the text. */
const gap = (fill: string, n = 50_000): string => `start${fill.repeat(n)}end`;

function fast(fn: () => unknown): number {
  const t = performance.now();
  fn();
  return performance.now() - t;
}

describe("trailing runs are stripped in linear time", () => {
  // On main each of these took about 3 seconds at this size, and the time grows with the square of it.
  it("tail, on command output with a long run of spaces or blank lines inside it", () => {
    expect(fast(() => tail(gap(" ")))).toBeLessThan(1000);
    expect(fast(() => tail(gap("\n")))).toBeLessThan(1000);
  });

  it("bare and clause, on a check's reproduces text", () => {
    expect(fast(() => bare(gap(" ")))).toBeLessThan(1000);
    expect(fast(() => bare(gap(". ")))).toBeLessThan(1000);
    expect(fast(() => clause(gap(" ")))).toBeLessThan(1000);
  });

  it("normalizeOutput, on a line with a long run of spaces inside it", () => {
    expect(fast(() => normalizeOutput(gap(" ")))).toBeLessThan(1000);
  });

  it("mdText, on a web address with a long run of punctuation inside it", () => {
    expect(fast(() => mdText(`see https://example.com/${gap(".")}`))).toBeLessThan(1000);
  });
});

describe("they strip what they stripped before", () => {
  it("tail drops trailing whitespace and blank lines", () => {
    expect(tail("one\ntwo  \n\n \t\n")).toBe("one\ntwo");
    expect(tail("   \n\n")).toBe("");
  });

  it("bare drops trailing periods and whitespace, and clause lowers the first letter", () => {
    expect(bare("  Adds two numbers. . \n")).toBe("Adds two numbers");
    expect(bare("...")).toBe("");
    expect(bare("v1.2 is out")).toBe("v1.2 is out");
    expect(clause("Replaced x.")).toBe("replaced x");
  });

  it("normalizeOutput drops trailing whitespace on each line", () => {
    expect(normalizeOutput("a  \r\nb\t\n\n  \nc")).toEqual(["a", "b", "c"]);
  });

  it("mdText keeps trailing punctuation out of a web address", () => {
    expect(mdText("see https://example.com/x).")).toBe("see <https://example.com/x>).");
    expect(mdText("at https://example.com/a.b, then")).toBe("at <https://example.com/a.b>, then");
  });
});
