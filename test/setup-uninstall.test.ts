import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { applyActions, clientStatus, makeContext, planSetup, planUninstall, SERVER_NAME, type ClientId } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// Uninstall leaves the home exactly as setup found it: the same files with the same bytes, and the
// same folders. Backups go once the restore is checked, and only what setup created is removed.

afterAll(cleanupTemp);

/** Every folder and file under `dir`, with a hash of each file's bytes. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const abs = join(d, e.name);
      const rel = relative(dir, abs);
      if (e.isDirectory()) {
        out[`${rel}/`] = "dir";
        walk(abs);
      } else out[rel] = createHash("sha256").update(readFileSync(abs)).digest("hex");
    }
  };
  walk(dir);
  return out;
}

function home(files: Record<string, string>, dirs: string[] = []): string {
  const h = tempDir("va-uninstall-");
  for (const d of dirs) mkdirSync(join(h, d), { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(join(h, rel, ".."), { recursive: true });
    writeFileSync(join(h, rel), text);
  }
  return h;
}

const setup = (h: string, clients: ClientId[], launcher: "local" | "copy" = "local") => {
  const ctx = makeContext({ home: h, launcher });
  return applyActions(ctx, planSetup(ctx, { clients, skill: false, mcp: true }));
};
/** As `va uninstall` runs it: every agent and the ~/.agents skill when no client is named, only the named ones otherwise. */
const uninstall = (h: string, clients?: ClientId[]) => {
  const ctx = makeContext({ home: h, launcher: "local" });
  return applyActions(ctx, planUninstall(ctx, clients ?? ["claude-code", "codex", "cursor"], { agents: clients === undefined }));
};

describe("uninstall gives back the home setup found", () => {
  it("restores a config setup edited byte for byte and deletes the backup", () => {
    const h = home({
      ".cursor/mcp.json": '{"theme":"dark"}',
      ".claude.json": '{"numStartups":4}\n',
      ".codex/config.toml": 'model = "gpt-5"', // no final newline
    });
    const before = snapshot(h);
    expect(setup(h, ["claude-code", "codex", "cursor"]).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(h, ".cursor", "mcp.json.va.backup"))).toBe(true);

    const results = uninstall(h);
    expect(results.map((r) => r.ok)).toEqual([true, true, true]);
    for (const r of results) expect(r.message).toMatch(/restored .* byte for byte/);
    expect(snapshot(h)).toEqual(before);
  });

  it("restores byte for byte after setup changed launchers", () => {
    const h = home({ ".cursor/mcp.json": '{\n\t"mcpServers": {}\n}', ".codex/config.toml": "# mine\n" });
    const before = snapshot(h);
    expect(setup(h, ["codex", "cursor"], "copy").every((r) => r.ok)).toBe(true);
    // The local launcher leaves the copy nothing starts, and this run deletes it.
    expect(setup(h, ["codex", "cursor"], "local").map((r) => [r.action.kind, r.ok, r.message])).toContainEqual(["remove-copy", true, "removed"]);
    expect(uninstall(h, ["codex", "cursor"]).every((r) => r.ok)).toBe(true);
    expect(snapshot(h)).toEqual(before);
  });

  it("deletes a config file and folder setup created, and the record it kept of them", () => {
    const h = home({ ".claude.json": "{}\n" });
    const before = snapshot(h);
    expect(setup(h, ["codex", "cursor"]).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(h, ".cursor", "mcp.json"))).toBe(true);
    expect(existsSync(join(h, ".codex", "config.toml"))).toBe(true);

    const results = uninstall(h, ["codex", "cursor"]);
    expect(results.map((r) => r.ok)).toEqual([true, true]);
    expect(snapshot(h)).toEqual(before);
  });

  it("keeps a folder that was there before setup, even when it ends up empty", () => {
    const h = home({}, [".cursor"]);
    const before = snapshot(h);
    setup(h, ["cursor"]);
    uninstall(h, ["cursor"]);
    expect(snapshot(h)).toEqual(before);
  });

  it("keeps the backup, and says so, when the person changed the file after setup", () => {
    const h = home({ ".cursor/mcp.json": '{"mcpServers": {"mine": {"command": "a"}}}' });
    setup(h, ["cursor"]);
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"command": "a"', '"command": "b"'));

    const [result] = uninstall(h, ["cursor"]);
    expect(result!.ok).toBe(true);
    expect(result!.message).toMatch(/Kept .*mcp\.json\.va\.backup: .* changed after setup/);
    expect(readFileSync(path, "utf8")).toBe('{"mcpServers": {"mine": {"command": "b"}}}');
    expect(readFileSync(`${path}.va.backup`, "utf8")).toBe('{"mcpServers": {"mine": {"command": "a"}}}');
  });

  it("keeps a file setup created once the person has added to it, and removes only setup's entry", () => {
    const h = home({}, [".cursor"]);
    setup(h, ["cursor"]);
    const path = join(h, ".cursor", "mcp.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"mcpServers": {', '"mcpServers": {\n    "mine": { "command": "a" },'));

    expect(uninstall(h, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ mcpServers: { mine: { command: "a" } } });
    // The note that setup created the file stays: the file is still there.
    expect(readdirSync(join(h, ".cursor")).sort()).toEqual(["mcp.json", "mcp.json.va.created"]);
  });

  it("deletes a backup a killed uninstall left behind once the file matches it", () => {
    const h = home({ ".cursor/mcp.json": '{"mcpServers": {}}' });
    const before = snapshot(h);
    setup(h, ["cursor"]);
    // The restore landed, then the process died before it deleted the backup.
    writeFileSync(join(h, ".cursor", "mcp.json"), '{"mcpServers": {}}');

    const plan = planUninstall(makeContext({ home: h, launcher: "local" }), ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-leftovers"]);
    expect(uninstall(h, ["cursor"]).every((r) => r.ok)).toBe(true);
    expect(snapshot(h)).toEqual(before);
  });

  it("deletes a leftover backup when the entry goes between the plan and apply", () => {
    const h = home({ ".cursor/mcp.json": '{"mcpServers": {}}' });
    const before = snapshot(h);
    setup(h, ["cursor"]);
    const ctx = makeContext({ home: h, launcher: "local" });
    const plan = planUninstall(ctx, ["cursor"]);
    expect(plan.map((a) => a.kind)).toEqual(["remove-mcp"]);
    writeFileSync(join(h, ".cursor", "mcp.json"), '{"mcpServers": {}}');
    expect(applyActions(ctx, plan).map((r) => r.message)).toEqual([expect.stringMatching(/^already removed; deleted .*mcp\.json\.va\.backup$/)]);
    expect(snapshot(h)).toEqual(before);
  });

  it("never deletes a backup that differs from the file, even with setup's entry gone", () => {
    const h = home({ ".cursor/mcp.json": '{"mcpServers": {}}' });
    setup(h, ["cursor"]);
    writeFileSync(join(h, ".cursor", "mcp.json"), '{"mcpServers": {}, "theme": "light"}');
    expect(planUninstall(makeContext({ home: h, launcher: "local" }), ["cursor"])).toEqual([]);
    expect(readFileSync(join(h, ".cursor", "mcp.json.va.backup"), "utf8")).toBe('{"mcpServers": {}}');
  });
});

describe("uninstall removes the skill folders setup created", () => {
  const withSkill = (h: string, clients: ClientId[]) => {
    const ctx = makeContext({ home: h, launcher: "local" });
    return applyActions(ctx, planSetup(ctx, { clients, skill: true }));
  };

  it("leaves no empty skills folder, and no agent folder setup made", () => {
    const h = home({ ".claude.json": '{"numStartups":4}' }, [".claude"]);
    const before = snapshot(h);
    expect(withSkill(h, ["claude-code", "codex", "cursor"]).every((r) => r.ok)).toBe(true);
    expect(existsSync(join(h, ".claude", "skills", "verify-anything", "SKILL.md"))).toBe(true);
    expect(uninstall(h).every((r) => r.ok)).toBe(true);
    expect(snapshot(h)).toEqual(before);
  });

  it("removes ~/.agents when setup made it for the skill alone", () => {
    const h = home({});
    const before = snapshot(h);
    withSkill(h, []);
    expect(existsSync(join(h, ".agents", "skills", "verify-anything", "SKILL.md"))).toBe(true);
    expect(uninstall(h).every((r) => r.ok)).toBe(true);
    expect(snapshot(h)).toEqual(before);
  });

  it("leaves the ~/.agents skill, which other agents use, when uninstall names one agent", () => {
    const h = home({}, [".cursor"]);
    withSkill(h, []);
    withSkill(h, ["cursor"]);
    const shared = join(h, ".agents", "skills", "verify-anything", "SKILL.md");
    const results = uninstall(h, ["cursor"]);
    expect(results.map((r) => `${r.action.client} ${r.action.kind}`)).toEqual(["cursor remove-skill"]);
    expect(existsSync(shared)).toBe(true);
    expect(existsSync(join(h, ".cursor", "skills", "verify-anything"))).toBe(false);
    // With no agent named, uninstall takes out everything setup added, the shared skill too.
    expect(uninstall(h).every((r) => r.ok)).toBe(true);
    expect(existsSync(shared)).toBe(false);
  });

  it("keeps a skills folder that was there before, and anything else in it", () => {
    const h = home({ ".cursor/skills/mine/SKILL.md": "mine\n" }, [".claude/skills"]);
    const before = snapshot(h);
    withSkill(h, ["claude-code", "cursor"]);
    uninstall(h, ["claude-code", "cursor"]);
    expect(snapshot(h)).toEqual(before);
  });

  it("leaves a folder named like the staging folder older versions used alone when setup did not make it", () => {
    const staging = ".cursor/skills/verify-anything.va.tmp";
    const h = home({ [`${staging}/notes.md`]: "mine\n" });
    const results = withSkill(h, ["cursor"]);
    expect(results.find((r) => r.action.kind === "install-skill")).toMatchObject({ ok: true, message: "installed" });
    expect(readFileSync(join(h, staging, "notes.md"), "utf8")).toBe("mine\n");
    uninstall(h, ["cursor"]);
    expect(readFileSync(join(h, staging, "notes.md"), "utf8")).toBe("mine\n");
  });

  it("keeps the folders from the first install when an update replaces the skill", () => {
    const h = home({});
    const before = snapshot(h);
    withSkill(h, ["cursor"]);
    // An older skill: setup replaces it and must still know it made ~/.cursor and ~/.cursor/skills.
    const installed = join(h, ".cursor", "skills", "verify-anything");
    writeFileSync(join(installed, "SKILL.md"), "old\n");
    const marker = JSON.parse(readFileSync(join(installed, ".verifyanything.json"), "utf8")) as Record<string, unknown>;
    writeFileSync(join(installed, ".verifyanything.json"), JSON.stringify({ ...marker, version: "0.0.1", hash: undefined }));
    expect(withSkill(h, ["cursor"]).map((r) => r.message)).toEqual(["already up to date", "installed"]);
    uninstall(h, ["cursor"]);
    expect(snapshot(h)).toEqual(before);
  });
});

// va uninstall --no-skill takes Verify Anything out of the agents' MCP settings and leaves the skill, for
// a person who keeps the method but runs the server another way. It used to remove the skill as well.
describe("va uninstall --no-skill", () => {
  const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
  const va = (cwd: string, ...args: string[]): { code: number | null; out: string } => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    return { code: r.status, out: `${r.stdout}${r.stderr}` };
  };

  it("then a full uninstall removes the agents' folders setup created, so the agents no longer count as found", () => {
    const h = home({});
    const before = snapshot(h);
    expect(va(h, "setup", "--home", h, "--client", "cursor", "--client", "codex", "--mcp", "--launcher", "local", "--yes").code).toBe(0);
    expect(va(h, "uninstall", "--home", h, "--no-skill", "--yes").code).toBe(0);
    expect(existsSync(join(h, ".codex", "skills", "verify-anything", "SKILL.md"))).toBe(true);
    expect(va(h, "uninstall", "--home", h, "--yes").code).toBe(0);
    expect(snapshot(h)).toEqual(before);
    const ctx = makeContext({ home: h, launcher: "local" });
    expect(clientStatus(ctx).filter((c) => c.detected).map((c) => c.id)).toEqual([]);
  });

  for (const flag of [["--no-skill"], ["--skill", "false"]]) {
    it(`removes the MCP entry and keeps the skill with ${flag.join(" ")}`, () => {
      const h = home({ ".cursor/mcp.json": '{"theme":"dark"}' });
      expect(va(h, "setup", "--home", h, "--client", "cursor", "--mcp", "--launcher", "local", "--yes").code).toBe(0);
      const skill = join(h, ".cursor", "skills", "verify-anything", "SKILL.md");
      const skillBytes = readFileSync(skill, "utf8");
      const plan = va(h, "uninstall", "--home", h, ...flag, "--dry-run");
      expect(plan.out).toContain(`Remove the "${SERVER_NAME}" MCP server from Cursor`);
      expect(plan.out).not.toMatch(/skill/i);
      const r = va(h, "uninstall", "--home", h, ...flag, "--yes");
      expect(r.code, r.out).toBe(0);
      expect(readFileSync(join(h, ".cursor", "mcp.json"), "utf8")).toBe('{"theme":"dark"}');
      expect(readFileSync(skill, "utf8")).toBe(skillBytes);
    });
  }
});
