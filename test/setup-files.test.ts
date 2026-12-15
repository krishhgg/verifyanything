import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// Symlinks need extra rights on Windows, and Windows has no Unix permission bits.
const unixOnly = process.platform === "win32";

function home(): string {
  const h = tempDir("va-home-");
  mkdirSync(join(h, ".cursor"), { recursive: true });
  mkdirSync(join(h, ".codex"), { recursive: true });
  return h;
}

describe("setup writes", () => {
  it.skipIf(unixOnly)("writes through a symlinked config and keeps the link", () => {
    const h = home();
    const real = join(h, "dotfiles", "cursor-mcp.json");
    mkdirSync(join(h, "dotfiles"));
    writeFileSync(real, JSON.stringify({ mcpServers: { mine: { command: "mine" } } }));
    const link = join(h, ".cursor", "mcp.json");
    symlinkSync(real, link);
    const ctx = makeContext({ home: h, launcher: "local" });

    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(Object.keys(JSON.parse(readFileSync(real, "utf8")).mcpServers)).toEqual(["mine", SERVER_NAME]);

    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(readFileSync(real, "utf8"))).toEqual({ mcpServers: { mine: { command: "mine" } } });
  });

  it.skipIf(unixOnly)("keeps a private config private", () => {
    const h = home();
    const path = join(h, ".codex", "config.toml");
    writeFileSync(path, '[mcp_servers.db]\ncommand = "db"\nenv = { TOKEN = "secret" }\n');
    chmodSync(path, 0o600);
    const ctx = makeContext({ home: h, launcher: "local" });

    applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: false, mcp: true }));
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
    applyActions(ctx, planUninstall(ctx, ["codex"]));
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
  });
});
