import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { shellJoin } from "../src/core/exec.js";
import { scratchCopyWarning } from "../src/core/checks.js";
import { copyBase } from "../src/setup/copy.js";
import { planSetup, resolveLauncher, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

describe("cross-platform path and command helpers", () => {
  it("quotes multi-argument commands for cmd.exe on Windows and sh on POSIX", () => {
    expect(shellJoin(["node -e '1+1'"], "win32")).toBe("node -e '1+1'");
    expect(shellJoin(["node", "-e", "setTimeout(() => {}, 30000)"], "win32")).toBe('node -e "setTimeout(() => {}, 30000)"');
    expect(shellJoin(["node", "-e", 'console.log("hi")'], "win32")).toBe('node -e "console.log(\\"hi\\")"');
    expect(shellJoin(["cmd", "", "C:\\dir\\"], "win32")).toBe('cmd "" "C:\\dir\\\\"');
    expect(shellJoin(["node", "-e", "setTimeout(() => {}, 30000)"], "linux")).toBe("node -e 'setTimeout(() => {}, 30000)'");
  });

  it("uses POSIX separators for linux and darwin copyBase and launcher paths on every host OS", () => {
    expect(copyBase("/home/ada", true, "linux", {})).toBe("/home/ada/.local/share/verifyanything");
    expect(copyBase("/home/ada", true, "linux", { XDG_DATA_HOME: "/var/data" })).toBe("/var/data/verifyanything");
    expect(copyBase("/Users/ada", true, "darwin", {})).toBe("/Users/ada/Library/Application Support/verifyanything");
    expect(copyBase("C:\\Users\\Ada", true, "win32", {})).toBe("C:\\Users\\Ada\\AppData\\Local\\verifyanything");

    const linuxLauncher = resolveLauncher("copy", { execPath: "/usr/bin/node", env: {}, home: "/home/ada", platform: "linux" }, { home: "/home/ada", realHome: true });
    expect(linuxLauncher.args[0]).toMatch(/^\/home\/ada\/\.local\/share\/verifyanything\/[^/]+\/dist\/cli\.js$/);
  });

  it("canonicalizes existing ancestors of nonexistent setup targets inside a stand-in home", () => {
    const root = tempDir("va-alias-");
    const realHome = join(root, "real-home");
    const aliasHome = join(root, "alias-home");
    mkdirSync(realHome, { recursive: true });
    symlinkSync(realHome, aliasHome, "dir");
    const ctx: SetupContext = {
      home: aliasHome,
      realHome: false,
      launcher: { kind: "local", command: process.execPath, args: [join(import.meta.dirname, "..", "dist", "cli.js"), "mcp"] },
    };
    const actions = planSetup(ctx, { clients: ["claude-code"], skill: true, mcp: true });
    expect(actions.filter((a) => a.blocked)).toEqual([]);
  });

  it("detects a scratch copy under tmpdir even when reached via a symlink or 8.3 path", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    expect(scratchCopyWarning(repo)).toMatch(/under the temp directory/);
    // Also check raw tmpdir() spelling (which may be an 8.3 short path like RUNNER~1 on Windows).
    const rawTmp = tmpdir();
    const nativeTmp = realpathSync.native(rawTmp);
    if (rawTmp !== nativeTmp && repo.startsWith(nativeTmp)) {
      const shortSpelling = rawTmp + repo.slice(nativeTmp.length);
      expect(scratchCopyWarning(shortSpelling)).toMatch(/under the temp directory/);
    }
    const aliasParent = tempDir("va-scratch-link-");
    const linked = join(aliasParent, "repo-link");
    symlinkSync(repo, linked, "dir");
    expect(scratchCopyWarning(linked)).toMatch(/under the temp directory/);
    writeFileSync(join(repo, "b.txt"), "b\n");
  });
});
