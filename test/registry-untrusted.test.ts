// A checks.json committed to a repo is input from whoever wrote the commit. Its ids go into commands that
// drift tells the agent to paste, and its text reaches the terminal of the person reviewing the checks.
// An id with shell syntax is refused when the file loads, and control characters print as escapes.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { loadRegistry } from "../src/core/checks.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const registry = (checks: unknown): Record<string, string> => ({ ".verify/checks.json": JSON.stringify({ version: 1, checks }, null, 2) + "\n", "src/a.ts": "a\n" });

describe("a checks.json from someone else", () => {
  it("refuses an id that is not a valid check id, so no suggested command carries shell syntax", () => {
    const repo = makeRepo(registry([{ id: "unit $(touch INJECTED)", lane: "unit", command: "true", covers: ["src/**"], syncCommit: "1".repeat(40) }]));
    const file = join(repo, ".verify", "checks.json");
    expect(() => loadRegistry(repo)).toThrow(
      `${file}: check 1 has the id "unit $(touch INJECTED)". A check id is 1 to 64 lowercase letters, digits, dots, dashes, or underscores, and starts with a letter or digit.`,
    );
    const r = va(repo, "drift", "--json");
    expect(r.code).toBe(1);
    expect(r.out).not.toContain("va checks sync unit $(");
  });

  it("shows control characters in a check's text as escapes, so nothing in the command is hidden", () => {
    const command = "npm test\u001b[8m; touch HIDDEN #\u001b[0m";
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command, covers: ["src/**"], proves: "a\u0007b‮" }]));
    for (const args of [["checks"], ["drift"]]) {
      const r = va(repo, ...args);
      expect(r.code, r.err).toBe(0);
      expect(r.out).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f‮]/);
    }
    const list = va(repo, "checks").out;
    expect(list).toContain("npm test\\x1b[8m; touch HIDDEN #\\x1b[0m");
    expect(list).toContain("proves: a\\x07b\\u202e");
    // --json keeps the bytes, escaped the JSON way, for a program to read.
    expect(JSON.parse(va(repo, "checks", "--json").out).checks[0].command).toBe(command);
  });

  it.each([
    [{ lane: "unit\u202e\u001b[8m" }, 'check "unit" has "lane": "unit\\u202e\\u001b[8m". Use one of:'],
    // The regular expression engine repeats the pattern in its own message, which goes into va's.
    [{ lane: "unit", expect: "\u001b[8m\u202e(" }, 'check "unit" has "expect": "\\u001b[8m\\u202e(", which is not a valid regular expression (Invalid regular expression: /\\u001b[8m\\u202e(/m'],
  ])("writes control characters as escapes in the error for a field it refuses: %j", (fields, message) => {
    const repo = makeRepo(registry([{ id: "unit", command: "true", covers: ["src/**"], ...fields }]));
    const r = va(repo, "checks");
    expect(r.code).toBe(1);
    expect(r.err).toContain(message);
    expect(r.err).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f‮]/);
  });

  it("shows control characters as escapes in the error for a checks.json that is not valid JSON", () => {
    // JSON.parse quotes the text around the bad token, and \x1b[8m would hide the rest of the line, the restore step included.
    const repo = makeRepo({ ".verify/checks.json": '{"checks": [ \u001b[8mHIDDEN\u001b[0m ]}', "src/a.ts": "a\n" });
    expect(() => loadRegistry(repo)).toThrow(/is not valid JSON \(.*\\u001b\[8mHIDDEN.*git checkout HEAD -- \.verify\/checks\.json$/);
    const r = va(repo, "checks");
    expect(r.code).toBe(1);
    expect(r.err).toContain("git checkout HEAD -- .verify/checks.json");
    expect(r.err).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f]/);
  });

  it("reads a checks.json that starts with a byte order mark, as Windows editors write it", () => {
    const repo = makeRepo(registry([{ id: "unit", lane: "unit", command: "true", covers: ["src/**"] }]));
    const file = join(repo, ".verify", "checks.json");
    writeFileSync(file, "﻿" + readFileSync(file, "utf8"));
    expect(loadRegistry(repo).checks.map((c) => c.id)).toEqual(["unit"]);
    const r = va(repo, "affected");
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain("Base:");
  });
});
