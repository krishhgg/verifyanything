// Uninstall removes the folders setup created once they are empty. A run killed partway must not lose
// their list: the next setup or uninstall finishes the job, and the home ends as setup found it.
import { spawnSync } from "node:child_process";
import { readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A script for node -r that SIGKILLs the process at its first call to fs[fn]. */
function killAt(fn: string): string {
  const file = join(tempDir("va-kill-"), `kill-at-${fn}.cjs`);
  writeFileSync(file, `require("fs").${fn} = () => process.kill(process.pid, "SIGKILL");\n`);
  return file;
}

function va(home: string, args: string[], preload?: string) {
  const env = { ...process.env, VA_HOME: home, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, NO_COLOR: "1" };
  const r = spawnSync(process.execPath, [...(preload ? ["-r", preload] : []), CLI, ...args], { encoding: "utf8", env });
  return { code: r.status, signal: r.signal, out: `${r.stdout}${r.stderr}` };
}

/** Every path in the home, relative to it. */
function contents(home: string): string[] {
  return (readdirSync(home, { recursive: true }) as string[]).sort();
}

describe.skipIf(process.platform === "win32")("a setup or uninstall killed partway", () => {
  it("uninstall killed before it removes the empty folders: the next uninstall removes them", () => {
    const home = tempDir("va-killed-");
    expect(va(home, ["setup", "--client", "codex", "--yes"]).code).toBe(0);
    expect(va(home, ["uninstall", "--yes"], killAt("rmdirSync")).signal).toBe("SIGKILL");
    const again = va(home, ["uninstall", "--yes"]);
    expect(again.code, again.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });

  it("setup killed while it copies the server: after a rerun, uninstall leaves the home empty", () => {
    const home = tempDir("va-killed-");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--no-skill", "--yes"], killAt("copyFileSync")).signal).toBe("SIGKILL");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--no-skill", "--yes"]).code).toBe(0);
    const removed = va(home, ["uninstall", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });

  it("setup killed while it copies the server: uninstall right after leaves the home empty", () => {
    const home = tempDir("va-killed-");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--no-skill", "--yes"], killAt("copyFileSync")).signal).toBe("SIGKILL");
    const removed = va(home, ["uninstall", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });
});
