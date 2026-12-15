import { afterAll, describe, expect, it } from "vitest";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, makeContext, planSetup } from "../src/setup/clients.js";
import { copyBase } from "../src/setup/copy.js";
import { formatDoctor } from "../src/format.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// What doctor says about each agent's entry. Each line must say what is wrong and what fixes it, and
// never send someone to setup when setup cannot fix it.

afterAll(cleanupTemp);

const doctorText = (home: string): string => formatDoctor({ repo: undefined, probes: [], clients: clientStatus(makeContext({ home, launcher: "copy" }), { checkCopies: true }) });

describe("doctor's agent lines", () => {
  it("says the copy an entry starts was changed, and to rerun setup, when files in it are gone", () => {
    const home = tempDir("va-rows-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
    const base = copyBase(home, false);
    const copy = join(base, readdirSync(base).find((n) => !n.startsWith("."))!);
    expect(doctorText(home)).toMatch(/Cursor .*, registered, no skill/);

    // A node_modules cleaner deletes the copy's dependencies, so the registered command cannot start.
    rmSync(join(copy, "node_modules"), { recursive: true, force: true });
    expect(clientStatus(ctx).find((c) => c.id === "cursor")!.copyChanged).toBeUndefined();
    const status = clientStatus(ctx, { checkCopies: true }).find((c) => c.id === "cursor")!;
    expect(status.copyChanged).toBe(copy);
    const text = doctorText(home);
    expect(text).toContain(`registered, but the copy it starts at ${copy} has changed`);
    expect(text).toContain("Run npx verifyanything@latest setup from your home folder. Setup replaces the copy.");
  }, 120_000);

  it("names the config file, the reason, and the fix for an entry setup cannot change", () => {
    const home = tempDir("va-rows-");
    mkdirSync(join(home, ".codex"));
    mkdirSync(join(home, ".cursor"));
    writeFileSync(join(home, ".codex", "config.toml"), '[mcp_servers.verifyanything.env]\nA="1"\n');
    writeFileSync(join(home, ".cursor", "mcp.json"), '{"mcpServers": {"verifyanything": {"command": "docker", "args": ["run", "x"]}}}');
    writeFileSync(join(home, ".claude.json"), "{ broken");
    const text = doctorText(home);
    const statuses = clientStatus(makeContext({ home, launcher: "copy" }));
    const claude = statuses.find((c) => c.id === "claude-code")!;
    const codex = statuses.find((c) => c.id === "codex")!;
    expect(text).not.toMatch(/, (unreadable|uneditable|foreign),/);
    expect(text).toContain(`Setup cannot read ${claude.configPath}: ${claude.registrationError}`);
    expect(text).toContain(`Setup cannot edit ${codex.configPath}: ${codex.registrationError}`);
    expect(text).toContain(`${join(home, ".cursor", "mcp.json")} has a verifyanything entry that setup did not write`);
    expect(text).toContain("npx verifyanything@latest setup --mcp --force");
    // Setup cannot fix any of these three, so doctor does not close by sending the person to it.
    expect(text).not.toContain("Connect your agents");
  });
});
