import { afterAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// A copy that dies halfway, the way a killed process leaves it: the first half of the bytes is on disk.
const crash = vi.hoisted(() => ({ armed: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const copyFileSync: typeof real.copyFileSync = (src, dest, mode) => {
    if (crash.armed) {
      crash.armed = false;
      const bytes = real.readFileSync(src);
      real.writeFileSync(dest, bytes.subarray(0, Math.floor(bytes.length / 2)));
      throw new Error("killed during the backup copy");
    }
    real.copyFileSync(src, dest, mode);
  };
  return { ...real, copyFileSync, default: { ...real, copyFileSync } };
});

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-home-");
  fs.mkdirSync(join(h, ".cursor"), { recursive: true });
  fs.mkdirSync(join(h, ".codex"), { recursive: true });
  return h;
}

const cursorBackup = (h: string): string => join(h, ".cursor", "mcp.json.va.backup");

describe("setup backups", () => {
  it("does not back up a file setup created, on uninstall", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false }));
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    const backup = cursorBackup(h);
    expect(fs.existsSync(backup) ? fs.readFileSync(backup, "utf8") : "").not.toContain(SERVER_NAME);
  });

  it("does not back up a file that holds setup's entry, on a launcher change", () => {
    const h = home();
    applyActions(makeContext({ home: h, launcher: "local" }), planSetup(makeContext({ home: h, launcher: "local" }), { clients: ["codex"], skill: false }));
    const npx = makeContext({ home: h, launcher: "npx" });
    expect(applyActions(npx, planSetup(npx, { clients: ["codex"], skill: false })).every((r) => r.ok)).toBe(true);
    const backup = join(h, ".codex", "config.toml.va.backup");
    expect(fs.existsSync(backup) ? fs.readFileSync(backup, "utf8") : "").not.toContain(SERVER_NAME);
  });

  it("keeps the first backup whole when a run dies during the copy", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { mine: { command: "mine", args: ["--a-long-argument-so-half-is-not-valid-json"] } } }, null, 4);
    fs.writeFileSync(path, original);
    const ctx = makeContext({ home: h, launcher: "local" });

    crash.armed = true;
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false }))[0]!.ok).toBe(false);
    expect(fs.readFileSync(path, "utf8")).toBe(original);

    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false }))[0]!.ok).toBe(true);
    expect(fs.readFileSync(cursorBackup(h), "utf8")).toBe(original);
  });

  it("keeps the person's original as the backup across later runs", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { mine: { command: "mine" } } });
    fs.writeFileSync(path, original);
    const local = makeContext({ home: h, launcher: "local" });
    applyActions(local, planSetup(local, { clients: ["cursor"], skill: false }));
    const npx = makeContext({ home: h, launcher: "npx" });
    applyActions(npx, planSetup(npx, { clients: ["cursor"], skill: false }));
    applyActions(npx, planUninstall(npx, ["cursor"]));
    expect(fs.readFileSync(cursorBackup(h), "utf8")).toBe(original);
  });
});
