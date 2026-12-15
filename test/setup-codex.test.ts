import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

function codexHome(text: string): { path: string; ctx: ReturnType<typeof makeContext> } {
  const h = tempDir("va-home-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  const path = join(h, ".codex", "config.toml");
  writeFileSync(path, text);
  return { path, ctx: makeContext({ home: h, launcher: "local" }) };
}

function setup(ctx: ReturnType<typeof makeContext>) {
  return applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: false, mcp: true }));
}

function uninstall(ctx: ReturnType<typeof makeContext>) {
  return applyActions(ctx, planUninstall(ctx, ["codex"]));
}

describe("Codex config.toml", () => {
  it.each([
    ["an inline mcp_servers table", 'mcp_servers = { other = { command = "o" } }\n'],
    ["an inline verifyanything entry", `[mcp_servers]\n${SERVER_NAME} = { command = "mine" }\n`],
    ["dotted keys", `mcp_servers.${SERVER_NAME}.command = "mine"\n`],
  ])("leaves the file alone when it holds %s, instead of adding a second definition", (_, text) => {
    const { path, ctx } = codexHome(text);
    const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toMatch(/by hand/);
    applyActions(ctx, plan);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("finds a table header with a trailing comment and never adds a second one", () => {
    const { path, ctx } = codexHome(`[mcp_servers.${SERVER_NAME}] # my own\ncommand = "mine"\n`);
    setup(ctx);
    expect(readFileSync(path, "utf8").match(/^\s*\[mcp_servers\.verifyanything\]/gm)).toHaveLength(1);
  });

  it("keeps blank lines inside the person's multi-line strings", () => {
    const text = 'developer_instructions = """\nfirst\n\n\nsecond\n"""\n\n[mcp_servers.aws]\ncommand = "aws"\n';
    const { path, ctx } = codexHome(text);
    setup(ctx);
    expect(readFileSync(path, "utf8")).toContain('"""\nfirst\n\n\nsecond\n"""');
    uninstall(ctx);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("keeps the comment above the table that follows setup's", () => {
    const { path, ctx } = codexHome('model = "m"\n');
    setup(ctx);
    writeFileSync(path, readFileSync(path, "utf8") + '\n# work servers\n[mcp_servers.work]\ncommand = "w"\n');
    uninstall(ctx);
    expect(readFileSync(path, "utf8")).toBe('model = "m"\n\n# work servers\n[mcp_servers.work]\ncommand = "w"\n');
  });

  it.each([
    ["LF", 'model = "m"\n\n[mcp_servers.aws]\ncommand = "aws"\n'],
    ["CRLF", 'model = "m"\r\n\r\n[mcp_servers.aws]\r\ncommand = "aws"\r\n'],
    ["trailing blank lines", 'model = "m"\n\n\n'],
    ["an empty file", ""],
  ])("setup then uninstall gives back the same bytes (%s)", (_, text) => {
    const { path, ctx } = codexHome(text);
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    const during = readFileSync(path, "utf8");
    // Every line ends the way the file's lines do: a lone "\r" or "\n" is invalid TOML.
    if (text.includes("\r\n")) expect(during.replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
    expect(uninstall(ctx).every((r) => r.ok)).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(text);
  });

  it("gives back a file that had no final newline without one", () => {
    const text = '[mcp_servers.aws]\ncommand = "aws"';
    const { path, ctx } = codexHome(text);
    setup(ctx);
    uninstall(ctx);
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});

describe("Codex config.toml strings", () => {
  it("is not fooled by triple quotes inside an ordinary string", () => {
    const text = `note = "it'''s"\n\n[mcp_servers.${SERVER_NAME}]\ncommand = "mine"\n`;
    const { path, ctx } = codexHome(text);
    setup(ctx);
    expect(readFileSync(path, "utf8").match(/^\[mcp_servers\.verifyanything\]/gm)).toHaveLength(1);
  });
});

describe("Codex config.toml with CRLF line endings", () => {
  it("keeps a table whose header has a trailing comment when it replaces setup's table", () => {
    const after = '[mcp_servers.db]  # my database\r\ncommand = "db"\r\n';
    const { path, ctx } = codexHome(`[mcp_servers.${SERVER_NAME}]\r\ncommand = "npx"\r\nargs = ["-y", "verifyanything@latest", "mcp"]\r\n\r\n${after}`);
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    expect(readFileSync(path, "utf8")).toContain(after);
    uninstall(ctx);
    expect(readFileSync(path, "utf8")).toBe(after);
  });

  it("refuses an inline mcp_servers table", () => {
    const text = 'mcp_servers = { aws = { command = "aws" } }\r\n';
    const { path, ctx } = codexHome(text);
    expect(planSetup(ctx, { clients: ["codex"], skill: false, mcp: true })[0]!.blocked).toMatch(/by hand/);
    setup(ctx);
    expect(readFileSync(path, "utf8")).toBe(text);
  });
});

describe("Codex config.toml ending without a newline", () => {
  it("replaces setup's last table without leaving a lone carriage return", () => {
    const { path, ctx } = codexHome(`model = "m"\r\n\r\n[mcp_servers.${SERVER_NAME}]\r\ncommand = "npx"\r\nargs = ["-y", "verifyanything@latest", "mcp"]`);
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    expect(readFileSync(path, "utf8").replace(/\r\n/g, "")).not.toMatch(/[\r\n]/);
  });
});

describe("Codex config.toml with multi-line strings where the scanner must not lose its place", () => {
  it.each([
    ["inside a multi-line array", 'notify = [\n  """\nsee [x\n""",\n]\n'],
    ["after an escaped quote just before three quotes", 'notes = """a\\"""\n"""\n'],
    ["ending in extra quotes", 'notes = """quoted ""a""""\n'],
  ])("finds setup's table after a multi-line string %s, and updates it in place", (_, before) => {
    const text = `${before}\n[mcp_servers.${SERVER_NAME}]\ncommand = "npx"\nargs = ["-y", "verifyanything@latest", "mcp"]\n\n[profiles.z]\nmodel = "q"\n`;
    const original = parseToml(text) as Record<string, unknown>;
    const { path, ctx } = codexHome(text);
    expect(setup(ctx).map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
    const written = readFileSync(path, "utf8");
    expect(written.match(/^\[mcp_servers\.verifyanything\]/gm)).toHaveLength(1);
    const after = parseToml(written) as { mcp_servers: Record<string, { command: string }> };
    expect(after.mcp_servers[SERVER_NAME]!.command).toBe(ctx.launcher.command);
    expect({ ...after, mcp_servers: undefined }).toEqual({ ...original, mcp_servers: undefined });
    expect(uninstall(ctx).every((r) => r.ok)).toBe(true);
    expect(readFileSync(path, "utf8")).not.toContain(SERVER_NAME);
  });
});
