import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { applyActions, clientStatus, makeContext, planSetup, SERVER_NAME } from "../src/setup/clients.js";
import { formatDoctor } from "../src/format.js";
import { cleanupTemp, OTHER_LAUNCHER, otherContext, tempDir } from "./helpers.js";

// Settings in setup's Codex table that change what Codex does with it. Setup keeps them, as it keeps
// every setting the person added, and must not undo them or claim the server is ready when it is not.

afterAll(cleanupTemp);

function codexHome(text: string, other = false): { path: string; ctx: ReturnType<typeof makeContext> } {
  const h = tempDir("va-codex-settings-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  const path = join(h, ".codex", "config.toml");
  writeFileSync(path, text);
  return { path, ctx: other ? otherContext(h) : makeContext({ home: h, launcher: "local" }) };
}

const server = (path: string) => (parseToml(readFileSync(path, "utf8")) as { mcp_servers: Record<string, Record<string, unknown>> }).mcp_servers[SERVER_NAME]!;
/** Setup's table as an older version wrote it, with npx. */
const npxTable = (extra: string) => `[mcp_servers.${SERVER_NAME}]\ncommand = "npx"\nargs = ["-y", "verifyanything@latest", "mcp"]\n${extra}`;
/** Setup's table for {@link OTHER_LAUNCHER}. */
const otherTable = (extra: string) => `[mcp_servers.${SERVER_NAME}]\ncommand = ${JSON.stringify(OTHER_LAUNCHER.command)}\nargs = ${JSON.stringify(OTHER_LAUNCHER.args)}\n${extra}`;

describe("Codex settings in setup's table", () => {
  it("keeps the startup timeout the person set with startup_timeout_ms, which Codex reads as startup_timeout_sec", () => {
    const { path, ctx } = codexHome(npxTable("startup_timeout_ms = 120000\n"));
    const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.keeps).toEqual(["startup_timeout_ms"]);
    expect(applyActions(ctx, plan).map((r) => r.ok)).toEqual([true]);
    // Codex takes startup_timeout_sec over startup_timeout_ms, so setup must not add it.
    const entry = server(path);
    expect(entry).not.toHaveProperty("startup_timeout_sec");
    expect(entry).toMatchObject({ startup_timeout_ms: 120000, tool_timeout_sec: 1800 });
  });

  it("does not call a server Codex will not start set up, and leaves enabled = false alone", () => {
    const text = npxTable("enabled = false # off for now\nstartup_timeout_sec = 30\ntool_timeout_sec = 1800\n");
    const { path, ctx } = codexHome(text);
    const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toMatch(/enabled = false/);
    expect(plan[0]!.blocked).toContain(path);
    const results = applyActions(ctx, plan);
    expect(results.map((r) => r.ok)).toEqual([false]);
    expect(readFileSync(path, "utf8")).toBe(text);

    const status = clientStatus(ctx).find((s) => s.id === "codex")!;
    expect(status.registration).toBe("ours");
    expect(status.disabled).toBe(true);
    expect(formatDoctor({ probes: [], clients: [status] })).toMatch(/registered, but turned off/);
  });

  it("treats enabled = true as any other setting", () => {
    const { ctx } = codexHome(otherTable("enabled = true\nstartup_timeout_sec = 30\ntool_timeout_sec = 1800\n"), true);
    const plan = planSetup(ctx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toBeUndefined();
    expect(plan[0]!.upToDate).toBe(true);
    expect(clientStatus(ctx).find((s) => s.id === "codex")!.disabled).toBeFalsy();
  });
});
