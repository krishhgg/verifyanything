import { afterAll, describe, expect, it } from "vitest";
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, type ClientId } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// The skill folder setup installs can hold the person's work: edits and notes they added after
// setup installed it, or a folder of their own that --force replaces. Setup never deletes that work.
// It refuses, or with --force moves the folder to a backup outside the skills folder, where agents
// do not load it, and uninstall puts the person's own folder back.

afterAll(cleanupTemp);

function home(): string {
  const h = tempDir("va-skill-backup-");
  mkdirSync(join(h, ".cursor"), { recursive: true });
  mkdirSync(join(h, ".codex"), { recursive: true });
  return h;
}

const setup = (h: string, clients: ClientId[], force = false) => {
  const ctx = makeContext({ home: h, launcher: "local" });
  const plan = planSetup(ctx, { clients, skill: true, force });
  return { plan: plan.filter((a) => a.kind === "install-skill"), results: applyActions(ctx, plan).filter((r) => r.action.kind === "install-skill") };
};
const setupShared = (h: string) => {
  const ctx = makeContext({ home: h, launcher: "local" });
  return applyActions(ctx, planSetup(ctx, { clients: [], skill: true }));
};
const uninstall = (h: string, clients: ClientId[]) => {
  const ctx = makeContext({ home: h, launcher: "local" });
  return applyActions(ctx, planUninstall(ctx, clients)).filter((r) => r.action.kind === "remove-skill" || r.action.kind === "restore-skill");
};

const skill = (h: string) => join(h, ".cursor", "skills", "verify-anything");
const lstatExists = (p: string): boolean => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};
const backup = (h: string) => join(h, ".cursor", "skills.verify-anything.va.backup");

describe("a skill folder with the person's edits", () => {
  function edited(): string {
    const h = home();
    setup(h, ["cursor"]);
    writeFileSync(join(skill(h), "references", "team-notes.md"), "Team rule: always run e2e\n");
    writeFileSync(join(skill(h), "SKILL.md"), readFileSync(join(skill(h), "SKILL.md"), "utf8") + "## Our local addition\n");
    return h;
  }

  it("is left alone when setup runs again, and the plan says why", () => {
    const h = edited();
    const { plan, results } = setup(h, ["cursor", "codex"]);
    expect(readFileSync(join(skill(h), "references", "team-notes.md"), "utf8")).toBe("Team rule: always run e2e\n");
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toContain("## Our local addition");
    expect(plan[0]!.blocked).toMatch(/has changes made after setup installed it.*--force/);
    expect(results.map((r) => r.ok)).toEqual([false, true]);
    expect(clientStatus(makeContext({ home: h })).find((s) => s.id === "cursor")).toMatchObject({ skill: "ours", skillCurrent: false, skillEdited: true });
    // Uninstall removes setup's folder whole, and its plan says the person's changes go with it.
    const ctx = makeContext({ home: h, launcher: "local" });
    expect(planUninstall(ctx, ["cursor"]).find((a) => a.kind === "remove-skill")!.summary).toContain("with the changes made in it after setup installed it");
  });

  it("is moved to a backup outside the skills folder by --force, and the backup is kept after uninstall", () => {
    const h = edited();
    const { plan, results } = setup(h, ["cursor"], true);
    expect(results.map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(join(backup(h), "references", "team-notes.md"), "utf8")).toBe("Team rule: always run e2e\n");
    expect(readFileSync(join(backup(h), "SKILL.md"), "utf8")).toContain("## Our local addition");
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).not.toContain("## Our local addition");
    expect(plan[0]!.summary).toContain(backup(h));
    expect(plan[0]!.backup).toBe(backup(h));

    const [removed] = uninstall(h, ["cursor"]);
    expect(removed!.message).toContain(`kept your edited copy at ${backup(h)}`);
    expect(existsSync(skill(h))).toBe(false);
    expect(existsSync(join(backup(h), "references", "team-notes.md"))).toBe(true);
  });

  it("is told apart from an older install, which setup updates without a backup", () => {
    const h = home();
    setup(h, ["cursor"]);
    // An install from an older version: different content, and a marker from before setup kept a hash.
    writeFileSync(join(skill(h), "SKILL.md"), "old\n");
    writeFileSync(join(skill(h), ".verifyanything.json"), JSON.stringify({ package: "verifyanything", version: "0.0.1", folders: [] }));
    const { plan, results } = setup(h, ["cursor"]);
    expect(plan[0]!.summary).toMatch(/^Update the verify-anything skill/);
    expect(plan[0]!.backup).toBeUndefined();
    expect(results.map((r) => r.message)).toEqual(["installed"]);
    expect(existsSync(backup(h))).toBe(false);
  });

  it("counts as edited when a marker without a hash says this same version installed it", () => {
    const h = home();
    setup(h, ["cursor"]);
    const marker = JSON.parse(readFileSync(join(skill(h), ".verifyanything.json"), "utf8")) as Record<string, unknown>;
    delete marker.hash;
    writeFileSync(join(skill(h), ".verifyanything.json"), JSON.stringify(marker));
    writeFileSync(join(skill(h), "notes.md"), "mine\n");
    expect(setup(h, ["cursor"]).plan[0]!.blocked).toMatch(/has changes made after setup installed it/);
  });
});

describe("a skill folder setup did not install, replaced with --force", () => {
  it("goes to a backup, and uninstall puts it back byte for byte", () => {
    const h = home();
    mkdirSync(skill(h), { recursive: true });
    writeFileSync(join(skill(h), "SKILL.md"), "my own skill\n");
    writeFileSync(join(skill(h), "notes.md"), "mine\n");

    const { plan, results } = setup(h, ["cursor"], true);
    expect(plan[0]!.summary).toMatch(/setup did not install/);
    expect(plan[0]!.summary).toContain(backup(h));
    expect(results.map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(join(backup(h), "SKILL.md"), "utf8")).toBe("my own skill\n");

    const [removed] = uninstall(h, ["cursor"]);
    expect(removed!.message).toContain(`put back your own folder from ${backup(h)}`);
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
    expect(readFileSync(join(skill(h), "notes.md"), "utf8")).toBe("mine\n");
    expect(existsSync(join(skill(h), ".verifyanything.json"))).toBe(false);
    expect(existsSync(backup(h))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps a relative link pointing at the same folder in the backup, and uninstall puts the link back", () => {
    const h = home();
    const own = join(h, "ownskill");
    mkdirSync(own);
    writeFileSync(join(own, "SKILL.md"), "my own skill\n");
    mkdirSync(join(h, ".cursor", "skills"), { recursive: true });
    symlinkSync("../../ownskill", skill(h));

    expect(setup(h, ["cursor"], true).results.map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(join(backup(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
    expect(readFileSync(join(own, "SKILL.md"), "utf8")).toBe("my own skill\n");

    const [removed] = uninstall(h, ["cursor"]);
    expect(removed!.message).toContain("put back your own folder");
    expect(readlinkSync(skill(h))).toBe("../../ownskill");
    expect(lstatExists(backup(h))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("puts back a link to a folder setup installed, such as the shared ~/.agents copy", () => {
    const h = home();
    // The skill-only install to ~/.agents/skills, and Cursor's skill path linked to it.
    setupShared(h);
    mkdirSync(join(h, ".cursor", "skills"), { recursive: true });
    symlinkSync("../../.agents/skills/verify-anything", skill(h));

    expect(setup(h, ["cursor"], true).results.map((r) => r.ok)).toEqual([true]);
    const [removed] = uninstall(h, ["cursor"]);
    expect(removed!.message).toContain("put back your own folder");
    expect(readlinkSync(skill(h))).toBe("../../.agents/skills/verify-anything");
    expect(lstatExists(backup(h))).toBe(false);

    // The same when a run died after moving the link to the backup.
    expect(setup(h, ["cursor"], true).results.map((r) => r.ok)).toEqual([true]);
    rmSync(skill(h), { recursive: true });
    expect(uninstall(h, ["cursor"]).map((r) => r.action.kind)).toEqual(["restore-skill"]);
    expect(readlinkSync(skill(h))).toBe("../../.agents/skills/verify-anything");
  });

  it.skipIf(process.platform === "win32")("keeps a relative link right when the skills folder is itself a link", () => {
    const h = home();
    // ~/.cursor/skills is a link into a shared folder, and the person's skill sits next to it there.
    const shared = join(h, "shared");
    mkdirSync(join(shared, "skills"), { recursive: true });
    mkdirSync(join(shared, "ownskill"));
    writeFileSync(join(shared, "ownskill", "SKILL.md"), "my own skill\n");
    symlinkSync(join(shared, "skills"), join(h, ".cursor", "skills"));
    symlinkSync("../ownskill", skill(h));

    expect(setup(h, ["cursor"], true).results.map((r) => r.ok)).toEqual([true]);
    expect(readFileSync(join(backup(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
    uninstall(h, ["cursor"]);
    expect(readlinkSync(skill(h))).toBe("../ownskill");
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
  });

  it("counts a dangling link where the backup goes as a copy in the way", () => {
    const h = home();
    mkdirSync(skill(h), { recursive: true });
    writeFileSync(join(skill(h), "SKILL.md"), "my own skill\n");
    symlinkSync(join(h, "gone"), backup(h));
    const { plan } = setup(h, ["cursor"], true);
    expect(plan[0]!.blocked).toContain(backup(h));
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
  });

  it("puts the person's folder back on uninstall when a run died after moving it to the backup", () => {
    const h = home();
    mkdirSync(skill(h), { recursive: true });
    writeFileSync(join(skill(h), "SKILL.md"), "my own skill\n");
    // What --force leaves when it is killed after moving the folder and before the new copy is in place:
    // the folder in the backup, and setup's unfinished copy in the staging folder.
    renameSync(skill(h), backup(h));
    const staging = `${skill(h)}.va.tmp`;
    mkdirSync(staging);
    writeFileSync(join(staging, ".verifyanything.json"), JSON.stringify({ package: "verifyanything", folders: [] }));
    expect(uninstall(h, ["cursor"]).map((r) => [r.action.kind, r.ok])).toEqual([
      ["remove-skill", true],
      ["restore-skill", true],
    ]);
    expect(existsSync(staging)).toBe(false);
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
    expect(lstatExists(backup(h))).toBe(false);
  });

  it("is refused when a backup from an earlier run is in the way, so neither copy is lost", () => {
    const h = home();
    mkdirSync(skill(h), { recursive: true });
    writeFileSync(join(skill(h), "SKILL.md"), "my own skill\n");
    mkdirSync(backup(h), { recursive: true });
    writeFileSync(join(backup(h), "SKILL.md"), "an older copy\n");
    const { plan, results } = setup(h, ["cursor"], true);
    expect(plan[0]!.blocked).toContain(backup(h));
    expect(results.map((r) => r.ok)).toEqual([false]);
    expect(readFileSync(join(skill(h), "SKILL.md"), "utf8")).toBe("my own skill\n");
    expect(readFileSync(join(backup(h), "SKILL.md"), "utf8")).toBe("an older copy\n");
  });
});
