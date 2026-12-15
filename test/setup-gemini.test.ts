import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { upsertCheck, verificationDrift } from "../src/core/checks.js";
import { runDoctor } from "../src/core/doctor.js";
import { isAgentNote } from "../src/core/evidence.js";
import { nameRefusal } from "../src/core/keep.js";
import { surveyRepo } from "../src/core/survey.js";
import { formatDoctor, formatSetupPlan } from "../src/format.js";
import { applyActions, clientStatus, ignoredAgentVariables, makeContext, planSetup, planUninstall, SERVER_NAME, SKILL_NAME } from "../src/setup/clients.js";
import { copyBase, managedLauncherPath } from "../src/setup/copy.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const DIR_LINK: "junction" | "dir" = process.platform === "win32" ? "junction" : "dir";
const VALID_SKILL_MD = "---\nname: verify-anything\ndescription: Custom verify-anything skill\n---\n# Verify Anything\n";
const ISOLATED_ENV_KEYS = [
  "HOME",
  "USERPROFILE",
  "VA_HOME",
  "XDG_DATA_HOME",
  "LOCALAPPDATA",
  "CODEX_HOME",
  "CLAUDE_CONFIG_DIR",
  "GEMINI_CLI_HOME",
  "PATH",
] as const;

function withIsolatedRealHome<T>(
  home: string,
  extra: Partial<Record<(typeof ISOLATED_ENV_KEYS)[number], string | undefined>>,
  fn: () => T,
): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of ISOLATED_ENV_KEYS) saved[k] = process.env[k];
  const sentinelData = join(home, ".isolated-xdg");
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.XDG_DATA_HOME = sentinelData;
  process.env.LOCALAPPDATA = sentinelData;
  delete process.env.VA_HOME;
  delete process.env.CODEX_HOME;
  delete process.env.CLAUDE_CONFIG_DIR;
  delete process.env.GEMINI_CLI_HOME;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  const restore = (): void => {
    for (const k of ISOLATED_ENV_KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  };
  try {
    return fn();
  } finally {
    restore();
  }
}

function vaCli(home: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    VA_HOME: home,
    XDG_DATA_HOME: undefined,
    LOCALAPPDATA: undefined,
    CLAUDE_CONFIG_DIR: undefined,
    CODEX_HOME: undefined,
    GEMINI_CLI_HOME: undefined,
    ...extraEnv,
  };
  const r = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function geminiHomeDir(): string {
  const home = tempDir("va-gemini-home-");
  mkdirSync(join(home, ".gemini"), { recursive: true });
  return home;
}

function stripJsonComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
}

describe("Gemini CLI setup, doctor, and uninstall", () => {
  it("installs skill and managed va CLI launcher by default without editing settings.json, and uninstalls cleanly", () => {
    const home = geminiHomeDir();
    const settingsPath = join(home, ".gemini", "settings.json");
    const original = `{\n  // user comment\n  "theme": "GitHub",\n  "mcpServers": {\n    "other": { "command": "other", "args": [] }\n  }\n}\n`;
    writeFileSync(settingsPath, original);

    const r = vaCli(home, ["setup", "--home", home, "--client", "gemini-cli", "--launcher", "local", "--yes"]);
    expect(r.code, r.out + r.err).toBe(0);

    // Default mode leaves settings.json untouched and creates no backup.
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
    expect(existsSync(`${settingsPath}.va.backup`)).toBe(false);
    expect(existsSync(join(home, ".gemini", "skills", SKILL_NAME, "SKILL.md"))).toBe(true);
    expect(existsSync(managedLauncherPath(home, false))).toBe(true);

    // Doctor reports Gemini CLI ready in CLI + skill mode.
    const ctx = makeContext({ home, launcher: "local" });
    const g = clientStatus(ctx).find((c) => c.id === "gemini-cli")!;
    expect(g).toMatchObject({ detected: true, registration: "none", skill: "ours", skillCurrent: true });
    const doc = formatDoctor(runDoctor(undefined, { home }));
    expect(doc).toContain("Gemini CLI");
    expect(doc).toContain("MCP optional, skill current");
    expect(doc).not.toContain("Connect your agents:");

    // Uninstall cleans up skill, launcher, and empty data dirs while leaving settings.json intact.
    const un = vaCli(home, ["uninstall", "--home", home, "--client", "gemini-cli", "--yes"]);
    expect(un.code, un.out + un.err).toBe(0);
    expect(existsSync(join(home, ".gemini", "skills", SKILL_NAME))).toBe(false);
    expect(existsSync(managedLauncherPath(home, false))).toBe(false);
    expect(existsSync(copyBase(home, false))).toBe(false);
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
  });

  it("registers MCP with --mcp via edit-json without trust: true, preserves comments, keeps user fields on update, and restores byte-for-byte", () => {
    const home = geminiHomeDir();
    const settingsPath = join(home, ".gemini", "settings.json");
    const original = [
      "{",
      "  // keep this comment",
      '  "theme": "Default",',
      '  "mcpServers": {',
      "    /* keep block comment */",
      '    "existing": {',
      '      "command": "other-mcp",',
      '      "args": ["--flag"]',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(settingsPath, original);

    const ctx = makeContext({ home, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["gemini-cli"], skill: true, mcp: true });
    const mcpAction = plan.find((a) => a.client === "gemini-cli" && a.kind === "register-mcp")!;
    expect(mcpAction.method).toBe("edit-json");
    expect(mcpAction.commands).toBeUndefined();
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);

    const written = readFileSync(settingsPath, "utf8");
    expect(written).toContain("// keep this comment");
    expect(written).toContain("/* keep block comment */");
    const parsed = JSON.parse(stripJsonComments(written)) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(parsed.mcpServers.existing).toEqual({ command: "other-mcp", args: ["--flag"] });
    expect(parsed.mcpServers[SERVER_NAME]).toEqual({ command: ctx.launcher.command, args: ctx.launcher.args });
    expect("trust" in parsed.mcpServers[SERVER_NAME]!).toBe(false);

    // Uninstall restores original byte-for-byte and deletes backup.
    const un = applyActions(ctx, planUninstall(ctx, ["gemini-cli"]));
    expect(un.every((r) => r.ok)).toBe(true);
    expect(readFileSync(settingsPath, "utf8")).toBe(original);
    expect(existsSync(`${settingsPath}.va.backup`)).toBe(false);

    // S9: Updating an existing owned entry preserves user-added env, timeout, and comments without adding trust: true.
    const olderWithCustom = [
      "{",
      "  // top comment",
      '  "mcpServers": {',
      '    "verifyanything": {',
      "      // keep entry comment",
      '      "command": "npx",',
      '      "args": ["-y", "verifyanything@latest", "mcp"],',
      '      "timeout": 45000,',
      '      "env": { "FOO": "bar" }',
      "    }",
      "  }",
      "}",
      "",
    ].join("\n");
    writeFileSync(settingsPath, olderWithCustom);
    const refreshPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: false });
    const refreshAct = refreshPlan.find((a) => a.client === "gemini-cli" && a.kind === "register-mcp")!;
    expect(refreshAct.keeps).toEqual(["timeout", "env"]);
    expect(applyActions(ctx, refreshPlan).every((r) => r.ok)).toBe(true);

    const refreshed = readFileSync(settingsPath, "utf8");
    expect(refreshed).toContain("// top comment");
    expect(refreshed).toContain("// keep entry comment");
    const refreshedObj = JSON.parse(stripJsonComments(refreshed)) as { mcpServers: Record<string, Record<string, unknown>> };
    expect(refreshedObj.mcpServers[SERVER_NAME]).toEqual({
      command: ctx.launcher.command,
      args: ctx.launcher.args,
      timeout: 45000,
      env: { FOO: "bar" },
    });
    expect("trust" in refreshedObj.mcpServers[SERVER_NAME]!).toBe(false);
  });

  it("S5: preserves neighboring server comments on shared lines when uninstalling after user edits", () => {
    const cases: { name: string; buildEdited: (entryJson: string) => string }[] = [
      {
        name: "comment between verifyanything comma and next server",
        buildEdited: (entryJson) => `{"mcpServers":{"verifyanything":${entryJson}, /* keep other */ "other":{"command":"foo"}}}\n`,
      },
      {
        name: "comment after previous server before verifyanything",
        buildEdited: (entryJson) => `{"mcpServers":{"other":{"command":"foo"} /* keep other */, "verifyanything":${entryJson}}}\n`,
      },
      {
        name: "comments around middle verifyanything entry",
        buildEdited: (entryJson) =>
          `{"mcpServers":{"first":{"command":"a"} /* keep first */, /* keep mid */ "verifyanything":${entryJson}, /* keep last */ "other":{"command":"foo"}}}\n`,
      },
    ];

    for (const c of cases) {
      const home = geminiHomeDir();
      const settingsPath = join(home, ".gemini", "settings.json");
      writeFileSync(settingsPath, '{"theme":"Default"}\n');
      const ctx = makeContext({ home, launcher: "local" });
      expect(applyActions(ctx, planSetup(ctx, { clients: ["gemini-cli"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);

      const entryJson = JSON.stringify({ command: ctx.launcher.command, args: ctx.launcher.args });
      // Edit settings.json after setup so backup does NOT match and uninstall must perform a text removal.
      writeFileSync(settingsPath, c.buildEdited(entryJson));

      const un = applyActions(ctx, planUninstall(ctx, ["gemini-cli"]));
      expect(un.every((r) => r.ok), c.name).toBe(true);
      const after = readFileSync(settingsPath, "utf8");
      if (c.buildEdited(entryJson).includes("/* keep other */")) expect(after, c.name).toContain("/* keep other */");
      if (c.buildEdited(entryJson).includes("/* keep first */")) expect(after, c.name).toContain("/* keep first */");
      if (c.buildEdited(entryJson).includes("/* keep last */")) expect(after, c.name).toContain("/* keep last */");
      const parsed = JSON.parse(stripJsonComments(after)) as { mcpServers: Record<string, unknown> };
      expect(parsed.mcpServers[SERVER_NAME], c.name).toBeUndefined();
      expect(parsed.mcpServers.other, c.name).toEqual({ command: "foo" });
    }
  });

  it("rejects trailing commas in Gemini settings.json while still allowing them in Cursor mcp.json", () => {
    const home = geminiHomeDir();
    mkdirSync(join(home, ".cursor"), { recursive: true });
    const geminiSettings = join(home, ".gemini", "settings.json");
    const cursorSettings = join(home, ".cursor", "mcp.json");
    const withTrailingComma = '{\n  "theme": "Default",\n}\n';
    writeFileSync(geminiSettings, withTrailingComma);
    writeFileSync(cursorSettings, '{\n  "mcpServers": {\n    "other": { "command": "x", "args": [], },\n  },\n}\n');

    const ctx = makeContext({ home, launcher: "local" });
    const statuses = clientStatus(ctx);
    expect(statuses.find((c) => c.id === "gemini-cli")).toMatchObject({ registration: "unreadable" });
    expect(statuses.find((c) => c.id === "cursor")).toMatchObject({ registration: "none" });

    // Explicit --mcp blocks on Gemini's trailing comma and leaves the file untouched.
    const mcpPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: false, mcp: true });
    expect(mcpPlan.find((a) => a.kind === "register-mcp")?.blocked).toContain("could not be read");
    expect(applyActions(ctx, mcpPlan).every((r) => !r.ok)).toBe(true);
    expect(readFileSync(geminiSettings, "utf8")).toBe(withTrailingComma);

    // Default CLI + skill mode still succeeds without touching settings.json.
    const defaultPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: true });
    expect(defaultPlan.filter((a) => a.kind === "register-mcp")).toEqual([]);
    expect(applyActions(ctx, defaultPlan).every((r) => r.ok)).toBe(true);
    expect(readFileSync(geminiSettings, "utf8")).toBe(withTrailingComma);

    // Cursor still accepts trailing commas on --mcp.
    const cursorPlan = planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true });
    expect(cursorPlan.every((a) => !a.blocked)).toBe(true);
    expect(applyActions(ctx, cursorPlan).every((r) => r.ok)).toBe(true);
  });

  it("S2/S3/S6/S7: handles mcp.excluded, mcp.allowed (including [] and case/whitespace), and mcp-server-enablement.json with accurate security guidance", () => {
    const cases: {
      name: string;
      mcp?: Record<string, unknown>;
      enablement?: Record<string, unknown>;
      expectedReason: string;
      doctorContains: string[];
      forbidText?: string[];
    }[] = [
      {
        name: "mcp.excluded exact",
        mcp: { excluded: [SERVER_NAME] },
        expectedReason: "listed in mcp.excluded",
        doctorContains: ['Review mcp.excluded', 'remove "verifyanything"'],
      },
      {
        name: "mcp.excluded with mixed case and whitespace",
        mcp: { excluded: [" VERIFYANYTHING "] },
        expectedReason: "listed in mcp.excluded",
        doctorContains: ['Review mcp.excluded', 'remove "verifyanything"'],
      },
      {
        name: "mcp.allowed omits verifyanything",
        mcp: { allowed: ["other-server"] },
        expectedReason: "not listed in mcp.allowed",
        doctorContains: ["Review your mcp.allowed policy", "automatic allow rules"],
        forbidText: ["remove mcp.allowed"],
      },
      {
        name: "mcp.allowed is empty []",
        mcp: { allowed: [] },
        expectedReason: "mcp.allowed is empty ([])",
        doctorContains: ["enablement checks block it", "automatic allow rules"],
        forbidText: ["will not start", "remove mcp.allowed"],
      },
      {
        name: "mcp.allowed has ambiguous casing/whitespace",
        mcp: { allowed: [" VERIFYANYTHING "] },
        expectedReason: "mcp.allowed lists verifyanything with different case or whitespace",
        doctorContains: ["different case or surrounding whitespace", "automatic allow rules"],
        forbidText: ["will not start", "remove mcp.allowed"],
      },
      {
        name: "mcp-server-enablement.json disables verifyanything",
        enablement: { [SERVER_NAME]: { enabled: false } },
        expectedReason: "disabled in mcp-server-enablement.json",
        doctorContains: ["gemini mcp enable verifyanything"],
      },
      {
        name: "mcp-server-enablement.json disables normalized name",
        enablement: { " VERIFYANYTHING ": { enabled: false } },
        expectedReason: "disabled in mcp-server-enablement.json",
        doctorContains: ["gemini mcp enable verifyanything"],
      },
      {
        name: "combined excluded + not allowed + enablement",
        mcp: { excluded: [SERVER_NAME], allowed: ["other-server"] },
        enablement: { [SERVER_NAME]: { enabled: false } },
        expectedReason: "disabled in mcp-server-enablement.json; listed in mcp.excluded; not listed in mcp.allowed",
        doctorContains: ["gemini mcp enable verifyanything", "Review mcp.excluded", "automatic allow rules"],
        forbidText: ["remove mcp.allowed"],
      },
    ];

    for (const c of cases) {
      const home = geminiHomeDir();
      const settingsPath = join(home, ".gemini", "settings.json");
      const enablementPath = join(home, ".gemini", "mcp-server-enablement.json");
      if (c.mcp) writeFileSync(settingsPath, JSON.stringify({ mcp: c.mcp }, null, 2) + "\n");
      const enablementBefore = c.enablement ? JSON.stringify(c.enablement, null, 2) + "\n" : undefined;
      if (enablementBefore) writeFileSync(enablementPath, enablementBefore);
      const ctx = makeContext({ home, launcher: "local" });

      // When not yet registered, doctor must NOT say "registered, but turned off".
      const before = clientStatus(ctx).find((s) => s.id === "gemini-cli")!;
      expect(before.registration, c.name).toBe("none");
      expect(before.disabled, c.name).toBeUndefined();

      // Explicit --mcp blocks even when registration is "none" (including when settings.json does not exist yet).
      const blockedNew = planSetup(ctx, { clients: ["gemini-cli"], skill: false, mcp: true });
      const actNew = blockedNew.find((a) => a.kind === "register-mcp")!;
      expect(actNew.blocked, c.name).toBeTruthy();
      expect(actNew.upToDate, c.name).toBeUndefined();
      for (const bad of c.forbidText ?? []) expect(actNew.blocked, c.name).not.toContain(bad);
      expect(applyActions(ctx, blockedNew).some((r) => !r.ok), c.name).toBe(true);
      if (c.mcp) expect(JSON.parse(readFileSync(settingsPath, "utf8")).mcpServers, c.name).toBeUndefined();
      else expect(existsSync(settingsPath), c.name).toBe(false);
      if (enablementBefore) expect(readFileSync(enablementPath, "utf8"), c.name).toBe(enablementBefore);

      // S6: With an owned entry ALREADY matching the current launcher + disabled policy, plan must NOT mark upToDate or say "already runs".
      writeFileSync(
        settingsPath,
        JSON.stringify(
          { ...(c.mcp ? { mcp: c.mcp } : {}), mcpServers: { [SERVER_NAME]: { command: ctx.launcher.command, args: ctx.launcher.args } } },
          null,
          2,
        ) + "\n",
      );
      const status = clientStatus(ctx).find((s) => s.id === "gemini-cli")!;
      expect(status, c.name).toMatchObject({ registration: "ours", disabled: true, disabledReason: c.expectedReason, refreshableMcp: undefined });

      const doc = formatDoctor(runDoctor(undefined, { home }));
      expect(doc, c.name).toContain(`registered, but turned off (${c.expectedReason})`);
      for (const expected of c.doctorContains) expect(doc, c.name).toContain(expected);
      for (const bad of c.forbidText ?? []) expect(doc, c.name).not.toContain(bad);

      const expPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: false, mcp: true });
      const expAct = expPlan.find((a) => a.kind === "register-mcp")!;
      expect(expAct.blocked, c.name).toBeTruthy();
      expect(expAct.upToDate, c.name).toBeUndefined();
      expect(expAct.summary, c.name).not.toContain("already runs");
      expect(formatSetupPlan(expPlan), c.name).not.toContain("already runs");

      // Default setup skips auto-refresh for disabled MCP and installs the skill cleanly.
      const defPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: true });
      expect(defPlan.filter((a) => a.kind === "register-mcp"), c.name).toEqual([]);
      expect(applyActions(ctx, defPlan).every((r) => r.ok), c.name).toBe(true);

      // Uninstall cleanly removes mcpServers.verifyanything while preserving user mcp policy and mcp-server-enablement.json.
      const un = applyActions(ctx, planUninstall(ctx, ["gemini-cli"]));
      expect(un.every((r) => r.ok), c.name).toBe(true);
      if (existsSync(settingsPath)) {
        const afterUn = JSON.parse(readFileSync(settingsPath, "utf8")) as { mcp?: unknown; mcpServers?: Record<string, unknown> };
        if (c.mcp) expect(afterUn.mcp, c.name).toEqual(c.mcp);
        expect(afterUn.mcpServers?.[SERVER_NAME], c.name).toBeUndefined();
      }
      if (enablementBefore) expect(readFileSync(enablementPath, "utf8"), c.name).toBe(enablementBefore);
    }

    // Exact mcp.allowed match succeeds.
    const allowedHome = geminiHomeDir();
    writeFileSync(join(allowedHome, ".gemini", "settings.json"), JSON.stringify({ mcp: { allowed: [SERVER_NAME] } }, null, 2) + "\n");
    const allowedCtx = makeContext({ home: allowedHome, launcher: "local" });
    const allowedPlan = planSetup(allowedCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
    expect(allowedPlan.every((a) => !a.blocked)).toBe(true);
    expect(applyActions(allowedCtx, allowedPlan).every((r) => r.ok)).toBe(true);
    expect(clientStatus(allowedCtx).find((s) => s.id === "gemini-cli")?.disabled).toBeUndefined();

    // Recheck race: settings.json gains mcp.excluded after planSetup ran.
    const raceHome = geminiHomeDir();
    const raceSettings = join(raceHome, ".gemini", "settings.json");
    writeFileSync(raceSettings, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }, null, 2) + "\n");
    const raceCtx = makeContext({ home: raceHome, launcher: "local" });
    const refreshPlan = planSetup(raceCtx, { clients: ["gemini-cli"], skill: false });
    const explicitPlan = planSetup(raceCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
    writeFileSync(
      raceSettings,
      JSON.stringify({ mcp: { excluded: [SERVER_NAME] }, mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }, null, 2) + "\n",
    );
    const refreshRes = applyActions(raceCtx, refreshPlan);
    expect(refreshRes.find((r) => r.action.kind === "register-mcp")).toMatchObject({ ok: true, message: expect.stringContaining("was turned off after the plan") });
    const explicitRes = applyActions(raceCtx, explicitPlan);
    expect(explicitRes.find((r) => r.action.kind === "register-mcp")).toMatchObject({ ok: false, message: expect.stringContaining("mcp.excluded") });
  });

  it("S4/S8: warns in doctor only for a valid shadowing ~/.agents/skills/verify-anything skill, rejecting directories, invalid metadata, and identical targets", () => {
    const home = geminiHomeDir();
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();

    const shared = join(home, ".agents", "skills", SKILL_NAME);
    const sharedFile = join(shared, "SKILL.md");

    // 1. Directory named SKILL.md -> not a valid skill -> no warning.
    mkdirSync(sharedFile, { recursive: true });
    expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();

    // 2. Broken symlink at SKILL.md (POSIX) -> no warning.
    const homeBroken = geminiHomeDir();
    const ctxBroken = makeContext({ home: homeBroken, launcher: "local" });
    expect(applyActions(ctxBroken, planSetup(ctxBroken, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    if (process.platform !== "win32") {
      const brokenDir = join(homeBroken, ".agents", "skills", SKILL_NAME);
      mkdirSync(brokenDir, { recursive: true });
      symlinkSync(join(homeBroken, "does-not-exist.md"), join(brokenDir, "SKILL.md"));
      expect(clientStatus(ctxBroken).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();
    }

    // 3. Invalid metadata cases -> no warning.
    const invalidDocs = [
      "# No frontmatter at all\n",
      "---\nname: other\ndescription: Wrong skill name\n---\n",
      "---\nname: verify-anything\n---\n", // missing description
      "---\nname: verify-anything\ndescription:   \n---\n", // blank description
      "---\nname: verify-anything\ndescription: >\n---\n", // empty block scalar
      "---\nname: verify-anything\ndescription: [one, two]\n---\n", // S16: inline flow sequence
      "---\nname: verify-anything\ndescription: {key: value}\n---\n", // S16: inline flow mapping
      "---\nname: verify-anything\ndescription:\n  [one, two]\n---\n", // S16: indented flow sequence
      "---\nname: verify-anything\ndescription:\n  {key: value}\n---\n", // S16: indented flow mapping
      "---\nname: verify-anything\ndescription: [one,\n  two]\n---\n", // S17: multiline flow sequence
      "---\nname: verify-anything\ndescription:\n  [one,\n  two]\n---\n", // S17: indented multiline flow sequence
    ];
    for (const content of invalidDocs) {
      const h = geminiHomeDir();
      const c = makeContext({ home: h, launcher: "local" });
      expect(applyActions(c, planSetup(c, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
      const d = join(h, ".agents", "skills", SKILL_NAME);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), content);
      expect(clientStatus(c).find((x) => x.id === "gemini-cli")?.skillShadowedBy, content).toBeUndefined();
    }

    // 4. Valid shadow (inline, block scalar, quoted name with comment, indented multiline description) -> warns even when MCP is disabled.
    const validShadowDocs = [
      VALID_SKILL_MD,
      "---\nname: verify-anything\ndescription: >\n  Multiline description\n---\n",
      '---\nname: "verify-anything" # custom\ndescription: Inline description\n---\n',
      "---\nname: 'verify-anything' # single-quoted\ndescription:\n  Description starting on the next indented line\n---\n",
    ];
    for (const validDoc of validShadowDocs) {
      const h = geminiHomeDir();
      const c = makeContext({ home: h, launcher: "local" });
      expect(applyActions(c, planSetup(c, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
      const d = join(h, ".agents", "skills", SKILL_NAME);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, "SKILL.md"), validDoc);
      writeFileSync(
        join(h, ".gemini", "settings.json"),
        JSON.stringify({ mcp: { excluded: [SERVER_NAME] }, mcpServers: { [SERVER_NAME]: { command: c.launcher.command, args: c.launcher.args } } }, null, 2) + "\n",
      );
      const st = clientStatus(c).find((x) => x.id === "gemini-cli")!;
      expect(st.skillShadowedBy).toBe(d);
      expect(st.disabled).toBe(true);
      const doc = formatDoctor(runDoctor(undefined, { home: h }));
      expect(doc).toContain(`Gemini CLI loads ${d} ahead of ${st.skillPath}`);
      expect(doc).toContain("listed in mcp.excluded");
    }

    // 5. Same resolved directory (using Windows junction or POSIX symlink) -> no warning.
    const homeDirLink = geminiHomeDir();
    const ctxDirLink = makeContext({ home: homeDirLink, launcher: "local" });
    expect(applyActions(ctxDirLink, planSetup(ctxDirLink, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    mkdirSync(join(homeDirLink, ".agents", "skills"), { recursive: true });
    symlinkSync(join(homeDirLink, ".gemini", "skills", SKILL_NAME), join(homeDirLink, ".agents", "skills", SKILL_NAME), DIR_LINK);
    expect(clientStatus(ctxDirLink).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();

    // 6. Same resolved SKILL.md file across distinct directories (POSIX) -> no warning.
    if (process.platform !== "win32") {
      const homeFileLink = geminiHomeDir();
      const ctxFileLink = makeContext({ home: homeFileLink, launcher: "local" });
      expect(applyActions(ctxFileLink, planSetup(ctxFileLink, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
      const d = join(homeFileLink, ".agents", "skills", SKILL_NAME);
      mkdirSync(d, { recursive: true });
      symlinkSync(join(homeFileLink, ".gemini", "skills", SKILL_NAME, "SKILL.md"), join(d, "SKILL.md"));
      expect(clientStatus(ctxFileLink).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();
    }
    // S12: When a disabled Gemini MCP entry ALSO has a missing command or changed copy, doctor still shows disablement guidance and avoids recommending ordinary setup.
    const comboHome = geminiHomeDir();
    const comboSettings = join(comboHome, ".gemini", "settings.json");
    const goneNode = join(comboHome, "gone-bin", "node");
    writeFileSync(
      comboSettings,
      JSON.stringify(
        {
          mcpServers: { [SERVER_NAME]: { command: goneNode, args: [CLI, "mcp"] } },
        },
        null,
        2,
      ) + "\n",
    );
    writeFileSync(join(comboHome, ".gemini", "mcp-server-enablement.json"), JSON.stringify({ [SERVER_NAME]: { enabled: false } }) + "\n");
    const comboCtx = makeContext({ home: comboHome, launcher: "local" });
    expect(applyActions(comboCtx, planSetup(comboCtx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    const comboDoc = formatDoctor(runDoctor(undefined, { home: comboHome }));
    expect(comboDoc).toContain("turned off (disabled in mcp-server-enablement.json)");
    expect(comboDoc).toContain(`${goneNode} no longer exists`);
    expect(comboDoc).toContain("gemini mcp enable verifyanything");
    expect(comboDoc).toContain("setup --mcp");
    expect(comboDoc).not.toContain("Connect your agents:");
  });

  it.skipIf(process.platform === "win32")(
    "S1/S10/S14: stand-in home isolation blocks symlinks escaping outside the stand-in home (including dangling ../ symlinks and .tmp files) while preserving internal symlinks",
    () => {
      // 1. Linked .gemini -> outside sibling: setup refuses and writes ZERO files in sibling.
      const standIn = tempDir("va-standin-escape-");
      const sibling = tempDir("va-standin-sibling-");
      symlinkSync(sibling, join(standIn, ".gemini"));

      const setupRes = vaCli(standIn, ["setup", "--home", standIn, "--client", "gemini-cli", "--mcp", "--launcher", "local", "--yes"]);
      expect(setupRes.code).toBe(1);
      expect(setupRes.out).toContain("outside stand-in home");
      expect(readdirSync(sibling)).toEqual([]);

      // 2. Uninstall also refuses to modify or delete files in an escaped sibling directory.
      const ctx = makeContext({ home: standIn, launcher: "local" });
      const siblingSettings = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: ctx.launcher.command, args: ctx.launcher.args } } }, null, 2) + "\n";
      writeFileSync(join(sibling, "settings.json"), siblingSettings);
      mkdirSync(join(sibling, "skills", SKILL_NAME), { recursive: true });
      writeFileSync(join(sibling, "skills", SKILL_NAME, ".verifyanything.json"), JSON.stringify({ package: "verifyanything", version: "0.1.0" }));
      writeFileSync(join(sibling, "skills", SKILL_NAME, "SKILL.md"), VALID_SKILL_MD);

      const unPlan = planUninstall(ctx, ["gemini-cli"]);
      expect(unPlan.some((a) => a.kind === "remove-mcp" && a.blocked?.includes("outside stand-in home"))).toBe(true);
      expect(unPlan.some((a) => a.kind === "remove-skill" && a.blocked?.includes("outside stand-in home"))).toBe(true);
      expect(applyActions(ctx, unPlan).every((r) => !r.ok)).toBe(true);
      expect(readFileSync(join(sibling, "settings.json"), "utf8")).toBe(siblingSettings);
      expect(existsSync(join(sibling, "skills", SKILL_NAME, "SKILL.md"))).toBe(true);

      // 3. Nested symlink escape (standIn/inner -> outside/sub, standIn/.gemini -> inner/..): blocked.
      const standInNested = tempDir("va-standin-nested-");
      const outsideRoot = tempDir("va-standin-nested-out-");
      const outsideSub = join(outsideRoot, "sub");
      mkdirSync(outsideSub, { recursive: true });
      symlinkSync(outsideSub, join(standInNested, "inner"));
      symlinkSync("inner/..", join(standInNested, ".gemini"));
      const nestedCtx = makeContext({ home: standInNested, launcher: "local" });
      const nestedPlan = planSetup(nestedCtx, { clients: ["gemini-cli"], skill: true, mcp: true });
      expect(nestedPlan.filter((a) => a.client === "gemini-cli").every((a) => Boolean(a.blocked?.includes("outside stand-in home")))).toBe(true);
      expect(applyActions(nestedCtx, nestedPlan).every((r) => !r.ok)).toBe(true);
      expect(existsSync(join(outsideRoot, "settings.json"))).toBe(false);
      expect(existsSync(join(outsideRoot, "skills"))).toBe(false);

      // 3b. S10: Dangling symlink traversing a missing dir then `..` back to an external symlink is refused.
      const standInDangle = tempDir("va-standin-dangle-");
      const externalFile = join(tempDir("va-standin-dangle-out-"), "keep.json");
      writeFileSync(externalFile, '{"secret": true}\n');
      mkdirSync(join(standInDangle, ".gemini"), { recursive: true });
      symlinkSync(externalFile, join(standInDangle, "escape"));
      symlinkSync("../missing/../escape", join(standInDangle, ".gemini", "settings.json"));
      const dangleCtx = makeContext({ home: standInDangle, launcher: "local" });
      const danglePlan = planSetup(dangleCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
      expect(danglePlan.find((a) => a.kind === "register-mcp")?.blocked).toMatch(/missing directory|cannot be used inside stand-in home/);
      expect(applyActions(dangleCtx, danglePlan).every((r) => !r.ok)).toBe(true);
      expect(readFileSync(externalFile, "utf8")).toBe('{"secret": true}\n');

      // 3c. S10: Symlink traversing `..` through a regular file (`file/../keep.json`) refuses and never deletes `keep.json`.
      const standInNonDir = tempDir("va-standin-nondir-");
      mkdirSync(join(standInNonDir, ".gemini"), { recursive: true });
      writeFileSync(join(standInNonDir, ".gemini", "file"), "regular file\n");
      const keepNonDir = join(standInNonDir, ".gemini", "keep.json");
      writeFileSync(keepNonDir, '{"keep": "nondir"}\n');
      symlinkSync("file/../keep.json", join(standInNonDir, ".gemini", "settings.json"));
      const nonDirCtx = makeContext({ home: standInNonDir, launcher: "local" });
      const nonDirPlan = planSetup(nonDirCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
      expect(nonDirPlan.find((a) => a.kind === "register-mcp")?.blocked).toBeTruthy();
      expect(applyActions(nonDirCtx, nonDirPlan).every((r) => !r.ok)).toBe(true);
      expect(readFileSync(keepNonDir, "utf8")).toBe('{"keep": "nondir"}\n');

      // 3d. S15: Dangling link to `missing/../keep.json` inside the home refuses and preserves `keep.json` (stand-in AND real home).
      const standInMissing = tempDir("va-standin-missing-");
      mkdirSync(join(standInMissing, ".gemini"), { recursive: true });
      const keepInside = join(standInMissing, ".gemini", "keep.json");
      writeFileSync(keepInside, '{"keep": "standin"}\n');
      symlinkSync("missing/../keep.json", join(standInMissing, ".gemini", "settings.json"));
      const missingCtx = makeContext({ home: standInMissing, launcher: "local" });
      const missingPlan = planSetup(missingCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
      expect(missingPlan.find((a) => a.kind === "register-mcp")?.blocked).toMatch(/missing directory/);
      expect(applyActions(missingCtx, missingPlan).every((r) => !r.ok)).toBe(true);
      expect(readFileSync(keepInside, "utf8")).toBe('{"keep": "standin"}\n');

      const realMissingHome = tempDir("va-real-missing-");
      mkdirSync(join(realMissingHome, ".gemini"), { recursive: true });
      const keepReal = join(realMissingHome, ".gemini", "keep.json");
      writeFileSync(keepReal, '{"keep": "real"}\n');
      symlinkSync("missing/../keep.json", join(realMissingHome, ".gemini", "settings.json"));
      withIsolatedRealHome(realMissingHome, {}, () => {
        const rCtx = makeContext({ launcher: "local" });
        const rPlan = planSetup(rCtx, { clients: ["gemini-cli"], skill: false, mcp: true });
        expect(rPlan.find((a) => a.kind === "register-mcp")?.blocked).toMatch(/missing directory/);
        expect(applyActions(rCtx, rPlan).every((r) => !r.ok)).toBe(true);
        expect(readFileSync(keepReal, "utf8")).toBe('{"keep": "real"}\n');
      });

      // 4. S14: Symlinked predictable temp files (.created.tmp, .backup.tmp, .replaced.tmp, journal.tmp) never write outside stand-in home.
      const standInTmp = tempDir("va-standin-tmp-");
      const outsideTarget = join(tempDir("va-standin-tmp-out-"), "sentinel.txt");
      writeFileSync(outsideTarget, "ORIGINAL\n");
      mkdirSync(join(standInTmp, ".gemini"), { recursive: true });
      symlinkSync(outsideTarget, join(standInTmp, ".verifyanything-folders.json.tmp"));
      symlinkSync(outsideTarget, join(standInTmp, ".gemini", "settings.json.va.created.tmp"));
      symlinkSync(outsideTarget, join(standInTmp, ".gemini", "settings.json.va.tmp"));
      const tmpCtx = makeContext({ home: standInTmp, launcher: "local" });
      expect(applyActions(tmpCtx, planSetup(tmpCtx, { clients: ["gemini-cli"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("ORIGINAL\n");

      // Forced replacement after an earlier setup record exists exercises keepReplacedCopy (.va.replaced.tmp).
      const foreignText = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "foreign-after-created" } } }) + "\n";
      writeFileSync(join(standInTmp, ".gemini", "settings.json"), foreignText);
      symlinkSync(outsideTarget, join(standInTmp, ".gemini", "settings.json.va.replaced.tmp"));
      expect(applyActions(tmpCtx, planSetup(tmpCtx, { clients: ["gemini-cli"], skill: false, mcp: true, force: true })).every((r) => r.ok)).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("ORIGINAL\n");
      expect(readFileSync(join(standInTmp, ".gemini", "settings.json.va.replaced"), "utf8")).toBe(foreignText);

      // Symlinked .backup.tmp on a pre-existing settings.json.
      const standInBackup = tempDir("va-standin-bkp-");
      mkdirSync(join(standInBackup, ".gemini"), { recursive: true });
      writeFileSync(join(standInBackup, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "foreign" } } }) + "\n");
      symlinkSync(outsideTarget, join(standInBackup, ".gemini", "settings.json.va.backup.tmp"));
      const bkpCtx = makeContext({ home: standInBackup, launcher: "local" });
      expect(applyActions(bkpCtx, planSetup(bkpCtx, { clients: ["gemini-cli"], skill: false, mcp: true, force: true })).every((r) => r.ok)).toBe(true);
      expect(readFileSync(outsideTarget, "utf8")).toBe("ORIGINAL\n");

      // 5. Escaped .gemini/skills symlink during `uninstall --no-skill` must not touch an external skill marker via handFoldersToSkill.
      const standInHand = tempDir("va-standin-hand-");
      const outsideSkills = tempDir("va-standin-hand-out-");
      const outsideSkill = join(outsideSkills, SKILL_NAME);
      mkdirSync(outsideSkill, { recursive: true });
      const outsideMarker = JSON.stringify({ package: "verifyanything", version: "0.1.0", folders: [] }, null, 2) + "\n";
      writeFileSync(join(outsideSkill, ".verifyanything.json"), outsideMarker);
      writeFileSync(join(outsideSkill, "SKILL.md"), VALID_SKILL_MD);
      const handCtx = makeContext({ home: standInHand, launcher: "local" });
      // First create .gemini/settings.json inside standInHand so .va.created records .gemini.
      expect(applyActions(handCtx, planSetup(handCtx, { clients: ["gemini-cli"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
      // Now symlink .gemini/skills -> outsideSkills and uninstall MCP only (--no-skill).
      symlinkSync(outsideSkills, join(standInHand, ".gemini", "skills"));
      expect(applyActions(handCtx, planUninstall(handCtx, ["gemini-cli"], { skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
      expect(readFileSync(join(outsideSkill, ".verifyanything.json"), "utf8")).toBe(outsideMarker);

      // 6. Symlinking .gemini/skills -> standIn itself must never scan or delete a matching sibling folder outside standIn.
      const parentBox = tempDir("va-standin-box-");
      const standInSelf = join(parentBox, "home");
      mkdirSync(join(standInSelf, ".gemini"), { recursive: true });
      symlinkSync("..", join(standInSelf, ".gemini", "skills"));
      const siblingWork = join(parentBox, `home.${SKILL_NAME}.va.old-999999-deadbeef`);
      mkdirSync(siblingWork, { recursive: true });
      writeFileSync(join(siblingWork, "keep.txt"), "keep\n");
      const selfCtx = makeContext({ home: standInSelf, launcher: "local" });
      expect(applyActions(selfCtx, planSetup(selfCtx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
      expect(existsSync(join(siblingWork, "keep.txt"))).toBe(true);

      // 7. Legitimate symlink staying inside the stand-in home succeeds and preserves the symlink (including POSIX literal backslash filename, S18).
      const standInInternal = tempDir("va-standin-internal-");
      const dotGemini = join(standInInternal, "dotfiles", "gemini");
      mkdirSync(dotGemini, { recursive: true });
      symlinkSync(dotGemini, join(standInInternal, ".gemini"));
      symlinkSync("my\\settings.json", join(dotGemini, "settings.json"));
      const intCtx = makeContext({ home: standInInternal, launcher: "local" });
      expect(applyActions(intCtx, planSetup(intCtx, { clients: ["gemini-cli"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
      expect(lstatSync(join(standInInternal, ".gemini")).isSymbolicLink()).toBe(true);
      expect(existsSync(join(dotGemini, "my\\settings.json"))).toBe(true);
      expect(existsSync(join(dotGemini, "my"))).toBe(false);
      expect(existsSync(join(dotGemini, "skills", SKILL_NAME, "SKILL.md"))).toBe(true);
      expect(applyActions(intCtx, planUninstall(intCtx, ["gemini-cli"])).every((r) => r.ok)).toBe(true);
      expect(lstatSync(join(standInInternal, ".gemini")).isSymbolicLink()).toBe(true);
    },
  );

  it.skipIf(process.platform === "win32")(
    "honors GEMINI_CLI_HOME as the parent of .gemini on a real home, never runs gemini CLI, ignores it under --home, and isolates real home",
    () => {
      const home = tempDir("va-gemini-real-");
      const customGeminiHome = join(home, "custom-gemini-root");
      const fakeBin = join(home, "bin");
      mkdirSync(join(customGeminiHome, ".gemini"), { recursive: true });
      mkdirSync(fakeBin, { recursive: true });
      // A fake `gemini` CLI that fails loudly if setup ever tried to invoke it.
      const marker = join(home, "gemini-cli-invoked");
      writeFileSync(join(fakeBin, "gemini"), `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 99\n`);
      chmodSync(join(fakeBin, "gemini"), 0o755);

      withIsolatedRealHome(
        home,
        { GEMINI_CLI_HOME: customGeminiHome, PATH: `${fakeBin}:/usr/bin:/bin` },
        () => {
          const ctx = makeContext({ launcher: "local" });
          expect(ctx.realHome).toBe(true);
          const plan = planSetup(ctx, { clients: ["gemini-cli"], skill: true, mcp: true });
          const mcp = plan.find((a) => a.client === "gemini-cli" && a.kind === "register-mcp")!;
          expect(mcp.method).toBe("edit-json");
          expect(mcp.path).toBe(join(customGeminiHome, ".gemini", "settings.json"));
          expect(plan.find((a) => a.client === "gemini-cli" && a.kind === "install-skill")?.path).toBe(
            join(customGeminiHome, ".gemini", "skills", SKILL_NAME),
          );

          expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
          expect(existsSync(marker)).toBe(false);
          expect(existsSync(join(home, ".gemini"))).toBe(false);
          expect(existsSync(join(customGeminiHome, ".gemini", "settings.json"))).toBe(true);
          expect(existsSync(join(customGeminiHome, ".gemini", "skills", SKILL_NAME, "SKILL.md"))).toBe(true);

          // Shadow check under GEMINI_CLI_HOME resolves <GEMINI_CLI_HOME>/.agents/skills, NOT $HOME/.agents/skills.
          mkdirSync(join(home, ".agents", "skills", SKILL_NAME), { recursive: true });
          writeFileSync(join(home, ".agents", "skills", SKILL_NAME, "SKILL.md"), VALID_SKILL_MD);
          expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBeUndefined();
          const gShared = join(customGeminiHome, ".agents", "skills", SKILL_NAME);
          mkdirSync(gShared, { recursive: true });
          writeFileSync(join(gShared, "SKILL.md"), VALID_SKILL_MD);
          expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.skillShadowedBy).toBe(gShared);

          // Enablement file under GEMINI_CLI_HOME is respected.
          writeFileSync(join(customGeminiHome, ".gemini", "mcp-server-enablement.json"), JSON.stringify({ [SERVER_NAME]: { enabled: false } }) + "\n");
          expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")).toMatchObject({
            disabled: true,
            disabledReason: "disabled in mcp-server-enablement.json",
            refreshableMcp: undefined,
          });

          // Stand-in home ignores GEMINI_CLI_HOME and reports all 3 vars in ignoredAgentVariables / CLI homeNote.
          const standIn = tempDir("va-gemini-standin-");
          process.env.CLAUDE_CONFIG_DIR = join(home, "c-dir");
          process.env.CODEX_HOME = join(home, "x-dir");
          const sCtx = makeContext({ home: standIn, launcher: "local" });
          expect(ignoredAgentVariables(sCtx)).toEqual(["CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME"]);
          expect(applyActions(sCtx, planSetup(sCtx, { clients: ["gemini-cli"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
          expect(existsSync(join(standIn, ".gemini", "settings.json"))).toBe(true);
          expect(existsSync(join(standIn, ".gemini", "skills", SKILL_NAME, "SKILL.md"))).toBe(true);

          const dry = spawnSync(process.execPath, [CLI, "setup", "--home", standIn, "--client", "gemini-cli", "--dry-run"], {
            encoding: "utf8",
            env: { ...process.env, NO_COLOR: "1" },
          });
          expect(dry.stdout).toContain("CLAUDE_CONFIG_DIR, CODEX_HOME, and GEMINI_CLI_HOME");

          // Uninstall cleans up customGeminiHome/.gemini files cleanly while preserving mcp-server-enablement.json.
          expect(applyActions(ctx, planUninstall(ctx, ["gemini-cli"])).every((r) => r.ok)).toBe(true);
          expect(existsSync(join(customGeminiHome, ".gemini", "settings.json"))).toBe(false);
          expect(existsSync(join(customGeminiHome, ".gemini", "skills", SKILL_NAME))).toBe(false);
          expect(existsSync(join(customGeminiHome, ".gemini", "mcp-server-enablement.json"))).toBe(true);
        },
      );
    },
  );
});

describe("Gemini CLI repo-side integration (survey, drift, agent notes, secrets, can-fail)", () => {
  it("recognizes .gemini/skills and GEMINI.md in survey, drift, and isAgentNote", () => {
    const repo = makeRepo({
      "GEMINI.md": "# Instructions\n",
      ".gemini/skills/verify-app/SKILL.md": "---\nname: verify-app\ndescription: Verify app\n---\n# Verify app\n",
      ".gemini/skills/verify-app/features/login.md": "# Login\n",
      ".gemini/skills/verify-broken/SKILL.md": "# Missing frontmatter\n",
    });

    const survey = surveyRepo(repo);
    expect(survey.agentRules.some((r) => r.path === "GEMINI.md")).toBe(true);
    expect(survey.verification.some((v) => v.claim.includes(".gemini/skills/verify-app"))).toBe(true);

    const drift = verificationDrift(repo);
    expect(drift.featureMaps.some((f) => f.skill === ".gemini/skills/verify-broken" && f.issue.includes("frontmatter"))).toBe(true);

    expect(isAgentNote("GEMINI.md")).toBe(true);
    expect(isAgentNote("packages/web/GEMINI.md")).toBe(true);
    expect(isAgentNote(".gemini/skills/verify-app/SKILL.md")).toBe(true);
    expect(isAgentNote(".gemini/skills/verify-app/run.sh")).toBe(false);
  });

  it("refuses Gemini CLI credential files and .gemini folders in keep/attach", () => {
    expect(nameRefusal("oauth_creds.json")?.why).toContain("secret");
    expect(nameRefusal("oauth_creds.json.bak")?.why).toContain("secret");
    expect(nameRefusal("google_accounts.json")?.why).toContain("secret");
    expect(nameRefusal("/tmp/home/.gemini/settings.json")?.why).toContain(".gemini");
  });

  it("preserves GEMINI.md and .gemini/** during can-fail --against", async () => {
    const repo = makeRepo({
      "src/calc.js": "export const add = (a, b) => a - b;\n",
      "test/calc.test.js":
        'import { add } from "../src/calc.js";\nif (add(2, 3) !== 5) { console.error("wrong sum"); process.exit(1); }\n',
    });
    const baseBranch = git(repo, "rev-parse", "--abbrev-ref", "HEAD");
    git(repo, "checkout", "-b", "fix-add");
    writeFileSync(join(repo, "src/calc.js"), "export const add = (a, b) => a + b;\n");
    writeFileSync(join(repo, "GEMINI.md"), "# Follow AGENTS.md\n");
    mkdirSync(join(repo, ".gemini/skills/verify-app"), { recursive: true });
    writeFileSync(join(repo, ".gemini/skills/verify-app/SKILL.md"), "---\nname: verify-app\ndescription: Verify app\n---\n");
    // Test asserts both that calc works AND that GEMINI.md / .gemini/skills survived the base checkout.
    writeFileSync(
      join(repo, "test/calc.test.js"),
      [
        'import { existsSync } from "node:fs";',
        'import { add } from "../src/calc.js";',
        'if (!existsSync("GEMINI.md") || !existsSync(".gemini/skills/verify-app/SKILL.md")) { console.error("gemini files missing"); process.exit(2); }',
        'if (add(2, 3) !== 5) { console.error("wrong sum"); process.exit(1); }',
      ].join("\n") + "\n",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "fix add and add gemini docs");

    upsertCheck(repo, { id: "calc", lane: "unit", command: "node test/calc.test.js", covers: ["src/**"], expect: "wrong sum" });
    const res = await checkCanFail(repo, { checkId: "calc", againstRef: baseBranch });
    expect(res.entry.verdict).toBe("can-fail");
  });
});
