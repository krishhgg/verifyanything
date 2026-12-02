// va starts git, taskkill, and doctor's probes. A repo can put its own programs in front of them: npx
// puts the repo's node_modules/.bin on PATH, a PATH may name a folder inside the repo or a relative one
// such as ".", and Windows looks in the working folder first. va must start none of them. Here a repo
// plants a git in each of those places that leaves a mark, then runs the real git, so every va command
// still works. No command and no MCP tool may leave a mark. The check commands run the person's own
// command with their PATH by design, so they call no git here.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join, relative } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, fakeGitHub, git, LEAP_REPO, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const ROOT = join(import.meta.dirname, "..");
const CLI = join(ROOT, "dist", "cli.js");

/** The git this test process would run, found before anything is planted. */
const realGit = (process.env.PATH ?? "")
  .split(delimiter)
  .filter((d) => d.startsWith("/"))
  .map((d) => join(d, "git"))
  .find((f) => existsSync(f))!;

/**
 * A repo with a git planted in node_modules/.bin, at its root, and in tools/, and a PATH that puts all
 * three in front of the real one, with the relative entry "." and a folder outside the repo that links
 * to tools/. Each planted git appends its arguments to `marks`, then runs the real git.
 */
function plantedRepo(): { repo: string; marks: string; path: string } {
  const repo = makeRepo({ ...LEAP_REPO, ".gitignore": "node_modules/\n/git\n/tools/\n" });
  const marks = join(tempDir("va-marks-"), "ran");
  for (const dir of [join(repo, "node_modules", ".bin"), repo, join(repo, "tools")]) {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "git");
    writeFileSync(file, `#!/bin/sh\necho "${relative(repo, dir) || "."}: git $*" >> "${marks}"\nexec "${realGit}" "$@"\n`);
    chmodSync(file, 0o755);
  }
  const link = join(tempDir("va-link-"), "bin");
  symlinkSync(join(repo, "tools"), link);
  const path = [link, join(repo, "node_modules", ".bin"), repo, ".", join(repo, "tools"), process.env.PATH].join(delimiter);
  return { repo, marks, path };
}

/** The planted gits that ran since the last call, then clears the record. */
function taken(marks: string): string[] {
  if (!existsSync(marks)) return [];
  const lines = readFileSync(marks, "utf8").split("\n").filter(Boolean);
  rmSync(marks);
  return lines;
}

// Each test runs every va command or every MCP tool, one after another. Alone a test takes about 10 s; on a
// busy machine one took over a minute. Each gets four minutes.
const SLOW = 240_000;

describe.skipIf(process.platform === "win32")("a repo that plants its own git", () => {
  it("never gets it run by a va command", () => {
    const { repo, marks, path } = plantedRepo();
    const home = tempDir("va-home-");
    const env = { ...process.env, PATH: path, NO_COLOR: "1", VA_HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") };
    fakeGitHub(repo);
    // A diff that breaks the leap rule, for can-fail --patch.
    writeFileSync(join(repo, "src", "leap.js"), LEAP_REPO["src/leap.js"]!.replace("return year % 4 === 0;", "return true;"));
    const patch = join(tempDir("va-patch-"), "break.diff");
    writeFileSync(patch, git(repo, "diff"));
    git(repo, "checkout", "--", "src/leap.js");
    const shot = join(repo, "shot.png");
    writeFileSync(shot, "png");

    const ran: Record<string, string[]> = {};
    const va = (...args: string[]): { code: number; out: string } => {
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env });
      const planted = taken(marks);
      if (planted.length) ran[args.join(" ")] = planted;
      return { code: r.status ?? -1, out: r.stdout + r.stderr };
    };

    expect(va("doctor", "--json").code).toBe(0);
    expect(va("survey", "--json").code).toBe(0);
    expect(va("plan", "--write").code).toBe(0);
    expect(va("checks", "add", "unit", "--lane", "unit", "--covers", "src/**", "--covers", "test/**", "--sync", "--", "node --test").code).toBe(0);
    expect(va("checks").code).toBe(0);
    expect(va("checks", "sync", "unit").code).toBe(0);
    expect(va("run", "--check", "unit").code).toBe(0);
    expect(va("run", "--", "node -e 0").code).toBe(0);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "checks");
    git(repo, "checkout", "-q", "-b", "fix");
    writeFileSync(join(repo, "src", "leap.js"), `${LEAP_REPO["src/leap.js"]}// checked\n`);
    git(repo, "commit", "-q", "-am", "a change");
    expect(va("affected", "--base", "main", "--run").code).toBe(0);
    va("drift", "--strict");
    expect(va("can-fail", "--check", "unit", "--edit", "src/leap.js", "--find", "return year % 4 === 0;", "--replace", "return true;").code).toBe(0);
    expect(va("can-fail", "--check", "unit", "--patch", patch).code).toBe(0);
    va("can-fail", "--check", "unit", "--against", "main");
    expect(va("same", "--times", "2", "--", "node", "-e", "console.log(1)").code).toBe(0);
    expect(va("attach", shot, "--label", "shot").code).toBe(0);
    expect(va("note", "dates before 1582").code).toBe(0);
    expect(va("report").code).toBe(0);
    const preview = va("publish");
    const fingerprint = /--yes --plan ([0-9a-f]{12})/.exec(preview.out)?.[1];
    expect(fingerprint, preview.out).toBeDefined();
    expect(va("publish", "--yes", "--plan", fingerprint!).code).toBe(0);
    expect(va("report", "--close").code).toBe(0);
    expect(va("new-run").code).toBe(0);
    expect(va("restore").code).toBe(0);
    expect(va("checks", "rm", "unit").code).toBe(0);

    expect(ran).toEqual({});
  }, SLOW);

  it("never gets it run by an MCP tool", async () => {
    const { repo, marks, path } = plantedRepo();
    const home = tempDir("va-home-");
    fakeGitHub(repo);
    const shot = join(repo, "shot.png");
    writeFileSync(shot, "png");
    const client = new Client({ name: "test", version: "0" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp"],
        cwd: repo,
        stderr: "ignore",
        env: { ...(process.env as Record<string, string>), PATH: path, VA_HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex") },
      }),
    );
    const ran: Record<string, string[]> = {};
    const call = async (name: string, args: Record<string, unknown> = {}): Promise<{ isError: boolean; text: string }> => {
      const r = await client.callTool({ name, arguments: { repo, ...args } });
      const planted = taken(marks);
      if (planted.length) ran[name] = [...(ran[name] ?? []), ...planted];
      return { isError: Boolean(r.isError), text: (r.content as { text: string }[])[0]?.text ?? "" };
    };
    try {
      const tools = (await client.listTools()).tools.map((t) => t.name);
      await call("doctor");
      await call("survey_repo");
      await call("plan_verification", { write: true });
      await call("register_check", { id: "unit", lane: "unit", command: "node --test", covers: ["src/**", "test/**"], syncCommit: "HEAD" });
      await call("list_checks");
      await call("sync_check", { id: "unit" });
      await call("run_check", { checkId: "unit" });
      await call("run_affected_checks", { base: "HEAD" });
      await call("verification_drift");
      const edits = [{ file: "src/leap.js", find: "return year % 4 === 0;", replace: "return true;" }];
      expect((await call("check_can_fail", { checkId: "unit", edits })).isError).toBe(false);
      const patch = ["--- a/src/leap.js", "+++ b/src/leap.js", "@@ -3,3 +3,3 @@", "   if (year % 100 === 0) return false;", "-  return year % 4 === 0;", "+  return true;", " }", ""].join("\n");
      await call("check_can_fail", { checkId: "unit", patch });
      await call("check_can_fail", { checkId: "unit", againstRef: "HEAD" });
      await call("restore_interrupted_break");
      await call("check_determinism", { commands: ["node -e \"console.log(1)\""], times: 2 });
      await call("record_artifact", { path: shot, label: "shot" });
      await call("record_note", { kind: "not-verified", text: "dates before 1582" });
      await call("evidence_report");
      const plan = await call("publish_evidence");
      const fingerprint = /"fingerprint":\s*"([0-9a-f]{12})"/.exec(plan.text)?.[1];
      expect(fingerprint, plan.text).toBeDefined();
      expect((await call("publish_evidence", { confirm: true, fingerprint })).isError).toBe(false);
      await call("evidence_report", { close: true });
      await call("new_evidence_run");
      await call("remove_check", { id: "unit" });
      // Every tool ran above, so a new tool must be added here too.
      const called = ["doctor", "survey_repo", "plan_verification", "register_check", "list_checks", "sync_check", "run_check", "run_affected_checks", "verification_drift", "check_can_fail", "restore_interrupted_break", "check_determinism", "record_artifact", "record_note", "evidence_report", "publish_evidence", "new_evidence_run", "remove_check"];
      expect(tools.filter((t) => !called.includes(t))).toEqual([]);
    } finally {
      await client.close();
    }
    expect(ran).toEqual({});
  }, SLOW);
});

// A scan of src/ for a program started by a bare name, such as execFileSync("git", ...). Started that
// way, Node looks the name up on PATH as it is, and Windows looks in the working folder first. va starts
// every program by the full path that the lookup in src/core/exec.ts finds.
const START = /\b(execFileSync|execFile|spawnSync|spawn|exec|execSync)\(\s*["'`]/g;

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return sources(p);
    return /\.ts$/.test(e.name) ? [p] : [];
  });
}

describe("programs va starts", () => {
  it("are never started by a bare name", () => {
    const found: string[] = [];
    for (const file of sources(join(ROOT, "src"))) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(START)) {
        const line = text.slice(0, m.index).split("\n").length;
        found.push(`${relative(ROOT, file)}:${line} ${text.slice(m.index, m.index + 40).split("\n")[0]}`);
      }
    }
    expect(found, "find the program with programFile() or launch() in src/core/exec.ts, then start it by that path").toEqual([]);
  });
});
