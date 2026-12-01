import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp } from "../helpers.js";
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

// Pick all three agents, keep the skill, approve.
const SETUP_ALL: PtyStep[] = [
  { expect: "Which agents should get Verify Anything?" },
  { send: KEY.space },
  { send: KEY.down },
  { send: KEY.space },
  { send: KEY.down },
  { send: KEY.space },
  { expect: "◼ Cursor" },
  { send: KEY.enter },
  { expect: "Also install the verify-anything skill" },
  { send: KEY.enter },
  { expect: "Apply these changes?" },
  { send: KEY.enter },
  { expect: "Restart Claude Code, Codex, Cursor" },
];

describe("interactive setup in a real terminal", () => {
  it("shows the plan, applies it after a yes, and writes each agent's config in the stand-in home", () => {
    const home = standInHome();
    const before = configHashes(home);
    const cast = join(evidenceDir(), "setup.cast");
    const r = runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, rows: 50, steps: SETUP_ALL, cast });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);

    // What the person saw, in order.
    const screen = r.screen;
    const order = ["Verify Anything setup", "Claude Code (detected)", "Planned changes", "Apply these changes?", "Results", "Restart Claude Code, Codex, Cursor, open a repo, and ask:"];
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
    for (const line of ["ok   Claude Code MCP server: done", "ok   Codex MCP server: done", "ok   Cursor MCP server: done", "ok   Claude Code skill: installed", "ok   Codex skill: installed", "ok   Cursor skill: installed"]) {
      expect(results).toContain(line);
    }

    // What setup wrote: its own entry added, everything else kept.
    const claude = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8"));
    expect(claude.numStartups).toBe(4);
    expect(claude.mcpServers.other).toEqual({ type: "stdio", command: "other-server", args: [], env: {} });
    expect(claude.mcpServers.verifyanything).toEqual({ type: "stdio", command: process.execPath, args: [CLI, "mcp"], env: {} });
    const toml = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    expect(toml.startsWith(EXISTING_CONFIGS[".codex/config.toml"]!)).toBe(true);
    expect(toml).toContain(`[mcp_servers.verifyanything]\ncommand = ${JSON.stringify(process.execPath)}\nargs = ${JSON.stringify([CLI, "mcp"])}`);
    const cursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(Object.keys(cursor.mcpServers)).toEqual(["other", "verifyanything"]);
    expect(cursor.mcpServers.verifyanything).toEqual({ command: process.execPath, args: [CLI, "mcp"] });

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
    expect(events.filter((e) => e[1] === "i").map((e) => e[2])).toEqual([" ", "\x1b[B", " ", "\x1b[B", " ", "\r", "\r", "\r"]);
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
        { send: KEY.space },
        { send: KEY.enter },
        { expect: "Also install the verify-anything skill" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.right },
        { send: KEY.enter },
        { expect: "No changes made." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(hashTree(home)).toEqual(before);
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
    expect(hashTree(home)).toEqual(before);
  });

  it("reports every action as current on a second run", () => {
    const home = standInHome();
    expect(runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, steps: SETUP_ALL }).error).toBeNull();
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
        { expect: "Also install the verify-anything skill" },
        { send: KEY.enter },
        { expect: "Everything is already set up." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen.match(/current (Claude Code|Codex|Cursor): /g)).toHaveLength(6);
    expect(hashTree(home)).toEqual(after);
  });
});

describe("interactive uninstall in a real terminal", () => {
  it("removes only what setup added and leaves each config byte for byte as it was", () => {
    const home = standInHome();
    const before = configHashes(home);
    const filesBefore = hashTree(home);
    expect(runInPty({ argv: [process.execPath, CLI, "setup"], env: terminalEnv(home), cols: 300, steps: SETUP_ALL }).error).toBeNull();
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
        { expect: "◼ Cursor (detected, already registered)" },
        { send: KEY.enter },
        { expect: "Apply these changes?" },
        { send: KEY.enter },
        { expect: "Done. Restart Claude Code, Codex, Cursor." },
      ],
    });
    expect(r.error, r.screen).toBeNull();
    expect(r.exitCode).toBe(0);
    expect(r.screen.match(/ok {3}\S.* removed/g)).toHaveLength(6);

    expect(configHashes(home)).toEqual(before);
    // No backups or other files left behind: every file is one the home had, or the person added.
    expect(hashTree(home)).toEqual({ ...filesBefore, "keep.txt": hashTree(home)["keep.txt"] });
    // The skills folders setup made are gone too; the folder the person made stays.
    for (const dir of [".claude/skills", ".codex/skills", ".cursor/skills"]) expect(existsSync(join(home, dir)), dir).toBe(false);
    expect(existsSync(foreign)).toBe(true);
    expect(readFileSync(join(home, "keep.txt"), "utf8")).toBe("not ours\n");
  });

  it("asks for --yes or va uninstall, not va setup, to apply an uninstall plan", () => {
    const home = standInHome();
    expect(va(["setup", "--home", home, "--client", "cursor", "--no-skill", "--yes"]).code).toBe(0);
    const r = va(["uninstall", "--home", home]);
    expect(r.code).toBe(1);
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("Rerun with --yes to apply, or run va uninstall in a terminal to choose interactively.");
  });

  it("leaves a hand-formatted config byte for byte as it was, with no backup left", () => {
    const home = standInHome({ ".claude.json": '{"numStartups":4}', ".cursor/mcp.json": '{ "mcpServers": { "other": { "command": "x" } } }\n' });
    const before = hashTree(home);
    expect(va(["setup", "--home", home, "--client", "claude-code", "--client", "cursor", "--no-skill", "--yes"]).code).toBe(0);
    const r = va(["uninstall", "--home", home, "--yes"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`restored ${join(home, ".claude.json")} byte for byte`);
    expect(hashTree(home)).toEqual(before);
  });
});
