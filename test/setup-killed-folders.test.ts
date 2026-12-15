// Uninstall removes the folders setup created once they are empty. A run killed partway must not lose
// their list: the next setup or uninstall finishes the job, and the home ends as setup found it.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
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

/** A script for node -r that SIGKILLs the process when it renames a file whose name ends with `suffix`, before the rename. */
function killAtRename(suffix: string): string {
  const file = join(tempDir("va-kill-"), "kill-at-rename.cjs");
  writeFileSync(file, `const fs = require("fs"); const rename = fs.renameSync;\nfs.renameSync = (a, b) => { if (String(a).endsWith(${JSON.stringify(suffix)})) process.kill(process.pid, "SIGKILL"); return rename(a, b); };\n`);
  return file;
}

function va(home: string, args: string[], preload?: string, extra: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, VA_HOME: home, CLAUDE_CONFIG_DIR: undefined, CODEX_HOME: undefined, GEMINI_CLI_HOME: undefined, NO_COLOR: "1", ...extra };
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

  // Setup writes each file to a temp file beside it, then renames it into place. A kill before the
  // rename leaves the temp file, which holds the whole config, and keeps the folder from being empty.
  it.each(["config.toml.va.tmp", "config.toml.va.created.tmp", ".claude.json.va.tmp", "mcp.json.va.tmp"])("setup killed before it renames %s: uninstall leaves the home empty", (suffix) => {
    const home = tempDir("va-killed-");
    const client = suffix.startsWith("config.toml") ? "codex" : suffix.startsWith(".claude") ? "claude-code" : "cursor";
    expect(va(home, ["setup", "--client", client, "--mcp", "--no-skill", "--yes"], killAtRename(suffix)).signal).toBe("SIGKILL");
    expect(contents(home).some((p) => p.endsWith(suffix))).toBe(true);
    const removed = va(home, ["uninstall", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });

  it("setup with CODEX_HOME outside the home: uninstall removes the folders setup made for it", () => {
    const home = tempDir("va-killed-");
    const outside = join(tempDir("va-outside-"), "a", "codex-work");
    // CODEX_HOME applies only to the real home, so HOME is the temp folder here, and nothing points outside it but CODEX_HOME.
    const env = { HOME: home, VA_HOME: undefined, CODEX_HOME: outside, XDG_DATA_HOME: undefined, XDG_CONFIG_HOME: undefined, LOCALAPPDATA: undefined };
    const setup = va(home, ["setup", "--home", home, "--client", "codex", "--mcp", "--yes"], undefined, env);
    expect(setup.code, setup.out).toBe(0);
    expect(existsSync(join(outside, "config.toml"))).toBe(true);
    const removed = va(home, ["uninstall", "--home", home, "--yes"], undefined, env);
    expect(removed.code, removed.out).toBe(0);
    expect(existsSync(join(outside, "..")), removed.out).toBe(false);
    expect(contents(home)).toEqual([]);
  });

  it("setup killed while it copies the server: after a rerun, uninstall leaves the home empty", () => {
    const home = tempDir("va-killed-");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--mcp", "--no-skill", "--yes"], killAt("copyFileSync")).signal).toBe("SIGKILL");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
    const removed = va(home, ["uninstall", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });

  it("setup killed while it copies the server: uninstall right after leaves the home empty", () => {
    const home = tempDir("va-killed-");
    expect(va(home, ["setup", "--client", "codex", "--launcher", "copy", "--mcp", "--no-skill", "--yes"], killAt("copyFileSync")).signal).toBe("SIGKILL");
    const removed = va(home, ["uninstall", "--yes"]);
    expect(removed.code, removed.out).toBe(0);
    expect(contents(home)).toEqual([]);
  });
});
