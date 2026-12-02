// A file name may hold control characters. Printed raw, ESC[1A ESC[2K moves the cursor up and erases a
// line, and ESC[8m hides the rest of the output. The publish plan is what a person reads before they
// approve a push, so a name in it must not be able to rewrite it. Every human formatter that prints text
// from the repo shows those characters as escapes, as va checks already does. --json is unaffected.
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ESC = "\u001b";
// Cursor up, erase the line, and conceal what follows.
const NASTY = `rng${ESC}[1A${ESC}[2K${ESC}[8m.js`;
const SHOWN = "rng\\x1b[1A\\x1b[2K\\x1b[8m.js";

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe.skipIf(process.platform === "win32")("control characters in file names", () => {
  it("va survey and va plan show them as escapes", () => {
    const repo = makeRepo({ [`src/${NASTY}`]: "export function roll() { return Math.random(); }\n", "package.json": '{"name":"dice"}\n' });
    for (const cmd of ["survey", "plan"]) {
      const r = va(repo, cmd);
      expect(r.code, r.err).toBe(0);
      expect(r.out, cmd).not.toContain(ESC);
    }
    expect(va(repo, "survey").out).toContain(`src/${SHOWN}`);
    // JSON keeps the real name.
    expect(va(repo, "survey", "--json").out).toContain("rng\\u001b[1A");
  });

  it("va attach and the va publish plan show them as escapes, so every line of the plan stays on screen", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "remote", "add", "origin", "git@github.com:acme/leap.git");
    git(repo, "config", "core.sshCommand", "false");
    const shot = join(tempDir(), `shot${ESC}[1A${ESC}[2K${ESC}[8m.png`);
    writeFileSync(shot, "PNG");
    const attach = va(repo, "attach", shot, "--label", `Shot${ESC}[8m`);
    expect(attach.code, attach.err).toBe(0);
    expect(attach.out).not.toContain(ESC);
    expect(attach.out).toContain("shot\\x1b[1A\\x1b[2K\\x1b[8m.png");
    expect(attach.out).toContain("Shot\\x1b[8m");

    const plan = va(repo, "publish");
    expect(plan.code, plan.err).toBe(1);
    expect(plan.out).not.toContain(ESC);
    expect(plan.out).toContain("  REPORT.md\n");
    expect(plan.out).toMatch(/Rerun with --yes --plan \w+ to push exactly this\./);

    const report = va(repo, "report");
    expect(report.code, report.err).toBe(0);
    expect(report.out).not.toContain(ESC);
  });
});
