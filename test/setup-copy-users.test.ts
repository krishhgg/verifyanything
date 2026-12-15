// A copy setup made stays while any agent's config starts it. A person may keep a second Claude Code
// account under another CLAUDE_CONFIG_DIR, or Codex under another CODEX_HOME, and run setup once from
// each shell. A later run from a shell without the variable, or with another value, must still see the
// configs that start the copy: the default ones, and every one setup registered the copy in.
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, packageVersion, planSetup, planUninstall, type ClientId } from "../src/setup/clients.js";
import { copyBase } from "../src/setup/copy.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const ENV = ["HOME", "PATH", "VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ["VA_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "XDG_DATA_HOME"] as const) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** A temp folder as the real home, so CLAUDE_CONFIG_DIR and CODEX_HOME apply, and no claude CLI on PATH. */
function realHome(): string {
  const h = tempDir("va-users-");
  process.env.HOME = h;
  process.env.PATH = ["/usr/bin", "/bin"].join(":");
  return h;
}

/** Runs setup or uninstall for `clients` with the copy launcher, with the agent variables `env` sets for this run only. */
function run(h: string, kind: "setup" | "uninstall", clients: ClientId[], env: { CLAUDE_CONFIG_DIR?: string; CODEX_HOME?: string } = {}) {
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const) {
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  const ctx = makeContext({ home: h, launcher: "copy" });
  expect(ctx.realHome).toBe(true);
  const plan = kind === "setup" ? planSetup(ctx, { clients, skill: false, mcp: true }) : planUninstall(ctx, clients, { skill: false });
  const results = applyActions(ctx, plan);
  expect(results.filter((r) => !r.ok).map((r) => r.message)).toEqual([]);
  for (const k of ["CLAUDE_CONFIG_DIR", "CODEX_HOME"] as const) delete process.env[k];
  return results;
}

const copyDir = (h: string): string => join(copyBase(h, true), packageVersion());

describe.skipIf(process.platform === "win32")("a copy another account's config starts", () => {
  it("stays when uninstall from a shell without CLAUDE_CONFIG_DIR removes the default account's entry", () => {
    const h = realHome();
    const work = join(h, ".claude-work");
    mkdirSync(work);
    run(h, "setup", ["claude-code"], { CLAUDE_CONFIG_DIR: work });
    run(h, "setup", ["claude-code"]);
    expect(readFileSync(join(work, ".claude.json"), "utf8")).toContain(copyDir(h));
    const results = run(h, "uninstall", ["claude-code"]);
    expect(results.map((r) => r.action.kind)).not.toContain("remove-copy");
    expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
    // Uninstall from the other account's shell then removes the last entry and the copy.
    const last = run(h, "uninstall", ["claude-code"], { CLAUDE_CONFIG_DIR: work });
    expect(last.find((r) => r.action.kind === "remove-copy")?.message).toBe("removed");
    expect(existsSync(copyDir(h))).toBe(false);
  });

  it("stays when an uninstall for another agent runs while CODEX_HOME is unset", () => {
    const h = realHome();
    const codex = join(h, "codex-work");
    mkdirSync(codex);
    run(h, "setup", ["codex"], { CODEX_HOME: codex });
    run(h, "uninstall", ["cursor"]);
    expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
  });

  it("an upgrade keeps the older copy a config under another CODEX_HOME starts, as its marker records", () => {
    const h = realHome();
    const codex = join(h, "codex-work");
    mkdirSync(codex);
    // An older version's copy, which setup registered in codex-work/config.toml.
    const old = join(copyBase(h, true), "0.0.1");
    mkdirSync(join(old, "dist"), { recursive: true });
    writeFileSync(join(old, "dist", "cli.js"), "");
    const config = join(codex, "config.toml");
    writeFileSync(join(old, ".verifyanything-copy.json"), JSON.stringify({ package: "verifyanything", version: "0.0.1", folders: [], configs: [config] }));
    writeFileSync(config, `[mcp_servers.verifyanything]\ncommand = "node"\nargs = ["${join(old, "dist", "cli.js")}", "mcp"]\n`);
    const results = run(h, "setup", ["cursor"]);
    expect(results.filter((r) => r.action.kind === "remove-copy").map((r) => r.action.path)).not.toContain(old);
    expect(existsSync(join(old, "dist", "cli.js"))).toBe(true);
  });

  it("stays while the default config starts it and CODEX_HOME names another folder", () => {
    const h = realHome();
    mkdirSync(join(h, ".codex"));
    const codex = join(h, "codex-work");
    mkdirSync(codex);
    run(h, "setup", ["codex"]);
    expect(readFileSync(join(h, ".codex", "config.toml"), "utf8")).toContain(copyDir(h));
    // The marker of a copy an older setup made lists no config, so only the default path can tell.
    const results = run(h, "uninstall", ["cursor"], { CODEX_HOME: codex });
    expect(results.map((r) => r.action.kind)).not.toContain("remove-copy");
    expect(existsSync(join(copyDir(h), "dist", "cli.js"))).toBe(true);
  });
});
