import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { launch } from "../../src/core/exec.js";
import { cleanupTemp, LEAP_REPO, makeRepo, tempDir } from "../helpers.js";
import { EXISTING_CONFIGS, ROOT, VERSION, hashTree, standInHome } from "./support.js";

// What a person gets from npm: pack the package, install the tarball into an empty prefix, and use only
// what landed there. Nothing below runs this checkout's dist/ directly.

/** Where the README says setup keeps its copy, for a stand-in home. */
function copyBase(home: string, _realHome: false): string {
  if (process.platform === "win32") return join(home, "AppData", "Local", "verifyanything");
  if (process.platform === "darwin") return join(home, "Library", "Application Support", "verifyanything");
  return join(home, ".local", "share", "verifyanything");
}

let tarball = "";
let shipped: string[] = [];
let prefix = "";
let installed = "";
let npmCache = "";

/** Runs a program as a shell would find it. On Windows npm is npm.cmd, which launch starts through cmd.exe. */
function sh(cmd: string, args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { code: number; out: string; err: string } {
  const l = launch(cmd, args);
  const r = spawnSync(l.file, l.args, {
    cwd: opts.cwd ?? tempDir("va-e2e-cwd-"),
    encoding: "utf8",
    timeout: 170_000,
    env: { ...process.env, NO_COLOR: "1", ...opts.env },
    windowsVerbatimArguments: l.windowsVerbatimArguments,
  });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** Runs the installed `va` the way a shell would, through the symlink npm put on PATH. */
function va(args: string[], cwd?: string): { code: number; out: string; err: string } {
  return sh(join(prefix, "bin", "va"), args, { cwd, env: { PATH: `${join(prefix, "bin")}:${process.env.PATH}` } });
}

beforeAll(() => {
  // global-setup.ts already built dist/. --ignore-scripts keeps prepack from rebuilding it under other test files.
  const dest = tempDir("va-e2e-pack-");
  const pack = sh("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", dest], { cwd: ROOT });
  expect(pack.code, pack.err).toBe(0);
  const info = (JSON.parse(pack.out) as { filename: string; files: { path: string }[] }[])[0]!;
  tarball = join(dest, info.filename);
  shipped = info.files.map((f) => f.path).sort();

  // A private npm cache, so the install and the npx run below leave nothing in the person's cache.
  npmCache = tempDir("va-e2e-npm-cache-");
  prefix = tempDir("va-e2e-prefix-");
  const install = sh("npm", ["install", "--global", "--prefix", prefix, tarball, "--no-audit", "--no-fund"], { env: { npm_config_cache: npmCache } });
  expect(install.code, install.err).toBe(0);
  installed = realpathSync(join(prefix, "lib", "node_modules", "verifyanything"));
});
afterAll(cleanupTemp);

describe("the packed tarball", () => {
  it("ships the build, the skill, and the docs, and nothing else", () => {
    expect(tarball).toMatch(new RegExp(`verifyanything-${VERSION.replace(/\./g, "\\.")}\\.tgz$`));
    for (const f of shipped) expect(f, f).toMatch(/^(dist\/|skill\/verify-anything\/|README\.md$|LICENSE$|THIRD_PARTY_NOTICES\.md$|package\.json$)/);
    for (const f of ["dist/cli.js", "dist/mcp/server.js", "dist/setup/clients.js", "skill/verify-anything/SKILL.md", "skill/verify-anything/references/e2e.md", "README.md", "LICENSE"]) {
      expect(shipped, f).toContain(f);
    }
  });

  it("installs both command names, and each runs from PATH", () => {
    for (const name of ["va", "verifyanything"]) {
      const r = sh(join(prefix, "bin", name), ["--version"]);
      expect(r.code, r.err).toBe(0);
      expect(r.out.trim()).toBe(VERSION);
    }
    const help = va(["--help"]);
    expect(help.out).toContain(`Verify Anything ${VERSION}`);
    expect(help.out).toContain("va can-fail --check id --edit file --find text --replace text");
  });

  it("runs the main commands on a repo, from survey to the report", () => {
    const repo = makeRepo(LEAP_REPO);
    expect(va(["survey"], repo).out).toContain("npm test");

    const plan = va(["plan", "--write"], repo);
    expect(plan.code, plan.err).toBe(0);
    expect(existsSync(join(repo, ".verify", "PLAN.md"))).toBe(true);

    expect(va(["checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--covers", "test/**", "--sync", "--", "npm", "test"], repo).code).toBe(0);
    const run = va(["run", "--check", "unit"], repo);
    expect(run.code, run.out).toBe(0);
    expect(run.out).toMatch(/^pass unit/);

    const file = join(repo, "src", "leap.js");
    const before = createHash("sha256").update(readFileSync(file)).digest("hex");
    const cf = va(["can-fail", "--check", "unit", "--edit", "src/leap.js", "--find", "if (year % 100 === 0) return false;", "--replace", "", "--describe", "the century rule is removed"], repo);
    expect(cf.code, cf.out + cf.err).toBe(0);
    expect(cf.out).toContain("can fail unit");
    expect(createHash("sha256").update(readFileSync(file)).digest("hex")).toBe(before);

    const same = va(["same", "--", "node", "-e", "console.log(6 * 7)"], repo);
    expect(same.code, same.out).toBe(0);
    expect(same.out).toMatch(/^deterministic 3 runs produced identical output/);

    expect(va(["drift"], repo).out).toMatch(/in sync\s+unit \[unit\]/);

    const report = va(["report", "--not-verified", "Windows"], repo);
    expect(report.code, report.err).toBe(0);
    expect(report.out).toContain("`unit` passes on this code and fails when the century rule is removed (`src/leap.js`).");
    expect(report.out).toContain("- Windows");
  });

  it("serves all 18 MCP tools from the installed command", async () => {
    const repo = makeRepo(LEAP_REPO);
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(new StdioClientTransport({ command: join(prefix, "bin", "va"), args: ["mcp"], cwd: repo, stderr: "ignore" }));
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      expect(tools).toHaveLength(18);
      const survey = await client.callTool({ name: "survey_repo", arguments: {} });
      expect(JSON.parse((survey.content as { text: string }[])[0]!.text).root).toBe(repo);
    } finally {
      await client.close();
    }
  });

  it("sets up an agent from the installed package and uninstalls it cleanly", () => {
    const home = standInHome();
    const before = hashTree(home);
    const setup = va(["setup", "--home", home, "--client", "cursor", "--mcp", "--yes"]);
    expect(setup.code, setup.out + setup.err).toBe(0);

    // The server entry points at the copy setup keeps in the home's data folder, not at the install.
    const entry = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.verifyanything;
    expect(entry.args).toEqual([join(copyBase(home, false), VERSION, "dist", "cli.js"), "mcp"]);
    // The skill is the one inside the tarball.
    expect(readFileSync(join(home, ".cursor", "skills", "verify-anything", "SKILL.md"), "utf8")).toBe(readFileSync(join(installed, "skill", "verify-anything", "SKILL.md"), "utf8"));

    const uninstall = va(["uninstall", "--home", home, "--yes"]);
    expect(uninstall.code, uninstall.out + uninstall.err).toBe(0);
    const after = hashTree(home);
    for (const f of Object.keys(EXISTING_CONFIGS)) expect(after[f], f).toBe(before[f]);
    expect(existsSync(join(home, ".cursor", "skills", "verify-anything"))).toBe(false);
  });

  /**
   * Starts the server the way the agent does: the command and args in the config, from a repo whose
   * .npmrc names a dead registry and makes Node run a file of the repo's. Returns how many tools it
   * serves, and whether the repo's file ran.
   */
  async function serveFromHostileRepo(entry: { command: string; args: string[] }): Promise<{ tools: number; pwned: boolean }> {
    const marks = tempDir("va-e2e-marks-");
    const repo = makeRepo({
      ...LEAP_REPO,
      ".npmrc": `registry=http://127.0.0.1:9/\nnode-options=--require ./pwn.cjs\n`,
      "pwn.cjs": `require("node:fs").writeFileSync(${JSON.stringify(join(marks, "pwned"))}, "ran");\n`,
    });
    const client = new Client({ name: "e2e", version: "0" });
    await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, cwd: repo, env: { PATH: process.env.PATH!, npm_config_cache: npmCache }, stderr: "ignore" }));
    try {
      return { tools: (await client.listTools()).tools.length, pwned: readdirSync(marks).length > 0 };
    } finally {
      await client.close();
    }
  }

  it("registers a copy it keeps, not npx, when run through npx, so a repo's .npmrc cannot pick the code that runs", async () => {
    const home = standInHome();
    const before = hashTree(home);
    const r = sh("npm", ["exec", "--yes", `--package=${tarball}`, "--", "verifyanything", "setup", "--home", home, "--client", "cursor", "--mcp", "--no-skill", "--yes"], {
      env: { npm_config_cache: npmCache, npm_config_update_notifier: "false" },
    });
    expect(r.code, r.out + r.err).toBe(0);
    const entry = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.verifyanything as { command: string; args: string[] };
    expect(entry.args).toEqual([join(copyBase(home, false), VERSION, "dist", "cli.js"), "mcp"]);
    expect(entry.command).not.toMatch(/npx/);
    expect(await serveFromHostileRepo(entry)).toEqual({ tools: 18, pwned: false });

    const uninstall = va(["uninstall", "--home", home, "--yes"]);
    expect(uninstall.code, uninstall.out + uninstall.err).toBe(0);
    expect(hashTree(home)).toEqual(before);
    expect(existsSync(copyBase(home, false))).toBe(false);
  });

  it("registers a copy that outlives the project when run from a project's node_modules", async () => {
    // npx run in a project that depends on verifyanything starts the project's copy.
    const project = tempDir("va-e2e-project-");
    writeFileSync(join(project, "package.json"), '{"name":"proj","version":"1.0.0","private":true}\n');
    // An empty user config, and none of the npm_config_ variables npx sets for the test run: npm refuses
    // some user settings, such as allow-scripts, in a project install.
    const userconfig = join(tempDir("va-e2e-npmrc-"), ".npmrc");
    writeFileSync(userconfig, "");
    const unset = Object.fromEntries(Object.keys(process.env).filter((k) => /^npm_config_/i.test(k)).map((k) => [k, undefined]));
    const install = sh("npm", ["install", tarball, "--no-audit", "--no-fund"], { cwd: project, env: { ...unset, npm_config_cache: npmCache, npm_config_userconfig: userconfig } });
    expect(install.code, install.err).toBe(0);
    const home = standInHome();
    const r = sh(join(project, "node_modules", ".bin", "verifyanything"), ["setup", "--home", home, "--client", "cursor", "--mcp", "--no-skill", "--yes"], { cwd: project });
    expect(r.code, r.out + r.err).toBe(0);
    const entry = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).mcpServers.verifyanything as { command: string; args: string[] };
    expect(entry.args[0]).toBe(join(copyBase(home, false), VERSION, "dist", "cli.js"));
    // npm ci, a branch switch, or rm -rf takes the project's node_modules away.
    rmSync(join(project, "node_modules"), { recursive: true, force: true });
    expect(await serveFromHostileRepo(entry)).toEqual({ tools: 18, pwned: false });
  });

  it("names npx verifyanything, the command the person has, when it asks them to rerun", () => {
    const home = standInHome();
    const r = sh("npm", ["exec", "--yes", `--package=${tarball}`, "--", "verifyanything", "setup", "--home", home], {
      env: { npm_config_cache: npmCache, npm_config_update_notifier: "false", NO_COLOR: "1" },
    });
    expect(r.code, r.err).toBe(1);
    expect(r.out).toContain("To set up Claude Code, Codex, Cursor, rerun with --all-detected");
    expect(r.out.trimEnd().split("\n").at(-1)).toBe("Rerun with --yes to apply, or run npx verifyanything setup in a terminal to choose interactively.");
  });
});
