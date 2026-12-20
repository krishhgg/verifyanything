// Color is for a person at a terminal, so each stream decides for itself: an error line written to stderr
// is plain when stderr goes to a file, even while stdout is a terminal. Drift's status column lines up
// with color on, as it does without. A reader that stops early, as `va report | head -1` does, closes the
// pipe, and va must finish quietly instead of printing a stack trace.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { bold, errorLabel, formatCheckEntry, formatDrift, onStderr, red } from "../src/format.js";
import type { DriftItem, DriftReport } from "../src/core/checks.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ESC = "\u001b";
const plain = (s: string): string => s.replace(/\u001b\[\d+m/g, "");

it.each([{ noTests: "Ran 0 tests" }, { unconfirmedTests: true as const }, { incompleteOutput: true as const }])(
  "keeps time, log paths and the moved-run note for runner warnings (%j)", (warning) => {
    const output = plain(formatCheckEntry({
      type: "check", id: "id", at: "now", command: "node --test", name: "unit", startedIn: "first", ...warning,
      result: { durationMs: 123, passed: true, exitCode: 0, timedOut: false, signal: null, tail: "",
        stdout: "output/unit.stdout.txt", stderr: "output/unit.stderr.txt" },
    }, "next"));
    expect(output).toContain("123ms");
    expect(output).toContain("output: .verify/runs/next/output/unit.stdout.txt");
    expect(output).toContain(".verify/runs/next/output/unit.stderr.txt");
    expect(output).toContain("Run first was closed while this ran, so this result is in run next.");
  },
);

/** Makes stdout and stderr look like terminals or not, for the color helpers, until the test ends. */
function terminals(stdout: boolean, stderr: boolean): void {
  Object.defineProperty(process.stdout, "isTTY", { value: stdout, configurable: true });
  Object.defineProperty(process.stderr, "isTTY", { value: stderr, configurable: true });
}
const saved = { out: process.stdout.isTTY, err: process.stderr.isTTY, noColor: process.env.NO_COLOR };
afterEach(() => {
  terminals(saved.out, saved.err);
  if (saved.noColor === undefined) delete process.env.NO_COLOR;
  else process.env.NO_COLOR = saved.noColor;
});

describe("color", () => {
  it("is decided for stderr by stderr", () => {
    delete process.env.NO_COLOR;
    terminals(true, false);
    expect(red("x")).toContain(ESC);
    expect(errorLabel()).toBe("error");
    expect(onStderr.dim("x")).toBe("x");
    terminals(false, true);
    expect(red("x")).toBe("x");
    expect(errorLabel()).toContain(ESC);
    expect(onStderr.dim("x")).toContain(ESC);
  });

  it("keeps drift's status column lined up", () => {
    delete process.env.NO_COLOR;
    const item = (id: string, status: DriftItem["status"]): DriftItem => ({ id, status, lane: "unit", reason: "r", changedFiles: [], commits: [], failFirst: "seen" });
    const report: DriftReport = { checks: [item("a", "unknown"), item("bb", "in-sync")], featureMaps: [] };
    terminals(false, false);
    const without = formatDrift(report);
    terminals(true, true);
    const colored = formatDrift(report);
    expect(colored).toContain(ESC);
    expect(plain(colored)).toBe(without);
    expect(without.split("\n").filter((l) => l.includes("[unit]"))).toEqual(["unknown      a [unit]", "in sync      bb [unit]"]);
    expect(bold("x")).toContain(ESC);
  });
});

describe("a reader that closes the pipe early", () => {
  it.skipIf(process.platform === "win32")("leaves va report quiet, with the exit code it would have had", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const long = "x".repeat(100_000);
    for (let i = 0; i < 2; i++) expect(spawnSync(process.execPath, [CLI, "note", "--kind", "finding", long], { cwd: repo }).status).toBe(0);
    const err = join(tempDir(), "err.txt");
    const r = spawnSync("bash", ["-c", `"$0" "$1" report 2>"$2" | head -n 1 >/dev/null; echo "exit=\${PIPESTATUS[0]}"`, process.execPath, CLI, err], { cwd: repo, encoding: "utf8" });
    expect(r.stdout.trim()).toBe("exit=0");
    expect(readFileSync(err, "utf8")).toBe("");
  });
});

// A pipe holds 64 KiB. An error longer than that, such as one that lists every file a killed can-fail run
// left broken, must still reach a reader through a pipe whole, with the next step at its end.
describe("an error longer than a pipe holds", () => {
  const word = `nope-${"x".repeat(100_000)}`;

  it.skipIf(process.platform === "win32")("reaches a piped stdout whole as JSON", () => {
    const r = spawnSync("bash", ["-c", `"$0" "$1" --json "$2" 2>/dev/null | cat; echo "exit=\${PIPESTATUS[0]}" >&2`, process.execPath, CLI, word], { encoding: "utf8", maxBuffer: 1 << 24 });
    expect(r.stderr.trim()).toBe("exit=2");
    expect(r.stdout.length).toBeGreaterThan(100_000);
    expect(JSON.parse(r.stdout).error).toBe(`Unknown command "${word}". Run va --help.`);
  });

  it.skipIf(process.platform === "win32")("reaches a piped stderr whole, ending with the next step", () => {
    const r = spawnSync("bash", ["-c", `"$0" "$1" "$2" 2>&1 >/dev/null | cat`, process.execPath, CLI, word], { encoding: "utf8", maxBuffer: 1 << 24, env: { ...process.env, NO_COLOR: "1" } });
    expect(r.stdout.length).toBeGreaterThan(100_000);
    expect(r.stdout.trimEnd().endsWith("Run va --help.")).toBe(true);
  });
});

describe("va survey's git line", () => {
  it("names the branch of a repo with no commits yet, and prints no undefined", () => {
    const repo = tempDir();
    spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
    writeFileSync(join(repo, "package.json"), '{"name":"n"}\n');
    const r = spawnSync(process.execPath, [CLI, "survey"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("git main, no commits yet, 1 uncommitted");
    expect(r.stdout).not.toMatch(/undefined|detached/);
  });
});
