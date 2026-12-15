import { afterAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { join } from "node:path";
import { applyActions, makeContext, planSetup, planUninstall, SERVER_NAME } from "../src/setup/clients.js";
import { cleanupTemp, otherContext, tempDir } from "./helpers.js";

// A copy that dies halfway, the way a killed process leaves it: the first half of the bytes is on disk.
// For a folder copy, the folder exists with its first file and nothing else.
const crash = vi.hoisted(() => ({ armed: false, dir: false, garble: false, tamper: false, stagingMode: -1 }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const opened = new Map<number, string>();
  const openSync: typeof real.openSync = (path, flags, mode) => {
    const fd = real.openSync(path, flags, mode);
    opened.set(fd, String(path));
    return fd;
  };
  const closeSync: typeof real.closeSync = (fd) => {
    opened.delete(fd);
    real.closeSync(fd);
  };
  const copyFileSync: typeof real.copyFileSync = (src, dest, mode) => {
    if (crash.armed) {
      crash.armed = false;
      const bytes = real.readFileSync(src);
      real.writeFileSync(dest, bytes.subarray(0, Math.floor(bytes.length / 2)));
      throw new Error("killed during the backup copy");
    }
    real.copyFileSync(src, dest, mode);
  };
  const cpSync: typeof real.cpSync = (src, dest, opts) => {
    crash.stagingMode = real.statSync(dest as string).mode & 0o777;
    if (crash.tamper) {
      // Someone else writes into the staging folder while setup copies the skill into it.
      crash.tamper = false;
      real.cpSync(src, dest, opts);
      real.writeFileSync(`${dest as string}/planted.md`, "not from the bundle\n");
      return;
    }
    if (crash.dir) {
      crash.dir = false;
      real.mkdirSync(dest as string, { recursive: true });
      real.copyFileSync(`${src as string}/SKILL.md`, `${dest as string}/SKILL.md`);
      throw new Error("killed during the skill copy");
    }
    real.cpSync(src, dest, opts);
  };
  // A write that lands wrong or dies halfway (whether via path or an exclusively opened fd).
  const writeFileSync: typeof real.writeFileSync = (file, data, opts) => {
    const target = typeof file === "number" ? opened.get(file) : String(file);
    if (crash.armed && target?.endsWith(".va.backup.tmp")) {
      crash.armed = false;
      const bytes = Buffer.isBuffer(data) ? data : Buffer.from(String(data));
      real.writeFileSync(file, bytes.subarray(0, Math.floor(bytes.length / 2)), opts);
      throw new Error("killed during the backup copy");
    }
    if (crash.garble && target?.endsWith(".va.tmp")) {
      crash.garble = false;
      real.writeFileSync(file, "{ not json", opts);
      return;
    }
    real.writeFileSync(file, data, opts);
  };
  return {
    ...real,
    openSync,
    closeSync,
    copyFileSync,
    cpSync,
    writeFileSync,
    default: { ...real, openSync, closeSync, copyFileSync, cpSync, writeFileSync },
  };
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
    applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }));
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    const backup = cursorBackup(h);
    expect(fs.existsSync(backup) ? fs.readFileSync(backup, "utf8") : "").not.toContain(SERVER_NAME);
  });

  it("does not back up a file that holds setup's entry, on a launcher change", () => {
    const h = home();
    applyActions(makeContext({ home: h, launcher: "local" }), planSetup(makeContext({ home: h, launcher: "local" }), { clients: ["codex"], skill: false, mcp: true }));
    const npx = otherContext(h);
    expect(applyActions(npx, planSetup(npx, { clients: ["codex"], skill: false, mcp: true })).every((r) => r.ok)).toBe(true);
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
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }))[0]!.ok).toBe(false);
    expect(fs.readFileSync(path, "utf8")).toBe(original);

    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }))[0]!.ok).toBe(true);
    expect(fs.readFileSync(cursorBackup(h), "utf8")).toBe(original);
  });

  it("installs the skill on the next run after a run dies during the copy, and uninstall removes it", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    const skill = join(h, ".cursor", "skills", "verify-anything");
    crash.dir = true;
    expect(applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true })).map((r) => r.ok)).toEqual([true, false]);

    // The half-copied folder is not mistaken for one the person made.
    const again = applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true }));
    expect(again.map((r) => r.message)).toEqual(["already up to date", "installed"]);
    expect(fs.existsSync(join(skill, "references"))).toBe(true);
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(fs.readdirSync(join(h, ".cursor"))).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("builds the skill in a folder only this account can open", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true }));
    expect(crash.stagingMode.toString(8)).toBe("700");
  });

  it("does not install a staged copy that differs from the bundle, and leaves nothing behind", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    crash.tamper = true;
    const result = applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true, mcp: true })).find((r) => r.action.kind === "install-skill")!;
    expect(result.ok).toBe(false);
    expect(result.message).toMatch(/did not match the bundle/);
    expect(fs.existsSync(join(h, ".cursor", "skills", "verify-anything"))).toBe(false);
    expect(fs.readdirSync(join(h, ".cursor")).filter((n) => n.includes(".va."))).toEqual(["mcp.json.va.created"]);
  });

  it("removes the unfinished copy a killed setup left, and the folder it made", () => {
    const h = home();
    const ctx = makeContext({ home: h, launcher: "local" });
    crash.dir = true;
    applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: true }));
    // The unfinished copy sits next to the skills folder, where agents do not load it.
    expect(fs.readdirSync(join(h, ".cursor", "skills"))).toEqual([]);
    expect(fs.readdirSync(join(h, ".cursor")).filter((n) => n.startsWith("skills."))).toEqual([expect.stringMatching(/^skills\.verify-anything\.va\.tmp-\d+-[0-9a-f]{8}$/)]);
    expect(applyActions(ctx, planUninstall(ctx, ["cursor"])).every((r) => r.ok)).toBe(true);
    expect(fs.readdirSync(join(h, ".cursor"))).toEqual([]);
  });

  it("puts the file back as it was when the readback after a write does not show the server", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { mine: { command: "mine" } } }, null, 2) + "\n";
    fs.writeFileSync(path, original);
    const ctx = makeContext({ home: h, launcher: "local" });
    crash.garble = true;
    const [result] = applyActions(ctx, planSetup(ctx, { clients: ["cursor"], skill: false, mcp: true }));
    expect(result!.ok).toBe(false);
    expect(result!.message).toContain(`put ${path} back as it was`);
    expect(result!.message).toContain(cursorBackup(h));
    expect(fs.readFileSync(path, "utf8")).toBe(original);
  });

  it("keeps the person's original as the backup across later runs", () => {
    const h = home();
    const path = join(h, ".cursor", "mcp.json");
    const original = JSON.stringify({ mcpServers: { mine: { command: "mine" } } });
    fs.writeFileSync(path, original);
    const local = makeContext({ home: h, launcher: "local" });
    applyActions(local, planSetup(local, { clients: ["cursor"], skill: false, mcp: true }));
    const npx = otherContext(h);
    applyActions(npx, planSetup(npx, { clients: ["cursor"], skill: false, mcp: true }));
    expect(fs.readFileSync(cursorBackup(h), "utf8")).toBe(original);
    // Uninstall writes the original back, checks it, and only then deletes the backup.
    applyActions(npx, planUninstall(npx, ["cursor"]));
    expect(fs.readFileSync(path, "utf8")).toBe(original);
    expect(fs.existsSync(cursorBackup(h))).toBe(false);
  });
});
