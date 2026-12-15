// The promise table in the bundled skill. A check proved with one break says nothing about the other
// promises it covers, and a README example can pass for the wrong reason (a search that also matches
// email), so each row must name the wrong rule's break that proved its assertion.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL_DIR = join(import.meta.dirname, "..", "skill", "verify-anything");
const SKILL = readFileSync(join(SKILL_DIR, "SKILL.md"), "utf8");
const PROMISES = readFileSync(join(SKILL_DIR, "references", "promises.md"), "utf8");

function skillPromiseStep(): string {
  const start = SKILL.indexOf("1. **Every promise users rely on");
  const end = SKILL.indexOf("2. **Run-time behavior");
  expect(start, "promise step start").toBeGreaterThan(-1);
  expect(end, "promise step end").toBeGreaterThan(start);
  return SKILL.slice(start, end);
}

/** The example table's rows as cells, keyed by its header. */
function exampleRows(text: string): Record<string, string>[] {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("|"));
  const cells = (l: string) => l.slice(1, -1).split(" | ").map((c) => c.trim());
  const [header = [], , ...rows] = lines.map(cells);
  return rows.map((r) => Object.fromEntries(header.map((h, i) => [h, r[i] ?? ""])));
}

describe("the promise table", () => {
  it("scopes the first pass to the top 3-5 promises in SKILL.md and links to references/promises.md", () => {
    const step = skillPromiseStep();
    expect(step).toMatch(/top 3[–-]5 user-facing promises/);
    expect(step).toContain("references/promises.md");
    expect(step).toMatch(/va can-fail --check promises[^\n]*--expect/);
  });

  it("names, for every row with an assertion, the break that proved it", () => {
    const rows = exampleRows(PROMISES);
    expect(rows.length).toBeGreaterThan(1);
    for (const row of rows) {
      expect(Object.keys(row)).toContain("Break that proved it");
      if (row.Check === "not covered") continue;
      expect(row["Break that proved it"], row.Promise).not.toMatch(/^(|none|-)$/);
    }
  });

  it("asks for the wrong rule, inputs only the promised rule passes, and a proof per row", () => {
    expect(PROMISES).toMatch(/top 3[–-]5 user-facing promises/);
    expect(PROMISES).toMatch(/Name the wrong rule/);
    expect(PROMISES).toMatch(/A README example is a starting point, not the test/);
    expect(PROMISES).toMatch(/another field that holds the same text/);
    expect(PROMISES).toMatch(/`va can-fail`[^\n]*with the wrong rule planted[^\n]*`--expect`[^\n]*set to that row's assertion/);
    expect(PROMISES).toMatch(/registered as its own check, `promises`[^\n]*prove each row against that check/);
  });

  it("is checked at hand-off and reported as promises proved by their own break", () => {
    expect(SKILL).toMatch(/every row with an assertion names the break that proved it/);
    expect(SKILL).toMatch(/how many promises have an assertion proved by its own break/);
  });
});
