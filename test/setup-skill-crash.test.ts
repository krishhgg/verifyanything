import { afterAll, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, type ClientId } from "../src/setup/clients.js";
import { runDoctor } from "../src/core/doctor.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// A run killed while it deletes a skill folder must leave either setup's whole folder, marker and
// all, or no folder: never the files without the marker, which later runs take for the person's
// own. Here rmSync dies after deleting the marker, as a kill at that moment does: on ext4 readdir
// lists .verifyanything.json first, so a recursive delete takes it first.

const kill = vi.hoisted(() => ({ armed: false }));
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  const rmSync: typeof real.rmSync = (path, opts) => {
    const marker = `${path as string}/.verifyanything.json`;
    if (kill.armed && opts?.recursive && real.existsSync(marker)) {
      kill.armed = false;
      real.rmSync(marker);
      throw new Error("killed during the delete");
    }
    real.rmSync(path, opts);
  };
  return { ...real, rmSync, default: { ...real, rmSync } };
});

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-skill-crash-");
  fs.mkdirSync(join(h, ".cursor"), { recursive: true });
  fs.mkdirSync(join(h, ".codex"), { recursive: true });
  return h;
}
const ctx = (h: string) => makeContext({ home: h, launcher: "local" });
const setup = (h: string, clients: ClientId[]) => applyActions(ctx(h), planSetup(ctx(h), { clients, skill: true }));
const uninstall = (h: string, clients: ClientId[]) => applyActions(ctx(h), planUninstall(ctx(h), clients));
const skill = (h: string) => join(h, ".cursor", "skills", "verify-anything");

/** Setup's whole folder, or none: never files without the marker. */
function wholeOrGone(dir: string): void {
  if (fs.existsSync(dir)) expect(fs.existsSync(join(dir, ".verifyanything.json")), `${dir} has files but no marker`).toBe(true);
}

describe("a run killed while it deletes the skill folder", () => {
  it("uninstall leaves no folder without its marker, and the next uninstall finishes the job", () => {
    const h = home();
    setup(h, ["cursor"]);
    kill.armed = true;
    expect(uninstall(h, ["cursor"]).find((r) => r.action.kind === "remove-skill")!.ok).toBe(false);
    wholeOrGone(skill(h));
    expect(fs.existsSync(join(h, ".cursor", "skills", "verify-anything", "SKILL.md")) && !fs.existsSync(join(skill(h), ".verifyanything.json"))).toBe(false);

    expect(uninstall(h, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(fs.readdirSync(join(h, ".cursor"))).toEqual([]);
  });

  it("an update leaves no folder without its marker, and the next setup installs the skill", () => {
    const h = home();
    setup(h, ["cursor"]);
    // An install from an older version, so setup replaces it.
    fs.writeFileSync(join(skill(h), "SKILL.md"), "old\n");
    const marker = JSON.parse(fs.readFileSync(join(skill(h), ".verifyanything.json"), "utf8")) as Record<string, unknown>;
    fs.writeFileSync(join(skill(h), ".verifyanything.json"), JSON.stringify({ ...marker, version: "0.0.1", hash: undefined }));
    kill.armed = true;
    setup(h, ["cursor"]);
    wholeOrGone(skill(h));

    expect(setup(h, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(clientStatus(ctx(h)).find((s) => s.id === "cursor")).toMatchObject({ skill: "ours", skillCurrent: true });
    expect(uninstall(h, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(fs.readdirSync(join(h, ".cursor"))).toEqual([]);
  });
});

describe("a skill folder with a symbolic link in it", () => {
  it("counts as changed, and setup, uninstall, and doctor still work for every agent", () => {
    const h = home();
    setup(h, ["cursor"]);
    fs.symlinkSync(join(h, "gone"), join(skill(h), "extra"));
    fs.symlinkSync(".", join(skill(h), "loop"));

    expect(clientStatus(ctx(h)).find((s) => s.id === "cursor")).toMatchObject({ skill: "ours", skillCurrent: false, skillEdited: true });
    expect(runDoctor(undefined, { home: h }).clients.find((c) => c.id === "cursor")!.skillEdited).toBe(true);
    expect(setup(h, ["codex"]).every((r) => r.ok)).toBe(true);
    expect(uninstall(h, ["cursor", "codex"]).every((r) => r.ok)).toBe(true);
    expect(fs.existsSync(skill(h))).toBe(false);
  });
});

describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a skills folder the person can write to, under a folder they cannot", () => {
  it("still installs, updates, and removes the skill", () => {
    const h = home();
    // ~/.cursor/skills links to a writable folder inside a shared folder only an administrator can write to.
    const shared = join(h, "shared");
    fs.mkdirSync(join(shared, "skills"), { recursive: true });
    fs.symlinkSync(join(shared, "skills"), join(h, ".cursor", "skills"));
    fs.chmodSync(shared, 0o555);
    try {
      expect(setup(h, ["cursor"]).map((r) => [r.action.kind, r.message])).toEqual([
        ["register-mcp", "done"],
        ["install-skill", "installed"],
      ]);
      // An older install, so setup replaces it.
      const marker = JSON.parse(fs.readFileSync(join(skill(h), ".verifyanything.json"), "utf8")) as Record<string, unknown>;
      fs.writeFileSync(join(skill(h), ".verifyanything.json"), JSON.stringify({ ...marker, version: "0.0.1", hash: undefined }));
      fs.writeFileSync(join(skill(h), "SKILL.md"), "old\n");
      expect(setup(h, ["cursor"]).every((r) => r.ok)).toBe(true);
      expect(uninstall(h, ["cursor"]).every((r) => r.ok)).toBe(true);
      expect(fs.readdirSync(join(shared, "skills"))).toEqual([]);
    } finally {
      fs.chmodSync(shared, 0o755);
    }
  });
});

describe.skipIf(process.platform === "win32")("two setup runs at once", () => {
  const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
  const run = (h: string): Promise<number> =>
    new Promise((done) => {
      const p = spawn(process.execPath, [CLI, "setup", "--home", h, "--client", "cursor", "--yes"], { stdio: "ignore" });
      p.on("exit", (code) => done(code ?? -1));
    });

  it("leave setup's whole skill folder in place, never a partial one", async () => {
    const files = (dir: string): string[] => fs.readdirSync(dir, { recursive: true }).map(String).sort();
    const bundle = files(join(import.meta.dirname, "..", "skill", "verify-anything"));
    for (let i = 0; i < Number(process.env.VA_CONCURRENT_RUNS || 8); i++) {
      const h = home();
      const codes = await Promise.all([run(h), run(h), run(h)]);
      expect(codes).toContain(0);
      wholeOrGone(skill(h));
      expect(files(skill(h)).filter((f) => f !== ".verifyanything.json")).toEqual(bundle);
      // No half-built copy is left where agents look for skills.
      expect(fs.readdirSync(join(h, ".cursor", "skills"))).toEqual(["verify-anything"]);
    }
  });
});
