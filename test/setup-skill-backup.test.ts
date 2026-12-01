import { afterAll, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
const uninstall = (h: string, clients: ClientId[]) => {
  const ctx = makeContext({ home: h, launcher: "local" });
  return applyActions(ctx, planUninstall(ctx, clients)).filter((r) => r.action.kind === "remove-skill");
};

const skill = (h: string) => join(h, ".cursor", "skills", "verify-anything");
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
