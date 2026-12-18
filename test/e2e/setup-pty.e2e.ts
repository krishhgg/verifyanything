import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, linkSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, tempDir } from "../helpers.js";
import { launch } from "../../src/core/exec.js";
import { stableNodePath } from "../../src/setup/clients.js";
import { CLI, EXISTING_CONFIGS, evidenceDir, has, hashTree, standInHome, va } from "./support.js";
import { KEY, runInPty, type PtyStep } from "./pty.js";

afterAll(cleanupTemp);

// A person's terminal: no CI flag (it changes how prompt libraries draw), a real TERM, and a stand-in home.
// VA_HOME is the only thing that points setup at the stand-in; HOME stays as it is so setup keeps its
// stand-in code path (edit files directly) instead of calling the real `claude` binary.
function terminalEnv(home: string): NodeJS.ProcessEnv {
  return { ...process.env, CI: undefined, NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: "xterm-256color", VA_HOME: home };
}

const CONFIG_FILES = Object.keys(EXISTING_CONFIGS);

function configHashes(home: string): Record<string, string> {
  const all = hashTree(home);
  return Object.fromEntries(CONFIG_FILES.map((f) => [f, all[f]!]));
}

// All three agents are detected, so they start selected: keep them, opt into MCP (Left -> Yes), approve.
const SETUP_ALL_MCP: PtyStep[] = [
  { expect: "Which agents should get Verify Anything?" },
  { expect: "◼ Claude Code" },
  { expect: "◼ Codex" },
  { expect: "◼ Cursor" },
  { send: KEY.enter },
  { expect: "Also register the optional MCP server" },
  { send: KEY.left },
  { send: KEY.enter },
  { expect: "Apply these changes?" },
  { send: KEY.enter },
  { expect: "Restart Claude Code, Codex, Cursor" },
];

describe("interactive setup in a real terminal", () => {
  it("defaults to CLI launcher and skill without modifying agent MCP configs", () => {
    const home = standInHome();
    const before = configHashes(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      cols: 300,
      rows: 50,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { expect: "◼ Claude Code" },
        { expect: "◼ Codex" },
        { expect: "◼ Cursor" },
        { send: KEY.enter },
        { expect: "Also register the optional MCP server" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Restart Claude Code, Codex, Cursor" },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    // MCP configs stay byte-for-byte untouched in the default CLI + skill mode.
    expect(configHashes(home)).toEqual(before);
    expect(r.screen).toContain("ok   Verify Anything CLI launcher: installed");
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) {
      expect(readFileSync(join(home, dir, "verify-anything", "SKILL.md"), "utf8")).toMatch(/^---\nname: verify-anything\n/);
    }
  });

  it("shows the plan, applies it after a yes, and writes each agent's config in the stand-in home when MCP is enabled", () => {
    const home = standInHome();
    const before = configHashes(home);
    const cast = join(evidenceDir(), "setup.cast");
    const r = runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, rows: 50, steps: SETUP_ALL_MCP, cast });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);

    // What the person saw, in order.
    const screen = r.screen;
    const order = [
      "Verify Anything setup",
      "Claude Code (detected)",
      "Planned changes",
      "Apply these changes?",
      "Results",
      "Restart Claude Code, Codex, Cursor, open a repo, and ask:",
      "Use the verify-anything skill to set up verification for this repo and show me the proof.",
      "Use the verify-anything skill to verify this change against main and write the PR evidence report.",
    ];
    let at = -1;
    for (const text of order) {
      const next = screen.indexOf(text, at + 1);
      expect(next, `"${text}" after position ${at}`).toBeGreaterThan(at);
      at = next;
    }
    const plan = screen.slice(screen.indexOf("Planned changes"), screen.indexOf("Apply these changes?"));
    for (const agent of ["Claude Code", "Codex", "Cursor"]) {
      expect(plan).toContain(`change  ${agent}: Add the "verifyanything" MCP server for ${agent}:`);
      expect(plan).toContain(`change  ${agent}: Install the verify-anything skill to`);
    }
    expect(plan).toContain(`edits ${join(home, ".claude.json")}, first backup at ${join(home, ".claude.json.va.backup")}`);
    const results = screen.slice(screen.indexOf("Results"));
    for (const line of ["ok   Verify Anything CLI launcher: installed", "ok   Claude Code MCP server: done", "ok   Codex MCP server: done", "ok   Cursor MCP server: done", "ok   Claude Code skill: installed", "ok   Codex skill: installed", "ok   Cursor skill: installed"]) {
      expect(results).toContain(line);
    }

    // What setup wrote: its own entry added, everything else kept.
    const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claude.numStartups).toBe(4);
    expect(claude.mcpServers.other).toEqual({ type: "stdio", command: "other-server", args: [], env: {} });
    expect(claude.mcpServers.verifyanything).toEqual({ type: "stdio", command: stableNodePath(), args: [CLI, "mcp"], env: {} });
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml.startsWith(EXISTING_CONFIGS[".codex/config.toml"]!)).toBe(true);
    expect(toml).toContain(`[mcp_servers.verifyanything]\ncommand = ${JSON.stringify(stableNodePath())}\nargs = ${JSON.stringify([CLI, "mcp"])}`);
    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(Object.keys(cursor.mcpServers)).toEqual(["other", "verifyanything"]);
    expect(cursor.mcpServers.verifyanything).toEqual({ command: stableNodePath(), args: [CLI, "mcp"] });

    // Each backup holds the file as it was before setup.
    for (const f of CONFIG_FILES) {
      expect(hashTree(home)[`${f}.va.backup`], f).toBe(before[f]);
    }
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) {
      const skill = join(home, dir, "verify-anything");
      expect(readFileSync(join(skill, "SKILL.md"), "utf8")).toMatch(/^---\nname: verify-anything\n/);
      expect(JSON.parse(readFileSync(join(skill, ".verifyanything.json"), "utf8")).package).toBe("verifyanything");
    }

    // The recording is an asciicast v2 file that replays the whole session.
    const lines = readFileSync(cast, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines[0]!)).toMatchObject({ version: 2, width: 300, height: 50 });
    const events = lines.slice(1).map((l) => JSON.parse(l) as [number, string, string]);
    expect(events.filter((e) => e[1] === "i").map((e) => e[2])).toEqual(["\r", "\x1b[D", "\r", "\r"]);
    if (has("asciinema")) {
      const replay = spawnSync("asciinema", ["cat", cast], { encoding: "utf8" });
      expect(replay.status).toBe(0);
      expect(replay.stdout).toContain("Restart Claude Code, Codex, Cursor");
    }
  });

  it("changes nothing when the person answers no at the last prompt", () => {
    const home = standInHome();
    const before = hashTree(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { send: KEY.enter },
        { expect: "Also register the optional MCP server" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.right },
        { send: KEY.enter },
        { expect: "No changes made." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    // Nothing was applied, as with needs_confirmation from a script.
    expect(r.exitCode).toBe(1);
    expect(hashTree(home)).toEqual(before);
  });

  it("asks the questions and shows the plan for --dry-run, but never asks to apply it and writes nothing", () => {
    const home = standInHome();
    const before = hashTree(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "setup", "--dry-run"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { send: KEY.enter },
        { expect: "Also register the optional MCP server" },
        { send: KEY.enter },
        { expect: "Dry run: nothing was written." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen).toContain("Planned changes");
    expect(r.screen).not.toContain("Apply these changes?");
    expect(hashTree(home)).toEqual(before);
  });

  it("does not install the skill with --mcp --no-skill", () => {
    const home = standInHome();
    const r = runInPty({
      argv: [process.execPath, CLI, "setup", "--mcp", "--no-skill"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Restart Claude Code, Codex, Cursor" },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.screen).not.toContain("Also register the optional MCP server");
    // The plan prints the launcher's path, which may hold "skill" (a checkout in wt-skill/), so look for
    // the skill's own lines: its plan line, its result lines, and the note about ~/.agents.
    expect(r.screen).not.toMatch(/the verify-anything skill/i);
    expect(r.screen).not.toMatch(/ skill: /);
    expect(r.screen).not.toContain("~/.agents/skills");
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills", ".agents"]) expect(existsSync(join(home, dir)), dir).toBe(false);
  });

  it("says no agent was selected, instead of asking to restart one, when the person selects none", () => {
    // A home with no agent folders: nothing is detected, so nothing starts selected.
    const home = tempDir("va-e2e-bare-home-");
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "No agent selected." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.screen).toContain("The skill is in ~/.agents/skills");
    expect(r.screen).toContain("press Space on the agent before Enter");
    expect(r.screen).not.toContain("Restart your agent");
  });

  it("changes nothing when the person presses Ctrl-C at the first prompt", () => {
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

  it("reports every action as current on a second run", () => {
    const home = standInHome();
    expect(runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, steps: SETUP_ALL_MCP }).error).toBeNull();
    const after = hashTree(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        // Agents that already have the server start out selected.
        { expect: "◼ Cursor" },
        { send: KEY.enter },
        // Because MCP is already registered, the confirm defaults to Yes so Enter keeps it current.
        { expect: "Also register the optional MCP server" },
        { send: KEY.enter },
        { expect: "Everything is already set up." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen.match(/current (Claude Code|Codex|Cursor|Verify Anything): /g)).toHaveLength(7);
    expect(hashTree(home)).toEqual(after);
  });

  it("preserves refresh-only MCP default for mixed selections (updates existing MCP, leaves new agents CLI + skill only)", () => {
    const home = standInHome();
    const claudeBefore = readFileSync(join(home, ".claude.json"), "utf8");
    const codexBefore = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    // Only Cursor has an older setup-owned MCP entry; Claude Code and Codex do not.
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { verifyanything: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }, null, 2) + "\n");
    const r = runInPty({
      argv: [process.execPath, CLI, "setup"],
      env: terminalEnv(home),
      cols: 300,
      rows: 50,
      steps: [
        { expect: "Which agents should get Verify Anything?" },
        { send: KEY.enter },
        { expect: "Also register the optional MCP server for the new agents" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Restart Cursor, Claude Code, Codex" },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    // Existing Cursor MCP entry refreshed; Claude Code and Codex MCP configs stayed untouched.
    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(cursor.mcpServers.verifyanything.args).toEqual([CLI, "mcp"]);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(claudeBefore);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(codexBefore);
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) {
      expect(readFileSync(join(home, dir, "verify-anything", "SKILL.md"), "utf8")).toMatch(/^---\nname: verify-anything\n/);
    }
  });
});

describe("interactive uninstall in a real terminal", () => {
  it("removes only what setup added and leaves each config byte for byte as it was", () => {
    const home = standInHome();
    const before = configHashes(home);
    const filesBefore = hashTree(home);
    expect(runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, steps: SETUP_ALL_MCP }).error).toBeNull();
    // A skill folder setup did not install must survive.
    const foreign = join(home, ".agents", "skills", "verify-anything");
    writeFileSync(join(home, "keep.txt"), "not ours\n");
    spawnSync("mkdir", ["-p", foreign]);

    const cast = join(evidenceDir(), "uninstall.cast");
    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall"],
      env: terminalEnv(home),
      cols: 300,
      cast,
      steps: [
        { expect: "Remove Verify Anything from which agents?" },
        { expect: "◼ Cursor (detected, skill installed, MCP registered)" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Done. Restart Claude Code, Codex, Cursor." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen.match(/ok {3}\S.* removed/g)).toHaveLength(7);

    expect(configHashes(home)).toEqual(before);
    // No backups or other files left behind: every file is one the home had, or the person added.
    expect(hashTree(home)).toEqual({ ...filesBefore, "keep.txt": hashTree(home)["keep.txt"] });
    // The skills folders setup made are gone too; the folder the person made stays.
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) expect(existsSync(join(home, dir)), dir).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(readFileSync(join(home, "keep.txt"), "utf8")).toBe("not ours\n");
  });

  it("keeps the ~/.agents skill when uninstall names one agent, and offers that skill as its own choice in a terminal", () => {
    const home = standInHome();
    const shared = join(home, ".agents", "skills", "verify-anything", "SKILL.md");
    // The README's skill-only install for agents without MCP, then Cursor.
    expect(va(["setup", "--home", home, "--yes"]).code).toBe(0);
    expect(va(["setup", "--home", home, "--client", "cursor", "--yes"]).code).toBe(0);
    const scoped = va(["uninstall", "--home", home, "--client", "cursor", "--yes"]);
    expect(scoped.code, scoped.out).toBe(0);
    expect(scoped.out).not.toContain("Other agents");
    expect(existsSync(shared)).toBe(true);

    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Remove Verify Anything from which agents?" },
        { expect: "◼ Other agents (~/.agents/skills)" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Done." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(existsSync(shared)).toBe(false);
  });

  // Enter at the agent list must not report "Nothing to change." while setup's entry or skill is still there.
  it("starts with an agent selected whose config it cannot edit, and fails as --yes does", () => {
    const home = standInHome();
    expect(va(["setup", "--home", home, "--client", "codex", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
    const config = join(home, ".codex", "config.toml");
    writeFileSync(config, `${readFileSync(config, "utf8")}\n[[mcp_servers]]\nname = "x"\n`);
    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall"],
      env: terminalEnv(home),
      cols: 300,
      steps: [{ expect: "Remove Verify Anything from which agents?" }, { expect: "◼ Codex (detected, config needs a fix)" }, { send: KEY.enter }, { expect: "Some changes are blocked" }],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(1);
    expect(r.screen).toContain("[[mcp_servers]]");
    expect(r.screen).not.toContain("Nothing to change.");
  });

  it("starts with the agents selected whose skill uninstall --no-skill left, and removes it", () => {
    const home = standInHome();
    expect(va(["setup", "--home", home, "--client", "codex", "--client", "claude-code", "--mcp", "--yes"]).code).toBe(0);
    expect(va(["uninstall", "--home", home, "--no-skill", "--yes"]).code).toBe(0);
    const skills = [join(home, ".codex", "skills", "verify-anything"), join(home, ".claude", "skills", "verify-anything")];
    for (const s of skills) expect(existsSync(s), s).toBe(true);
    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall"],
      env: terminalEnv(home),
      cols: 300,
      steps: [
        { expect: "Remove Verify Anything from which agents?" },
        { expect: "◼ Claude Code (detected, skill installed)" },
        { expect: "◼ Codex (detected, skill installed)" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Done." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    for (const s of skills) expect(existsSync(s), s).toBe(false);
  });

  it("shows the plan for uninstall --dry-run and removes nothing", () => {
    const home = standInHome();
    expect(va(["setup", "--home", home, "--all-detected", "--mcp", "--yes"]).code).toBe(0);
    const before = hashTree(home);
    const r = runInPty({
      argv: [process.execPath, CLI, "uninstall", "--dry-run"],
      env: terminalEnv(home),
      cols: 300,
      steps: [{ expect: "Remove Verify Anything from which agents?" }, { expect: "◼ Cursor" }, { send: KEY.enter }, { expect: "Dry run: nothing was written." }],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen).toContain("Remove the \"verifyanything\" MCP server from Cursor");
    expect(r.screen).not.toContain("Apply these changes?");
    expect(hashTree(home)).toEqual(before);
  });

  it("asks for --yes or va uninstall, not va setup, to apply an uninstall plan", () => {
    const home = standInHome();
    expect(va(["setup", "--home", home, "--client", "cursor", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
    const r = va(["uninstall", "--home", home]);
    expect(r.code).toBe(1);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("Rerun with --yes to apply, or run va uninstall in a terminal to choose interactively.");
  });

  it("leaves a hand-formatted config byte for byte as it was, with no backup left", () => {
    const home = standInHome({ ".claude.json": '{"numStartups":4}', ".cursor/mcp.json": '{ "mcpServers": { "other": { "command": "x" } } }\n' });
    const before = hashTree(home);
    expect(va(["setup", "--home", home, "--client", "claude-code", "--client", "cursor", "--mcp", "--no-skill", "--yes"]).code).toBe(0);
    const r = va(["uninstall", "--home", home, "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`restored ${join(home, ".claude.json")} byte for byte`);
    expect(hashTree(home)).toEqual(before);
  });
});

describe("the command setup registers, after a Node upgrade", () => {
  // An fnm-style install in a temp folder: each Node version in its own folder, and a default alias
  // that links to the current one. Setup runs from the old version, then the upgrade repoints the alias
  // and deletes that version.
  it.skipIf(process.platform === "win32")("still starts the server once the old Node is gone, with no node on PATH", () => {
    const fnm = join(tempDir("va-e2e-fnm-"), "fnm");
    const install = (version: string): string => {
      const dir = join(fnm, "node-versions", version, "installation");
      mkdirSync(join(dir, "bin"), { recursive: true });
      try {
        linkSync(process.execPath, join(dir, "bin", "node"));
      } catch {
        copyFileSync(process.execPath, join(dir, "bin", "node"));
        chmodSync(join(dir, "bin", "node"), 0o755);
      }
      mkdirSync(join(fnm, "aliases"), { recursive: true });
      rmSync(join(fnm, "aliases", "default"), { force: true });
      symlinkSync(dir, join(fnm, "aliases", "default"));
      return join(dir, "bin", "node");
    };
    const old = install("v24.0.0");

    const home = standInHome();
    const setup = spawnSync(old, [CLI, "setup", "--home", home, "--client", "cursor", "--mcp", "--no-skill", "--yes"], { encoding: "utf8", env: { ...process.env, FNM_DIR: fnm, NO_COLOR: "1" } });
    expect(setup.status, setup.stdout + setup.stderr).toBe(0);
    const entry = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.verifyanything as { command: string; args: string[] };

    expect(entry.command).toBe(join(fnm, "aliases", "default", "bin", "node"));
    install("v25.0.0");
    rmSync(join(fnm, "node-versions", "v24.0.0"), { recursive: true });

    // Start the server as an agent would, from an app whose PATH has no node on it.
    const initialize = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "e2e", version: "1" } } };
    const server = spawnSync(entry.command, entry.args, { input: JSON.stringify(initialize) + "\n", encoding: "utf8", timeout: 30_000, env: { PATH: "/usr/bin:/bin", HOME: home } });
    expect(server.error, `${entry.command}: ${server.error?.message}`).toBeUndefined();
    expect(server.stdout).toContain('"serverInfo"');
  });
});

describe("setup through the real claude CLI", () => {
  // HOME is a temp folder, so setup takes its real-home path and runs `claude mcp add`. HOME and
  // CLAUDE_CONFIG_DIR both point into the temp folder, so the real ~/.claude.json is never touched.
  it.skipIf(!has("claude"))("backs up the config claude mcp add rewrites, and uninstall deletes the backup once the file matches it (needs the claude CLI)", () => {
    const home = tempDir("va-e2e-claude-home-");
    const dir = join(home, "claude-config");
    mkdirSync(dir);
    const config = join(dir, ".claude.json");
    const env = { HOME: home, CLAUDE_CONFIG_DIR: dir, VA_HOME: undefined };
    // Claude Code writes the file first, as on any machine where it has run.
    const claude = launch("claude", ["mcp", "add", "--scope", "user", "other", "--", "other-server"]);
    const seed = spawnSync(claude.file, claude.args, { cwd: home, encoding: "utf8", env: { ...process.env, ...env }, windowsVerbatimArguments: claude.windowsVerbatimArguments });
    expect(seed.status, seed.stdout + seed.stderr).toBe(0);
    const original = readFileSync(config, "utf8");

    const setup = va(["setup", "--client", "claude-code", "--mcp", "--no-skill", "--yes"], { env });
    expect(setup.code, setup.out + setup.err).toBe(0);
    expect(setup.out).toContain(`first backup kept at ${config}.va.backup`);
    expect(readFileSync(`${config}.va.backup`, "utf8")).toBe(original);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers.verifyanything.args).toEqual([CLI, "mcp"]);
    expect(existsSync(join(home, ".claude.json"))).toBe(false);

    const removed = va(["uninstall", "--client", "claude-code", "--yes"], { env });
    expect(removed.code, removed.out + removed.err).toBe(0);
    expect(readFileSync(config, "utf8")).toBe(original);
    expect(existsSync(`${config}.va.backup`)).toBe(false);
  });
});
