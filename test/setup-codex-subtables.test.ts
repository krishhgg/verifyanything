import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, OTHER_LAUNCHER, otherContext, tempDir } from "./helpers.js";

// TOML lets a sub-table such as [mcp_servers.verifyanything.env] sit anywhere in the file, after other
// tables or before its parent. Codex reads a sub-table with no [mcp_servers.verifyanything] table as a
// server with no command, and then refuses to load the whole config. So uninstall takes out every
// sub-table of setup's entry, wherever it is, and nothing else.

afterAll(cleanupTemp);

function codexHome(text?: string): { path: string; ctx: ReturnType<typeof makeContext> } {
  const h = tempDir("va-subtables-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  const path = join(h, ".codex", "config.toml");
  if (text !== undefined) writeFileSync(path, text);
  return { path, ctx: makeContext({ home: h, launcher: "local" }) };
}

const setup = (ctx: ReturnType<typeof makeContext>, force = false) => applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: false, mcp: true, force }));
const uninstall = (ctx: ReturnType<typeof makeContext>) => applyActions(ctx, planUninstall(ctx, ["codex"]));
const servers = (text: string) => (parseToml(text) as { mcp_servers?: Record<string, unknown> }).mcp_servers ?? {};

describe("Codex sub-tables of setup's entry", () => {
  it("uninstall takes out a sub-table the person added after another table, and Codex can read the file", () => {
    const { path, ctx } = codexHome('model = "gpt-5"\n');
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    writeFileSync(path, readFileSync(path, "utf8") + `\n[profiles.fast]\nmodel = "gpt-5-mini"\n\n[mcp_servers.${SERVER_NAME}.env]\nVA_TOKEN = "abc"\n`);

    expect(uninstall(ctx).map((r) => r.ok)).toEqual([true]);
    const after = readFileSync(path, "utf8");
    expect(after).toBe('model = "gpt-5"\n\n[profiles.fast]\nmodel = "gpt-5-mini"\n');
    expect(servers(after)).toEqual({});
  });

  it("uninstall takes out a sub-table that sits above setup's table", () => {
    const { path, ctx } = codexHome('model = "gpt-5"\n');
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    const ours = readFileSync(path, "utf8").slice('model = "gpt-5"\n'.length);
    writeFileSync(path, `model = "gpt-5"\n\n[mcp_servers.${SERVER_NAME}.env]\nVA_TOKEN = "abc"\n\n[mcp_servers.other]\ncommand = "o"\n${ours}`);

    expect(uninstall(ctx).map((r) => r.ok)).toEqual([true]);
    const after = readFileSync(path, "utf8");
    expect(after).toBe('model = "gpt-5"\n\n[mcp_servers.other]\ncommand = "o"\n');
    expect(servers(after)).toEqual({ other: { command: "o" } });
  });

  it("uninstall leaves tables whose names only look like setup's", () => {
    const { path, ctx } = codexHome();
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    const lookalikes = `\n[mcp_servers.${SERVER_NAME}-dev]\ncommand = "dev"\n\n[mcp_servers."${SERVER_NAME}.env"]\ncommand = "dotted"\n\n[mcp_servers.${SERVER_NAME}.env]\nTOKEN = "x"\n\n[other.${SERVER_NAME}.env]\nA = "b"\n`;
    writeFileSync(path, readFileSync(path, "utf8") + lookalikes);

    expect(uninstall(ctx).map((r) => r.ok)).toEqual([true]);
    const after = readFileSync(path, "utf8");
    expect(Object.keys(servers(after)).sort()).toEqual([`${SERVER_NAME}-dev`, `${SERVER_NAME}.env`]);
    expect(after).toContain(`[other.${SERVER_NAME}.env]\nA = "b"\n`);
    expect(after).not.toContain(`[mcp_servers.${SERVER_NAME}.env]`);
  });

  it("an update lists a sub-table that sits apart from setup's table among the settings it keeps", () => {
    const { path, ctx } = codexHome('model = "gpt-5"\n');
    expect(setup(ctx).every((r) => r.ok)).toBe(true);
    writeFileSync(path, readFileSync(path, "utf8") + `\n[profiles.fast]\nmodel = "m"\n\n[mcp_servers.${SERVER_NAME}.env]\nVA_TOKEN = "abc"\n`);

    const other = otherContext(ctx.home);
    const plan = planSetup(other, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.keeps).toEqual(["env"]);
    expect(applyActions(other, plan).map((r) => r.ok)).toEqual([true]);
    expect(servers(readFileSync(path, "utf8"))[SERVER_NAME]).toMatchObject({ command: OTHER_LAUNCHER.command, env: { VA_TOKEN: "abc" } });
  });

  it("setup --force replaces the person's whole entry, a sub-table that sits apart from it included", () => {
    const text = `[mcp_servers.${SERVER_NAME}]\ncommand = "my-own-server"\n\n[profiles.fast]\nmodel = "m"\n\n[mcp_servers.${SERVER_NAME}.env]\nTOKEN = "abc"\n`;
    const { path, ctx } = codexHome(text);
    expect(setup(ctx, true).map((r) => r.ok)).toEqual([true]);
    const after = readFileSync(path, "utf8");
    expect(servers(after)[SERVER_NAME]).not.toHaveProperty("env");
    expect(after).toContain('[profiles.fast]\nmodel = "m"\n');
    // The first backup holds the person's entry, sub-tables and all.
    expect(readFileSync(`${path}.va.backup`, "utf8")).toBe(text);
  });
});
