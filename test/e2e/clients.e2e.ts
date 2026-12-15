import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launch } from "../../src/core/exec.js";
import { cleanupTemp, tempDir } from "../helpers.js";
import { CLI, has, standInHome, va } from "./support.js";
import { stableNodePath } from "../../src/setup/clients.js";

// Each agent CLI reads the config that `va setup` wrote into a stand-in home and starts the server
// from it. None of these commands needs a login. HOME always points at the stand-in, so nothing
// here can read or write the real ~/.claude.json, ~/.codex, or ~/.cursor.
// A CLI that is not installed skips its test, and the skip reason names the CLI.

const CLIENTS = { claude: has("claude"), codex: has("codex"), "cursor-agent": has("cursor-agent") };

beforeAll(() => {
  const missing = Object.entries(CLIENTS).filter(([, ok]) => !ok).map(([bin]) => bin);
  if (missing.length) console.warn(`Skipping real-client checks for ${missing.join(", ")}: not on PATH.`);
});
afterAll(cleanupTemp);

// Run each client from an empty folder. Run from the stand-in home itself, Cursor treats ~/.cursor/mcp.json
// as a project config and holds every server for approval.
function run(bin: string, args: string[], env: NodeJS.ProcessEnv, cwd: string = tempDir("va-e2e-cwd-")): { code: number; out: string; err: string } {
  const l = launch(bin, args);
  const r = spawnSync(l.file, l.args, { cwd, encoding: "utf8", timeout: 90_000, env: { ...process.env, ...env, NO_COLOR: "1" }, windowsVerbatimArguments: l.windowsVerbatimArguments });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

function setUp(home: string, client: string): void {
  const r = va(["setup", "--home", home, "--client", client, "--mcp", "--no-skill", "--yes"]);
  expect(r.code, r.out + r.err).toBe(0);
}

function tearDown(home: string, client: string): void {
  const r = va(["uninstall", "--home", home, "--client", client, "--yes"]);
  expect(r.code, r.out + r.err).toBe(0);
}

describe("real agent CLIs read the config setup wrote", () => {
  it.skipIf(!CLIENTS.claude)("Claude Code connects to the server, and stops listing it after uninstall (needs the claude CLI)", () => {
    const home = standInHome();
    const env = { HOME: home, CLAUDE_CONFIG_DIR: home };
    setUp(home, "claude-code");
    // Claude Code 2.1.337 and later check a user server only from a folder the person trusts, and report
    // "Not checked (folder not trusted)" anywhere else. Trust the folder the test runs claude from.
    const cwd = tempDir("va-e2e-cwd-");
    const configFile = join(home, ".claude.json");
    const config = JSON.parse(readFileSync(configFile, "utf8")) as { projects?: Record<string, Record<string, unknown>> };
    config.projects = { ...config.projects, [cwd]: { ...config.projects?.[cwd], hasTrustDialogAccepted: true } };
    writeFileSync(configFile, JSON.stringify(config, null, 2) + "\n");

    const get = run("claude", ["mcp", "get", "verifyanything"], env, cwd);
    expect(get.code, get.out + get.err).toBe(0);
    expect(get.out).toMatch(/Status: .*Connected/);
    expect(get.out).toContain(`Args: ${CLI} mcp`);
    // The person's own server is still configured next to ours.
    expect(run("claude", ["mcp", "list"], env, cwd).out).toMatch(/^other: /m);

    tearDown(home, "claude-code");
    const gone = run("claude", ["mcp", "get", "verifyanything"], env, cwd);
    expect(gone.code).not.toBe(0);
    expect(gone.out + gone.err).toContain('No MCP server named "verifyanything"');
  });

  it.skipIf(!CLIENTS.codex)("Codex parses the server entry with its timeouts, and stops listing it after uninstall (needs the codex CLI)", () => {
    const home = standInHome();
    const env = { HOME: home, CODEX_HOME: `${home}/.codex` };
    setUp(home, "codex");

    // `codex mcp get` reads and validates config.toml but does not start the server. A real connection needs a login.
    const get = run("codex", ["mcp", "get", "verifyanything", "--json"], env);
    expect(get.code, get.out + get.err).toBe(0);
    const entry = JSON.parse(get.out) as { enabled: boolean; transport: { type: string; command: string; args: string[] }; startup_timeout_sec: number; tool_timeout_sec: number };
    expect(entry.enabled).toBe(true);
    expect(entry.transport).toMatchObject({ type: "stdio", command: stableNodePath(), args: [CLI, "mcp"] });
    expect(entry.startup_timeout_sec).toBe(30);
    expect(entry.tool_timeout_sec).toBe(1800);
    expect(run("codex", ["mcp", "get", "other", "--json"], env).code).toBe(0);

    tearDown(home, "codex");
    const gone = run("codex", ["mcp", "get", "verifyanything", "--json"], env);
    expect(gone.code).not.toBe(0);
    expect(gone.out + gone.err).toContain("No MCP server named 'verifyanything' found.");
  });

  it.skipIf(!CLIENTS["cursor-agent"])("Cursor starts the server and lists all 18 tools, and stops listing it after uninstall (needs the cursor-agent CLI)", () => {
    const home = standInHome();
    const env = { HOME: home };
    setUp(home, "cursor");

    const list = run("cursor-agent", ["mcp", "list"], env);
    expect(list.code, list.out + list.err).toBe(0);
    expect(list.out).toContain("verifyanything: ready");

    const tools = run("cursor-agent", ["mcp", "list-tools", "verifyanything"], env);
    expect(tools.code, tools.out + tools.err).toBe(0);
    expect(tools.out).toContain("Tools for verifyanything (18):");
    for (const t of ["survey_repo", "plan_verification", "register_check", "check_can_fail", "evidence_report", "verification_drift"]) {
      expect(tools.out).toContain(`- ${t} (`);
    }

    tearDown(home, "cursor");
    const gone = run("cursor-agent", ["mcp", "list-tools", "verifyanything"], env);
    expect(gone.code).not.toBe(0);
  });
});
