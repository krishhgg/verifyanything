// The can-fail model names the code each action stands for: functions in src/core and the step() each logs.
// Line numbers drifted by hundreds of lines without anyone noticing, so the model names functions and steps
// instead, and this test fails when one of them is renamed or removed.
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const SPEC_DIR = join(ROOT, "specs", "can-fail");
const SPECS = ["CanFail.tla", "CanFailCore.tla", "CanFailTrace.tla", "CanFailRepos.tla"].map((f) => ({ name: f, text: readFileSync(join(SPEC_DIR, f), "utf8") }));
const CODE = readdirSync(join(ROOT, "src", "core"))
  .filter((f) => f.endsWith(".ts"))
  .map((f) => readFileSync(join(ROOT, "src", "core", f), "utf8"))
  .join("\n");
const CAN_FAIL = readFileSync(join(ROOT, "src", "core", "canFail.ts"), "utf8");

/** The comment text of a TLA+ module: \* line comments and (* block comments *). */
function comments(text: string): string {
  const parts = [...text.matchAll(/\\\*(.*)$/gm)].map((m) => m[1]!);
  for (const m of text.matchAll(/\(\*([\s\S]*?)\*\)/g)) parts.push(m[1]!);
  return parts.join("\n");
}

/** Names defined in the spec itself, so a comment that mentions one is not read as a code reference. */
function specNames(text: string): Set<string> {
  return new Set([...text.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)].map((m) => m[1]!));
}

describe("can-fail model references", () => {
  it.each(SPECS)("$name cites no line numbers", ({ text }) => {
    const c = comments(text);
    expect(c).not.toMatch(/\.ts:\d/);
    expect(c).not.toMatch(/\b[Ll]ines? \d/);
  });

  it.each(SPECS)("every function $name names in a comment exists in src/core", ({ text }) => {
    const c = comments(text);
    const own = specNames(text.replace(/\\\*.*$/gm, "").replace(/\(\*[\s\S]*?\*\)/g, ""));
    // camelCase words in the comments: function names such as restoreSnapshots or acquireLock.
    const cited = [...new Set([...c.matchAll(/\b([a-z]+[A-Z][A-Za-z]*)\b/g)].map((m) => m[1]!))].filter((n) => !own.has(n));
    const missing = cited.filter((n) => !new RegExp(`\\b(?:function|const|let)\\s+${n}\\b|\\b${n}\\s*\\(`).test(CODE));
    expect(missing).toEqual([]);
  });

  it.each(SPECS)("every step $name names is a step canFail.ts logs", ({ text }) => {
    const c = comments(text).replace(/\s*\n\s*/g, " ");
    const steps = new Set<string>();
    for (const m of c.matchAll(/\b[Ss]teps? ((?:"[a-z-]+"(?:,? (?:or |and )?)?)+)/g)) for (const q of m[1]!.matchAll(/"([a-z-]+)"/g)) steps.add(q[1]!);
    const logged = (s: string): boolean => CAN_FAIL.includes(`step("${s}"`) || (/^(recover|restore|signal)-file$/.test(s) && CAN_FAIL.includes("step(`${phase}-file`"));
    expect([...steps].filter((s) => !logged(s))).toEqual([]);
  });
});
