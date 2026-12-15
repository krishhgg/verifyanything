import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { applyActions, clientStatus, planSetup, planUninstall, SERVER_NAME, type ClientId, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Setup and uninstall decide whether the entry is setup's own whatever launcher the current run uses.
// A local entry written from a checkout whose path does not say "verifyanything" (a clone into va/, a
// renamed or moved folder) is still setup's when a run with the copy launcher, or another checkout, reads it. specs/setup
// models this: Classify does not depend on the run's launcher.

afterAll(cleanupTemp);

/** A checkout of this package, or of another one, in a folder whose path never says verifyanything. */
function checkout(name = SERVER_NAME): string {
  const root = tempDir("va-ckout-");
  expect(root).not.toContain(SERVER_NAME);
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name, version: "1.0.0" }));
  writeFileSync(join(root, "dist", "cli.js"), "");
  return root;
}

function home(): string {
  const h = tempDir("va-switch-home-");
  for (const d of [".cursor", ".codex"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

const local = (h: string, root: string): SetupContext => ({ home: h, realHome: false, launcher: { kind: "local", command: process.execPath, args: [join(root, "dist", "cli.js"), "mcp"] } });
/** A run whose launcher starts a copy in the home, as setup's copy launcher does. Nothing is copied. */
const copy = (h: string): SetupContext => {
  const dir = join(h, ".local", "share", "verifyanything", "0.0.1");
  return { home: h, realHome: false, launcher: { kind: "copy", command: process.execPath, args: [join(dir, "dist", "cli.js"), "mcp"] } };
};
const setup = (c: SetupContext, client: ClientId, force = false) => applyActions(c, planSetup(c, { clients: [client], skill: false, mcp: true, force }));
const state = (c: SetupContext, client: ClientId) => clientStatus(c).find((s) => s.id === client)!.registration;

const CONFIGS = [
  ["cursor", ".cursor/mcp.json"],
  ["codex", ".codex/config.toml"],
] as const;

/** Adds an env setting to setup's entry, as a person would. */
function addEnv(h: string, client: ClientId, path: string): void {
  if (client === "codex") writeFileSync(path, readFileSync(path, "utf8") + `\n[mcp_servers.${SERVER_NAME}.env]\nVA_LOCK_TIMEOUT_MS = "60000"\n`);
  else {
    const j = JSON.parse(readFileSync(path, "utf8")) as { mcpServers: Record<string, Record<string, unknown>> };
    j.mcpServers[SERVER_NAME]!.env = { VA_LOCK_TIMEOUT_MS: "60000" };
    writeFileSync(path, JSON.stringify(j, null, 2) + "\n");
  }
}

function entry(client: ClientId, path: string): Record<string, unknown> | undefined {
  const text = readFileSync(path, "utf8");
  const servers = client === "codex" ? (parseToml(text) as { mcp_servers?: Record<string, Record<string, unknown>> }).mcp_servers : (JSON.parse(text) as { mcpServers?: Record<string, Record<string, unknown>> }).mcpServers;
  return servers?.[SERVER_NAME];
}

describe("ownership after a launcher switch", () => {
  it.each(CONFIGS)("%s: a switch to the copy updates setup's local entry in place and keeps the person's env", (client, rel) => {
    const h = home();
    const path = join(h, rel);
    expect(setup(local(h, checkout()), client).every((r) => r.ok)).toBe(true);
    addEnv(h, client, path);

    expect(state(copy(h), client)).toBe("ours");
    expect(setup(copy(h), client).map((r) => r.ok)).toEqual([true]);
    expect(entry(client, path)).toMatchObject({ args: copy(h).launcher.args, env: { VA_LOCK_TIMEOUT_MS: "60000" } });
  });

  it.each(CONFIGS)("%s: uninstall from another checkout removes the entry an earlier checkout wrote", (client, rel) => {
    const h = home();
    const path = join(h, rel);
    expect(setup(local(h, checkout()), client).every((r) => r.ok)).toBe(true);

    expect(applyActions(local(h, checkout()), planUninstall(local(h, checkout()), [client])).map((r) => r.ok)).toEqual([true]);
    // Setup had created the file, so uninstall deletes it and its record.
    expect(existsSync(path)).toBe(false);
    expect(existsSync(`${path}.va.created`)).toBe(false);
  });

  it("an entry whose checkout is gone stays the person's: nothing on disk shows it ran this package", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const old = checkout();
    expect(setup(local(h, old), "cursor").every((r) => r.ok)).toBe(true);
    addEnv(h, "cursor", path);
    rmSync(old, { recursive: true, force: true });

    expect(state(copy(h), "cursor")).toBe("foreign");
    expect(planSetup(copy(h), { clients: ["cursor"], skill: false, mcp: true })[0]!.blocked).toMatch(/did not create/);
    expect(planUninstall(copy(h), ["cursor"]).filter((a) => a.kind === "remove-mcp")).toEqual([]);
    expect(entry("cursor", path)).toMatchObject({ env: { VA_LOCK_TIMEOUT_MS: "60000" } });
  });

  it("the first backup never holds setup's own entry, even after the person deleted it", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const original = '{\n  "mcpServers": {\n    "other": { "command": "other-server" }\n  }\n}\n';
    writeFileSync(path, original);
    expect(setup(local(h, checkout()), "cursor").every((r) => r.ok)).toBe(true);
    rmSync(`${path}.va.backup`);

    expect(setup(copy(h), "cursor").map((r) => r.ok)).toEqual([true]);
    expect(existsSync(`${path}.va.backup`)).toBe(false);
    expect(applyActions(copy(h), planUninstall(copy(h), ["cursor"])).map((r) => r.ok)).toEqual([true]);
    expect(entry("cursor", path)).toBeUndefined();
  });

  it.each(CONFIGS)("%s: Node running another package's dist/cli.js is still the person's", (client, rel) => {
    const h = home();
    const path = join(h, rel);
    const root = checkout();
    const other = local(h, root);
    // Written as setup would write it, then the checkout it runs turns out to be another package.
    expect(setup(other, client).every((r) => r.ok)).toBe(true);
    writeFileSync(join(root, "package.json"), JSON.stringify({ name: "other-tool", version: "1.0.0" }));
    expect(state(copy(h), client)).toBe("foreign");
    expect(planSetup(copy(h), { clients: [client], skill: false, mcp: true })[0]!.blocked).toMatch(/did not create/);
    expect(planUninstall(copy(h), [client]).filter((a) => a.kind === "remove-mcp")).toEqual([]);
    expect(entry(client, path)).toBeDefined();
  });
});
