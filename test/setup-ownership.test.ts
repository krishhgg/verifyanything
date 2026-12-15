import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, planSetup, planUninstall, SERVER_NAME, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-home-");
  mkdirSync(join(h, ".codex"), { recursive: true });
  mkdirSync(join(h, ".cursor"), { recursive: true });
  return h;
}

function ctx(h: string, cli = join("/opt", "va", "dist", "cli.js")): SetupContext {
  return { home: h, realHome: false, launcher: { kind: "local", command: process.execPath, args: [cli, "mcp"] } };
}

describe("setup ownership", () => {
  it("leaves a Codex table named verifyanything that the person wrote", () => {
    const h = home();
    const path = join(h, ".codex", "config.toml");
    const mine = `[mcp_servers.${SERVER_NAME}]\ncommand = "my-own-server"\n\n[mcp_servers.${SERVER_NAME}.env]\nTOKEN = "abc"\n`;
    writeFileSync(path, mine);
    const c = ctx(h);
    expect(clientStatus(c).find((s) => s.id === "codex")!.registration).toBe("foreign");

    const plan = planSetup(c, { clients: ["codex"], skill: false, mcp: true });
    expect(plan[0]!.blocked).toMatch(/did not create/);
    applyActions(c, plan);
    expect(readFileSync(path, "utf8")).toBe(mine);

    expect(planUninstall(c, ["codex"])).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(mine);
  });

  it("recognizes its own entry when the checkout folder is not named verifyanything", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { other: { command: "other" } } }));
    const c = ctx(h);
    const results = applyActions(c, planSetup(c, { clients: ["cursor"], skill: false, mcp: true }));
    expect(results.map((r) => r.message)).toEqual([expect.stringMatching(/^done/)]);
    expect(clientStatus(c).find((s) => s.id === "cursor")!.registration).toBe("ours");

    expect(applyActions(c, planUninstall(c, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { other: { command: "other" } } });
  });

  it("does not claim an entry that only mentions verifyanything outside its command", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "my-server", env: { NOTE: "replaces verifyanything" } } } }));
    expect(clientStatus(ctx(h)).find((s) => s.id === "cursor")!.registration).toBe("foreign");
  });
});
