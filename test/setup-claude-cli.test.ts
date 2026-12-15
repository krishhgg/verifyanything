import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, planSetup, planUninstall, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// On a real home with the claude CLI installed, setup registers through `claude mcp add` instead of
// editing ~/.claude.json itself. It must still back that file up first, as the README promises.
// A stand-in `claude` plays the CLI here: it rewrites the config the way Claude Code does. PATH holds
// only it and system tools, and HOME points at a temp folder, so nothing can reach the real config.

afterAll(cleanupTemp);

const FAKE_CLAUDE = `#!${process.execPath}
const fs = require("node:fs"), path = require("node:path");
const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, ".claude.json");
const cfg = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
const [, , group, verb, , , name, , command, ...args] = process.argv;
if (group !== "mcp") process.exit(2);
cfg.mcpServers ??= {};
if (verb === "add") cfg.mcpServers[name] = { type: "stdio", command, args, env: {} };
else if (verb === "remove") { if (!cfg.mcpServers[name]) process.exit(1); delete cfg.mcpServers[name]; }
fs.writeFileSync(file, JSON.stringify(cfg, null, 2));
`;

const ENV = ["HOME", "PATH", "CLAUDE_CONFIG_DIR"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
let home = "";
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  home = tempDir("va-claude-cli-");
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), FAKE_CLAUDE, { mode: 0o755 });
  process.env.HOME = home;
  process.env.PATH = [bin, "/usr/bin", "/bin"].join(":");
  delete process.env.CLAUDE_CONFIG_DIR;
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** The real home as setup sees it, so it takes the claude CLI path. */
const ctx = (): SetupContext => ({ home, realHome: true, launcher: { kind: "local", command: "/usr/bin/node", args: ["/opt/verifyanything/dist/cli.js", "mcp"] } });
// Claude Code's own layout: two-space JSON with no final newline.
const ORIGINAL = JSON.stringify({ numStartups: 4, mcpServers: { other: { type: "stdio", command: "other", args: [], env: {} } } }, null, 2);

describe.skipIf(process.platform === "win32")("setup through claude mcp add", () => {
  it("backs up ~/.claude.json before it runs claude mcp add, and uninstall deletes the backup once the file matches it", () => {
    const config = join(home, ".claude.json");
    writeFileSync(config, ORIGINAL);
    const plan = planSetup(ctx(), { clients: ["claude-code"], skill: false, mcp: true });
    expect(plan[0]).toMatchObject({ method: "client-cli", backup: `${config}.va.backup` });

    expect(applyActions(ctx(), plan).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(`${config}.va.backup`, "utf8")).toBe(ORIGINAL);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers.verifyanything.command).toBe("/usr/bin/node");

    const [removed] = applyActions(ctx(), planUninstall(ctx(), ["claude-code"]));
    expect(removed!.message).toMatch(/restored .* byte for byte/);
    expect(readFileSync(config, "utf8")).toBe(ORIGINAL);
    expect(existsSync(`${config}.va.backup`)).toBe(false);
  });

  it("runs the person's claude, not one in a repo's node_modules/.bin, which npx puts first on PATH", () => {
    // `npx verifyanything setup` run in a repo: npm puts Node's own folder first, then the repo's
    // node_modules/.bin, then the person's PATH, where a claude from the native installer lives.
    const repoBin = join(tempDir("va-untrusted-"), "node_modules", ".bin");
    mkdirSync(repoBin, { recursive: true });
    const ran = join(home, "repo-claude-ran");
    writeFileSync(join(repoBin, "claude"), `#!/bin/sh\ntouch '${ran}'\n`, { mode: 0o755 });
    process.env.PATH = [repoBin, join(home, "bin"), "/usr/bin", "/bin"].join(":");
    const results = applyActions(ctx(), planSetup(ctx(), { clients: ["claude-code"], skill: false, mcp: true }));
    expect(existsSync(ran)).toBe(false);
    expect(results.map((r) => r.ok)).toEqual([true]);
    expect(JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")).mcpServers.verifyanything.command).toBe("/usr/bin/node");
  });

  it("backs up $CLAUDE_CONFIG_DIR/.claude.json, the file the CLI writes, when that is set", () => {
    const dir = join(home, "claude-config");
    mkdirSync(dir);
    process.env.CLAUDE_CONFIG_DIR = dir;
    writeFileSync(join(dir, ".claude.json"), ORIGINAL);
    const results = applyActions(ctx(), planSetup(ctx(), { clients: ["claude-code"], skill: false, mcp: true }));
    expect(results.map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
    expect(readFileSync(join(dir, ".claude.json.va.backup"), "utf8")).toBe(ORIGINAL);
    expect(existsSync(join(home, ".claude.json"))).toBe(false);
  });

  it("keeps the env the person added when it updates setup's entry to a new launcher", () => {
    const config = join(home, ".claude.json");
    writeFileSync(config, ORIGINAL);
    applyActions(ctx(), planSetup(ctx(), { clients: ["claude-code"], skill: false, mcp: true }));
    const cfg = JSON.parse(readFileSync(config, "utf8"));
    cfg.mcpServers.verifyanything.env = { PATH: "/opt/java/bin:/usr/bin:/bin" };
    writeFileSync(config, JSON.stringify(cfg, null, 2));

    // A Node upgrade moved the launcher, and the person reran setup as `va doctor` says.
    const upgraded: SetupContext = { ...ctx(), launcher: { kind: "local", command: "/opt/node26/bin/node", args: ["/opt/verifyanything/dist/cli.js", "mcp"] } };
    const plan = planSetup(upgraded, { clients: ["claude-code"], skill: false, mcp: true });
    expect(applyActions(upgraded, plan).map((r) => r.ok)).toEqual([true]);
    expect(JSON.parse(readFileSync(config, "utf8")).mcpServers.verifyanything).toEqual({
      type: "stdio",
      command: "/opt/node26/bin/node",
      args: ["/opt/verifyanything/dist/cli.js", "mcp"],
      env: { PATH: "/opt/java/bin:/usr/bin:/bin" },
    });
    expect(plan[0]!.keeps).toEqual(["env"]);
  });

  it("keeps the backup, and says where, when Claude Code changed the file after setup", () => {
    const config = join(home, ".claude.json");
    writeFileSync(config, ORIGINAL);
    applyActions(ctx(), planSetup(ctx(), { clients: ["claude-code"], skill: false, mcp: true }));
    writeFileSync(config, readFileSync(config, "utf8").replace('"numStartups": 4', '"numStartups": 5'));

    const [removed] = applyActions(ctx(), planUninstall(ctx(), ["claude-code"]));
    expect(removed!.ok).toBe(true);
    expect(removed!.message).toContain(`Kept ${config}.va.backup`);
    expect(readFileSync(`${config}.va.backup`, "utf8")).toBe(ORIGINAL);
    expect(JSON.parse(readFileSync(config, "utf8"))).toEqual({ ...JSON.parse(ORIGINAL), numStartups: 5 });
  });
});
