// The shell recipes the bundled skill tells agents to copy into a repo. Agents paste them as they are, so
// each one is run here as the skill prints it, against the cases it promises to tell apart.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const SKILL = join(import.meta.dirname, "..", "skill", "verify-anything");
const read = (file: string): string => readFileSync(join(SKILL, file), "utf8").replace(/\r\n/g, "\n");

/** Every fenced bash block in a Markdown file, without its fence and with list indentation removed. */
function bashBlocks(markdown: string): string[] {
  return [...markdown.matchAll(/^( *)```bash\n([\s\S]*?)^\1```/gm)].map(([, indent = "", body = ""]) =>
    body
      .split("\n")
      .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
      .join("\n"),
  );
}

/** The one bash block that holds `needle`. */
function blockWith(file: string, needle: string): string {
  const found = bashBlocks(read(file)).filter((b) => b.includes(needle));
  expect(found, `bash blocks in ${file} holding ${needle}`).toHaveLength(1);
  return found[0] ?? "";
}

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("the repro wrapper in SKILL.md", () => {
  // The skill's block defines repro() and shows one call. Keep the definition and make our own calls.
  const definition = (): string =>
    blockWith("SKILL.md", "repro() {")
      .split("\n")
      .filter((line) => !/^repro\s/.test(line))
      .join("\n");

  function gate(...call: string[]): { status: number | null; out: string } {
    const dir = mkdtempSync(join(tmpdir(), "va-repro-"));
    dirs.push(dir);
    const script = join(dir, "verify.sh");
    writeFileSync(script, `#!/usr/bin/env bash\nset -euo pipefail\n${definition()}\n${call.join(" ")}\necho gate-finished\n`);
    const r = spawnSync("bash", [script], { cwd: dir, encoding: "utf8" });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  }

  it("passes the gate while the command fails with the bug's message", () => {
    const r = gate("repro", "ics-escape", "'escapes semicolons'", "sh", "-c", "'echo \"not ok: escapes semicolons in a title\"; exit 1'");
    expect(r.status, r.out).toBe(0);
    expect(r.out).toContain("ics-escape: the bug still reproduces");
    expect(r.out).toContain("gate-finished");
  });

  it("fails the gate once the command passes, and says the bug looks fixed", () => {
    const r = gate("repro", "ics-escape", "'escapes semicolons'", "true");
    expect(r.status).toBe(1);
    expect(r.out).toContain("the bug looks fixed");
    expect(r.out).not.toContain("gate-finished");
  });

  it("fails the gate when the command fails some other way, and shows its output", () => {
    for (const cmd of [["sh", "-c", "'echo TypeError: x is undefined; exit 1'"], ["command-that-does-not-exist-va"]]) {
      const r = gate("repro", "ics-escape", "'escapes semicolons'", ...cmd);
      expect(r.status, r.out).toBe(1);
      expect(r.out).toContain("this is not the bug");
      expect(r.out).not.toContain("gate-finished");
    }
  });
});

describe("the gate needs no va", () => {
  it("the skill never tells an agent to put a va command in verify.sh", () => {
    const bad: string[] = [];
    for (const file of ["SKILL.md", "references/repo-rules.md", "references/e2e.md", "references/formal.md"]) {
      for (const block of read(file).split(/\n\s*\n/)) {
        if (/`va [a-z-]+[^`]*` (?:to|in(?:to)?) `?(?:\.\/)?verify\.sh/i.test(block)) bad.push(`${file}: ${block.trim().slice(0, 160)}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("the gate examples call commands directly", () => {
    const gates = bashBlocks(read("SKILL.md")).filter((b) => b.includes('cd "$(dirname "$0")"'));
    expect(gates.length).toBeGreaterThan(0);
    for (const g of gates) expect(g).not.toMatch(/^\s*(?:va|npx\s+(?:-y\s+)?verifyanything)\b/m);
  });
});
