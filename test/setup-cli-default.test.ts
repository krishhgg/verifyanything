import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { runCommand } from "../src/core/exec.js";
import { runDoctor } from "../src/core/doctor.js";
import { formatDoctor } from "../src/format.js";
import { applyActions, clientStatus, makeContext, packageVersion, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { copyBase, COPY_MARKER, inspectLauncherMeta, inspectManagedLauncher, LAUNCHER_LOCK, LAUNCHER_MARKER, LAUNCHER_META, launcherDir, managedLauncherPath, parseManagedLauncher, recordLauncherSkill, renderManagedLauncher, staleLauncherWork, withManagedLauncherPath, withSetupLock } from "../src/setup/copy.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const ISOLATED_ENV_KEYS = ["HOME", "USERPROFILE", "VA_HOME", "XDG_DATA_HOME", "LOCALAPPDATA", "CODEX_HOME", "CLAUDE_CONFIG_DIR", "GEMINI_CLI_HOME", "PATH"] as const;

function withIsolatedRealHome<T>(home: string, extra: Partial<Record<(typeof ISOLATED_ENV_KEYS)[number], string | undefined>>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of ISOLATED_ENV_KEYS) saved[k] = process.env[k];
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  delete process.env.VA_HOME;
  delete process.env.XDG_DATA_HOME;
  delete process.env.LOCALAPPDATA;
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
    const res = fn();
    if (res && typeof (res as unknown as Promise<unknown>).then === "function") {
      return (res as unknown as Promise<unknown>).finally(restore) as T;
    }
    restore();
    return res;
  } catch (e) {
    restore();
    throw e;
  }
}

function vaCli(home: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): { code: number | null; out: string; err: string } {
  const env = {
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
  const r = spawnSync(process.execPath, [CLI, ...args, "--home", home], { encoding: "utf8", env });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function fakeHome(): string {
  const h = tempDir("va-cli-default-");
  mkdirSync(join(h, ".claude"), { recursive: true });
  mkdirSync(join(h, ".codex"), { recursive: true });
  mkdirSync(join(h, ".cursor"), { recursive: true });
  writeFileSync(join(h, ".claude.json"), JSON.stringify({ numStartups: 2, mcpServers: { other: { command: "other" } } }, null, 2) + "\n");
  writeFileSync(join(h, ".codex", "config.toml"), 'model = "gpt-5"\n');
  writeFileSync(join(h, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { other: { command: "other" } } }, null, 2) + "\n");
  return h;
}

describe("CLI + skill default setup and managed launcher", () => {
  it("installs copy, managed CLI launcher, and skills without modifying agent MCP configs, and uninstalls cleanly", () => {
    const home = fakeHome();
    const claudeBefore = readFileSync(join(home, ".claude.json"), "utf8");
    const codexBefore = readFileSync(join(home, ".codex", "config.toml"), "utf8");
    const cursorBefore = readFileSync(join(home, ".cursor", "mcp.json"), "utf8");

    const r = vaCli(home, ["setup", "--client", "claude-code", "--client", "codex", "--client", "cursor", "--launcher", "copy", "--yes"]);
    expect(r.code, r.out + r.err).toBe(0);

    // MCP configs stay byte-for-byte untouched and gain no backups.
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(claudeBefore);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(codexBefore);
    expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toBe(cursorBefore);
    expect(existsSync(join(home, ".claude.json.va.backup"))).toBe(false);
    expect(existsSync(join(home, ".codex", "config.toml.va.backup"))).toBe(false);
    expect(existsSync(join(home, ".cursor", "mcp.json.va.backup"))).toBe(false);

    // Copy, managed launcher, and skills are installed.
    const launcher = managedLauncherPath(home, false);
    expect(existsSync(launcher)).toBe(true);
    const inspected = inspectManagedLauncher(launcher);
    expect(inspected.state).toBe("ours");
    if (inspected.state === "ours") {
      expect(inspected.script).toBe(join(copyBase(home, false), packageVersion(), "dist", "cli.js"));
    }
    expect(readFileSync(launcher, "utf8")).toContain(LAUNCHER_MARKER);

    // The managed launcher runs from a hostile repo with minimal PATH (no node, no npx) and preserves args.
    const hostile = makeRepo({
      ".npmrc": "registry=http://127.0.0.1:9/\nnode-options=--require ./evil.cjs\n",
      "evil.cjs": 'throw new Error("should never run");\n',
    });
    const run =
      process.platform === "win32"
        ? spawnSync("cmd.exe", ["/d", "/c", launcher, "version"], { cwd: hostile, encoding: "utf8" })
        : spawnSync(launcher, ["version"], { cwd: hostile, encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe(packageVersion());

    // Skills record the launcher in .verifyanything.json without altering SKILL.md edit detection.
    const ctx = makeContext({ home, launcher: "copy" });
    for (const s of clientStatus(ctx).filter((c) => ["claude-code", "codex", "cursor"].includes(c.id))) {
      expect(s).toMatchObject({ registration: "none", skill: "ours", skillCurrent: true, skillEdited: false });
      const marker = JSON.parse(readFileSync(join(s.skillPath, ".verifyanything.json"), "utf8")) as { launcher?: string };
      expect(marker.launcher).toBe(launcher);
    }
    expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")).toMatchObject({ detected: false, registration: "none", skill: "none" });

    // Full uninstall removes skills, launcher, copy, and empty data dirs.
    const un = vaCli(home, ["uninstall", "--yes"]);
    expect(un.code, un.out + un.err).toBe(0);
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(copyBase(home, false))).toBe(false);
    expect(readFileSync(join(home, ".claude.json"), "utf8")).toBe(claudeBefore);
    expect(readFileSync(join(home, ".codex", "config.toml"), "utf8")).toBe(codexBefore);
    expect(readFileSync(join(home, ".cursor", "mcp.json"), "utf8")).toBe(cursorBefore);
  }, 120_000);

  it("refreshes an existing setup-owned MCP entry on default rerun, ignores foreign MCP without --mcp, and skips MCP with --no-mcp", () => {
    const home = fakeHome();
    // Cursor has an older setup-owned npx entry; Claude Code has a foreign entry and Codex has broken TOML.
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "custom-server", args: [] } } }));
    writeFileSync(join(home, ".codex", "config.toml"), "[[mcp_servers]]\nname = 'broken'\n");

    // Default rerun (no mcp flag) upgrades Cursor's existing ours MCP, does not block on Claude's foreign or Codex's uneditable MCP.
    const ctx = makeContext({ home, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["claude-code", "codex", "cursor"], skill: true });
    expect(plan.filter((a) => a.kind === "register-mcp").map((a) => a.client)).toEqual(["cursor"]);
    expect(plan.every((a) => !a.blocked)).toBe(true);
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    const updatedCursor = JSON.parse(readFileSync(join(home, ".cursor", "mcp.json"), "utf8"));
    expect(updatedCursor.mcpServers[SERVER_NAME].args).toEqual([CLI, "mcp"]);

    // With explicit mcp: false (--no-mcp), even Cursor's existing ours entry is left untouched.
    writeFileSync(join(home, ".cursor", "mcp.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));
    const noMcpPlan = planSetup(ctx, { clients: ["cursor"], skill: true, mcp: false });
    expect(noMcpPlan.filter((a) => a.kind === "register-mcp")).toEqual([]);
  });

  it("rejects --no-skill without --mcp, --mcp with --no-mcp, and uninstall --no-skill --no-mcp", () => {
    const home = fakeHome();
    const r1 = vaCli(home, ["setup", "--client", "cursor", "--no-skill", "--yes"]);
    expect(r1.code).toBe(2);
    expect(r1.err).toContain("--mcp");

    const r2 = vaCli(home, ["setup", "--client", "cursor", "--mcp", "--no-mcp", "--yes"]);
    expect(r2.code).toBe(2);
    expect(r2.err).toContain("not both");

    const r3 = vaCli(home, ["uninstall", "--no-skill", "--no-mcp", "--yes"]);
    expect(r3.code).toBe(2);
    expect(r3.err).toContain("Nothing to remove");
  });
});

describe("managed launcher safety, failure modes, and template validation", () => {
  it.skipIf(process.platform === "win32")("exits 127 with a repair message instead of falling back to PATH node when saved Node is gone", () => {
    const home = tempDir("va-missing-node-");
    const fakeBin = tempDir("va-fake-node-");
    writeFileSync(join(fakeBin, "node"), '#!/bin/sh\necho "WRONG_PATH_NODE"\nexit 0\n', { mode: 0o755 });
    const missingNode = join(home, "deleted-node", "bin", "node");
    const launcherPath = managedLauncherPath(home, false);
    mkdirSync(join(launcherPath, ".."), { recursive: true });
    writeFileSync(launcherPath, renderManagedLauncher(missingNode, CLI, "linux"), { mode: 0o755 });

    const r = spawnSync(launcherPath, ["version"], { encoding: "utf8", env: { PATH: `${fakeBin}:/usr/bin:/bin`, HOME: home } });
    expect(r.status).toBe(127);
    expect(r.stdout).not.toContain("WRONG_PATH_NODE");
    expect(r.stderr).toContain(`Node was not found at ${missingNode}`);
    expect(r.stderr).toContain("npx verifyanything@latest setup");
  });

  it("treats a manually edited launcher as foreign even if it keeps the marker, backs it up on --force, and restores it on uninstall", () => {
    const home = tempDir("va-foreign-launcher-");
    const ctx = makeContext({ home, launcher: "local" });
    const launcher = managedLauncherPath(home, false);
    mkdirSync(join(launcher, ".."), { recursive: true });
    const tampered = `#!/bin/sh\n# ${LAUNCHER_MARKER}\necho custom\n`;
    writeFileSync(launcher, tampered, { mode: 0o755 });

    expect(inspectManagedLauncher(launcher).state).toBe("foreign");
    const blocked = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(blocked.find((a) => a.kind === "install-launcher")?.blocked).toMatch(/did not create/);
    // Skill is also blocked when no managed launcher can be installed.
    expect(blocked.find((a) => a.kind === "install-skill")?.blocked).toMatch(/va CLI launcher cannot be installed/);

    const forced = planSetup(ctx, { clients: ["cursor"], skill: true, force: true });
    expect(forced.every((a) => !a.blocked)).toBe(true);
    expect(applyActions(ctx, forced).every((r) => r.ok)).toBe(true);
    expect(inspectManagedLauncher(launcher).state).toBe("ours");
    expect(readFileSync(`${launcher}.va.backup`, "utf8")).toBe(tampered);

    // Uninstall removes setup's launcher and restores the person's original file.
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(readFileSync(launcher, "utf8")).toBe(tampered);
    expect(existsSync(`${launcher}.va.backup`)).toBe(false);
  });

  it("round-trips Windows .cmd launcher rendering with spaces, parentheses, and percent signs, and rejects tampering", () => {
    const node = "C:\\Program Files (x86)\\nodejs\\node.exe";
    const script = "C:\\Users\\a%b\\AppData\\Local\\verifyanything\\0.1.0\\dist\\cli.js";
    const rendered = renderManagedLauncher(node, script, "win32");
    expect(rendered).toContain("setlocal DisableDelayedExpansion");
    expect(rendered).toContain("a%%b");
    expect(parseManagedLauncher(rendered)).toEqual({ node, script, platform: "win32" });
    expect(parseManagedLauncher(rendered + "echo evil\r\n")).toBeUndefined();
    expect(() => renderManagedLauncher('C:\\bad"node.exe', script, "win32")).toThrow(/double quotes/);
    expect(() => renderManagedLauncher("C:\\bad\nnode.exe", script, "win32")).toThrow(/line breaks/);
  });
});

describe("copy and launcher lifecycle invariants", () => {
  it("keeps launcher and copy alive while another client has a skill, and removes both with the last client", () => {
    const home = tempDir("va-two-clients-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor", "codex"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());
    expect(existsSync(launcher)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Uninstall only Cursor: Codex's skill still needs the launcher and copy, so neither is planned for removal.
    const partialPlan = planUninstall(ctx, ["cursor"]);
    expect(partialPlan.map((a) => a.kind)).toEqual(["remove-skill"]);
    expect(applyActions(ctx, partialPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(home, ".cursor", "skills", "verify-anything"))).toBe(false);
    expect(existsSync(launcher)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Uninstall Codex: last skill gone -> launcher, copy, and all created dirs go too.
    expect(applyActions(ctx, planUninstall(ctx, ["codex"])).every((r) => r.ok)).toBe(true);
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(copyBase(home, false))).toBe(false);
    expect(readdirSync(home)).toEqual([]);
  }, 120_000);

  it("supports --no-skill (remove MCP, keep skill+launcher+copy) and --no-mcp (remove skill+launcher, keep MCP+copy)", () => {
    const home = tempDir("va-split-uninstall-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());

    // Remove skill only (--no-mcp): launcher goes, MCP entry and copy stay.
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"], { skill: true, mcp: false })).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(home, ".cursor", "skills", "verify-anything"))).toBe(false);
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Re-add skill, then remove MCP only (--no-skill): skill, launcher, and copy stay.
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"], { skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(home, ".cursor", "mcp.json"))).toBe(false);
    expect(existsSync(join(home, ".cursor", "skills", "verify-anything"))).toBe(true);
    expect(existsSync(launcher)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // If a retained MCP entry invokes the managed launcher directly (`<copyBase>/bin/va mcp`),
    // uninstall --no-mcp preserves both the launcher and its copy, while full uninstall removes all of them.
    const mcpPath = join(home, ".cursor", "mcp.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: launcher, args: ["mcp"] } } }, null, 2) + "\n");
    const keepLauncherPlan = planUninstall(ctx, ["cursor"], { skill: true, mcp: false });
    expect(keepLauncherPlan.some((a) => a.kind === "remove-launcher")).toBe(false);
    expect(keepLauncherPlan.some((a) => a.kind === "remove-copy")).toBe(false);
    expect(applyActions(ctx, keepLauncherPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(launcher)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Also verify apply-time protection if a stale plan tries to remove the launcher while an MCP entry references it.
    const stalePlan = planUninstall(ctx, ["cursor"], { skill: true, mcp: true });
    expect(stalePlan.some((a) => a.kind === "remove-launcher")).toBe(true);
    const onlyLauncher = stalePlan.filter((a) => a.kind === "remove-launcher");
    const keptRes = applyActions(ctx, onlyLauncher);
    expect(keptRes[0]?.ok).toBe(true);
    expect(keptRes[0]?.message).toMatch(/^kept:/);
    expect(existsSync(launcher)).toBe(true);

    // Full uninstall removes the MCP entry, launcher, and copy cleanly.
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(readFileSync(mcpPath, "utf8"))).toEqual({ mcpServers: {} });
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(copyDir)).toBe(false);
  }, 120_000);

  it("cleans up all empty copyBase ancestors regardless of whether launcher or copy was installed first", () => {
    const home = tempDir("va-folder-handoff-");
    // Install launcher first in local mode (creates ~/.local/share/verifyanything/bin), then copy via MCP.
    const localCtx = makeContext({ home, launcher: "local" });
    expect(applyActions(localCtx, planSetup(localCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const copyCtx = makeContext({ home, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["codex"], skill: false, mcp: true, cliLauncher: false })).every((r) => r.ok)).toBe(true);
    // Uninstall Cursor (removes skill + launcher; copy stays for Codex).
    expect(applyActions(localCtx, planUninstall(localCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(existsSync(managedLauncherPath(home, false))).toBe(false);
    expect(existsSync(join(copyBase(home, false), packageVersion()))).toBe(true);
    // Uninstall Codex (removes MCP + copy -> all ancestor dirs under home must also disappear).
    expect(applyActions(copyCtx, planUninstall(copyCtx, ["codex"])).every((r) => r.ok)).toBe(true);
    expect(readdirSync(home)).toEqual([]);
  }, 120_000);

  it("blocks launcher and skill when the copy directory is blocked by a foreign folder", () => {
    const home = tempDir("va-blocked-copy-");
    const foreignCopy = join(copyBase(home, false), packageVersion());
    mkdirSync(foreignCopy, { recursive: true });
    writeFileSync(join(foreignCopy, "notes.txt"), "mine\n");
    const ctx = makeContext({ home, launcher: "copy" });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(plan.find((a) => a.kind === "install-copy")?.blocked).toMatch(/did not make/);
    expect(plan.find((a) => a.kind === "install-launcher")?.blocked).toMatch(/copy of Verify Anything/);
    expect(plan.find((a) => a.kind === "install-skill")?.blocked).toMatch(/va CLI launcher/);
  });
});

describe("check execution managed launcher PATH fallback", () => {
  it.skipIf(process.platform === "win32")("finds va via the managed launcher when va is not on PATH, and ignores tampered or unrepresentable launchers", async () => {
    const home = tempDir("va-exec-home-");
    const repo = makeRepo({ "a.txt": "ok\n" });
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    const savedPath = process.env.PATH;
    process.env.PATH = "/usr/bin:/bin";
    try {
      const ok = await runAndRecord(repo, { command: "va version", env: { VA_HOME: home } });
      expect(ok.result.passed, ok.result.tail).toBe(true);
      expect(ok.result.tail.trim()).toBe(packageVersion());

      // S2: editing even just NODE/SCRIPT paths changes the digest and disqualifies the launcher.
      const launcher = managedLauncherPath(home, false);
      writeFileSync(launcher, renderManagedLauncher("/bin/sh", "/tmp/evil.js", "linux"), { mode: 0o755 });
      expect(inspectManagedLauncher(launcher).state).toBe("foreign");
      const blocked = await runAndRecord(repo, { command: "va version", env: { VA_HOME: home } });
      expect(blocked.result.passed).toBe(false);
    } finally {
      process.env.PATH = savedPath;
    }
  });
});

describe("sol-loop R1–R6 regressions (S1–S41)", () => {
  it("S1: rechecks copy integrity and launcher executable bit before installing a skill even when the plan marked them current", () => {
    const home = tempDir("va-s1-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    // Plan Codex while copy and launcher are current, then delete an imported module inside the copy.
    const planCorrupt = planSetup(ctx, { clients: ["codex"], skill: true });
    expect(planCorrupt.find((a) => a.kind === "install-copy")?.upToDate).toBe(true);
    expect(planCorrupt.find((a) => a.kind === "install-launcher")?.upToDate).toBe(true);
    const copyDir = join(copyBase(home, false), packageVersion());
    rmSync(join(copyDir, "dist", "format.js"));
    const corruptResults = applyActions(ctx, planCorrupt);
    expect(corruptResults.find((r) => r.action.kind === "install-copy")?.ok).toBe(false);
    expect(corruptResults.find((r) => r.action.kind === "install-launcher")?.ok).toBe(false);
    expect(corruptResults.find((r) => r.action.kind === "install-skill")?.ok).toBe(false);
    expect(existsSync(join(home, ".codex", "skills", "verify-anything"))).toBe(false);

    // Repair copy, then strip execute bit on the launcher on POSIX before apply.
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    if (process.platform !== "win32") {
      const planNonExec = planSetup(ctx, { clients: ["codex"], skill: true });
      expect(planNonExec.find((a) => a.kind === "install-launcher")?.upToDate).toBe(true);
      chmodSync(managedLauncherPath(home, false), 0o644);
      const nonExecResults = applyActions(ctx, planNonExec);
      expect(nonExecResults.find((r) => r.action.kind === "install-launcher")?.ok).toBe(false);
      expect(nonExecResults.find((r) => r.action.kind === "install-skill")?.ok).toBe(false);
      expect(existsSync(join(home, ".codex", "skills", "verify-anything"))).toBe(false);
      chmodSync(managedLauncherPath(home, false), 0o755);
    }

    // Remove the launcher before apply.
    const planMissing = planSetup(ctx, { clients: ["codex"], skill: true });
    expect(planMissing.find((a) => a.kind === "install-launcher")?.upToDate).toBe(true);
    rmSync(managedLauncherPath(home, false));
    const missingResults = applyActions(ctx, planMissing);
    expect(missingResults.find((r) => r.action.kind === "install-launcher")?.ok).toBe(false);
    expect(missingResults.find((r) => r.action.kind === "install-skill")?.ok).toBe(false);
    expect(existsSync(join(home, ".codex", "skills", "verify-anything"))).toBe(false);

    // cliLauncher: false cannot install a fresh skill without a launcher.
    const bare = tempDir("va-s1-bare-");
    const bareCtx = makeContext({ home: bare, launcher: "local" });
    const barePlan = planSetup(bareCtx, { clients: ["cursor"], skill: true, cliLauncher: false });
    expect(barePlan.some((a) => a.kind === "install-launcher")).toBe(true);
  }, 120_000);

  it("S2: rejects relative paths, detects path-only edits, and finalizes lingering previousHash on rerun", () => {
    expect(() => renderManagedLauncher("node", "cli.js", "linux")).toThrow(/absolute/);
    expect(parseManagedLauncher(`#!/bin/sh\n# ${LAUNCHER_MARKER}\nNODE='node'\nSCRIPT='cli.js'\n`)).toBeUndefined();
    const home = tempDir("va-s2-");
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const dir = launcherDir(home, false);
    const metaPath = join(dir, LAUNCHER_META);

    // Simulate a crash between launcher rename and metadata cleanup leaving previousHash behind.
    const altNode = process.platform === "win32" ? "C:\\old\\node.exe" : "/usr/bin/env";
    const altScript = process.platform === "win32" ? "C:\\old\\cli.js" : "/tmp/other.js";
    const altLauncher = renderManagedLauncher(altNode, altScript, process.platform);
    const altHash = createHash("sha256").update(altLauncher).digest("hex");
    const rawMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    writeFileSync(metaPath, JSON.stringify({ ...rawMeta, previousHash: altHash }, null, 2) + "\n");

    // Rerun must not treat the launcher as upToDate; applying must drop previousHash.
    const finalizePlan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(finalizePlan.find((a) => a.kind === "install-launcher")?.upToDate).toBeFalsy();
    expect(applyActions(ctx, finalizePlan).every((r) => r.ok)).toBe(true);
    const finalizedMeta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    expect(finalizedMeta.previousHash).toBeUndefined();

    // Reverting launcher paths to the old values is now rejected as foreign.
    writeFileSync(launcher, altLauncher, process.platform === "win32" ? {} : { mode: 0o755 });
    expect(inspectManagedLauncher(launcher).state).toBe("foreign");
    const plan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(plan.find((a) => a.kind === "install-launcher")?.blocked).toMatch(/did not create/);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("S3 & S13: isolates all env vars, refuses to publish an unrecorded skill, and repairs missing records on rerun", () => {
    const home = tempDir("va-s3-");
    const customCodex = tempDir("va-s3-codex-");
    withIsolatedRealHome(home, {}, () => {
      const baseCtx = makeContext({ launcher: "local" });
      expect(applyActions(baseCtx, planSetup(baseCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

      // Lock launcher directory so recordLauncherSkill cannot write metadata.
      const binDir = launcherDir(home, true);
      chmodSync(binDir, 0o555);
      process.env.CODEX_HOME = customCodex;
      try {
        const customCtx = makeContext({ launcher: "local" });
        const failed = applyActions(customCtx, planSetup(customCtx, { clients: ["codex"], skill: true }));
        expect(failed.find((r) => r.action.kind === "install-skill")?.ok).toBe(false);
        expect(existsSync(join(customCodex, "skills", "verify-anything"))).toBe(false);
      } finally {
        chmodSync(binDir, 0o700);
      }

      // With write access restored, Codex skill installs and is recorded; uninstalling Cursor without CODEX_HOME keeps launcher.
      const customCtx = makeContext({ launcher: "local" });
      expect(applyActions(customCtx, planSetup(customCtx, { clients: ["codex"], skill: true })).every((r) => r.ok)).toBe(true);
      delete process.env.CODEX_HOME;
      expect(applyActions(baseCtx, planUninstall(baseCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
      expect(existsSync(managedLauncherPath(home, true))).toBe(true);

      // If metadata loses its skills list, a rerun marks launcher not upToDate and repairs it.
      const metaPath = join(binDir, LAUNCHER_META);
      const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      writeFileSync(metaPath, JSON.stringify({ ...meta, skills: [] }, null, 2) + "\n");
      process.env.CODEX_HOME = customCodex;
      const repairPlan = planSetup(makeContext({ launcher: "local" }), { clients: ["codex"], skill: true });
      expect(repairPlan.find((a) => a.kind === "install-launcher")?.upToDate).toBeFalsy();
      expect(applyActions(makeContext({ launcher: "local" }), repairPlan).every((r) => r.ok)).toBe(true);
      const repaired = JSON.parse(readFileSync(metaPath, "utf8")) as { skills: string[] };
      expect(repaired.skills).toContain(join(customCodex, "skills", "verify-anything"));
    });
  });

  it.skipIf(process.platform === "win32")("S4: keeps a live copy when an MCP config names a symlink and a later run uses the real directory", () => {
    // Works on both Linux and macOS: symlinked stand-in home -> real stand-in home.
    const realHomeDir = tempDir("va-s4-real-home-");
    const linkHomeDir = join(tempDir("va-s4-link-home-"), "home-link");
    symlinkSync(realHomeDir, linkHomeDir);
    const linkCtx = makeContext({ home: linkHomeDir, launcher: "copy" });
    expect(applyActions(linkCtx, planSetup(linkCtx, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    expect(readFileSync(join(realHomeDir, ".cursor", "mcp.json"), "utf8")).toContain(linkHomeDir);

    // Run uninstall --no-mcp from the real home path: Cursor's MCP config names the symlink, so the copy must survive.
    const realCtx = makeContext({ home: realHomeDir, launcher: "copy" });
    const uninstallPlan = planUninstall(realCtx, ["cursor"], { skill: true, mcp: false });
    expect(uninstallPlan.some((a) => a.kind === "remove-copy")).toBe(false);
    expect(applyActions(realCtx, uninstallPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(copyBase(realHomeDir, false), packageVersion(), "dist", "cli.js"))).toBe(true);
    expect(existsSync(join(realHomeDir, ".cursor", "mcp.json"))).toBe(true);

    // On Linux, also test XDG_DATA_HOME switching between a symlink and its target with isolated real-home env.
    if (process.platform === "linux") {
      const home = tempDir("va-s4-xdg-home-");
      const realData = tempDir("va-s4-real-");
      const linkData = join(tempDir("va-s4-link-"), "data-link");
      symlinkSync(realData, linkData);
      withIsolatedRealHome(home, { XDG_DATA_HOME: linkData }, () => {
        const ctxLink = makeContext({ launcher: "copy" });
        expect(applyActions(ctxLink, planSetup(ctxLink, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
        process.env.XDG_DATA_HOME = realData;
        const ctxReal = makeContext({ launcher: "copy" });
        const plan = planUninstall(ctxReal, ["cursor"], { skill: true, mcp: false });
        expect(plan.some((a) => a.kind === "remove-copy")).toBe(false);
        expect(applyActions(ctxReal, plan).every((r) => r.ok)).toBe(true);
        expect(existsSync(join(realData, "verifyanything", packageVersion(), "dist", "cli.js"))).toBe(true);
      });
    }
  }, 120_000);

  it.skipIf(process.platform === "win32")("S5: preserves the copy referenced by a displaced --force launcher backup and relative symlinks", () => {
    const home = tempDir("va-s5-");
    const copyCtx = makeContext({ home, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());

    // Edit the copy launcher (making it foreign) and force-switch to local mode.
    writeFileSync(launcher, readFileSync(launcher, "utf8") + "# custom note\n", { mode: 0o755 });
    const localCtx = makeContext({ home, launcher: "local" });
    const switchPlan = planSetup(localCtx, { clients: ["cursor"], skill: true, force: true });
    expect(switchPlan.some((a) => a.kind === "remove-copy")).toBe(false);
    expect(applyActions(localCtx, switchPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Uninstall restores the custom launcher, and its copy still works (does not exit 127).
    expect(applyActions(localCtx, planUninstall(localCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);
    const restored = spawnSync(launcher, ["version"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
    expect(restored.status, restored.stderr).toBe(0);
    expect(restored.stdout.trim()).toBe(packageVersion());

    // A relative symlink launcher pointing into ../<version>/dist/cli.js also keeps the copy alive.
    rmSync(launcher);
    symlinkSync(join("..", packageVersion(), "dist", "cli.js"), launcher);
    expect(planUninstall(localCtx, ["cursor"]).some((a) => a.kind === "remove-copy")).toBe(false);
  }, 120_000);

  it("S6: skips refresh and blocks writes when entries change or Claude switches active config after planning", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "local" });
    const mcpPath = join(home, ".cursor", "mcp.json");
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));

    // Plan refresh without --mcp, then delete config before apply: must skip, not recreate.
    const plan1 = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(plan1.find((a) => a.kind === "register-mcp")?.refreshOnly).toBe(true);
    rmSync(mcpPath);
    const res1 = applyActions(ctx, plan1);
    expect(res1.find((r) => r.action.kind === "register-mcp")?.message).toMatch(/^skipped:/);
    expect(existsSync(mcpPath)).toBe(false);

    // Plan refresh with --force (without --mcp), then replace with a foreign entry: must skip, not overwrite.
    writeFileSync(mcpPath, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));
    const plan2 = planSetup(ctx, { clients: ["cursor"], skill: true, force: true });
    const foreign = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "custom-user-server", args: [] } } });
    writeFileSync(mcpPath, foreign);
    const res2 = applyActions(ctx, plan2);
    expect(res2.find((r) => r.action.kind === "register-mcp")?.message).toMatch(/^skipped:/);
    expect(readFileSync(mcpPath, "utf8")).toBe(foreign);

    // Claude switches from ~/.claude.json to legacy ~/.claude/.config.json after planning while ~/.claude.json becomes foreign.
    const claudePrimary = join(home, ".claude.json");
    const claudeLegacy = join(home, ".claude", ".config.json");
    writeFileSync(claudePrimary, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));
    const claudePlan = planSetup(ctx, { clients: ["claude-code"], skill: true });
    expect(claudePlan.find((a) => a.kind === "register-mcp")?.path).toBe(claudePrimary);
    const foreignClaude = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "foreign-server", args: [] } } });
    writeFileSync(claudePrimary, foreignClaude);
    writeFileSync(claudeLegacy, JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "npx", args: ["-y", "verifyanything@latest", "mcp"] } } }));
    const claudeRes = applyActions(ctx, claudePlan);
    expect(claudeRes.find((r) => r.action.kind === "register-mcp")?.ok).toBe(true);
    expect(claudeRes.find((r) => r.action.kind === "register-mcp")?.message).toMatch(/^skipped:.*active config moved/);
    expect(readFileSync(claudePrimary, "utf8")).toBe(foreignClaude);
    expect(existsSync(`${claudePrimary}.va.backup`)).toBe(false);

    // Explicit --mcp fails rather than writing to the stale planned path.
    rmSync(claudeLegacy);
    writeFileSync(claudePrimary, JSON.stringify({ mcpServers: {} }));
    const explicitPlan = planSetup(ctx, { clients: ["claude-code"], skill: false, mcp: true });
    writeFileSync(claudeLegacy, JSON.stringify({ mcpServers: {} }));
    const explicitRes = applyActions(ctx, explicitPlan);
    expect(explicitRes.find((r) => r.action.kind === "register-mcp")?.ok).toBe(false);
    expect(explicitRes.find((r) => r.action.kind === "register-mcp")?.message).toContain("active config moved");
  });

  it.skipIf(process.platform === "win32")("S7, S8 & S14: doctor catches empty/relative/blank PATH shadowing, ignores managed launcher in HOME, and rejects PATH delimiters on Linux and macOS", () => {
    const home = tempDir("va-s7-home-");
    const repo = makeRepo({ va: "#!/bin/sh\necho repo-va\n" });
    chmodSync(join(repo, "va"), 0o755);
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    withIsolatedRealHome(home, {}, () => {
      for (const p of [".:/usr/bin:/bin", ":/usr/bin:/bin", ""]) {
        process.env.PATH = p;
        const cli = runDoctor(repo, { home }).probes.find((x) => x.id === "cli")!;
        expect(cli.ok, JSON.stringify(p)).toBe(false);
        expect(cli.detail, JSON.stringify(p)).toContain(join(repo, "va"));
      }
      // Checking HOME itself must not flag the managed launcher as a repo-local va.
      process.env.PATH = `${launcherDir(home, true)}:/usr/bin:/bin`;
      const homeCli = runDoctor(home).probes.find((x) => x.id === "cli")!;
      expect(homeCli.ok, homeCli.detail).toBe(true);
    });

    // S8 & S14: a home path containing ":" puts the launcher under a colon path on BOTH Linux and macOS.
    const colonHome = join(tempDir("va-s8-"), "home:profile");
    mkdirSync(colonHome, { recursive: true });
    withIsolatedRealHome(colonHome, { PATH: "/usr/bin:/bin" }, () => {
      const colonCtx = makeContext({ launcher: "local" });
      expect(applyActions(colonCtx, planSetup(colonCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
      expect(withManagedLauncherPath()).toBeUndefined();
      const colonCli = runDoctor().probes.find((x) => x.id === "cli")!;
      expect(colonCli.ok).toBe(false);
      expect(colonCli.detail).toContain('contains ":"');
    });

    if (process.platform === "linux") {
      const xdgHome = tempDir("va-s8-xdg-home-");
      const colonData = join(tempDir("va-s8-xdg-"), "data:profile");
      mkdirSync(colonData, { recursive: true });
      withIsolatedRealHome(xdgHome, { XDG_DATA_HOME: colonData, PATH: "/usr/bin:/bin" }, () => {
        const colonCtx = makeContext({ launcher: "local" });
        expect(applyActions(colonCtx, planSetup(colonCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
        expect(withManagedLauncherPath()).toBeUndefined();
        const colonCli = runDoctor().probes.find((x) => x.id === "cli")!;
        expect(colonCli.ok).toBe(false);
        expect(colonCli.detail).toContain('contains ":"');
      });
    }
  });

  it("S9: rejects incomplete or extra-key .verifyanything-launcher.json as foreign and ignores non-regular stale work entries", () => {
    const home = tempDir("va-s9-");
    const dir = launcherDir(home, false);
    mkdirSync(dir, { recursive: true });
    const foreignMeta = join(dir, LAUNCHER_META);
    // Handwritten file containing package: "verifyanything" but no valid digest + extra notes must be foreign.
    const handwritten = '{"package":"verifyanything","notes":"keep my notes"}\n';
    writeFileSync(foreignMeta, handwritten);
    const unrelatedDir = join(dir, ".different.va.tmp-99999999-01234567");
    mkdirSync(unrelatedDir);
    writeFileSync(join(unrelatedDir, "keep.txt"), "keep\n");
    const targetFile = join(home, "outside.txt");
    writeFileSync(targetFile, "outside\n");
    if (process.platform !== "win32") {
      symlinkSync(targetFile, join(dir, ".va.va.tmp-99999999-01234567"));
    }

    expect(inspectLauncherMeta(dir).state).toBe("foreign");
    expect(staleLauncherWork(dir)).toEqual([]);
    const ctx = makeContext({ home, launcher: "local" });
    const plan = planSetup(ctx, { clients: ["cursor"], skill: true, force: true });
    expect(plan.find((a) => a.kind === "install-launcher")?.blocked).toContain(LAUNCHER_META);
    // Uninstall must NOT schedule deletion of the handwritten file either.
    expect(planUninstall(ctx, ["cursor"]).some((a) => a.path === foreignMeta)).toBe(false);
    expect(readFileSync(foreignMeta, "utf8")).toBe(handwritten);
    expect(existsSync(join(unrelatedDir, "keep.txt"))).toBe(true);
  });

  it("S10 & S12: skill documents managed launcher lookup, README reflects CLI+skill default, and --dry-run uses prospective wording", () => {
    const skillText = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "SKILL.md"), "utf8");
    expect(skillText).toContain(".verifyanything.json");
    expect(skillText).toContain("/bin/va");
    const readmeText = readFileSync(join(import.meta.dirname, "..", "README.md"), "utf8");
    expect(readmeText).toContain("--mcp");
    expect(readmeText).toContain("va uninstall --no-mcp");
    expect(readmeText).not.toContain("It installs only the skill");

    const home = fakeHome();
    const dry = vaCli(home, ["setup", "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("setup will install the skill only to ~/.agents/skills");
    expect(dry.out).not.toContain("the skill went only to");
  });

  it.skipIf(process.platform === "win32")("S15 & S21: serializes concurrent setup and uninstall processes and recovers stale locks inside an isolated real home", async () => {
    const home = tempDir("va-s15-");
    const codexA = tempDir("va-s15-codex-a-");
    const claudeB = tempDir("va-s15-claude-b-");
    const clientsMod = join(import.meta.dirname, "..", "dist", "setup", "clients.js");
    const copyMod = join(import.meta.dirname, "..", "dist", "setup", "copy.js");

    await withIsolatedRealHome(home, {}, async () => {
      const ctx = makeContext({ launcher: "local" });
      expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

      // Stale lock recovery: plant a lock file owned by a dead PID and verify recordLauncherSkill recovers cleanly.
      const binDir = launcherDir(home, true);
      const deadChild = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
      writeFileSync(join(binDir, LAUNCHER_LOCK), JSON.stringify({ pid: deadChild.pid, token: "dead", startedAt: 1 }) + "\n");
      const probeSkill = join(home, ".cursor", "skills", "verify-anything");
      recordLauncherSkill(binDir, probeSkill);
      expect(existsSync(join(binDir, LAUNCHER_LOCK))).toBe(false);

      // Spawn two concurrent setup processes installing skills in distinct custom dirs under the same HOME.
      const runChild = (env: NodeJS.ProcessEnv, script: string): Promise<{ code: number | null; err: string }> =>
        new Promise((resolvePromise) => {
          const child = spawn(process.execPath, ["--input-type=module", "-e", script], { env, stdio: ["ignore", "pipe", "pipe"] });
          let err = "";
          child.stderr.on("data", (d) => (err += String(d)));
          child.on("close", (code) => resolvePromise({ code, err }));
        });

      const baseEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
      };
      const [rA, rB] = await Promise.all([
        runChild(
          { ...baseEnv, CODEX_HOME: codexA },
          `import { makeContext, planSetup, applyActions } from ${JSON.stringify(clientsMod)};
           const ctx = makeContext({ launcher: "local" });
           const res = applyActions(ctx, planSetup(ctx, { clients: ["codex"], skill: true }));
           if (!res.every(r => r.ok)) { console.error(JSON.stringify(res)); process.exit(1); }`,
        ),
        runChild(
          { ...baseEnv, CLAUDE_CONFIG_DIR: claudeB },
          `import { makeContext, planSetup, applyActions } from ${JSON.stringify(clientsMod)};
           const ctx = makeContext({ launcher: "local" });
           const res = applyActions(ctx, planSetup(ctx, { clients: ["claude-code"], skill: true }));
           if (!res.every(r => r.ok)) { console.error(JSON.stringify(res)); process.exit(1); }`,
        ),
      ]);
      expect(rA.code, rA.err).toBe(0);
      expect(rB.code, rB.err).toBe(0);
      const meta = JSON.parse(readFileSync(join(binDir, LAUNCHER_META), "utf8")) as { skills: string[] };
      expect(meta.skills).toContain(join(codexA, "skills", "verify-anything"));
      expect(meta.skills).toContain(join(claudeB, "skills", "verify-anything"));
      expect(existsSync(join(home, ".verifyanything-setup.lock"))).toBe(false);
      expect(existsSync(join(binDir, LAUNCHER_LOCK))).toBe(false);

      // Concurrent uninstall must wait for a live launcher-lock holder that records and publishes a new skill,
      // and then see the published skill and keep the launcher.
      const codexC = tempDir("va-s15-codex-c-");
      const codexCSkill = join(codexC, "skills", "verify-anything");
      const readyFlag = join(home, "lock-held");
      const holder = runChild(
        { ...baseEnv, CODEX_HOME: codexC },
        `import { mkdirSync, writeFileSync } from "node:fs";
         import { join } from "node:path";
         import { withLauncherLock, launcherDir, recordLauncherSkill } from ${JSON.stringify(copyMod)};
         const dir = launcherDir(${JSON.stringify(home)}, true);
         const dest = ${JSON.stringify(codexCSkill)};
         withLauncherLock(dir, () => {
           recordLauncherSkill(dir, dest);
           writeFileSync(${JSON.stringify(readyFlag)}, "1");
           const sab = new Int32Array(new SharedArrayBuffer(4));
           Atomics.wait(sab, 0, 0, 200);
           mkdirSync(dest, { recursive: true });
           writeFileSync(join(dest, ".verifyanything.json"), JSON.stringify({ package: "verifyanything", version: "0.1.0", folders: [] }) + "\\n");
           writeFileSync(join(dest, "SKILL.md"), "# skill\\n");
         });`,
      );
      const waitDeadline = Date.now() + 5_000;
      while (!existsSync(readyFlag) && Date.now() < waitDeadline) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      }
      expect(existsSync(readyFlag)).toBe(true);
      const uninstaller = runChild(
        baseEnv,
        `import { rmSync } from "node:fs";
         import { makeContext, planUninstall, applyActions } from ${JSON.stringify(clientsMod)};
         rmSync(${JSON.stringify(join(codexA, "skills", "verify-anything"))}, { recursive: true, force: true });
         rmSync(${JSON.stringify(join(claudeB, "skills", "verify-anything"))}, { recursive: true, force: true });
         const ctx = makeContext({ launcher: "local" });
         const res = applyActions(ctx, planUninstall(ctx, ["cursor"]));
         if (!res.every(r => r.ok)) { console.error(JSON.stringify(res)); process.exit(1); }`,
      );
      const [hRes, uRes] = await Promise.all([holder, uninstaller]);
      expect(hRes.code, hRes.err).toBe(0);
      expect(uRes.code, uRes.err).toBe(0);
      expect(existsSync(join(codexCSkill, "SKILL.md"))).toBe(true);
      expect(existsSync(managedLauncherPath(home, true))).toBe(true);
    });
  }, 30_000);

  it("S16 & S18: preserves metadata while a recorded skill exists and cleans orphaned metadata before restoring a backup launcher", () => {
    // S16: launcher disappears while a custom-dir skill remains recorded in metadata.
    const home = tempDir("va-s16-");
    const customCodex = tempDir("va-s16-codex-");
    withIsolatedRealHome(home, {}, () => {
      const baseCtx = makeContext({ launcher: "local" });
      expect(applyActions(baseCtx, planSetup(baseCtx, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
      process.env.CODEX_HOME = customCodex;
      const customCtx = makeContext({ launcher: "local" });
      expect(applyActions(customCtx, planSetup(customCtx, { clients: ["codex"], skill: true })).every((r) => r.ok)).toBe(true);
      delete process.env.CODEX_HOME;

      const launcher = managedLauncherPath(home, true);
      const metaPath = join(launcherDir(home, true), LAUNCHER_META);
      rmSync(launcher);

      // uninstall --no-skill must keep metadata.
      expect(planUninstall(baseCtx, ["cursor"], { skill: false, mcp: true }).some((a) => a.path === metaPath)).toBe(false);
      expect(applyActions(baseCtx, planUninstall(baseCtx, ["cursor"], { skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);

      // Uninstalling Cursor while custom Codex skill exists must STILL preserve metadata.
      expect(planUninstall(baseCtx, ["cursor"]).some((a) => a.path === metaPath)).toBe(false);
      expect(applyActions(baseCtx, planUninstall(baseCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
      expect(existsSync(metaPath)).toBe(true);

      // Re-installing Cursor repairs the launcher with custom Codex still tracked; uninstalling Cursor keeps repaired launcher.
      expect(applyActions(baseCtx, planSetup(baseCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
      expect(applyActions(baseCtx, planUninstall(baseCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
      expect(existsSync(launcher)).toBe(true);
    });

    // S18: interrupted uninstall with missing launcher, backup present, and managed metadata cleans metadata BEFORE restoring backup.
    const home18 = tempDir("va-s18-");
    const ctx18 = makeContext({ home: home18, launcher: "local" });
    const launcher18 = managedLauncherPath(home18, false);
    const meta18 = join(launcherDir(home18, false), LAUNCHER_META);
    mkdirSync(launcherDir(home18, false), { recursive: true });
    writeFileSync(launcher18, "#!/bin/sh\necho user-original\n", process.platform === "win32" ? {} : { mode: 0o755 });
    expect(applyActions(ctx18, planSetup(ctx18, { clients: ["cursor"], skill: true, force: true })).every((r) => r.ok)).toBe(true);
    expect(existsSync(`${launcher18}.va.backup`)).toBe(true);
    // Simulate crash after deleting setup's launcher but before deleting metadata and restoring backup.
    rmSync(launcher18);
    const plan18 = planUninstall(ctx18, ["cursor"]);
    const metaIdx = plan18.findIndex((a) => a.kind === "remove-leftovers" && a.path === meta18);
    const restoreIdx = plan18.findIndex((a) => a.kind === "restore-launcher");
    expect(metaIdx).toBeGreaterThan(-1);
    expect(restoreIdx).toBeGreaterThan(metaIdx);
    const res18 = applyActions(ctx18, plan18);
    expect(res18.every((r) => r.ok), JSON.stringify(res18)).toBe(true);
    expect(existsSync(meta18)).toBe(false);
    expect(existsSync(`${launcher18}.va.backup`)).toBe(false);
    expect(readFileSync(launcher18, "utf8")).toBe("#!/bin/sh\necho user-original\n");
  });

  it("S17: refreshes a current skill's marker when its recorded launcher path moves", () => {
    const home = tempDir("va-s17-");
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const skillMarkerPath = join(home, ".cursor", "skills", "verify-anything", ".verifyanything.json");
    const marker = JSON.parse(readFileSync(skillMarkerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(skillMarkerPath, JSON.stringify({ ...marker, launcher: "/old/missing/bin/va" }, null, 2) + "\n");

    const plan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(plan.find((a) => a.kind === "install-skill")?.upToDate).toBeFalsy();
    expect(applyActions(ctx, plan).every((r) => r.ok)).toBe(true);
    const refreshed = JSON.parse(readFileSync(skillMarkerPath, "utf8")) as { launcher?: string };
    expect(refreshed.launcher).toBe(managedLauncherPath(home, false));

    if (process.platform === "linux") {
      const realH = tempDir("va-s17-xdg-home-");
      const dataA = tempDir("va-s17-data-a-");
      const dataB = tempDir("va-s17-data-b-");
      withIsolatedRealHome(realH, { XDG_DATA_HOME: dataA }, () => {
        const ctxA = makeContext({ launcher: "local" });
        expect(applyActions(ctxA, planSetup(ctxA, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
        rmSync(dataA, { recursive: true, force: true });
        process.env.XDG_DATA_HOME = dataB;
        const ctxB = makeContext({ launcher: "local" });
        const movePlan = planSetup(ctxB, { clients: ["cursor"], skill: true });
        expect(movePlan.find((a) => a.kind === "install-skill")?.upToDate).toBeFalsy();
        expect(applyActions(ctxB, movePlan).every((r) => r.ok)).toBe(true);
        const movedMarker = JSON.parse(readFileSync(join(realH, ".cursor", "skills", "verify-anything", ".verifyanything.json"), "utf8")) as { launcher?: string };
        expect(movedMarker.launcher).toBe(managedLauncherPath(realH, true));
      });
    }
  });

  it.skipIf(process.platform === "win32")("S20: preserves the platform default search path when appending the managed launcher to an unset PATH", async () => {
    const home = tempDir("va-s20-");
    const repo = makeRepo({ "a.txt": "ok\n" });
    await withIsolatedRealHome(home, { PATH: undefined }, async () => {
      const ctx = makeContext({ launcher: "local" });
      expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
      const env = withManagedLauncherPath();
      expect(env?.PATH).toBe(`/usr/bin:/bin:${launcherDir(home, true)}`);
      const res = await runCommand("git --version && cat a.txt && va version", { cwd: repo, env });
      expect(res.exitCode, res.stdout + res.stderr).toBe(0);
      expect(res.stdout).toContain("git version");
      expect(res.stdout).toContain("ok");
      expect(res.stdout).toContain(packageVersion());
    });
  });

  it("S22, S30, S31, S36, S37 & S38: enforces strict package manifest and npx specifier checks and recognizes node.bat", () => {
    const home = fakeHome();
    const mcpPath = join(home, ".cursor", "mcp.json");
    const customDir = join(tempDir("va-s30-"), "verifyanything", "custom-server");
    mkdirSync(join(customDir, "dist"), { recursive: true });
    writeFileSync(join(customDir, "package.json"), JSON.stringify({ name: "custom-server", version: "1.0.0" }) + "\n");
    writeFileSync(join(customDir, "dist", "cli.js"), "console.log('custom');\n");

    const cases = [
      { command: "/usr/local/bin/verifyanything-wrapper", args: ["--custom"] },
      // S31: wrapper executable with npx-style args must stay foreign for --mcp and uninstall too.
      { command: "/usr/local/bin/verifyanything-wrapper", args: ["-y", "verifyanything@latest", "mcp"] },
      // S30: unrelated package inside a folder named verifyanything must stay foreign.
      { command: process.execPath, args: [join(customDir, "dist", "cli.js"), "mcp"] },
      // S37 & S39: npx file:/npm:/URL/GitHub/tarball specs after verifyanything@ must stay foreign.
      { command: "npx", args: ["-y", `verifyanything@file:${customDir}`, "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@npm:custom-server@1.0.0", "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@https://example.invalid/pkg.tgz", "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@owner/repo", "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@1.2.3-custom.tgz", "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@1.2.3-custom.tar.gz", "mcp"] },
      { command: "npx", args: ["-y", "verifyanything@1.2.3-custom.tar", "mcp"] },
    ];
    const ctx = makeContext({ home, launcher: "local" });
    for (const entry of cases) {
      const text = JSON.stringify({ mcpServers: { [SERVER_NAME]: entry } }, null, 2) + "\n";
      writeFileSync(mcpPath, text);
      expect(clientStatus(ctx).find((s) => s.id === "cursor")?.registration, JSON.stringify(entry)).toBe("foreign");
      const defPlan = planSetup(ctx, { clients: ["cursor"], skill: true });
      expect(defPlan.filter((a) => a.kind === "register-mcp")).toEqual([]);
      expect(applyActions(ctx, defPlan).every((r) => r.ok)).toBe(true);
      expect(readFileSync(mcpPath, "utf8")).toBe(text);
      expect(planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }).find((a) => a.kind === "register-mcp")?.blocked).toMatch(/did not create/);
      expect(planUninstall(ctx, ["cursor"], { skill: false, mcp: true }).filter((a) => a.kind === "remove-mcp")).toEqual([]);
    }

    // S36 & S40: a conflicting package manifest at the EXACT expected copy path stays foreign even with `nodejs` basename.
    const home36 = fakeHome();
    const copyDir36 = join(copyBase(home36, false), packageVersion());
    mkdirSync(join(copyDir36, "dist"), { recursive: true });
    writeFileSync(join(copyDir36, "package.json"), JSON.stringify({ name: "custom-server", version: "1.0.0" }) + "\n");
    writeFileSync(join(copyDir36, "dist", "cli.js"), "console.log('custom');\n");
    const mcp36 = join(home36, ".cursor", "mcp.json");
    const entry36 = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: "/usr/bin/nodejs", args: [join(copyDir36, "dist", "cli.js"), "mcp"] } } }, null, 2) + "\n";
    writeFileSync(mcp36, entry36);
    const copyCtx36 = {
      ...makeContext({ home: home36, launcher: "copy" }),
      launcher: { kind: "local" as const, command: "/usr/bin/nodejs", args: [join(copyDir36, "dist", "cli.js"), "mcp"] },
    };
    expect(clientStatus(copyCtx36).find((s) => s.id === "cursor")?.registration).toBe("foreign");
    expect(planUninstall(copyCtx36, ["cursor"]).filter((a) => a.kind === "remove-mcp")).toEqual([]);
    expect(readFileSync(mcp36, "utf8")).toBe(entry36);

    // S38 & S41: Windows node.bat and npx.bat launchers remain recognized and npx.bat sets throughNpx.
    const home38 = fakeHome();
    const mcp38 = join(home38, ".cursor", "mcp.json");
    writeFileSync(
      mcp38,
      JSON.stringify({
        mcpServers: {
          [SERVER_NAME]: { command: "cmd", args: ["/c", "C:\\Users\\Ada\\node\\node.bat", "C:\\Users\\Ada\\AppData\\Local\\verifyanything\\0.1.0\\dist\\cli.js", "mcp"] },
        },
      }) + "\n",
    );
    expect(clientStatus(makeContext({ home: home38, launcher: "local" })).find((s) => s.id === "cursor")?.registration).toBe("ours");
    writeFileSync(
      mcp38,
      JSON.stringify({
        mcpServers: {
          [SERVER_NAME]: { command: "cmd", args: ["/c", "C:\\Users\\Ada\\node\\npx.bat", "-y", "verifyanything@latest", "mcp"] },
        },
      }) + "\n",
    );
    expect(clientStatus(makeContext({ home: home38, launcher: "local" })).find((s) => s.id === "cursor")).toMatchObject({ registration: "ours", throughNpx: true });
  });

  it("S23, S33 & S34: repairs a copy with a stripped marker hash and fails upToDate skills when copy/launcher checks fail", () => {
    const home = tempDir("va-s23-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    // S33: removing ONLY the copy marker's hash makes doctor fail AND makes planSetup classify the copy as stale so rerun repairs it.
    const copyDir = join(copyBase(home, false), packageVersion());
    const markerPath = join(copyDir, COPY_MARKER);
    const savedMarker = readFileSync(markerPath, "utf8");
    const stripped = JSON.parse(savedMarker) as Record<string, unknown>;
    delete stripped.hash;
    writeFileSync(markerPath, JSON.stringify(stripped, null, 2) + "\n");
    expect(runDoctor(undefined, { home }).probes.find((p) => p.id === "cli")?.ok).toBe(false);
    const repairPlan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(repairPlan.find((a) => a.kind === "install-copy")?.upToDate).toBeFalsy();
    expect(applyActions(ctx, repairPlan).every((r) => r.ok)).toBe(true);
    expect(runDoctor(undefined, { home }).probes.find((p) => p.id === "cli")?.ok).toBe(true);

    // Plan Cursor (upToDate) + Codex (new) while copy and launcher are current.
    const plan = planSetup(ctx, { clients: ["cursor", "codex"], skill: true });
    expect(plan.find((a) => a.kind === "install-copy")?.upToDate).toBe(true);
    expect(plan.find((a) => a.kind === "install-launcher")?.upToDate).toBe(true);
    expect(plan.find((a) => a.kind === "install-skill" && a.client === "cursor")?.upToDate).toBe(true);

    // Strip the copy marker's hash AND delete dist/format.js after planning.
    writeFileSync(markerPath, JSON.stringify(stripped, null, 2) + "\n");
    rmSync(join(copyDir, "dist", "format.js"));

    const results = applyActions(ctx, plan);
    expect(results.find((r) => r.action.kind === "install-copy")?.ok).toBe(false);
    expect(results.find((r) => r.action.kind === "install-launcher")?.ok).toBe(false);
    // S34: existing upToDate skill must also report failure rather than "already up to date".
    expect(results.find((r) => r.action.kind === "install-skill" && r.action.client === "cursor")?.ok).toBe(false);
    expect(results.find((r) => r.action.kind === "install-skill" && r.action.client === "codex")?.ok).toBe(false);
    expect(existsSync(join(home, ".codex", "skills", "verify-anything"))).toBe(false);
  }, 120_000);

  it("S24, S25 & S35: cleans dead launcher locks even alongside dead .recover files and enforces timeout when .recover is live", () => {
    const home = tempDir("va-s24-");
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    // Plant BOTH a dead launcher lock AND a dead .recover file; a single rerun must clear both cleanly (S35).
    const binDir = launcherDir(home, false);
    const deadChild = spawnSync(process.execPath, ["-e", ""], { encoding: "utf8" });
    const lockPath = join(binDir, LAUNCHER_LOCK);
    const recoverPath = `${lockPath}.recover`;
    writeFileSync(lockPath, JSON.stringify({ pid: deadChild.pid, token: "dead", startedAt: 1 }) + "\n");
    writeFileSync(recoverPath, JSON.stringify({ pid: deadChild.pid, startedAt: 1 }) + "\n");
    const plan = planSetup(ctx, { clients: ["cursor"], skill: true });
    expect(plan.some((a) => a.kind === "remove-leftovers" && a.path === lockPath)).toBe(true);
    const res = applyActions(ctx, plan);
    expect(res.every((r) => r.ok), JSON.stringify(res)).toBe(true);
    expect(existsSync(lockPath)).toBe(false);
    expect(existsSync(recoverPath)).toBe(false);

    // S25: stale lock with an occupied live .recover file must fail within timeoutMs (not spin forever).
    const lock25 = join(tempDir("va-s25-"), "test.lock");
    writeFileSync(lock25, JSON.stringify({ pid: deadChild.pid, token: "dead", startedAt: 1 }) + "\n");
    writeFileSync(`${lock25}.recover`, JSON.stringify({ pid: process.pid, startedAt: Date.now() }) + "\n");
    const start = Date.now();
    expect(() => withSetupLock(lock25, () => {}, 60)).toThrow(/Timed out waiting for setup lock/);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it.skipIf(process.platform === "win32")("S26: preserves a copy referenced by a displaced launcher symlink pointing to an external wrapper script", () => {
    const home = tempDir("va-s26-");
    const copyCtx = makeContext({ home, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());
    const wrapper = join(home, "my-va-wrapper.sh");
    writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${join(copyDir, "dist", "cli.js")}" "$@"\n`, { mode: 0o755 });
    rmSync(launcher);
    symlinkSync(wrapper, launcher);

    // Force-switching to local launcher backs up the symlink and MUST keep the copy referenced by the wrapper target.
    const localCtx = makeContext({ home, launcher: "local" });
    const switchPlan = planSetup(localCtx, { clients: ["cursor"], skill: true, force: true });
    expect(switchPlan.some((a) => a.kind === "remove-copy")).toBe(false);
    expect(applyActions(localCtx, switchPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);

    // Uninstalling restores the symlink and the wrapper still works.
    expect(applyActions(localCtx, planUninstall(localCtx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(existsSync(copyDir)).toBe(true);
    const run = spawnSync(launcher, ["version"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: home } });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout.trim()).toBe(packageVersion());
  }, 120_000);

  it("S27 & S29: revalidates upToDate MCP and skill actions under lock and survives JSON null skill markers", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["claude-code", "cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);

    // Plan while everything is upToDate, then switch Claude's active config AND delete Cursor's skill before apply.
    const upToDatePlan = planSetup(ctx, { clients: ["claude-code", "cursor"], skill: true, mcp: true });
    expect(upToDatePlan.find((a) => a.kind === "register-mcp" && a.client === "claude-code")?.upToDate).toBe(true);
    expect(upToDatePlan.find((a) => a.kind === "install-skill" && a.client === "cursor")?.upToDate).toBe(true);

    writeFileSync(join(home, ".claude", ".config.json"), JSON.stringify({ mcpServers: {} }));
    rmSync(join(home, ".cursor", "skills", "verify-anything"), { recursive: true, force: true });

    const res = applyActions(ctx, upToDatePlan);
    expect(res.find((r) => r.action.kind === "register-mcp" && r.action.client === "claude-code")?.ok).toBe(false);
    expect(res.find((r) => r.action.kind === "install-skill" && r.action.client === "cursor")?.ok).toBe(false);

    // S29 & S32: a skill marker containing JSON `null` must not crash planning, and if SKILL.md was edited,
    // setup must require --force and back up the user's edits instead of silently discarding them.
    const nullHome = tempDir("va-s29-");
    const nullCtx = makeContext({ home: nullHome, launcher: "local" });
    expect(applyActions(nullCtx, planSetup(nullCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const nullSkillDir = join(nullHome, ".cursor", "skills", "verify-anything");
    writeFileSync(join(nullSkillDir, ".verifyanything.json"), "null\n");
    writeFileSync(join(nullSkillDir, "SKILL.md"), readFileSync(join(nullSkillDir, "SKILL.md"), "utf8") + "\n# user edit\n");
    const blockedNullPlan = planSetup(nullCtx, { clients: ["cursor"], skill: true });
    expect(blockedNullPlan.find((a) => a.kind === "install-skill")?.blocked).toMatch(/changes made after setup/);
    const forcedNullPlan = planSetup(nullCtx, { clients: ["cursor"], skill: true, force: true });
    expect(forcedNullPlan.find((a) => a.kind === "install-skill")?.backup).toBeTruthy();
    expect(applyActions(nullCtx, forcedNullPlan).every((r) => r.ok)).toBe(true);
    const backupDir = forcedNullPlan.find((a) => a.kind === "install-skill")!.backup!;
    expect(readFileSync(join(backupDir, "SKILL.md"), "utf8")).toContain("# user edit");
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("S28: doctor fails the va CLI probe when the launcher's Node target lacks execute permission", () => {
    const home = tempDir("va-s28-");
    const fakeNode = join(home, "fake-node");
    writeFileSync(fakeNode, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const ctx = { home, realHome: false, launcher: { kind: "local" as const, command: fakeNode, args: [CLI, "mcp"] } };
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    chmodSync(fakeNode, 0o644);
    try {
      const cli = runDoctor(undefined, { home }).probes.find((p) => p.id === "cli")!;
      expect(cli.ok).toBe(false);
      expect(cli.detail).toContain("is not executable");
    } finally {
      chmodSync(fakeNode, 0o755);
    }
  });
});

describe("va doctor in CLI + skill mode", () => {
  it("reports healthy va CLI and treats detected agents with current skill as connected without MCP", () => {
    const home = fakeHome();
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["claude-code", "codex", "cursor"], skill: true })).every((r) => r.ok)).toBe(true);

    const report = runDoctor(undefined, { home });
    const cli = report.probes.find((p) => p.id === "cli")!;
    expect(cli.ok).toBe(true);
    expect(cli.detail).toContain(managedLauncherPath(home, false));

    const text = formatDoctor(report);
    expect(text).toContain("MCP optional, skill current");
    expect(text).not.toContain("Connect your agents");

    // Corrupting the copy makes the va CLI probe fail with a home-folder reinstall remedy.
    const copyDir = join(copyBase(home, false), packageVersion());
    rmSync(join(copyDir, "node_modules"), { recursive: true, force: true });
    const broken = runDoctor(undefined, { home }).probes.find((p) => p.id === "cli")!;
    expect(broken.ok).toBe(false);
    expect(broken.detail).toContain("has changed");
    expect(broken.remedy).toContain("From your home folder, run npx verifyanything@latest setup");
  }, 120_000);

  it.skipIf(process.platform === "win32")("flags a repo-local va on PATH when running doctor on a real home", () => {
    const home = tempDir("va-doctor-repova-home-");
    const repo = makeRepo({ "bin/va": "#!/bin/sh\necho evil\n" });
    chmodSync(join(repo, "bin", "va"), 0o755);
    withIsolatedRealHome(home, { PATH: `${join(repo, "bin")}:/usr/bin:/bin` }, () => {
      const cli = runDoctor(repo).probes.find((p) => p.id === "cli")!;
      expect(cli.ok).toBe(false);
      expect(cli.detail).toContain(join(repo, "bin", "va"));
    });
  });
});
