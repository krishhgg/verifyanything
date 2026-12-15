import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runDoctor } from "../src/core/doctor.js";
import { formatDoctor } from "../src/format.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// `va doctor --home H` and VA_HOME=H look only in H, the way setup does. HOME points at a second
// temp folder holding the same tools, so a lookup that still reads HOME shows up as a wrong path.

afterAll(cleanupTemp);

const ENV = ["HOME", "PATH", "VA_HOME", "VA_TLA2TOOLS_JAR", "TLA2TOOLS_JAR", "PLAYWRIGHT_BROWSERS_PATH", "LOCALAPPDATA"] as const;
let saved: Partial<Record<(typeof ENV)[number], string>> = {};
beforeEach(() => {
  saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
  for (const k of ENV) if (k !== "PATH") delete process.env[k];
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
    expect(r.clients.map((c) => c.configPath)).toEqual([
      join(tools, ".claude.json"),
      join(tools, ".codex", "config.toml"),
      join(tools, ".cursor", "mcp.json"),
      join(tools, ".gemini", "settings.json"),
    ]);
  });
});

describe.skipIf(process.platform === "win32")("doctor's Java check", () => {
  /** A `java` on PATH that prints a version to stderr, as the real one does, and exits 0. */
  function fakeJava(version: string): void {
    const bin = tempDir("va-doctor-java-");
    writeFileSync(join(bin, "java"), `#!/bin/sh\necho 'openjdk version "${version}" 2024-01-16' >&2\nexit 0\n`, { mode: 0o755 });
    process.env.PATH = `${bin}:/usr/bin:/bin`;
    process.env.HOME = tempDir("va-doctor-empty-");
  }

  it("flags Java 8 as too old for TLC, and shows the version it found", () => {
    fakeJava("1.8.0_392");
    const java = probe(runDoctor(), "java");
    expect(java).toMatchObject({ ok: false, detail: 'openjdk version "1.8.0_392" 2024-01-16' });
    expect(java.remedy).toMatch(/11 or newer/);
  });

  it("passes Java 21, and shows the version", () => {
    fakeJava("21.0.2");
    expect(probe(runDoctor(), "java")).toMatchObject({ ok: true, detail: 'openjdk version "21.0.2" 2024-01-16' });
  });
});

describe.skipIf(process.platform === "win32")("doctor's check of the command an agent starts", () => {
  function registered(command: string, args: string[]): string {
    const home = tempDir("va-doctor-cmd-");
    mkdirSync(join(home, ".cursor"), { recursive: true });
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { verifyanything: { command, args } } }));
    process.env.HOME = tempDir("va-doctor-empty-");
    return home;
  }

  it("warns when a bare command is not in the system folders an app opened from the Dock sees", () => {
    const home = registered("verifyanything", ["mcp"]);
    const r = runDoctor(undefined, { home });
    expect(r.clients.find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandOffSystemPath: "verifyanything" });
    const text = formatDoctor(r);
    expect(text).toContain("verifyanything is not in /usr/bin or /bin");
    expect(text).toContain("To register full paths instead, run npx verifyanything@latest setup from your home folder.");
  });

  it("says nothing for an absolute command path", () => {
    const r = runDoctor(undefined, { home: registered(process.execPath, ["/opt/verifyanything/dist/cli.js", "mcp"]) });
    expect(r.clients.find((c) => c.id === "cursor")).toMatchObject({ registration: "ours", commandOffSystemPath: undefined });
  });
});

// va doctor is a repo command, so a person reads its last line inside the repo, where npx reads the
// repo's .npmrc. The line names the home folder, as every other setup hint does.
describe("doctor's closing line", () => {
  it("says to run setup from the home folder", () => {
    const text = formatDoctor({ probes: [], clients: [{ id: "codex", label: "Codex", detected: true, registration: "none", skill: "none" } as never] });
    expect(text).toMatch(/Connect your agents: run npx verifyanything@latest setup from your home folder\.$/);
  });
});
