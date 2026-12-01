import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// `va doctor --home H` and VA_HOME=H look only in H, the way setup does. HOME points at a second
// temp folder holding the same tools, so a lookup that still reads HOME shows up as a wrong path.

afterAll(cleanupTemp);

const ENV = ["HOME", "VA_HOME", "VA_TLA2TOOLS_JAR", "TLA2TOOLS_JAR", "PLAYWRIGHT_BROWSERS_PATH", "LOCALAPPDATA"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) delete process.env[k];
});
afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

/** A home with a pstack skill, the TLC jar, and Playwright's Chromium where doctor looks for them. */
function homeWithTools(): string {
  const h = tempDir("va-doctor-");
  const files = [
    ".claude/skills/statechart/SKILL.md",
    ".cursor/skills/create-verification-skill/SKILL.md",
    ".cache/verifyanything/tla2tools.jar",
    process.platform === "darwin" ? "Library/Caches/ms-playwright/chromium-1200/x" : ".cache/ms-playwright/chromium-1200/x",
  ];
  for (const f of files) {
    mkdirSync(join(h, f, ".."), { recursive: true });
    writeFileSync(join(h, f), "x");
  }
  return h;
}

const probe = (r: ReturnType<typeof runDoctor>, id: string) => r.probes.find((p) => p.id === id)!;

describe.skipIf(process.platform === "win32")("doctor with a stand-in home", () => {
  it("finds skills, the TLC jar, and browsers in the home --home names, and nothing in HOME", () => {
    const real = homeWithTools();
    process.env.HOME = real;
    const standIn = tempDir("va-doctor-empty-");

    const empty = runDoctor(undefined, { home: standIn });
    for (const id of ["skill-statechart", "skill-create-verification-skill", "playwright-browsers"]) {
      expect(probe(empty, id).ok, `${id}: ${probe(empty, id).detail}`).toBe(false);
    }
    // A machine may have a system-wide jar (/usr/local/lib, /usr/share/java, /opt). Only HOME's must not count.
    expect(probe(empty, "tla2tools").detail).not.toContain(real);

    const tools = homeWithTools();
    const found = runDoctor(undefined, { home: tools });
    expect(probe(found, "skill-statechart").detail).toBe(join(tools, ".claude", "skills", "statechart"));
    expect(probe(found, "skill-create-verification-skill").detail).toBe(join(tools, ".cursor", "skills", "create-verification-skill"));
    expect(probe(found, "tla2tools").detail).toBe(join(tools, ".cache", "verifyanything", "tla2tools.jar"));
    expect(probe(found, "playwright-browsers").detail).toBe("chromium-1200");
  });

  it("uses VA_HOME when no --home is given", () => {
    process.env.HOME = tempDir("va-doctor-empty-");
    const tools = homeWithTools();
    process.env.VA_HOME = tools;
    const r = runDoctor();
    expect(probe(r, "skill-statechart").detail).toBe(join(tools, ".claude", "skills", "statechart"));
    expect(probe(r, "tla2tools").detail).toBe(join(tools, ".cache", "verifyanything", "tla2tools.jar"));
    expect(r.clients.map((c) => c.configPath)).toEqual([join(tools, ".claude.json"), join(tools, ".codex", "config.toml"), join(tools, ".cursor", "mcp.json")]);
  });
});
