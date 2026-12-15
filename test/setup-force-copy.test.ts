import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, type ClientId } from "../src/setup/clients.js";
import { formatSetupPlan } from "../src/format.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// setup --force replaces a "verifyanything" entry setup did not write. Setup keeps one record of each
// config, from before its first change: a backup, or a note that the file did not exist. When that
// record is older than the person's entry, it does not hold the entry, so --force keeps a copy of the
// file first. The plan never promises a backup it will not take.

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-force-");
  for (const d of [".cursor", ".codex"]) mkdirSync(join(h, d), { recursive: true });
  return h;
}

const ctx = (h: string) => makeContext({ home: h, launcher: "local" });
const plan = (h: string, client: ClientId, force: boolean) => planSetup(ctx(h), { clients: [client], skill: false, mcp: true, force });

const MINE = {
  cursor: '{\n  "mcpServers": {\n    "verifyanything": { "command": "/opt/my-fork/bin/server", "args": ["--port", "9"], "env": { "API_TOKEN": "s3cret" } },\n    "github": { "command": "gh-mcp" }\n  }\n}\n',
  codex: '[mcp_servers.verifyanything]\ncommand = "/opt/my-fork/bin/server"\n\n[mcp_servers.verifyanything.env]\nVA_TOKEN = "s3cret"\n',
};
const PATHS = { cursor: ".cursor/mcp.json", codex: ".codex/config.toml" };

describe("setup --force over the person's own entry", () => {
  it.each(["cursor", "codex"] as const)("%s: in a file setup created, keeps a copy of the entry it replaces", (client) => {
    const h = home();
    const path = join(h, PATHS[client]);
    expect(applyActions(ctx(h), plan(h, client, false)).every((r) => r.ok)).toBe(true);
    expect(existsSync(`${path}.va.created`)).toBe(true);
    writeFileSync(path, MINE[client]);
    chmodSync(path, 0o600);

    const p = plan(h, client, true);
    // No first backup: the record says setup created the file. The plan says where the copy goes.
    expect(p[0]!.backup).toBeUndefined();
    expect(formatSetupPlan(p)).not.toMatch(/first backup/);
    expect(formatSetupPlan(p)).toContain(`${path}.va.replaced`);
    const results = applyActions(ctx(h), p);
    expect(results.map((r) => r.ok)).toEqual([true]);
    expect(results[0]!.message).toContain(`${path}.va.replaced`);
    expect(readFileSync(`${path}.va.replaced`, "utf8")).toBe(MINE[client]);
    // The copy holds a secret, so it is as private as the config. Windows has no such mode bits.
    if (process.platform !== "win32") expect(statSync(`${path}.va.replaced`).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toContain("s3cret");

    // Uninstall leaves the copy for the person.
    expect(applyActions(ctx(h), planUninstall(ctx(h), [client])).every((r) => r.ok)).toBe(true);
    expect(readFileSync(`${path}.va.replaced`, "utf8")).toBe(MINE[client]);
  });

  it("keeps a copy when the first backup is older than the person's entry", () => {
    const h = home();
    const path = join(h, PATHS.cursor);
    writeFileSync(path, '{\n  "mcpServers": {\n    "github": { "command": "gh-mcp" }\n  }\n}\n');
    expect(applyActions(ctx(h), plan(h, "cursor", false)).every((r) => r.ok)).toBe(true);
    const first = readFileSync(`${path}.va.backup`, "utf8");
    writeFileSync(path, MINE.cursor);

    expect(applyActions(ctx(h), plan(h, "cursor", true)).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(`${path}.va.replaced`, "utf8")).toBe(MINE.cursor);
    expect(readFileSync(`${path}.va.backup`, "utf8")).toBe(first);
  });

  it("takes no extra copy when the first backup already holds the person's entry", () => {
    const h = home();
    const path = join(h, PATHS.cursor);
    writeFileSync(path, MINE.cursor);
    expect(applyActions(ctx(h), plan(h, "cursor", true)).map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(`${path}.va.backup`, "utf8")).toBe(MINE.cursor);
    expect(existsSync(`${path}.va.replaced`)).toBe(false);
  });

  it("refuses to overwrite a copy an earlier --force kept", () => {
    const h = home();
    const path = join(h, PATHS.cursor);
    expect(applyActions(ctx(h), plan(h, "cursor", false)).every((r) => r.ok)).toBe(true);
    writeFileSync(`${path}.va.replaced`, "an earlier copy");
    writeFileSync(path, MINE.cursor);

    const p = plan(h, "cursor", true);
    expect(p[0]!.blocked).toMatch(/va\.replaced holds a copy from an earlier run/);
    expect(applyActions(ctx(h), p).map((r) => r.ok)).toEqual([false]);
    expect(readFileSync(path, "utf8")).toBe(MINE.cursor);
    expect(readFileSync(`${path}.va.replaced`, "utf8")).toBe("an earlier copy");
  });
});
