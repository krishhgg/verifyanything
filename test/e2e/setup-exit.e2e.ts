// Interactive setup and uninstall exit the way --yes does. A change that fails, for example on a folder the
// person cannot write, used to end with exit 0 and a closing line that told the person to press Space on
// an agent they had already selected, or said "Done". A cancel or a "No" left exit 0 too, while the same
// run from a script exits 1 with needs_confirmation.
import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, tempDir } from "../helpers.js";
import { CLI, hashTree, standInHome, va } from "./support.js";
import { KEY, runInPty } from "./pty.js";

afterAll(cleanupTemp);

function terminalEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, CI: undefined, NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: "xterm-256color", VA_HOME: home };
}

describe("an interactive run that applies nothing", () => {
  it("exits 1 after Ctrl-C", () => {
    const home = standInHome();
    const before = hashTree(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      steps: [{ expect: "Which agents should get Verify Anything?" }, { send: KEY.ctrlC }, { expect: "No changes made." }],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(1);
    expect(hashTree(home)).toEqual(before);
  });
});

describe("an interactive plan whose only changes are blocked", () => {
  it("exits 1, as the same plan does from a script", () => {
    // Only Cursor is detected, so it starts selected, and its mcp.json does not parse.
    const home = tempDir("va-e2e-blocked-home-");
    mkdirSync(join(home, ".cursor"));
    writeFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers": {');
    const r = runInPty({
      argv: [process.execPath, CLI, "setup", "--mcp", "--no-skill"],
      env: terminalEnv(home),
      cols: 300,
      steps: [{ expect: "◼ Cursor" }, { send: KEY.enter }, { expect: "Some changes are blocked; see above." }],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.screen).toContain("blocked Cursor");
    expect(r.exitCode).toBe(1);
  });
});

describe.skipIf(process.getuid?.() === 0)("interactive setup and uninstall when a change fails", () => {
  const locked: string[] = [];
  afterAll(() => {
    for (const dir of locked) chmodSync(dir, 0o755);
  });
  const lock = (...dirs: string[]): void => {
    for (const dir of dirs) {
      chmodSync(dir, 0o555);
      locked.push(dir);
    }
  };

  it("exits 1 from setup and says only that the changes failed", () => {
    // Only Cursor is detected, so it starts selected, and its folder cannot be written.
    const home = tempDir("va-e2e-locked-home-");
    mkdirSync(join(home, ".cursor"));
    lock(join(home, ".cursor"));
    const r = runInPty({
      argv: [process.execPath, CLI, "setup", "--mcp"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "◼ Cursor" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "changes failed. Fix what the fail lines say, then rerun." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(1);
    expect(r.screen).toContain("fail Cursor MCP server");
    expect(r.screen).not.toContain("press Space");
    expect(r.screen).not.toContain("Restart");
  });

  it("exits 1 from uninstall and does not say done", () => {
    const home = tempDir("va-e2e-locked-home-");
    mkdirSync(join(home, ".cursor"));
    expect(va(["setup", "--home", home, "--client", "cursor", "--yes"]).code).toBe(0);
    lock(join(home, ".cursor"), join(home, ".cursor", "skills"));
    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "◼ Cursor" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "1 change failed. Fix what the fail line says, then rerun." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(1);
    expect(r.screen).toContain("kept:");
    expect(r.screen).not.toContain("Done.");
    expect(r.screen).not.toContain("Restart");
  });
});
