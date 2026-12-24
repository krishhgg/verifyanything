import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { upsertCheck } from "../src/core/checks.js";
import { runDoctor } from "../src/core/doctor.js";
import type { CanFailEntry, RunInfo } from "../src/core/evidence.js";
import { buildReport, renderReport, type ReportSubject } from "../src/core/report.js";
import { formatDoctor } from "../src/format.js";
import { applyActions, clientStatus, makeContext, packageVersion, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { copyBase, COPY_MARKER, copyConfigs, LAUNCHER_LOCK, managedLauncherPath, withManagedLauncherPath } from "../src/setup/copy.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function vaCli(args: string[], opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], {
    cwd: opts.cwd,
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1", ...opts.env },
  });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

describe("Council #2 Section 2 hardening", () => {
  it("C2-1: treats handwritten va / /opt/team/bin/va mcp entries as foreign on setup and uninstall", () => {
    const home = tempDir("va-c2-own-");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    const settingsPath = join(home, ".gemini", "settings.json");

    for (const cmd of ["/opt/team/bin/va", "va", "/opt/team/bin/verifyanything", "./verifyanything"]) {
      const original = JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: cmd, args: ["mcp"], env: { TEAM_TOKEN: "keep" } } } }, null, 2) + "\n";
      writeFileSync(settingsPath, original);
      const ctx = makeContext({ home, launcher: "local" });
      expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.registration, cmd).toBe("foreign");

      // Default setup installs skill + launcher and leaves the handwritten MCP entry untouched.
      const setupPlan = planSetup(ctx, { clients: ["gemini-cli"], skill: true });
      expect(setupPlan.some((a) => a.kind === "register-mcp")).toBe(false);
      expect(applyActions(ctx, setupPlan).every((r) => r.ok)).toBe(true);
      expect(readFileSync(settingsPath, "utf8")).toBe(original);

      // Uninstall removes only what setup added and never deletes the handwritten MCP entry.
      const unPlan = planUninstall(ctx, ["gemini-cli"]);
      expect(unPlan.some((a) => a.kind === "remove-mcp")).toBe(false);
      expect(applyActions(ctx, unPlan).every((r) => r.ok)).toBe(true);
      expect(readFileSync(settingsPath, "utf8")).toBe(original);
    }
  });

  it("C2-2: running from a managed copy keeps kind copy, records alternate CODEX_HOME configs, and refuses self-repair when damaged", () => {
    const home = tempDir("va-c2-copy-run-");
    const altCodex = tempDir("va-c2-alt-codex-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    const copyDir = join(copyBase(home, false), packageVersion());
    const copyCli = join(copyDir, "dist", "cli.js");
    expect(existsSync(copyCli)).toBe(true);

    // Run setup from the installed managed copy's dist/cli.js targeting an alternate CODEX_HOME on a real-home run.
    // Isolate every agent/home env var so ambient GEMINI_CLI_HOME, CLAUDE_CONFIG_DIR, VA_HOME, or Windows LOCALAPPDATA never leak.
    const realSimHome = tempDir("va-c2-real-sim-");
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.VA_HOME;
    delete env.CLAUDE_CONFIG_DIR;
    delete env.GEMINI_CLI_HOME;
    delete env.CODEX_HOME;
    env.HOME = realSimHome;
    env.USERPROFILE = realSimHome;
    env.XDG_DATA_HOME = join(realSimHome, ".local", "share");
    env.LOCALAPPDATA = join(realSimHome, "AppData", "Local");
    env.CODEX_HOME = altCodex;
    env.NO_COLOR = "1";
    const installAlt = spawnSync(process.execPath, [copyCli, "setup", "--client", "codex", "--mcp", "--no-skill", "--yes"], { encoding: "utf8", env });
    expect(installAlt.status, installAlt.stdout + installAlt.stderr).toBe(0);
    const simCopyDir = join(copyBase(realSimHome, true, process.platform, env), packageVersion());
    expect(copyConfigs(simCopyDir)).toContain(join(altCodex, "config.toml"));

    // S6: even if an older copy marker lacks `configs`, rerunning setup when the alt registration is already current re-records it.
    const markerPath = join(simCopyDir, COPY_MARKER);
    const markerObj = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    delete markerObj.configs;
    writeFileSync(markerPath, JSON.stringify(markerObj, null, 2) + "\n");
    expect(copyConfigs(simCopyDir)).toEqual([]);
    const refreshAlt = spawnSync(process.execPath, [copyCli, "setup", "--client", "codex", "--mcp", "--no-skill", "--yes"], { encoding: "utf8", env });
    expect(refreshAlt.status, refreshAlt.stdout + refreshAlt.stderr).toBe(0);
    expect(copyConfigs(simCopyDir)).toContain(join(altCodex, "config.toml"));

    // Uninstalling without CODEX_HOME must still see the recorded alt config and preserve simCopyDir.
    const envNoAlt: NodeJS.ProcessEnv = { ...env };
    delete envNoAlt.CODEX_HOME;
    const un = spawnSync(process.execPath, [copyCli, "uninstall", "--yes"], { encoding: "utf8", env: envNoAlt });
    expect(un.status, un.stdout + un.stderr).toBe(0);
    expect(existsSync(simCopyDir)).toBe(true);

    // If the running managed copy itself is damaged (marker deleted), running setup from it must fail cleanly with npx remedy.
    rmSync(join(copyDir, COPY_MARKER), { force: true });
    const selfRepair = spawnSync(process.execPath, [copyCli, "setup", "--home", home, "--client", "cursor", "--yes"], { encoding: "utf8", env: { ...env, NO_COLOR: "1" } });
    expect(selfRepair.status).toBe(1);
    expect(selfRepair.stdout + selfRepair.stderr).toContain("npx verifyanything@latest setup");
  }, 120_000);

  it("C2-3: updates an outdated managed ~/.agents/skills/verify-anything shadow during Gemini setup and reports shadow state in doctor", () => {
    const home = tempDir("va-c2-gem-shadow-");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    const ctx = makeContext({ home, launcher: "local" });
    // Install shared skill first (no client), then make it look like an older unedited version from a previous release.
    expect(applyActions(ctx, planSetup(ctx, { clients: [], skill: true })).every((r) => r.ok)).toBe(true);
    const shared = join(home, ".agents", "skills", "verify-anything");
    const markerPath = join(shared, ".verifyanything.json");
    const oldMarker = JSON.parse(readFileSync(markerPath, "utf8")) as Record<string, unknown>;
    writeFileSync(join(shared, "SKILL.md"), "---\nname: verify-anything\ndescription: Old skill copy\n---\n# Old\n");
    // Recompute hash in marker so skillState sees it as outdated (not user-edited).
    // Simulate legacy version marker from 0.0.9 (different version, no hash -> outdated, not edited).
    delete oldMarker.hash;
    oldMarker.version = "0.0.9";
    writeFileSync(markerPath, JSON.stringify(oldMarker, null, 2) + "\n");

    // Before updating Gemini, if Gemini already has a current skill, doctor reports the outdated shadow.
    const gemSkill = join(home, ".gemini", "skills", "verify-anything");
    expect(applyActions(ctx, planSetup(ctx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    // Setup updated BOTH Gemini's skill and the outdated managed shared shadow!
    expect(readFileSync(join(shared, "SKILL.md"), "utf8")).toBe(readFileSync(join(gemSkill, "SKILL.md"), "utf8"));
    const stAfter = clientStatus(ctx).find((c) => c.id === "gemini-cli")!;
    expect(stAfter.skillShadowedBy).toBe(shared);
    expect(stAfter.skillShadowState).toBe("ours-current");

    // Re-age the shared copy to verify doctor reports the outdated shadow and asks to connect/update.
    writeFileSync(join(shared, "SKILL.md"), "---\nname: verify-anything\ndescription: Old skill copy\n---\n# Old\n");
    writeFileSync(markerPath, JSON.stringify({ package: "verifyanything", version: "0.0.9" }, null, 2) + "\n");
    const doc = formatDoctor(runDoctor(undefined, { home }));
    expect(doc).toContain("outdated setup copy");
    expect(doc).toContain("Connect your agents");
  });

  it("C2-4: doctor, clientStatus, and withManagedLauncherPath reject a managed copy missing its marker or writable by others", () => {
    const home = tempDir("va-c2-copy-check-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["gemini-cli"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    const copyDir = join(copyBase(home, false), packageVersion());

    // Before damaging the copy, withManagedLauncherPath adds the managed bin directory to PATH.
    expect(withManagedLauncherPath({ VA_HOME: home })?.PATH).toContain(dirname(managedLauncherPath(home, false)));

    // Delete copy marker + dependencies: doctor cli probe, clientStatus copyChanged, and withManagedLauncherPath must all fail.
    rmSync(join(copyDir, COPY_MARKER), { force: true });
    const doc = runDoctor(undefined, { home });
    expect(doc.probes.find((p) => p.id === "cli")?.ok).toBe(false);
    expect(doc.clients.find((c) => c.id === "gemini-cli")?.copyChanged).toBe(copyDir);
    expect(withManagedLauncherPath({ VA_HOME: home })).toEqual({ VA_HOME: home });

    // Also test world-writable copy directory on POSIX.
    if (process.platform !== "win32") {
      const home2 = tempDir("va-c2-copy-perm-");
      const ctx2 = makeContext({ home: home2, launcher: "copy" });
      expect(applyActions(ctx2, planSetup(ctx2, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
      const copyDir2 = join(copyBase(home2, false), packageVersion());
      expect(withManagedLauncherPath({ VA_HOME: home2 })?.PATH).toContain(dirname(managedLauncherPath(home2, false)));
      chmodSync(copyDir2, 0o777);
      try {
        const doc2 = runDoctor(undefined, { home: home2 });
        expect(doc2.probes.find((p) => p.id === "cli")?.ok).toBe(false);
        expect(doc2.probes.find((p) => p.id === "cli")?.detail).toContain("other users");
        expect(doc2.clients.find((c) => c.id === "cursor")?.copyChanged).toBe(copyDir2);
        expect(withManagedLauncherPath({ VA_HOME: home2 })).toEqual({ VA_HOME: home2 });
      } finally {
        chmodSync(copyDir2, 0o700);
      }
    }
  }, 120_000);

  it("C2-5: --mcp --no-skill --launcher local does not repoint the shared CLI launcher or delete Gemini's managed copy", () => {
    const home = tempDir("va-c2-noskill-");
    const copyCtx = makeContext({ home, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());
    const launcherBefore = readFileSync(launcher, "utf8");

    const localCtx = makeContext({ home, launcher: "local" });
    const plan = planSetup(localCtx, { clients: ["codex"], skill: false, mcp: true });
    expect(plan.some((a) => a.kind === "install-launcher")).toBe(false);
    expect(plan.some((a) => a.kind === "remove-copy")).toBe(false);
    expect(applyActions(localCtx, plan).every((r) => r.ok)).toBe(true);
    expect(readFileSync(launcher, "utf8")).toBe(launcherBefore);
    expect(existsSync(copyDir)).toBe(true);
  }, 120_000);

  it("C2-6: uninstall skips unreadable configs that setup never touched, while still blocking when verifyanything or sidecars exist", () => {
    const home = tempDir("va-c2-unreadable-");
    mkdirSync(join(home, ".gemini"), { recursive: true });
    const settings = join(home, ".gemini", "settings.json");
    // Trailing comma makes settings.json invalid JSON for Gemini, with no mention of verifyanything and no sidecars.
    writeFileSync(settings, '{\n  "theme": "dark",\n}\n');
    const setupRes = vaCli(["setup", "--home", home, "--client", "gemini-cli", "--yes"]);
    expect(setupRes.code, setupRes.out + setupRes.err).toBe(0);

    const un1 = vaCli(["uninstall", "--home", home, "--yes"]);
    expect(un1.code, un1.out + un1.err).toBe(0);
    expect(existsSync(join(home, ".gemini", "skills", "verify-anything"))).toBe(false);
    const un2 = vaCli(["uninstall", "--home", home, "--yes"]);
    expect(un2.code, un2.out + un2.err).toBe(0);
    expect(un2.out).toContain("Nothing to remove.");

    // When the unreadable config DOES mention verifyanything, uninstall must still block cleanly.
    writeFileSync(settings, '{\n  "mcpServers": { "verifyanything": { "command": "x" }, }\n}\n');
    const blocked = planUninstall(makeContext({ home, launcher: "local" }), ["gemini-cli"]);
    expect(blocked.find((a) => a.kind === "remove-mcp")?.blocked).toContain("could not be read");
  });

  it.skipIf(process.platform === "win32")("C2-7: launcherUser ignores skills outside a stand-in home and removeManagedLauncher cleans stale .recover locks", () => {
    const home = tempDir("va-c2-escape-");
    const outside = tempDir("va-c2-outside-");
    const outsideCtx = makeContext({ home: outside, launcher: "local" });
    expect(applyActions(outsideCtx, planSetup(outsideCtx, { clients: ["claude-code"], skill: true })).every((r) => r.ok)).toBe(true);
    mkdirSync(join(home, ".claude"), { recursive: true });
    symlinkSync(join(outside, ".claude", "skills"), join(home, ".claude", "skills"));

    const ctx = makeContext({ home, launcher: "local" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const launcher = managedLauncherPath(home, false);
    const recoverLock = join(dirname(launcher), `${LAUNCHER_LOCK}.recover`);
    writeFileSync(recoverLock, JSON.stringify({ pid: 99999999, createdAt: new Date(0).toISOString() }) + "\n");

    const un = applyActions(ctx, planUninstall(ctx, ["cursor"]));
    expect(un.every((r) => r.ok), JSON.stringify(un)).toBe(true);
    expect(existsSync(launcher)).toBe(false);
    expect(existsSync(recoverLock)).toBe(false);
    expect(existsSync(dirname(launcher))).toBe(false);
  });

  it("C2-8 & C2-9: doctor remedies use npx verifyanything@latest setup, setup prints launcher path, marker records node+script, and checks add warns on va", () => {
    const emptyHome = tempDir("va-c2-empty-");
    const cliProbe = runDoctor(undefined, { home: emptyHome }).probes.find((p) => p.id === "cli")!;
    expect(cliProbe.ok).toBe(false);
    expect(cliProbe.remedy).toContain("npx verifyanything@latest setup");
    expect(cliProbe.remedy).not.toMatch(/\brun va setup\b/);

    const setupRes = vaCli(["setup", "--home", emptyHome, "--client", "cursor", "--yes"]);
    expect(setupRes.code, setupRes.out + setupRes.err).toBe(0);
    const lp = managedLauncherPath(emptyHome, false);
    expect(setupRes.out).toContain(`va CLI launcher: ${lp}`);
    expect(setupRes.out.trimEnd().split("\n").at(-1)).toBe("Restart your agents so they load the change.");

    const marker = JSON.parse(readFileSync(join(emptyHome, ".cursor", "skills", "verify-anything", ".verifyanything.json"), "utf8")) as {
      launcher?: string;
      node?: string;
      script?: string;
    };
    expect(marker.launcher).toBe(lp);
    expect(marker.node).toBeTruthy();
    expect(marker.script).toContain("cli.js");

    const repo = makeRepo({ "src/a.js": "export const a = 1;\n" });
    const addRes = vaCli(["--repo", repo, "checks", "add", "bad-va", "--lane", "formal", "--covers", "src/**", "--", "va", "formal", "specs/"]);
    expect(addRes.code, addRes.out + addRes.err).toBe(0);
    expect(addRes.err).toContain('Warning: check "bad-va" invokes va');
  });

  it("C2-11: va report does not credit an unrelated changed test file via wildcard covers when command targets another file", async () => {
    const repo = makeRepo({
      "src/tax.js": "export const tax = (c) => Math.round(c * 0.0725);\n",
      "src/search.js": "export const norm = (s) => s.toLowerCase();\n",
      "test/tax.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { tax } from '../src/tax.js';\ntest('tax', () => assert.equal(tax(1000), 73));\n",
      "test/search.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { norm } from '../src/search.js';\ntest('search', () => assert.equal(norm('Ab'), 'ab'));\n",
    });
    upsertCheck(repo, { id: "tax-only", lane: "unit", command: "node --test test/tax.test.js", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register tax-only");

    git(repo, "checkout", "-q", "-b", "feat/weaken-search");
    writeFileSync(join(repo, "test", "tax.test.js"), "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { tax } from '../src/tax.js';\ntest('tax', () => assert.equal(tax(1000), 73));\n// touched\n");
    writeFileSync(join(repo, "test", "search.test.js"), "import { test } from 'node:test';\ntest('weakened', () => {});\n");
    git(repo, "commit", "-q", "-am", "touch both tests");

    const proof = await checkCanFail(repo, { checkId: "tax-only", edits: [{ file: "src/tax.js", find: "0.0725", replace: "0.05" }] });
    expect(proof.entry.verdict).toBe("can-fail");

    const md = buildReport(repo).markdown;
    expect(md).toContain("- `test/tax.test.js`: **execution unconfirmed** (in scope for `tax-only`).");
    expect(md).toContain("- `test/search.test.js`: **no proof directly covers this path**");
    expect(md).not.toContain("- `test/search.test.js`: **execution unconfirmed**");
  });

  it.skipIf(process.platform === "win32")("S2/S3/S8/S9: keeps symlink wrapper foreign, catches symlinked copy leaf and 0666 dist/cli.js, and shows accurate MCP copy remedies", () => {
    const home = tempDir("va-c2-r1-sec-");
    const ctx = makeContext({ home, launcher: "copy" });
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    const lp = managedLauncherPath(home, false);
    const copyDir = join(copyBase(home, false), packageVersion());

    // S2: a handwritten symlink pointing to the managed launcher must stay foreign.
    const wrapperDir = join(home, "bin");
    mkdirSync(wrapperDir, { recursive: true });
    const wrapper = join(wrapperDir, "my-wrapper");
    symlinkSync(lp, wrapper);
    mkdirSync(join(home, ".gemini"), { recursive: true });
    writeFileSync(join(home, ".gemini", "settings.json"), JSON.stringify({ mcpServers: { [SERVER_NAME]: { command: wrapper, args: ["mcp"] } } }, null, 2) + "\n");
    expect(clientStatus(ctx).find((c) => c.id === "gemini-cli")?.registration).toBe("foreign");
    expect(planUninstall(ctx, ["gemini-cli"]).some((a) => a.kind === "remove-mcp")).toBe(false);

    // S8 & S9: world-writable dist/cli.js inside the managed copy fails doctor, PATH helper, and MCP copy remedy without falsely promising replacement.
    const cliFile = join(copyDir, "dist", "cli.js");
    chmodSync(cliFile, 0o666);
    try {
      const doc = runDoctor(undefined, { home });
      expect(doc.probes.find((p) => p.id === "cli")?.ok).toBe(false);
      expect(withManagedLauncherPath({ VA_HOME: home })?.PATH).toBeUndefined();
      const cursor = doc.clients.find((c) => c.id === "cursor")!;
      expect(cursor.copyProblem).toBe("open");
      const text = formatDoctor(doc);
      expect(text).toContain("can be changed by other users");
      expect(text).not.toContain("Setup replaces the copy");
    } finally {
      chmodSync(cliFile, 0o644);
    }

    // S9: missing marker in managed copy tells the user to move the copy aside (does not falsely promise automatic replacement).
    const markerPath = join(copyDir, COPY_MARKER);
    const markerBackup = readFileSync(markerPath);
    rmSync(markerPath, { force: true });
    try {
      const doc = runDoctor(undefined, { home });
      const cursor = doc.clients.find((c) => c.id === "cursor")!;
      expect(cursor.copyProblem).toBe("missing-marker");
      const text = formatDoctor(doc);
      expect(text).toContain(`Move ${copyDir} aside`);
      expect(text).not.toContain("Setup replaces the copy");
    } finally {
      writeFileSync(markerPath, markerBackup);
    }

    // S3: replacing the version copy leaf with a symlink to a moved copy must fail doctor and PATH helper.
    const moved = join(tempDir("va-c2-moved-"), "copy");
    renameSync(copyDir, moved);
    symlinkSync(moved, copyDir);
    const symDoc = runDoctor(undefined, { home });
    expect(symDoc.probes.find((p) => p.id === "cli")?.ok).toBe(false);
    expect(symDoc.probes.find((p) => p.id === "cli")?.detail).toContain("symbolic link");
    expect(symDoc.clients.find((c) => c.id === "cursor")?.copyProblem).toBe("symlink");
    expect(withManagedLauncherPath({ VA_HOME: home })?.PATH).toBeUndefined();
  }, 120_000);

  it("S7 & S11: switching the shared launcher refreshes other managed skill markers and shared-skill setup prints the launcher path", () => {
    const home = tempDir("va-c2-r1-switch-");
    // S11: shared-skill setup (no agent selected) still prints the installed launcher path.
    const sharedRes = vaCli(["setup", "--home", home, "--yes"]);
    expect(sharedRes.code, sharedRes.out + sharedRes.err).toBe(0);
    expect(sharedRes.out).toContain(`va CLI launcher: ${managedLauncherPath(home, false)}`);

    // S7: install Cursor with --launcher copy, then Codex with --launcher local -> Cursor's marker updates to live local script.
    const h2 = tempDir("va-c2-r1-launcher-");
    const copyCtx = makeContext({ home: h2, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const copyDir = join(copyBase(h2, false), packageVersion());
    expect(existsSync(copyDir)).toBe(true);

    const localCtx = makeContext({ home: h2, launcher: "local" });
    const switchPlan = planSetup(localCtx, { clients: ["codex"], skill: true });
    // S34: the dry-run plan explicitly lists Cursor's `.verifyanything.json` marker update before applying.
    const cursorMarkerPath = join(h2, ".cursor", "skills", "verify-anything", ".verifyanything.json");
    const markerStep = switchPlan.find((a) => a.kind === "install-skill" && a.markerOnly && a.path === cursorMarkerPath);
    expect(markerStep, JSON.stringify(switchPlan)).toBeDefined();
    expect(applyActions(localCtx, switchPlan).every((r) => r.ok)).toBe(true);
    expect(existsSync(copyDir)).toBe(false);
    const cursorMarker = JSON.parse(readFileSync(cursorMarkerPath, "utf8")) as { script?: string };
    expect(cursorMarker.script).toBe(localCtx.launcher.args[0]);
    expect(existsSync(cursorMarker.script!)).toBe(true);

    // S34 & S40: if Cursor's skill is edited after planning OR its dir is read-only when switching launchers,
    // apply skips/fails the marker update AND preserves the old copy Cursor's marker still references.
    const h40a = tempDir("va-c2-s40-edit-");
    const copy40a = makeContext({ home: h40a, launcher: "copy" });
    expect(applyActions(copy40a, planSetup(copy40a, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const copyDir40a = join(copyBase(h40a, false), packageVersion());
    const cursorSkill40a = join(h40a, ".cursor", "skills", "verify-anything");
    const cursorMarker40a = join(cursorSkill40a, ".verifyanything.json");
    const local40a = makeContext({ home: h40a, launcher: "local" });
    const plan40a = planSetup(local40a, { clients: ["codex"], skill: true });
    expect(plan40a.some((a) => a.markerOnly && a.path === cursorMarker40a)).toBe(true);
    writeFileSync(join(cursorSkill40a, "SKILL.md"), readFileSync(join(cursorSkill40a, "SKILL.md"), "utf8") + "\n<!-- post-plan edit -->\n");
    const markerBeforeSkip = readFileSync(cursorMarker40a, "utf8");
    const res40a = applyActions(local40a, plan40a);
    expect(res40a.find((r) => r.action.markerOnly && r.action.path === cursorMarker40a)?.message).toContain("skipped:");
    expect(readFileSync(cursorMarker40a, "utf8")).toBe(markerBeforeSkip);
    expect(existsSync(copyDir40a)).toBe(true);
    expect(existsSync((JSON.parse(markerBeforeSkip) as { script: string }).script)).toBe(true);

    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      const h40b = tempDir("va-c2-s40-eacces-");
      const copy40b = makeContext({ home: h40b, launcher: "copy" });
      expect(applyActions(copy40b, planSetup(copy40b, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
      const copyDir40b = join(copyBase(h40b, false), packageVersion());
      const cursorSkill40b = join(h40b, ".cursor", "skills", "verify-anything");
      const cursorMarker40b = join(cursorSkill40b, ".verifyanything.json");
      const local40b = makeContext({ home: h40b, launcher: "local" });
      const plan40b = planSetup(local40b, { clients: ["codex"], skill: true });
      chmodSync(cursorSkill40b, 0o555);
      try {
        const res40b = applyActions(local40b, plan40b);
        expect(res40b.find((r) => r.action.markerOnly && r.action.path === cursorMarker40b)?.ok).toBe(false);
        expect(existsSync(copyDir40b)).toBe(true);
        const marker40b = JSON.parse(readFileSync(cursorMarker40b, "utf8")) as { script: string };
        expect(existsSync(marker40b.script)).toBe(true);
      } finally {
        chmodSync(cursorSkill40b, 0o755);
      }
    }

    // S39: a skill installed concurrently between planning and applying blocks a launcher switch before pruning the copy it still references.
    const h39 = tempDir("va-c2-s39-");
    const copy39 = makeContext({ home: h39, launcher: "copy" });
    expect(applyActions(copy39, planSetup(copy39, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const copyDir39 = join(copyBase(h39, false), packageVersion());
    const local39 = makeContext({ home: h39, launcher: "local" });
    const staleSwitchPlan = planSetup(local39, { clients: ["codex"], skill: true });
    // Concurrent install of Gemini on the copy launcher before the stale Codex plan runs.
    expect(applyActions(copy39, planSetup(copy39, { clients: ["gemini-cli"], skill: true })).every((r) => r.ok)).toBe(true);
    const staleSwitchRes = applyActions(local39, staleSwitchPlan);
    expect(staleSwitchRes.find((r) => r.action.kind === "install-launcher")?.ok).toBe(false);
    expect(staleSwitchRes.find((r) => r.action.kind === "install-launcher")?.message).toContain("Rerun setup");
    expect(existsSync(copyDir39)).toBe(true);
    const gemMarker = JSON.parse(readFileSync(join(h39, ".gemini", "skills", "verify-anything", ".verifyanything.json"), "utf8")) as { script?: string };
    expect(existsSync(gemMarker.script!)).toBe(true);
  }, 120_000);

  it("S4 & S5: va report narrows path-qualified runners and python -m pytest, and refuses credit for flag values or unknown flags", () => {
    const run: RunInfo = { runId: "r1", repo: "/tmp/x", dir: "/tmp/x", startedAt: "2026-01-01T00:00:00Z", head: "a".repeat(40), dirtyFiles: 0, code: "sum:" + "0".repeat(64) };
    const out = { passed: true, exitCode: 0, signal: null, timedOut: false, durationMs: 1, stdout: "o", stderr: "e", tail: "" };
    const makeProof = (command: string, covers?: string[]): CanFailEntry => ({
      type: "can-fail",
      id: "p1",
      at: run.startedAt,
      name: "unit",
      command,
      ...(covers ? { covers } : {}),
      verdict: "can-fail",
      breakDescription: "broke src",
      brokenFiles: ["src/a.js"],
      clean: out,
      broken: { ...out, passed: false, exitCode: 1 },
      restored: true,
      head: run.head,
      code: run.code,
    });
    const check = (command: string, covers: string[] | undefined, files: string[]): string => {
      const subject: ReportSubject = { ...run, diffChecks: { base: "main", files: files.map((path) => ({ path })) } };
      return renderReport(run, [makeProof(command, covers)], undefined, subject);
    };

    // S4: path-qualified node / vitest and python -m pytest narrow wildcard covers to the explicit file.
    for (const [cmd, targeted, other] of [
      ["/usr/local/bin/node --test test/a.test.js", "test/a.test.js", "test/b.test.js"],
      ["./node_modules/.bin/vitest run test/a.test.ts", "test/a.test.ts", "test/b.test.ts"],
      ["python -m pytest test/test_a.py", "test/test_a.py", "test/test_b.py"],
      ["python3 -m pytest -q test/test_a.py::test_tax", "test/test_a.py", "test/test_b.py"],
    ] as const) {
      const md = check(cmd, ["test/**"], [targeted, other]);
      expect(md, cmd).toContain(`- \`${targeted}\`: **execution unconfirmed** (in scope for \`unit\`).`);
      expect(md, cmd).toContain(`- \`${other}\`: **no proof directly covers this path**`);
    }

    // S5: known exclusion/output value flags and unknown flags never grant credit to their argument (even with empty or wildcard covers).
    for (const [cmd, covers, denied] of [
      ["node --test --test-coverage-exclude test/b.test.js test/a.test.js", undefined, "test/b.test.js"],
      ["node --test --test-coverage-exclude test/b.test.js test/a.test.js", ["test/**"], "test/b.test.js"],
      ["node --test --test-reporter-destination test/b.test.js test/a.test.js", ["test/**"], "test/b.test.js"],
      ["npx vitest run --outputFile test/b.test.ts test/a.test.ts", ["test/**"], "test/b.test.ts"],
      ["npx vitest run --exclude test/b.test.ts", ["test/**"], "test/b.test.ts"],
      ["node --test --future-unknown-flag test/b.test.js test/a.test.js", undefined, "test/b.test.js"],
      ["node --test --future-unknown-flag test/b.test.js test/a.test.js", ["test/**"], "test/b.test.js"],
    ] as const) {
      const md = check(cmd, covers ? [...covers] : undefined, [denied]);
      expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain(`- \`${denied}\`: **no proof directly covers this path**`);
    }
    // Positive check: with known value flag `--test-coverage-exclude`, the actual positional target still gets credit under wildcard covers.
    const pos = check("node --test --test-coverage-exclude test/b.test.js test/a.test.js", ["test/**"], ["test/a.test.js", "test/b.test.js"]);
    expect(pos).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `unit`).");
    expect(pos).toContain("- `test/b.test.js`: **no proof directly covers this path**");

    // S13: Vitest line/column selectors narrow wildcard covers to the targeted file only.
    for (const cmd of ["vitest run test/a.test.ts:2", "npx vitest run test/a.test.ts:14:5"]) {
      const md = check(cmd, ["test/**"], ["test/a.test.ts", "test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }

    // S14: glob, directory, regex, and ambiguous exclusion patterns never grant wildcard credit to excluded files.
    for (const [cmd, excludedFile, keptFile] of [
      ["vitest run --exclude 'test/b*.test.ts'", "test/b.test.ts", "test/a.test.ts"],
      ["vitest run --exclude test/sub", "test/sub/b.test.ts", "test/a.test.ts"],
      ["pytest --ignore test/unit", "test/unit/test_b.py", "test/api/test_a.py"],
      ["jest --testPathIgnorePatterns 'b\\.test'", "test/b.test.js", "test/a.test.js"],
      // S21: absolute exclusions normalized against run.repo and full-path Jest regexes.
      ["vitest run --exclude /tmp/x/test/b.test.ts", "test/b.test.ts", "test/a.test.ts"],
      ["jest --testPathIgnorePatterns '/test/b\\.test'", "test/b.test.js", "test/a.test.js"],
      // S22: literal trailing `$` inside double quotes parses cleanly without restoring wildcard credit.
      ['vitest run --exclude test/b.test.ts --reporter "works$"', "test/b.test.ts", "test/a.test.ts"],
      ['vitest run test/a.test.ts --reporter "works$"', "test/b.test.ts", "test/a.test.ts"],
    ] as const) {
      const md = check(cmd, ["test/**"], [excludedFile, keptFile]);
      expect(md, cmd).toContain(`- \`${excludedFile}\`: **no proof directly covers this path**`);
      expect(md, cmd).toContain(`- \`${keptFile}\`: **execution unconfirmed** (in scope for \`unit\`).`);
    }
    // S21/S22/S25: uncertain absolute exclusions, unparseable runner commands with `$VAR`, and malformed globs withhold wildcard credit.
    for (const cmd of [
      "vitest run --exclude '!(test/a.test.ts)'",
      "vitest run --exclude /other/root/test/b.test.ts",
      "vitest run --exclude 'test/[bad'",
      "vitest run --exclude 'test/{bad'",
      'vitest run --exclude test/b.test.ts -t "$NAME"',
      'vitest run test/a.test.ts -t "$NAME"',
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }

    // S26: Vitest --root resolves exclusions and scopes wildcard covers inside the effective root.
    const rootMd = check("vitest run --root packages/ui --exclude test/b.test.ts", ["packages/**"], [
      "packages/ui/test/a.test.ts",
      "packages/ui/test/b.test.ts",
      "packages/other/test/c.test.ts",
    ]);
    expect(rootMd).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(rootMd).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    expect(rootMd).toContain("- `packages/other/test/c.test.ts`: **no proof directly covers this path**");

    // S27: relative paths containing an interior `.` segment normalize cleanly for exclusions.
    for (const covers of [["packages/**"], ["packages/ui/test/b.test.ts"]]) {
      const dotMd = check("vitest run --exclude packages/ui/test/./b.test.ts", covers, ["packages/ui/test/b.test.ts"]);
      expect(dotMd, JSON.stringify(covers)).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    }

    // S28: leading shell env assignments still trigger runner narrowing in both tokenized and ambiguous commands.
    const envTok = check("CI=1 vitest run packages/ui/test/a.test.ts", ["packages/**"], [
      "packages/ui/test/a.test.ts",
      "packages/ui/test/b.test.ts",
    ]);
    expect(envTok).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(envTok).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    const envAmb = check('CI=1 vitest run packages/ui/test/a.test.ts -t "$NAME"', ["packages/**"], ["packages/ui/test/b.test.ts"]);
    expect(envAmb).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");

    // S29: quoted exclusion flags (including `'--exclude=...'`) still withhold credit in the unparseable fallback, even under exact covers.
    const quotedEx = check("vitest run '--exclude=packages/ui/test/b.test.ts' -t \"$NAME\"", ["packages/ui/test/b.test.ts"], [
      "packages/ui/test/b.test.ts",
    ]);
    expect(quotedEx).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");

    // S30: Vitest `-r=` root alias and combined `--root` + `--dir` resolve exclusions accurately.
    const aliasMd = check("vitest run -r=packages/ui --exclude test/b.test.ts", ["packages/**"], [
      "packages/ui/test/a.test.ts",
      "packages/ui/test/b.test.ts",
      "packages/other/test/c.test.ts",
    ]);
    expect(aliasMd).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(aliasMd).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    expect(aliasMd).toContain("- `packages/other/test/c.test.ts`: **no proof directly covers this path**");

    const comboMd = check("vitest run --root packages/ui --dir packages/ui/test --exclude b.test.ts", ["packages/ui/test/a.test.ts", "packages/ui/test/b.test.ts"], [
      "packages/ui/test/a.test.ts",
      "packages/ui/test/b.test.ts",
    ]);
    expect(comboMd).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(comboMd).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");

    // S31 & S36: out-of-repo root overrides (including with dynamic flags or normalized `..` escapes) withhold exact-cover credit too.
    for (const cmd of [
      "vitest run --root ../other",
      'vitest run --root ../other -t "$NAME"',
      "vitest run --root /tmp/x/packages/../../other",
    ]) {
      const outRoot = check(cmd, ["packages/ui/test/b.test.ts"], ["packages/ui/test/b.test.ts"]);
      expect(outRoot, cmd).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    }

    // S32 & S37: empty env assignment, `env -u`, concatenated quoted/unquoted env values, and quoted executables narrow properly.
    for (const cmd of [
      'CI= vitest run packages/ui/test/a.test.ts --reporter="$FMT"',
      'env -u DEBUG CI=1 vitest run packages/ui/test/a.test.ts --reporter="$FMT"',
      'PATH="/opt/my tools/bin":$PATH vitest run packages/ui/test/a.test.ts',
      'env -u DEBUG CI=1 "./node_modules/.bin/vitest" run packages/ui/test/a.test.ts --reporter="$FMT"',
    ]) {
      const md = check(cmd, ["packages/**"], ["packages/ui/test/a.test.ts", "packages/ui/test/b.test.ts", "packages/other/test/c.test.ts"]);
      expect(md, cmd).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `packages/other/test/c.test.ts`: **no proof directly covers this path**");
    }

    // S33 & S38: Vitest subcommand after options, non-file positionals, and a second positional `run` filter never grant unrestricted wildcard credit.
    const afterOpt = check("vitest --root packages/ui run test/a.test.ts", ["packages/**"], [
      "packages/ui/test/a.test.ts",
      "packages/ui/test/b.test.ts",
    ]);
    expect(afterOpt).toContain("- `packages/ui/test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(afterOpt).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");

    const partialFilter = check("vitest run packages/ui/test/a.test.ts packages/ui/test/b", ["packages/**"], ["packages/other/test/c.test.ts"]);
    expect(partialFilter).toContain("- `packages/other/test/c.test.ts`: **no proof directly covers this path**");

    const runFilter = check("vitest run run", ["packages/**"], ["packages/ui/test/b.test.ts"]);
    expect(runFilter).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");

    // S41: escaped whitespace in leading env assignments stays part of the assignment word.
    for (const covers of [["packages/**"], ["packages/ui/test/b.test.ts"]]) {
      const escEnv = check("FOO=my\\ value vitest run --root ../other", covers, ["packages/ui/test/b.test.ts"]);
      expect(escEnv, JSON.stringify(covers)).toContain("- `packages/ui/test/b.test.ts`: **no proof directly covers this path**");
    }

    // S42: unquoted dynamic flag values (`$FILTER`) permit word splitting and withhold both exact and wildcard credit.
    for (const covers of [["test/**"], ["test/b.test.ts"]]) {
      const splitVal = check("vitest run -t $FILTER", covers, ["test/b.test.ts"]);
      expect(splitVal, JSON.stringify(covers)).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }

    // S43: shell redirection on wrapped runners (`npx vitest ... > run.log`) withholds wildcard credit.
    const redir = check("npx vitest run test/a.test.ts > run.log", ["test/**"], ["test/b.test.ts"]);
    expect(redir).toContain("- `test/b.test.ts`: **no proof directly covers this path**");

    // S44: `npm exec -- vitest ...` narrows wildcard covers and rejects out-of-repo roots under exact covers too.
    const npmExecScoped = check("npm exec -- vitest run test/a.test.ts", ["test/**"], ["test/a.test.ts", "test/b.test.ts"]);
    expect(npmExecScoped).toContain("- `test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(npmExecScoped).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    const npmExecOut = check("npm exec -- vitest run --root ../other", ["test/b.test.ts"], ["test/b.test.ts"]);
    expect(npmExecOut).toContain("- `test/b.test.ts`: **no proof directly covers this path**");

    // S45: compound commands whose first segment is unrecognized withhold wildcard covers credit (while keeping exact covers).
    const compoundWildcard = check("npm run build && node --test bench/imports.test.mjs", ["bench/**"], [
      "bench/imports.test.mjs",
      "bench/score.test.mjs",
    ]);
    expect(compoundWildcard).toContain("- `bench/score.test.mjs`: **no proof directly covers this path**");
    const compoundExact = check("npm run build && node --test bench/imports.test.mjs", ["bench/imports.test.mjs"], [
      "bench/imports.test.mjs",
      "bench/score.test.mjs",
    ]);
    expect(compoundExact).toContain("- `bench/imports.test.mjs`: **execution unconfirmed** (in scope for `unit`).");
    expect(compoundExact).toContain("- `bench/score.test.mjs`: **no proof directly covers this path**");
    const shellDashC = check("sh -c 'vitest run test/a.test.ts'", ["test/**"], ["test/b.test.ts"]);
    expect(shellDashC).toContain("- `test/b.test.ts`: **no proof directly covers this path**");

    // S46: version-pinned runners inside supported wrappers narrow wildcard covers and reject out-of-repo roots.
    for (const cmd of [
      "npm exec -- vitest@5.1.2 run test/a.test.ts",
      "npx vitest@5.1.2 run test/a.test.ts",
      "pnpm dlx vitest@5.1.2 run test/a.test.ts",
      "yarn dlx vitest@latest run test/a.test.ts",
    ]) {
      const md = check(cmd, ["test/**"], ["test/a.test.ts", "test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }
    for (const cmd of [
      "npm exec -- vitest@5.1.2 --root ../other",
      "npm exec vitest@5.1.2 -- --root ../other",
      "npx vitest@5.1.2 --root ../other",
    ]) {
      const md = check(cmd, ["test/b.test.ts"], ["test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }

    // S47: file/suite/project/shard selector flags withhold wildcard credit when the parser cannot resolve the exact file set.
    for (const cmd of [
      "mocha --spec test/a.test.js",
      "mocha --spec=test/a.test.js",
      'jest --testMatch="**/a.test.js"',
      'jest --testMatch "**/a.test.js"',
      "jest --testRegex='a\\.test'",
      "jest --testPathPattern a.test.js",
      "jest --onlyChanged",
      "vitest run --project unit",
      "vitest run --shard=1/2",
      "vitest run --changed",
      "vitest run --include=test/a.test.js",
      "node --test --test-shard=1/2",
      "pytest -m smoke",
      "pytest -msmoke",
      "pytest --lf",
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S48: package-manager script runs forwarding selectors (`npm test -- ...`, `pnpm test ...`, `yarn test ...`) withhold wildcard credit.
    for (const cmd of [
      "npm test -- test/a.test.ts",
      "npm run test -- test/a.test.ts",
      "npm t -- test/a.test.ts",
      "pnpm test test/a.test.ts",
      "pnpm run test -- test/a.test.ts",
      "yarn test test/a.test.ts",
      "pnpm --filter web test",
      "pnpm --filter web exec vitest run",
      "yarn workspace web test",
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }
    // Forwarded out-of-repo root or exclusion flags withhold exact credit too, while plain `npm test` keeps wildcard credit.
    for (const cmd of ["npm test -- --root ../other", "npm test -- --exclude test/b.test.ts", "npm --prefix ../other test"]) {
      const md = check(cmd, ["test/b.test.ts"], ["test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }
    const plainNpmTest = check("npm test", ["test/**"], ["test/a.test.ts", "test/b.test.ts"]);
    expect(plainNpmTest).toContain("- `test/a.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    expect(plainNpmTest).toContain("- `test/b.test.ts`: **execution unconfirmed** (in scope for `unit`).");

    // S49: inner shell expansions in `sh -c '...'` and compound commands withhold exact credit too.
    for (const cmd of [
      "sh -c 'vitest run $FILTER'",
      "sh -c -- 'vitest run $FILTER'",
      "sh -c 'npm run build && vitest run $FILTER'",
      "bash -lc 'vitest run $(echo --exclude test/b.test.js)'",
      "pnpm exec sh -c 'vitest run $FILTER'",
      "npm run build && vitest run $FILTER",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }
    const staticShExact = check("sh -c 'npm run build && node scripts/e2e.mjs'", ["scripts/e2e.mjs"], ["scripts/e2e.mjs"]);
    expect(staticShExact).toContain("- `scripts/e2e.mjs`: **execution unconfirmed** (in scope for `unit`).");

    // S50: wrapped `node --test` invocations (including version-pinned `npx node@22 --test`) narrow wildcard covers.
    for (const cmd of [
      "pnpm exec node --test test/a.test.js",
      "npx node@22 --test test/a.test.js",
      "npm exec -- node@22 --test test/a.test.js",
      "npm exec node@22 -- --test test/a.test.js",
    ]) {
      const md = check(cmd, ["test/**"], ["test/a.test.js", "test/b.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }
    const wrappedNodeOut = check("npx --prefix ../other node@22 --test", ["test/b.test.js"], ["test/b.test.js"]);
    expect(wrappedNodeOut).toContain("- `test/b.test.js`: **no proof directly covers this path**");

    // S51: standalone Vitest selectors (`--lastFailed`, `--sinceLastRun`) and unknown standalone flags withhold wildcard credit.
    for (const cmd of [
      "vitest run --lastFailed",
      "vitest run --sinceLastRun",
      "vitest run --unknown-future-selector",
      "jest --unknown-future-selector",
    ]) {
      const md = check(cmd, ["test/**"], ["test/a.test.ts", "test/b.test.ts"]);
      expect(md, cmd).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    }

    // S52: subsequent segments in compound commands (`npm run build && sh -c '...'` or `&& vitest run "$FILTER"`) are inspected too.
    for (const cmd of [
      "npm run build && sh -c 'vitest run $FILTER'",
      "npm run build && sh -c 'vitest run \"$FILTER\"'",
      'npm run build && vitest run "$FILTER"',
      "cd ../other && vitest run",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S53: option-position dynamic expansions (`vitest run "$FILTER"`) withhold exact credit too, while `=`-attached values (`-t="$NAME"`) keep exact credit.
    for (const cmd of [
      'vitest run "$FILTER"',
      'vitest run test/a.test.ts "$FILTER"',
      'vitest run "--$FLAG"',
      'npm test -- "$FILTER"',
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }
    const safeFlagVal = check('vitest run -t="$NAME"', ["test/b.test.ts"], ["test/b.test.ts"]);
    expect(safeFlagVal).toContain("- `test/b.test.ts`: **execution unconfirmed** (in scope for `unit`).");

    // S54: script interpreters parse options strictly before the script, stop parsing once the script is found, and withhold wildcard credit if unresolved.
    for (const cmd of [
      "pnpm exec node --enable-source-maps test/a.test.js",
      "node --enable-source-maps test/a.test.js",
      "node test/a.test.js -c config",
      "node -r ./preload.js test/a.test.js -e ignored",
      "python3 -u -m pytest test/test_a.py",
    ]) {
      const target = cmd.includes("pytest") ? "test/test_a.py" : "test/a.test.js";
      const other = cmd.includes("pytest") ? "test/test_b.py" : "test/b.test.js";
      const md = check(cmd, ["test/**"], [target, other]);
      expect(md, cmd).toContain(`- \`${target}\`: **execution unconfirmed** (in scope for \`unit\`).`);
      expect(md, cmd).toContain(`- \`${other}\`: **no proof directly covers this path**`);
    }
    for (const cmd of [
      "node --unknown-flag test/a.test.js",
      "node -e 'require(\"./test/a.test.js\")'",
      "node test/run-suite",
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S55: redirections do not split runner argv, and escaped newline continuations join lines cleanly.
    for (const cmd of [
      'vitest run 2>&1 "$FILTER"',
      'vitest run > out.log "$FILTER"',
      'vitest run \\\n"$FILTER"',
      'vitest run --ex\\\nclude test/b.test.js',
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S56: shell `-c` option recognized anywhere in a short option group (`bash -ce`, `bash -co pipefail`).
    for (const cmd of [
      "bash -ce 'vitest run \"$FILTER\"'",
      "sh -ceu 'vitest run $FILTER'",
      "bash -co pipefail 'vitest run \"$FILTER\"'",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S57: `cd` / `pushd` skip option flags and `--` before containment checks, and reject `cd -`.
    for (const cmd of [
      "cd -- ../other && vitest run",
      "cd -P -- ../other && vitest run",
      "cd - && vitest run",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S58: expanded wrapper subcommands and runner names withhold both wildcard and exact credit.
    for (const cmd of [
      'npm "$SUBCOMMAND" -- "$FILTER"',
      'npx "$RUNNER" -- "$FILTER"',
      'pnpm "$SUBCOMMAND" "$FILTER"',
      'yarn "$SUBCOMMAND" "$FILTER"',
      'npm "--$FLAG" test',
    ]) {
      for (const covers of [["test/**"], ["test/b.test.ts"]]) {
        const md = check(cmd, covers, ["test/b.test.ts"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
      }
    }

    // S59: unresolved `python -m <module>` (including attached `-m<module>`) withholds wildcard credit.
    for (const cmd of ["python3 -m test.test_a", "python3 -mtest.test_a", "python3 -um test.test_a"]) {
      const md = check(cmd, ["test/**"], ["test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S60: out-of-repo script paths after known or unknown interpreter options withhold exact credit too.
    for (const cmd of [
      "node --trace-deprecation ../other/test/a.test.js",
      "node --future-unknown-flag ../other/test/a.test.js",
      "node --future-unknown-flag=1 ../other/test/a.test.js",
      "../other/verify.sh",
    ]) {
      const md = check(cmd, ["test/a.test.js"], ["test/a.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }

    // S61: wrapped script paths apply the same scoping and out-of-repo containment checks as direct script paths.
    const wrappedLocal = check("pnpm exec ./test/verify.sh", ["test/**"], ["test/verify.sh", "test/b.test.js"]);
    expect(wrappedLocal).toContain("- `test/verify.sh`: **execution unconfirmed** (in scope for `unit`).");
    expect(wrappedLocal).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    for (const covers of [["test/**"], ["test/b.test.js"]]) {
      const wrappedOut = check("pnpm exec ../other/verify.sh", covers, ["test/b.test.js"]);
      expect(wrappedOut, JSON.stringify(covers)).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S62: POSIX shells accept further options after `-c` (`bash -c -e`, `bash -c -o pipefail`) before the script.
    for (const cmd of [
      "bash -c -e 'vitest run \"$FILTER\"'",
      "sh -c -u -e 'vitest run $FILTER'",
      "bash -c -o pipefail 'vitest run \"$FILTER\"'",
      "bash -c --unknown 'vitest run test/a.test.js'",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S63: leading tilde (`~`, `~/other`, `~user/other`) is treated as an unresolved external path.
    for (const cmd of [
      "vitest run --root ~/other",
      "vitest run --root=~/other",
      "cd ~/other && vitest run",
      "cd ~ && vitest run",
      "node ~/other/test/a.test.js",
      "pnpm exec ~/other/verify.sh",
    ]) {
      const md = check(cmd, ["test/b.test.js"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S64: pytest `-k` (and attached `-k...`) withholds wildcard credit.
    for (const cmd of ["pytest -k test_a.py", "pytest -ktest_a.py", "pytest -k=test_a.py"]) {
      const md = check(cmd, ["test/**"], ["test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S65 & S66: pytest `--deselect` matches file-level and partial node ID prefixes (`test/test_b`, `test/test_b.py::`, `test/test_b.py::test_one`) for both exact and wildcard covers, and `--ignore-glob` matches basenames.
    for (const cmd of [
      "pytest --deselect=test/test_b",
      "pytest --deselect=test/test_b.py::",
      "pytest --deselect test/test_b.py::test_one",
      "pytest --ignore-glob='*test_b.py'",
    ]) {
      for (const covers of [["test/**"], ["test/test_b.py"]]) {
        const md = check(cmd, covers, ["test/test_b.py"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_b.py`: **no proof directly covers this path**");
      }
      const kept = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(kept, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
      expect(kept, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S67: pytest `--ignore-glob` uses fnmatch (`*` spans `/`), while pytest `--ignore` stays literal.
    for (const covers of [["test/**"], ["test/unit/sub/test_b.py"]]) {
      const fnmatchMd = check("pytest --ignore-glob='test/*/test_b.py'", covers, ["test/unit/sub/test_b.py"]);
      expect(fnmatchMd, JSON.stringify(covers)).toContain("- `test/unit/sub/test_b.py`: **no proof directly covers this path**");
    }
    const fnmatchKept = check("pytest --ignore-glob='test/*/test_b.py'", ["test/**"], [
      "test/unit/sub/test_a.py",
      "test/unit/sub/test_b.py",
    ]);
    expect(fnmatchKept).toContain("- `test/unit/sub/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(fnmatchKept).toContain("- `test/unit/sub/test_b.py`: **no proof directly covers this path**");
    const literalIgnore = check("pytest --ignore 'test/*.py'", ["test/**"], ["test/test_a.py"]);
    expect(literalIgnore).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S68 & S69: `node --test --test-name-pattern`, `jest -t`, and `vitest -t` / `--testNamePattern` withhold wildcard credit.
    for (const cmd of [
      "node --test --test-name-pattern=alpha",
      "node --test --test-name-pattern alpha",
      "jest -t alpha",
      "vitest run -t alpha",
      "vitest run --testNamePattern=alpha",
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S70: pytest `--ignore-glob` resolves relative to invocation dir independently of `--rootdir`, and does not fall back to basename matching for `test_*.py`.
    for (const covers of [["test/**"], ["test/test_d.py"]]) {
      const rootIgnoreGlob = check("pytest --rootdir=test --ignore-glob='*/test_d.py'", covers, ["test/test_d.py"]);
      expect(rootIgnoreGlob, JSON.stringify(covers)).toContain("- `test/test_d.py`: **no proof directly covers this path**");
    }
    const nestedNotBasename = check("pytest --ignore-glob='test_*.py'", ["test/**"], ["test/sub/test_a.py", "test_top.py"]);
    expect(nestedNotBasename).toContain("- `test/sub/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(nestedNotBasename).toContain("- `test_top.py`: **no proof directly covers this path**");

    // S71: pytest `--deselect=test/unit/` preserves its trailing slash so sibling `test/unitary/test_c.py` is not excluded.
    const trailingSlashDeselect = check("pytest --deselect=test/unit/", ["test/**"], [
      "test/unit/test_b.py",
      "test/unitary/test_c.py",
    ]);
    expect(trailingSlashDeselect).toContain("- `test/unit/test_b.py`: **no proof directly covers this path**");
    expect(trailingSlashDeselect).toContain("- `test/unitary/test_c.py`: **execution unconfirmed** (in scope for `unit`).");

    // S72: non-empty `PYTEST_ADDOPTS` withholds wildcard credit (and exact credit when dynamic or excluding/root-overriding).
    for (const cmd of [
      "PYTEST_ADDOPTS='-k alpha' pytest",
      "env PYTEST_ADDOPTS='-k alpha' python3 -m pytest",
    ]) {
      const md = check(cmd, ["test/**"], ["test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }
    const addoptsExclude = check("PYTEST_ADDOPTS='--deselect=test/test_b.py' pytest", ["test/test_b.py"], ["test/test_b.py"]);
    expect(addoptsExclude).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    const addoptsEmpty = check("PYTEST_ADDOPTS='' pytest", ["test/**"], ["test/test_b.py"]);
    expect(addoptsEmpty).toContain("- `test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");

    // S73: pytest positional targets resolve against the invocation directory, not `--rootdir`.
    const pytestRootPos = check("pytest --rootdir=test test/test_a.py", ["test/**"], [
      "test/test_a.py",
      "test/test/test_a.py",
      "test/test_b.py",
    ]);
    expect(pytestRootPos).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(pytestRootPos).toContain("- `test/test/test_a.py`: **no proof directly covers this path**");
    expect(pytestRootPos).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S74: quoted `NODE_OPTIONS` selectors withhold wildcard credit, while non-selector options (like `--max-old-space-size`) stay allowed.
    for (const cmd of [
      `NODE_OPTIONS='"--test-name-pattern=alpha"' node --test`,
      `NODE_OPTIONS='"--test-only"' node --test`,
      `NODE_OPTIONS='--test-shard=1/2' node --test`,
    ]) {
      const md = check(cmd, ["test/**"], ["test/a.test.js", "test/b.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }
    const safeNodeOpts = check("NODE_OPTIONS='--max-old-space-size=4096' node --test", ["test/**"], ["test/a.test.js"]);
    expect(safeNodeOpts).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `unit`).");

    // S75: pytest `--stepwise` / `--sw` (and `--collect-only` / `--co`) withhold wildcard credit.
    for (const cmd of ["pytest --stepwise", "pytest --sw", "pytest --stepwise-skip", "pytest --collect-only"]) {
      const md = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S76: `uv run`, `poetry run`, `uvx`, and `uv run -m` unwrap before runner scoping (while plain `uv run pytest` keeps full-suite credit).
    for (const cmd of [
      "uv run pytest test/test_a.py",
      "poetry run pytest test/test_a.py",
      "uv run -m pytest test/test_a.py",
      "uv run python3 -m pytest test/test_a.py",
    ]) {
      const md = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }
    const uvFull = check("uv run pytest", ["test/**"], ["test/test_a.py", "test/test_b.py"]);
    expect(uvFull).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvFull).toContain("- `test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");
    const uvOut = check("uv run --directory ../other pytest", ["test/test_b.py"], ["test/test_b.py"]);
    expect(uvOut).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S77: unresolved config selectors (`pytest -o`, `pytest -c`, `vitest --config`, `jest --config`, `mocha --config`) withhold wildcard credit.
    for (const cmd of [
      "pytest -o testpaths=test/unit",
      "pytest -otestpaths=test/unit",
      "pytest --override-ini=testpaths=test/unit",
      "pytest -c pytest.unit.ini",
      "vitest run --config vitest.unit.config.ts",
      "vitest run -c vitest.unit.config.ts",
      "jest --config jest.unit.config.js",
      "mocha --config .mocharc.unit.json",
    ]) {
      const md = check(cmd, ["test/**"], ["test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S78: Node option names normalize underscores to hyphens in both `NODE_OPTIONS` and CLI argv.
    for (const cmd of [
      `NODE_OPTIONS='"--test_name_pattern=alpha"' node --test`,
      "node --test --test_name_pattern=alpha",
      "node --test --test_only",
    ]) {
      const md = check(cmd, ["test/**"], ["test/b.test.js"]);
      expect(md, cmd).toContain("- `test/b.test.js`: **no proof directly covers this path**");
    }

    // S79: `uv run --project pkg` does not change working directory, unlike `--directory`.
    const uvProject = check("uv run --project pkg python test/test_a.py", ["**/*.py"], [
      "test/test_a.py",
      "pkg/test/test_a.py",
      "test/test_b.py",
    ]);
    expect(uvProject).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvProject).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");
    expect(uvProject).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S80: bare Python script names under `uv run` narrow wildcard covers directly.
    const uvBareScript = check("uv run test_a.py", ["**/*.py"], ["test_a.py", "test_b.py"]);
    expect(uvBareScript).toContain("- `test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvBareScript).toContain("- `test_b.py`: **no proof directly covers this path**");

    // S81: `--env-file` / `--env-file-if-exists` on `node --test` and `uv run` withhold wildcard credit.
    for (const cmd of [
      "node --env-file=.env.node --test",
      "node --env_file=.env.node --test",
      "node --env-file-if-exists .env --test",
      "uv run --env-file .env pytest",
      "uv run --env-file=.env pytest",
    ]) {
      const target = cmd.includes("pytest") ? "test/test_b.py" : "test/b.test.js";
      const md = check(cmd, ["test/**"], [target]);
      expect(md, cmd).toContain(`- \`${target}\`: **no proof directly covers this path**`);
    }

    // S82: versioned Python interpreter names (`python3.12`, `pypy3`) narrow scripts and `-m pytest`.
    for (const cmd of [
      "python3.12 test/test_a.py",
      "python3.12 -m pytest test/test_a.py",
      "uv run python3.12 -m pytest test/test_a.py",
      "pypy3 test/test_a.py",
    ]) {
      const md = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S83: `.pyw` scripts under `uv run --directory` resolve and receive credit cleanly.
    const uvPyw = check("uv run --directory test test_a.pyw", ["test/**"], ["test/test_a.pyw", "test/test_b.pyw"]);
    expect(uvPyw).toContain("- `test/test_a.pyw`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvPyw).toContain("- `test/test_b.pyw`: **no proof directly covers this path**");

    // S84: `uv run -C foo=bar` treats `-C` as a build config setting (not cwd), while `poetry -C pkg` still changes cwd.
    const uvConfigSetting = check("uv run -C foo=bar python test/test_a.py", ["**/*.py"], [
      "test/test_a.py",
      "foo=bar/test/test_a.py",
      "test/test_b.py",
    ]);
    expect(uvConfigSetting).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvConfigSetting).toContain("- `foo=bar/test/test_a.py`: **no proof directly covers this path**");
    expect(uvConfigSetting).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    const poetryCwd = check("poetry -C pkg run pytest test/test_a.py", ["**/*.py"], [
      "pkg/test/test_a.py",
      "test/test_a.py",
    ]);
    expect(poetryCwd).toContain("- `pkg/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(poetryCwd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S85: non-empty `UV_ENV_FILE` withholds wildcard credit.
    const uvEnvFile = check("UV_ENV_FILE=.env uv run node --test", ["test/**"], ["test/a.test.js", "test/b.test.js"]);
    expect(uvEnvFile).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    expect(uvEnvFile).toContain("- `test/b.test.js`: **no proof directly covers this path**");

    // S86: `UV_WORKING_DIR` sets uv's default working directory, with explicit `--directory` taking precedence.
    const uvWorkDir = check("UV_WORKING_DIR=pkg uv run python test/test_a.py", ["**/*.py"], [
      "pkg/test/test_a.py",
      "test/test_a.py",
    ]);
    expect(uvWorkDir).toContain("- `pkg/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvWorkDir).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    const uvWorkDirOverride = check("UV_WORKING_DIR=pkg uv run --directory sub python test/test_a.py", ["**/*.py"], [
      "sub/test/test_a.py",
      "pkg/test/test_a.py",
    ]);
    expect(uvWorkDirOverride).toContain("- `sub/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvWorkDirOverride).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");
    const uvWorkDirOut = check("UV_WORKING_DIR=../other uv run python test/test_a.py", ["test/test_a.py"], ["test/test_a.py"]);
    expect(uvWorkDirOut).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S87: `--config-setting` (and `-C`) consume their value so subsequent `--directory ../other` is still enforced.
    for (const cmd of [
      "uv run --config-setting foo=bar --directory ../other python test/test_a.py",
      "uv run -C foo=bar --directory ../other python test/test_a.py",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S89: `uv run --script` / `-s` is a boolean flag and scopes wildcard covers to the script path.
    for (const cmd of ["uv run --script test/test_a.py", "uv run -s test/test_a.py"]) {
      const md = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S90 & S92: uv value flags (`--no-group`, `--default-index`, `--index-strategy`) parse cleanly on positive
    // targets and never hide `--directory ../other`, while unknown wrapper flags (even standalone without `val`) withhold wildcard credit.
    for (const cmd of [
      "uv run --no-group dev python test/test_a.py",
      "uv run --default-index https://example.com python test/test_a.py",
      "uv run --index-strategy unsafe-best-match python test/test_a.py",
    ]) {
      const md = check(cmd, ["test/**"], ["test/test_a.py", "test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }
    for (const cmd of [
      "uv run --no-group dev --directory ../other python test/test_a.py",
      "uv run --default-index https://example.com --directory ../other python test/test_a.py",
      "uv run --index-strategy unsafe-best-match --directory ../other python test/test_a.py",
      "uv run --future-uv-flag val --directory ../other python test/test_a.py",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }
    for (const cmd of ["uv run --future-uv-flag val pytest", "uv run --future-uv-flag pytest"]) {
      const md = check(cmd, ["test/**"], ["test/test_b.py"]);
      expect(md, cmd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    }

    // S91, S93 & S94: unknown `--option=value` wrapper flags, unknown runner boolean flags before an external path,
    // and backslash-escaped out-of-repo positional targets withhold exact credit too.
    for (const cmd of [
      "uv run --python-platform=x86_64-unknown-linux-gnu node --test ../other/test/a.test.js",
      "node --test ../other/test/a.test.js",
      "node --test --trace-warnings ../other/test/a.test.js",
      "node --test ../other\\ path/test/a.test.js",
      "node --test --trace-warnings ../other\\ path/test/a.test.js",
    ]) {
      const md = check(cmd, ["test/a.test.js"], ["test/a.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }
    const escapedInRepo = check("node --test test/my\\ file.test.js", ["test/**"], ["test/my file.test.js", "test/b.test.js"]);
    expect(escapedInRepo).toContain("- `test/my file.test.js`: **execution unconfirmed** (in scope for `unit`).");
    expect(escapedInRepo).toContain("- `test/b.test.js`: **no proof directly covers this path**");

    // S95: expanded positional targets after `--` cannot be checked for repo containment, so withhold exact credit too.
    for (const cmd of [
      'node --test --trace-warnings -- "../other/${FILE:-test/a.test.js}"',
      'node --test -- "$TARGET"',
      'vitest run -- "../other/${FILE:-test/a.test.js}"',
      'npm test -- -- "../other/${FILE:-test/a.test.js}"',
    ]) {
      const md = check(cmd, ["test/a.test.js"], ["test/a.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }

    // S96: literal backslashes on POSIX repos stay literal (not directory separators), while Windows repos still normalize `\`.
    for (const cmd of [
      'pytest "test\\unit\\test_a.py"',
      "pytest 'test\\unit\\test_a.py'",
      "pytest test\\\\unit\\\\test_a.py",
    ]) {
      const md = check(cmd, ["test/**"], ["test/unit/test_a.py"]);
      expect(md, cmd).toContain("- `test/unit/test_a.py`: **no proof directly covers this path**");
    }
    const posixEscExclude = check("vitest run --exclude 'test/b\\.test.ts'", ["test/b.test.ts"], ["test/b.test.ts"]);
    expect(posixEscExclude).toContain("- `test/b.test.ts`: **no proof directly covers this path**");
    const winRun: RunInfo = { ...run, repo: "C:\\repo", dir: "C:\\repo" };
    const winSubject: ReportSubject = {
      ...winRun,
      diffChecks: { base: "main", files: [{ path: "test/unit/test_a.py" }, { path: "test/unit/test_b.py" }] },
    };
    const winMd = renderReport(winRun, [makeProof('pytest "test\\unit\\test_a.py"', ["test/**"])], undefined, winSubject);
    expect(winMd).toContain("- `test/unit/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(winMd).toContain("- `test/unit/test_b.py`: **no proof directly covers this path**");

    // S97: Windows commands preserve unquoted backslashes during tokenization so paths do not collapse or escape containment.
    const winUnquotedSubject: ReportSubject = {
      ...winRun,
      diffChecks: { base: "main", files: [{ path: "test/unit/a.test.js" }, { path: "testunita.test.js" }] },
    };
    const winUnquotedMd = renderReport(
      winRun,
      [makeProof("node --test -- test\\unit\\a.test.js", ["**/*.test.js"])],
      undefined,
      winUnquotedSubject,
    );
    expect(winUnquotedMd).toContain("- `test/unit/a.test.js`: **execution unconfirmed** (in scope for `unit`).");
    expect(winUnquotedMd).toContain("- `testunita.test.js`: **no proof directly covers this path**");
    const winOutSubject: ReportSubject = { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }] } };
    const winOutMd = renderReport(winRun, [makeProof("pytest ..\\other\\test_a.py", ["test/test_a.py"])], undefined, winOutSubject);
    expect(winOutMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S98: forwarded literal external positionals under npm/pnpm/yarn test withhold exact credit too.
    for (const cmd of [
      "npm test -- -- ../other/test/a.test.js",
      "npm run test -- ../other/test/a.test.js",
      "pnpm test -- -- ../other/test/a.test.js",
      "pnpm test ../other/test/a.test.js",
      "yarn test -- ../other/test/a.test.js",
    ]) {
      const md = check(cmd, ["test/a.test.js"], ["test/a.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }

    // S99 & S106: POSIX double-quoted line continuations immediately after `$` still count as shell expansions
    // in both tokenizer and compound-command `hasUnquotedShellExpansion` scanner.
    for (const cmd of [
      'node --test -- "$\\\nTARGET"',
      'node --test -- "$\\\r\nTARGET"',
      'node --test -- "$\\\n{FILE:-test/a.test.js}"',
      'vitest run -- "$\\\nTARGET"',
      'true && vitest run --reporter "$\\\n@"',
      'true && vitest run --reporter "${\\\n@}"',
    ]) {
      const md = check(cmd, ["test/a.test.js"], ["test/a.test.js"]);
      expect(md, cmd).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }

    // S100: POSIX repository roots preserve literal backslashes instead of conflating them with `/`.
    const bsRun: RunInfo = { ...run, repo: "/tmp/my\\repo", dir: "/tmp/my\\repo" };
    const bsSubject: ReportSubject = { ...bsRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }] } };
    const bsOtherDir = renderReport(bsRun, [makeProof("pytest /tmp/my/repo/test/test_a.py", ["test/**"])], undefined, bsSubject);
    expect(bsOtherDir).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    const bsSameDir = renderReport(bsRun, [makeProof('pytest "/tmp/my\\repo/test/test_a.py"', ["test/**"])], undefined, bsSubject);
    expect(bsSameDir).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S101: Windows drive-relative paths (`D:other\test_a.py`) withhold exact credit too.
    for (const cmd of ["pytest D:other\\test_a.py", "npm test -- -- D:other\\test_a.py"]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S102: Windows `%NAME%` environment expansions withhold exact credit (unquoted, double-quoted, single-quoted, compound).
    for (const cmd of [
      'pytest "%TARGET%"',
      "pytest %TEMP%\\test_a.py",
      "pytest '%TARGET%'",
      'true && pytest "%TARGET%"',
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S103: valid Windows relative paths with `..` staying inside the drive or UNC root keep wildcard credit.
    const winDotDotMd = renderReport(
      winRun,
      [makeProof("pytest test\\..\\test\\test_a.py", ["test/**"])],
      undefined,
      { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }, { path: "test/test_b.py" }] } },
    );
    expect(winDotDotMd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(winDotDotMd).toContain("- `test/test_b.py`: **no proof directly covers this path**");
    const uncRun: RunInfo = { ...run, repo: "\\\\server\\share\\repo", dir: "\\\\server\\share\\repo" };
    const uncMd = renderReport(
      uncRun,
      [makeProof("pytest test\\..\\test\\test_a.py", ["test/**"])],
      undefined,
      { ...uncRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }, { path: "test/test_b.py" }] } },
    );
    expect(uncMd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uncMd).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S104: `PYTEST_ADDOPTS` (and `NODE_OPTIONS`) containing shell-comment `#` or operators withhold exact credit.
    const addoptsComment = check("PYTEST_ADDOPTS='--junitxml #report ../other/test_a.py' pytest", ["test/test_a.py"], ["test/test_a.py"]);
    expect(addoptsComment).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    const nodeOptsComment = check("NODE_OPTIONS='--max-old-space-size=4096 #--test-name-pattern=alpha' node --test", ["test/a.test.js"], ["test/a.test.js"]);
    expect(nodeOptsComment).toContain("- `test/a.test.js`: **no proof directly covers this path**");

    // S105: Windows command-only attribution (without `covers`) normalizes backslashes before comparing against Git paths.
    const winCmdOnly = renderReport(
      winRun,
      [makeProof("python test\\test_a.py", undefined)],
      undefined,
      { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }, { path: "test/test_b.py" }] } },
    );
    expect(winCmdOnly).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(winCmdOnly).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S107: Windows quoted dynamic option names (`--%FLAG%=...`) withhold exact credit across runners and wrappers.
    for (const cmd of [
      'pytest "--%FLAG%=test\\test_a.py"',
      'npm "--%FLAG%=../other" test',
      'uv run "--%FLAG%=../other" pytest',
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S108: Windows `cmd.exe` treats `#` as a literal character rather than a comment, so subsequent targets stay inspected.
    const winHashMd = renderReport(
      winRun,
      [makeProof("pytest --junitxml #report D:other\\test_a.py", ["test/test_a.py"])],
      undefined,
      winOutSubject,
    );
    expect(winHashMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S109: Windows preserves apostrophes literally instead of stripping single quotes during command-only attribution.
    const winAposMd = renderReport(
      winRun,
      [makeProof("python test\\test_'a'.py", undefined)],
      undefined,
      { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_'a'.py" }, { path: "test/test_a.py" }] } },
    );
    expect(winAposMd).toContain("- `test/test_'a'.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(winAposMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S110: Windows drive-root repositories (`Z:\`) preserve Windows mode, containment checks, and `..` resolution.
    const driveRootRun: RunInfo = { ...run, repo: "Z:\\", dir: "Z:\\" };
    const driveRootExact: ReportSubject = { ...driveRootRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }] } };
    for (const cmd of ["pytest %TARGET%", "pytest D:other\\test_a.py"]) {
      const md = renderReport(driveRootRun, [makeProof(cmd, ["test/test_a.py"])], undefined, driveRootExact);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }
    const driveRootDotDot = renderReport(
      driveRootRun,
      [makeProof("pytest test\\..\\test\\test_a.py", ["test/**"])],
      undefined,
      { ...driveRootRun, diffChecks: { base: "main", files: [{ path: "test/test_a.py" }, { path: "test/test_b.py" }] } },
    );
    expect(driveRootDotDot).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(driveRootDotDot).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S111 & S116: Windows pytest exclusions (`--ignore`, `--ignore-glob`, `--deselect`, including `[0-Z]` normcase ranges) match case-insensitively.
    for (const cmd of [
      "pytest --ignore=TEST\\TEST_A.PY",
      "pytest --ignore-glob=TEST\\TEST_*.PY",
      "pytest --ignore-glob=TEST\\TEST[0-Z]A.PY",
      "pytest --deselect=TEST\\TEST_A.PY",
    ]) {
      for (const covers of [["test/**"], ["test/test_a.py"]]) {
        const md = renderReport(winRun, [makeProof(cmd, covers)], undefined, winOutSubject);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      }
    }

    // S112: Windows `%VAR:old=new%` substitution in option names withholds exact credit across runners and wrappers.
    for (const cmd of [
      'pytest "--%FLAG:skip=ignore%=test\\test_a.py"',
      'npm "--%FLAG:skip=ignore%=../other" test',
      'uv run "--%FLAG:skip=ignore%=../other" pytest',
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S113: Windows `cmd.exe` preserves `;` inside arguments so trailing external targets stay inspected.
    const winSemiMd = renderReport(
      winRun,
      [makeProof("pytest --junitxml=unit;ci.xml ..\\other\\test_a.py", ["test/test_a.py"])],
      undefined,
      winOutSubject,
    );
    expect(winSemiMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S114: nested POSIX shells (`bash -c "..."`) on a Windows repo use POSIX tokenization while keeping Windows filesystem rules.
    const winBashMd = renderReport(
      winRun,
      [makeProof(`bash -c "pytest '../other/test_a.py'"`, ["test/test_a.py"])],
      undefined,
      winOutSubject,
    );
    expect(winBashMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S115: drive-root Jest regex exclusions join root and filename with one separator (not `Z://`).
    const driveRootJestSubject: ReportSubject = {
      ...driveRootRun,
      diffChecks: { base: "main", files: [{ path: "test/a.test.js" }] },
    };
    for (const covers of [["test/**"], ["test/a.test.js"]]) {
      const md = renderReport(
        driveRootRun,
        [makeProof('jest --testPathIgnorePatterns "^Z:.test."', covers)],
        undefined,
        driveRootJestSubject,
      );
      expect(md, JSON.stringify(covers)).toContain("- `test/a.test.js`: **no proof directly covers this path**");
    }

    // S117: Windows unquoted caret escapes (`^^` -> `^`, `^.^.`) never credit the raw doubled-caret path and enforce containment.
    const winCaretCmdOnly = renderReport(
      winRun,
      [makeProof("python test\\test_^^a.py", undefined)],
      undefined,
      { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_^^a.py" }, { path: "test/test_^a.py" }] } },
    );
    expect(winCaretCmdOnly).toContain("- `test/test_^^a.py`: **no proof directly covers this path**");
    const winCaretWildcard = renderReport(
      winRun,
      [makeProof("python test\\test_^^a.py", ["test/**"])],
      undefined,
      { ...winRun, diffChecks: { base: "main", files: [{ path: "test/test_^^a.py" }, { path: "test/test_^a.py" }] } },
    );
    expect(winCaretWildcard).toContain("- `test/test_^a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(winCaretWildcard).toContain("- `test/test_^^a.py`: **no proof directly covers this path**");
    const winCaretEscapeOut = renderReport(
      winRun,
      [makeProof("pytest ^.^.\\other\\test_a.py", ["test/test_a.py"])],
      undefined,
      winOutSubject,
    );
    expect(winCaretEscapeOut).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S118 & S119: escaped literal flags (`--ig^nore`, `--ig\nore`) and executable names (`p^ytest`, `p\ytest`) are parsed normally.
    for (const cmd of [
      "pytest --ig^nore test\\test_a.py",
      "p^ytest ..\\other\\test_a.py",
      "uv r^un p^ytest ..\\other\\test_a.py",
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }
    for (const cmd of ["pytest --ig\\nore test/test_a.py", "p\\ytest ../other/test_a.py"]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S120 & S121: Windows `fnmatch` normalizes `/` to `\` (matching `ntpath.normcase`) and escapes leading literal `]` inside `[...]`.
    for (const cmd of ["pytest --ignore-glob=TEST[0-Z]TEST_A.PY", "pytest --ignore-glob=TEST\\TEST[]_]A.PY"]) {
      for (const covers of [["test/**"], ["test/test_a.py"]]) {
        const md = renderReport(winRun, [makeProof(cmd, covers)], undefined, winOutSubject);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      }
    }

    // S122: shell prefix builtins (`exec`, `command`, `nohup`, `time`) unwrap to the inner command (including inside nested `bash -c`).
    for (const cmd of [
      `bash -c "exec pytest '../other/test_a.py'"`,
      `bash -c "exec -a fake pytest '../other/test_a.py'"`,
      `bash -c "command -p pytest '../other/test_a.py'"`,
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }
    const execNarrow = check("exec pytest test/test_a.py", ["test/**"], ["test/test_a.py", "test/test_b.py"]);
    expect(execNarrow).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(execNarrow).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S123: Bash `time` preserves env-assignment parsing (e.g. `time PYTEST_ADDOPTS=--ignore=... pytest`).
    const timeEnvAssign = check("bash -c 'time PYTEST_ADDOPTS=--ignore=test/test_a.py pytest'", ["test/test_a.py"], ["test/test_a.py"]);
    expect(timeEnvAssign).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S124: decoded escaped quotes inside `bash -c "..."` keep exact credit on in-repo targets while still blocking external targets.
    const bashEscapedInRepo = check('bash -c "exec pytest \\"test/test_a.py\\""', ["test/test_a.py"], ["test/test_a.py"]);
    expect(bashEscapedInRepo).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    const bashEscapedOut = check('bash -c "exec pytest \\"../other/test_a.py\\""', ["test/test_a.py"], ["test/test_a.py"]);
    expect(bashEscapedOut).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S125: Python `fnmatch` exclusions match supplementary Unicode code points (`?` and negated classes like `[!a]`).
    const unicodeSubject: ReportSubject = {
      ...winRun,
      diffChecks: { base: "main", files: [{ path: "test/test_𠮷.py" }, { path: "test/test_a.py" }] },
    };
    for (const cmd of ["pytest --ignore-glob=TEST\\TEST_?.PY", "pytest --ignore-glob=TEST\\TEST_[!a].PY"]) {
      for (const covers of [["test/**"], ["test/test_𠮷.py"]]) {
        const md = renderReport(winRun, [makeProof(cmd, covers)], undefined, unicodeSubject);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_𠮷.py`: **no proof directly covers this path**");
      }
    }
    const negatedKept = renderReport(winRun, [makeProof("pytest --ignore-glob=TEST\\TEST_[!a].PY", ["test/**"])], undefined, unicodeSubject);
    expect(negatedKept).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    const strayBracket = check("pytest --ignore-glob='test/a]b.py'", ["test/**"], ["test/a]b.py", "test/test_a.py"]);
    expect(strayBracket).toContain("- `test/a]b.py`: **no proof directly covers this path**");
    expect(strayBracket).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S126: Bash append env assignments (`+=`) treat watched runner env vars as dynamic and withhold exact credit.
    for (const cmd of [
      "bash -c 'time PYTEST_ADDOPTS+=--ignore=test/test_a.py pytest'",
      "PYTEST_ADDOPTS+=--ignore=test/test_a.py pytest",
      "UV_WORKING_DIR+=../other uv run pytest",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S127: preceding compound segments exporting/setting exclusion-bearing runner env vars withhold exact credit too.
    for (const cmd of [
      'bash -c "export PYTEST_ADDOPTS=--ignore=test/test_a.py; exec pytest \\"test\\""',
      'bash -c "PYTEST_ADDOPTS=--ignore=test/test_a.py; export PYTEST_ADDOPTS; pytest"',
      'bash -c "export UV_WORKING_DIR=../other; uv run pytest"',
      'bash -c "declare -x PYTEST_ADDOPTS+=--ignore=test/test_a.py; pytest"',
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }
    const winSetMd = renderReport(
      winRun,
      [makeProof("set pytest_addopts=--ignore test\\test_a.py & pytest", ["test/test_a.py"])],
      undefined,
      winOutSubject,
    );
    expect(winSetMd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    const safeExportMd = check('bash -c "export CI=1; exec pytest \\"test/test_a.py\\""', ["test/test_a.py"], ["test/test_a.py"]);
    expect(safeExportMd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S128: Bash command prefixes (`builtin`, `{ ...; }`, `if ...; then`) never hide exclusion-bearing exports.
    for (const cmd of [
      "bash -c 'builtin export PYTEST_ADDOPTS=--ignore=test/test_a.py; pytest'",
      "bash -c '{ export PYTEST_ADDOPTS=--ignore=test/test_a.py; pytest; }'",
      "bash -c 'if true; then export PYTEST_ADDOPTS=--ignore=test/test_a.py; fi; pytest'",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S129 & S130: inherited external or dynamic env restrictions before nested shells cannot be overwritten by trailing positional args.
    for (const cmd of [
      "UV_WORKING_DIR=../other sh -c 'uv run pytest'",
      'bash -c \'UV_WORKING_DIR+=../other sh -c "uv run pytest"\'',
      "PYTEST_ADDOPTS=--ignore=test/test_a.py sh -c 'pytest' sh PYTEST_ADDOPTS=",
      "UV_WORKING_DIR=.. sh -c 'uv run pytest' sh UV_WORKING_DIR=.",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S131 & S132: nested `env` assignments and unsupported `env` flags (`-S`/`--split-string`) behind wrappers withhold both wildcard and exact credit.
    for (const cmd of [
      "uv run env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest",
      "timeout 60 env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest",
      "timeout 60 env --split-string='PYTEST_ADDOPTS=--ignore=test/test_a.py pytest'",
      "uv run env -S 'CI=1 PYTEST_ADDOPTS=--ignore=test/test_a.py pytest'",
    ]) {
      for (const covers of [["test/**"], ["test/test_a.py"]]) {
        const md = check(cmd, covers, ["test/test_a.py"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      }
    }
    const nestedEnvPositive = check("uv run env CI=1 pytest test/test_a.py", ["test/**"], ["test/test_a.py", "test/test_b.py"]);
    expect(nestedEnvPositive).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(nestedEnvPositive).toContain("- `test/test_b.py`: **no proof directly covers this path**");

    // S133 & S137: trailing positional arguments to `sh -c` (including multi-option values) are not executed and keep exact credit.
    for (const cmd of [
      "sh -c 'pytest' sh env PYTEST_ADDOPTS=--ignore=test/test_a.py",
      "sh -c 'pytest' sh env 'PYTEST_ADDOPTS=-q --ignore=test/test_a.py'",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    }

    // S134: nested wrapper with `--directory pkg` resolves absolute script paths against repo root (not double-prefixed under `pkg/`).
    const nestedAbsScript = check(
      "uv run --directory pkg env CI=1 python /tmp/x/test/test_a.py",
      ["**/*.py"],
      ["test/test_a.py", "pkg/test/test_a.py"],
    );
    expect(nestedAbsScript).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(nestedAbsScript).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");
    const nestedRelScript = check(
      "uv run --directory pkg env CI=1 python test/test_a.py",
      ["**/*.py"],
      ["pkg/test/test_a.py", "test/test_a.py"],
    );
    expect(nestedRelScript).toContain("- `pkg/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(nestedRelScript).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S135: stacked package wrappers (`pnpm exec uv run ...`) unwrap recursively and still catch nested `env` exclusions.
    for (const cmd of [
      "pnpm exec uv run env -S 'CI=1 PYTEST_ADDOPTS=--ignore=test/test_a.py pytest'",
      "pnpm exec uv run env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S136: shell loop conditions (`until` / `while`) unwrap before env/runner inspection.
    for (const cmd of [
      "bash -c 'until env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest; do exit 1; done'",
      "bash -c 'while env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest; do break; done'",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S138: version-pinned package wrappers (`npx pnpm@9 exec ...`) normalize their executable name before recursing.
    const pinnedWrapper = check(
      "npx pnpm@9 exec env PYTEST_ADDOPTS=--ignore=test/test_a.py pytest",
      ["test/test_a.py"],
      ["test/test_a.py"],
    );
    expect(pinnedWrapper).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S139: stacked wrappers propagate inherited `UV_WORKING_DIR` into inner `uv run`.
    const stackedUvEnv = check(
      "UV_WORKING_DIR=pkg pnpm exec uv run python test/test_a.py",
      ["**/*.py"],
      ["pkg/test/test_a.py", "test/test_a.py"],
    );
    expect(stackedUvEnv).toContain("- `pkg/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(stackedUvEnv).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S140: nested shells (`sh -c`) inherit the outer wrapper's working directory (`--directory pkg`) for `..` containment checks.
    const nestedShellDirIn = check(
      "uv run --directory pkg env CI=1 sh -c 'pytest ../test/test_a.py'",
      ["test/test_a.py"],
      ["test/test_a.py"],
    );
    expect(nestedShellDirIn).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    const nestedShellDirOut = check(
      "uv run --directory pkg env CI=1 sh -c 'pytest ../../other/test/test_a.py'",
      ["test/test_a.py"],
      ["test/test_a.py"],
    );
    expect(nestedShellDirOut).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S141: compound and redirected commands apply the `sh -c` positional-argument exemption per segment.
    for (const cmd of [
      "sh -c 'pytest' sh env 'PYTEST_ADDOPTS=-q --ignore=test/test_a.py' && true",
      "sh -c 'pytest' sh env 'PYTEST_ADDOPTS=-q --ignore=test/test_a.py' > run.log",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    }

    // S142: inherited `UV_WORKING_DIR` pointing explicitly to repo root (`/tmp/x`) overrides an outer wrapper's `--dir pkg`.
    const uvEnvRepoRoot = check(
      "UV_WORKING_DIR=/tmp/x pnpm --dir pkg exec uv run python test/test_a.py",
      ["**/*.py"],
      ["test/test_a.py", "pkg/test/test_a.py"],
    );
    expect(uvEnvRepoRoot).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    expect(uvEnvRepoRoot).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");

    // S143: `cd ..` across compound segments updates the effective working directory so subsequent external paths withhold exact credit.
    const nestedChdirOut = check(
      "uv run --directory pkg sh -c 'cd .. && pytest ../other/test/test_a.py'",
      ["test/test_a.py"],
      ["test/test_a.py"],
    );
    expect(nestedChdirOut).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S144: compound and redirected commands preserve each segment's `--root` base directory on its relative exclusions.
    for (const cmd of [
      "vitest run --root pkg --exclude test/a.test.ts && true",
      "vitest run --root pkg --exclude test/a.test.ts > run.log",
    ]) {
      const md = check(cmd, ["pkg/test/a.test.ts", "pkg/test/b.test.ts"], ["pkg/test/a.test.ts", "pkg/test/b.test.ts"]);
      expect(md, cmd).toContain("- `pkg/test/a.test.ts`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `pkg/test/b.test.ts`: **execution unconfirmed** (in scope for `unit`).");
    }

    // S145: script-interpreter invocations (single and redirected) inspect trailing script args for exclusions.
    for (const cmd of [
      "node node_modules/vitest/vitest.mjs run --exclude test/a.test.ts > run.log",
      "node node_modules/vitest/vitest.mjs run --exclude test/a.test.ts",
    ]) {
      const md = check(cmd, ["test/a.test.ts"], ["test/a.test.ts"]);
      expect(md, cmd).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
    }

    // S146: background (`&`), conditional (`if ...; then cd ...; fi`), and non-`&&` directory changes withhold exact credit.
    for (const cmd of [
      "cd pkg & pytest ../other/test/test_a.py",
      "if false; then cd pkg; fi; pytest ../other/test/test_a.py",
      "false && cd pkg; pytest ../other/test/test_a.py",
      "cd pkg; pytest ../other/test/test_a.py",
      "! cd pkg && pytest ../other/test/test_a.py",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S147 & S157: `cd`/`pushd` reject unsupported options (`-n`, `+1`, `-1`, unknown flags) and extra positional arguments.
    for (const cmd of [
      "bash -c 'pushd -n pkg && pytest ../other/test/test_a.py'",
      "bash -c 'pushd +1 && pytest ../other/test/test_a.py'",
      "bash -c 'pushd -1 && pytest ../other/test/test_a.py'",
      "bash -c 'cd -x pkg && pytest ../other/test/test_a.py'",
      "bash -c 'cd pkg extra && pytest ../other/test/test_a.py'",
      "bash -c 'pushd pkg extra && pytest ../other/test/test_a.py'",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S148 & S157: exported `UV_WORKING_DIR` propagates across compound segments (`unset` and `export -n` clear it; non-exported assignments withhold).
    const exportedUvDir = check(
      "export UV_WORKING_DIR=/tmp/x && cd pkg && uv run pytest --ignore=test/test_a.py",
      ["test/test_a.py", "pkg/test/test_a.py"],
      ["test/test_a.py", "pkg/test/test_a.py"],
    );
    expect(exportedUvDir).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    expect(exportedUvDir).toContain("- `pkg/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");
    for (const cmd of [
      "export UV_WORKING_DIR=/tmp/x && unset UV_WORKING_DIR && cd pkg && uv run pytest --ignore=test/test_a.py",
      "export UV_WORKING_DIR=/tmp/x && export -n UV_WORKING_DIR && cd pkg && uv run pytest --ignore=test/test_a.py",
      "export UV_WORKING_DIR=/tmp/x && export -n UV_WORKING_DIR=pkg && cd pkg && uv run pytest --ignore=test/test_a.py",
    ]) {
      const paths = ["test/test_a.py", "pkg/test/test_a.py", "pkg/test/test_b.py"];
      const md = check(cmd, paths, paths);
      expect(md, cmd).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `pkg/test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");
    }
    for (const cmd of [
      "UV_WORKING_DIR=pkg; uv run pytest ../other/test/test_a.py",
      "false && export UV_WORKING_DIR=pkg; uv run pytest ../other/test/test_a.py",
      "export UV_WORKING_DIR=pkg & uv run pytest ../other/test/test_a.py",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S149: indexed Vitest exclusions (`--exclude.0=...`, `--exclude.0 ...`) are enforced on both script-interpreter and direct Vitest runs.
    for (const cmd of [
      "node node_modules/vitest/vitest.mjs run --exclude.0=test/a.test.ts",
      "node node_modules/vitest/vitest.mjs run --exclude.0=test/a.test.ts > run.log",
      "node node_modules/vitest/vitest.mjs run --exclude.0 test/a.test.ts",
    ]) {
      const md = check(cmd, ["test/a.test.ts"], ["test/a.test.ts"]);
      expect(md, cmd).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
    }
    for (const cmd of [
      "vitest run --exclude.0=test/a.test.ts",
      "vitest run --exclude.0 test/a.test.ts",
    ]) {
      for (const covers of [["test/**"], ["test/a.test.ts", "test/b.test.ts"]]) {
        const md = check(cmd, covers, ["test/a.test.ts", "test/b.test.ts"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/b.test.ts`: **execution unconfirmed** (in scope for `unit`).");
      }
    }
    const malformedIndexedExclude = check(
      "vitest run --exclude.foo=test/a.test.ts",
      ["test/a.test.ts", "test/b.test.ts"],
      ["test/a.test.ts", "test/b.test.ts"],
    );
    expect(malformedIndexedExclude).toContain("- `test/a.test.ts`: **no proof directly covers this path**");

    // S150: quoted parentheses inside arguments after `cd` remain literal and preserve exact credit for non-excluded files.
    const quotedParensAfterCd = check(
      "cd pkg && pytest --ignore=test/test_a.py -k '(unit or smoke)'",
      ["pkg/test/test_a.py", "pkg/test/test_b.py"],
      ["pkg/test/test_a.py", "pkg/test/test_b.py"],
    );
    expect(quotedParensAfterCd).toContain("- `pkg/test/test_a.py`: **no proof directly covers this path**");
    expect(quotedParensAfterCd).toContain("- `pkg/test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");

    // S151: Dash (`/bin/sh`) parses `&>`/`&>>` as background `&` before `>`/`>>`, so directory/env changes are uncertain.
    for (const cmd of [
      "cd src &>/dev/null && pytest --ignore=test/test_a.py",
      "cd src &>>/dev/null && pytest --ignore=test/test_a.py",
    ]) {
      const md = check(cmd, ["test/test_a.py"], ["test/test_a.py"]);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S152: `cd -- -` still jumps to `$OLDPWD` in Bash and Dash, so reject `-` even after `--`.
    const cdDashDashPrev = check("cd src && cd -- - && pytest --ignore=test/test_a.py", ["test/test_a.py"], ["test/test_a.py"]);
    expect(cdDashDashPrev).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S153: non-empty `CDPATH` redirects relative `cd` lookup (while `./` bypasses `CDPATH`).
    for (const cmd of [
      "CDPATH=src cd core && pytest --ignore=test/test_a.py",
      "export CDPATH=src && cd core && pytest --ignore=test/test_a.py",
      "CDPATH=src; cd core && pytest --ignore=test/test_a.py",
    ]) {
      const md = check(cmd, ["src/core/test/test_a.py"], ["src/core/test/test_a.py"]);
      expect(md, cmd).toContain("- `src/core/test/test_a.py`: **no proof directly covers this path**");
    }
    const cdpathDotSlash = check(
      "CDPATH=src cd ./core && pytest --ignore=test/test_a.py",
      ["core/test/test_a.py", "core/test/test_b.py", "test/test_a.py"],
      ["core/test/test_a.py", "core/test/test_b.py", "test/test_a.py"],
    );
    expect(cdpathDotSlash).toContain("- `core/test/test_a.py`: **no proof directly covers this path**");
    expect(cdpathDotSlash).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    expect(cdpathDotSlash).toContain("- `core/test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");

    // S154 & S162: unquoted pathname globs in `cd` or `--root` operands are rejected conservatively (including unrelated files under `--root sr*`).
    const cdGlob = check("cd sr* && pytest --ignore=test/test_a.py", ["src/test/test_a.py"], ["src/test/test_a.py"]);
    expect(cdGlob).toContain("- `src/test/test_a.py`: **no proof directly covers this path**");
    const rootGlob = check(
      "vitest run --root sr* --exclude test/a.test.ts",
      ["src/test/a.test.ts", "src/test/b.test.ts"],
      ["src/test/a.test.ts", "src/test/b.test.ts"],
    );
    expect(rootGlob).toContain("- `src/test/a.test.ts`: **no proof directly covers this path**");
    expect(rootGlob).toContain("- `src/test/b.test.ts`: **no proof directly covers this path**");

    // S155: `env -u "$KEY"` rejects expanded unset variable names (even when quoted).
    const envUnsetExpanded = check(
      'KEY=UV_WORKING_DIR; export UV_WORKING_DIR=src && env -u "$KEY" uv run pytest --ignore=test/test_a.py',
      ["test/test_a.py"],
      ["test/test_a.py"],
    );
    expect(envUnsetExpanded).toContain("- `test/test_a.py`: **no proof directly covers this path**");

    // S156: Vitest flags missing a value before another option do not swallow the next exclusion flag.
    for (const cmd of [
      "vitest run --exclude.0 --exclude=test/a.test.ts",
      "vitest run --reporter --exclude=test/a.test.ts",
    ]) {
      for (const covers of [["test/**"], ["test/a.test.ts"]]) {
        const md = check(cmd, covers, ["test/a.test.ts"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
      }
    }

    // S158: unquoted glob operands after `--ignore` (and `--deselect`) are treated as uncertain, while quoted literal operands stay literal.
    for (const cmd of ["pytest --ignore test/test_a*.py", "pytest --deselect test/test_a*.py"]) {
      for (const covers of [["test/**"], ["test/test_a.py"]]) {
        const md = check(cmd, covers, ["test/test_a.py"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      }
    }
    const quotedLiteralIgnore = check("pytest --ignore 'test/test_a*.py'", ["test/**"], ["test/test_a.py"]);
    expect(quotedLiteralIgnore).toContain("- `test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S159: `export -n CDPATH` retains the shell-local `CDPATH` in Bash, so subsequent relative `cd` remains uncertain (while `unset CDPATH` clears it).
    for (const cmd of [
      "export CDPATH=src && export -n CDPATH && cd core && pytest --ignore=test/test_a.py",
      "export CDPATH=src && export -n CDPATH=src && cd core && pytest --ignore=test/test_a.py",
    ]) {
      const md = check(cmd, ["src/core/test/test_a.py"], ["src/core/test/test_a.py"]);
      expect(md, cmd).toContain("- `src/core/test/test_a.py`: **no proof directly covers this path**");
    }
    const unsetCdpath = check(
      "export CDPATH=src && unset CDPATH && cd core && pytest --ignore=test/test_a.py",
      ["core/test/test_a.py", "core/test/test_b.py", "src/core/test/test_a.py"],
      ["core/test/test_a.py", "core/test/test_b.py", "src/core/test/test_a.py"],
    );
    expect(unsetCdpath).toContain("- `core/test/test_a.py`: **no proof directly covers this path**");
    expect(unsetCdpath).toContain("- `src/core/test/test_a.py`: **no proof directly covers this path**");
    expect(unsetCdpath).toContain("- `core/test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");

    // S160: watched prefix assignments before POSIX special builtins (`export`, `:`, etc.) persist in Dash and withhold credit.
    for (const cmd of [
      "CDPATH=src export FOO=bar && cd core && pytest --ignore=test/test_a.py",
      "CDPATH=src : && cd core && pytest --ignore=test/test_a.py",
    ]) {
      const md = check(cmd, ["src/core/test/test_a.py"], ["src/core/test/test_a.py"]);
      expect(md, cmd).toContain("- `src/core/test/test_a.py`: **no proof directly covers this path**");
    }

    // S161 & S163: separate space-separated quoted expansions or unquoted brace/glob expansions can expand into another flag and withhold credit.
    for (const cmd of [
      'OPT=--exclude=test/a.test.ts; vitest run --outputFile "$OPT"',
      'vitest run --outputFile "$OPT"',
      'vitest run --reporter "$OPT"',
      'vitest run -t "$OPT"',
      "bash -c 'vitest run --outputFile {results.json,--exclude=test/a.test.ts}'",
      "vitest run --outputFile {results.json,--exclude=test/a.test.ts}",
      "vitest run --{outputFile=results.json,exclude=test/a.test.ts}",
      "vitest run {test/a.test.ts,--exclude=test/a.test.ts}",
    ]) {
      for (const covers of [["test/**"], ["test/a.test.ts"]]) {
        const md = check(cmd, covers, ["test/a.test.ts"]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
      }
    }

    // S164: `export -n CDPATH=` explicitly clears `CDPATH` in Bash, preserving exact credit after subsequent `cd`.
    const clearCdpath = check(
      "bash -c 'export CDPATH=src && export -n CDPATH= && cd test && pytest'",
      ["test/test_b.py"],
      ["test/test_b.py"],
    );
    expect(clearCdpath).toContain("- `test/test_b.py`: **execution unconfirmed** (in scope for `unit`).");

    // S165: unquoted POSIX brace expansions in command, module, runner, or env positions withhold exact and wildcard credit.
    for (const [cmd, file] of [
      ["bash -c 'python -m {pytest,--ignore=test/test_a.py}'", "test/test_a.py"],
      ["bash -c 'npx {vitest,run,--exclude=test/a.test.ts}'", "test/a.test.ts"],
      ["bash -c '{cd,pkg} && pytest ../other/test/test_a.py'", "test/test_a.py"],
    ] as const) {
      for (const covers of [["test/**"], [file]]) {
        const md = check(cmd, covers, [file]);
        expect(md, `${cmd} (${JSON.stringify(covers)})`).toContain(`- \`${file}\`: **no proof directly covers this path**`);
      }
    }

    // S166 & S169: nested `bash -c` on a Windows checkout enforces POSIX brace/glob/CDPATH expansion rules while retaining Windows path rules.
    const winTsSubject: ReportSubject = {
      ...winRun,
      diffChecks: { base: "main", files: [{ path: "test/a.test.ts" }] },
    };
    const winBashBrace = renderReport(
      winRun,
      [makeProof('bash -c "vitest run --outputFile {results.json,--exclude=test/a.test.ts}"', ["test/a.test.ts"])],
      undefined,
      winTsSubject,
    );
    expect(winBashBrace).toContain("- `test/a.test.ts`: **no proof directly covers this path**");
    const winPySubject: ReportSubject = {
      ...winRun,
      diffChecks: { base: "main", files: [{ path: "test/test_a.py" }, { path: "src/core/test/test_a.py" }] },
    };
    for (const cmd of [
      'bash -c "cd sr* && pytest"',
      'bash -c "CDPATH=src cd core && pytest ../other/test/test_a.py"',
      'bash -c "CDPATH=src export FOO=bar && cd core && pytest ../other/test/test_a.py"',
    ]) {
      const md = renderReport(
        winRun,
        [makeProof(cmd, ["test/test_a.py", "src/core/test/test_a.py"])],
        undefined,
        winPySubject,
      );
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
      expect(md, cmd).toContain("- `src/core/test/test_a.py`: **no proof directly covers this path**");
    }
    const winBashCdLiteral = renderReport(
      winRun,
      [makeProof('bash -c "cd src && pytest"', ["src/core/test/test_a.py"])],
      undefined,
      winPySubject,
    );
    expect(winBashCdLiteral).toContain("- `src/core/test/test_a.py`: **execution unconfirmed** (in scope for `unit`).");

    // S167 & S170: nested Bash on Windows preserves case-sensitive shell variable tracking (`unset cdpath` does not
    // clear `CDPATH`), while still catching case-insensitive Windows subprocess env aliases (`pytest_addopts`, `uv_working_dir`).
    for (const cmd of [
      'bash -c "export CDPATH=.. && unset cdpath && cd core && pytest"',
      'bash -c "export CDPATH=.. && export cdpath= && cd core && pytest"',
      'bash -c "export pytest_addopts=--ignore=test/test_a.py && pytest.exe"',
      'bash -c "export pytest_addopts=../other/test_a.py && pytest.exe"',
      'bash -c "pytest_addopts=--ignore=test/test_a.py pytest.exe"',
      'bash -c "export uv_working_dir=../other && uv.exe run pytest"',
    ]) {
      const md = renderReport(winRun, [makeProof(cmd, ["test/test_a.py"])], undefined, winOutSubject);
      expect(md, cmd).toContain("- `test/test_a.py`: **no proof directly covers this path**");
    }

    // S168 & S171: command-only attribution rejects unquoted POSIX globs in executable/script/`va formal` operands
    // (`node test/[id].test.js`), with and without `covers`, while keeping quoted literals and trailing script glob arguments.
    for (const covers of [undefined, ["test/**"], ["test/[id].test.js"]] as const) {
      const unquotedGlob = renderReport(
        run,
        [makeProof("node test/[id].test.js", covers ? [...covers] : undefined)],
        undefined,
        { ...run, diffChecks: { base: "main", files: [{ path: "test/[id].test.js" }] } },
      );
      expect(unquotedGlob, JSON.stringify(covers)).toContain("- `test/[id].test.js`: **no proof directly covers this path**");
    }
    for (const cmd of ["node 'test/[id].test.js'", 'node "test/[id].test.js"']) {
      for (const covers of [undefined, ["test/[id].test.js"]] as const) {
        const quotedLit = renderReport(
          run,
          [makeProof(cmd, covers ? [...covers] : undefined)],
          undefined,
          { ...run, diffChecks: { base: "main", files: [{ path: "test/[id].test.js" }] } },
        );
        expect(quotedLit, `${cmd} (${JSON.stringify(covers)})`).toContain("- `test/[id].test.js`: **execution unconfirmed** (in scope for `unit`).");
      }
    }
    const trailingScriptGlob = renderReport(
      run,
      [makeProof("node test/a.test.js fixtures/*.json", undefined)],
      undefined,
      { ...run, diffChecks: { base: "main", files: [{ path: "test/a.test.js" }] } },
    );
    expect(trailingScriptGlob).toContain("- `test/a.test.js`: **execution unconfirmed** (in scope for `unit`).");
    const formalGlob = renderReport(
      run,
      [makeProof("va formal specs/*.cfg", undefined)],
      undefined,
      { ...run, diffChecks: { base: "main", files: [{ path: "specs/a.cfg" }] } },
    );
    expect(formalGlob).toContain("- `specs/a.cfg`: **no proof directly covers this path**");
  });

  it.skipIf(process.platform === "win32")("S15/S16/S17/S18/S19: plans missing copy config record, blocks stale/edited markers, checks script perms in plan, and reports dangling copy symlink", () => {
    // S15: removing `configs` from copy marker makes planSetup emit a pending (non-upToDate) repair action.
    const h15 = tempDir("va-c2-s15-");
    const ctx15 = makeContext({ home: h15, launcher: "copy" });
    expect(applyActions(ctx15, planSetup(ctx15, { clients: ["codex"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
    const copyDir15 = join(copyBase(h15, false), packageVersion());
    const marker15 = join(copyDir15, COPY_MARKER);
    const parsed15 = JSON.parse(readFileSync(marker15, "utf8")) as Record<string, unknown>;
    delete parsed15.configs;
    writeFileSync(marker15, JSON.stringify(parsed15, null, 2) + "\n");
    const repairPlan = planSetup(ctx15, { clients: ["codex"], skill: false, mcp: true });
    const mcpAction = repairPlan.find((a) => a.kind === "register-mcp")!;
    expect(mcpAction.upToDate).toBeUndefined();
    expect(mcpAction.recordOnly).toBe(true);
    expect(mcpAction.summary).toContain("Record");
    expect(applyActions(ctx15, repairPlan).every((r) => r.ok)).toBe(true);
    expect(copyConfigs(copyDir15)).toContain(join(h15, ".codex", "config.toml"));
    expect(planSetup(ctx15, { clients: ["codex"], skill: false, mcp: true }).every((a) => a.upToDate)).toBe(true);

    // S23: a marker-only repair plan never rewrites an MCP config if the entry was removed after planning.
    const parsed15b = JSON.parse(readFileSync(marker15, "utf8")) as Record<string, unknown>;
    delete parsed15b.configs;
    writeFileSync(marker15, JSON.stringify(parsed15b, null, 2) + "\n");
    const repairPlan2 = planSetup(ctx15, { clients: ["codex"], skill: false, mcp: true });
    const codexCfg = join(h15, ".codex", "config.toml");
    writeFileSync(codexCfg, 'model = "gpt-5"\n');
    const repairRes2 = applyActions(ctx15, repairPlan2);
    expect(repairRes2.find((r) => r.action.kind === "register-mcp")?.message).toContain("skipped:");
    expect(readFileSync(codexCfg, "utf8")).toBe('model = "gpt-5"\n');

    // S16: switching the shared launcher between planning and applying refuses to publish a stale skill marker.
    const h16 = tempDir("va-c2-s16-");
    const localCtx = makeContext({ home: h16, launcher: "local" });
    expect(applyActions(localCtx, planSetup(localCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const stalePlan = planSetup(localCtx, { clients: ["codex"], skill: true });
    const copyCtx = makeContext({ home: h16, launcher: "copy" });
    expect(applyActions(copyCtx, planSetup(copyCtx, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const staleRes = applyActions(localCtx, stalePlan);
    expect(staleRes.some((r) => !r.ok)).toBe(true);
    expect(existsSync(join(h16, ".codex", "skills", "verify-anything"))).toBe(false);

    // S17: switching launchers without --force leaves an edited skill's marker untouched and reports it.
    const h17 = tempDir("va-c2-s17-");
    const c17 = makeContext({ home: h17, launcher: "copy" });
    expect(applyActions(c17, planSetup(c17, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const cursorSkill = join(h17, ".cursor", "skills", "verify-anything");
    writeFileSync(join(cursorSkill, "SKILL.md"), readFileSync(join(cursorSkill, "SKILL.md"), "utf8") + "\n<!-- user edit -->\n");
    const markerBefore = readFileSync(join(cursorSkill, ".verifyanything.json"), "utf8");
    const l17 = makeContext({ home: h17, launcher: "local" });
    const switchRes = applyActions(l17, planSetup(l17, { clients: ["cursor", "codex"], skill: true }));
    expect(switchRes.find((r) => r.action.client === "cursor" && r.action.kind === "install-skill")?.ok).toBe(false);
    expect(readFileSync(join(cursorSkill, ".verifyanything.json"), "utf8")).toBe(markerBefore);
    expect(switchRes.find((r) => r.action.kind === "install-launcher")?.message).toContain("left edited skill marker unchanged");

    // S24: switching launchers WITH --force replaces the edited skill cleanly without emitting a stale-marker warning.
    const h24 = tempDir("va-c2-s24-");
    const c24 = makeContext({ home: h24, launcher: "copy" });
    expect(applyActions(c24, planSetup(c24, { clients: ["cursor"], skill: true })).every((r) => r.ok)).toBe(true);
    const cursorSkill24 = join(h24, ".cursor", "skills", "verify-anything");
    writeFileSync(join(cursorSkill24, "SKILL.md"), readFileSync(join(cursorSkill24, "SKILL.md"), "utf8") + "\n<!-- edit -->\n");
    const l24 = makeContext({ home: h24, launcher: "local" });
    const forceRes = applyActions(l24, planSetup(l24, { clients: ["cursor"], skill: true, force: true }));
    expect(forceRes.every((r) => r.ok), JSON.stringify(forceRes)).toBe(true);
    expect(forceRes.find((r) => r.action.kind === "install-launcher")?.message).not.toContain("left edited skill marker unchanged");

    // S18: dist/cli.js mode 0666 blocks copyAction during planning (--dry-run), not just apply.
    const h18 = tempDir("va-c2-s18-");
    const c18 = makeContext({ home: h18, launcher: "copy" });
    expect(applyActions(c18, planSetup(c18, { clients: ["cursor"], skill: true, mcp: true })).every((r) => r.ok)).toBe(true);
    const copyDir18 = join(copyBase(h18, false), packageVersion());
    const cli18 = join(copyDir18, "dist", "cli.js");
    chmodSync(cli18, 0o666);
    try {
      const dryPlan = planSetup(c18, { clients: ["cursor"], skill: true, mcp: true });
      const copyStep = dryPlan.find((a) => a.kind === "install-copy")!;
      expect(copyStep.upToDate).toBeUndefined();
      expect(copyStep.blocked).toContain("other users");
    } finally {
      chmodSync(cli18, 0o644);
    }

    // S19: replacing the version directory with a dangling symlink reports the symlink and move-aside remedy in doctor.
    rmSync(copyDir18, { recursive: true, force: true });
    symlinkSync(join(h18, "does-not-exist"), copyDir18);
    const doc19 = runDoctor(undefined, { home: h18 });
    const cli19 = doc19.probes.find((p) => p.id === "cli")!;
    expect(cli19.ok).toBe(false);
    expect(cli19.detail).toContain("symbolic link");
    expect(cli19.remedy).toContain(`Move ${copyDir18} aside`);
    const cur19 = doc19.clients.find((c) => c.id === "cursor")!;
    expect(cur19.copyProblem).toBe("symlink");
    const text19 = formatDoctor(doc19);
    expect(text19).toContain(`Move ${copyDir18} aside`);
    expect(text19).not.toContain("Run npx verifyanything@latest setup from your home folder to register a command that works.");
  }, 120_000);
});
