// A run counts as evidence only where va recorded it: for this person, on this machine, in this clone at
// this path. The key that sealed runs lived in .git, so a tarball of a working copy with its .git carried it,
// and a run whose check failed, then was edited to say it passed, showed as a pass on the machine that
// unpacked it. New results then went into that shipped run.
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRunId, loadRun, noRun } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});
afterAll(cleanupTemp);

/** The home folder, as os.homedir() reads it on each platform. */
const homeEnv = (home: string): NodeJS.ProcessEnv => ({ HOME: home, USERPROFILE: home });
function moveHome(home: string): void {
  process.env.HOME = home;
  process.env.USERPROFILE = home;
}
const stateDir = (home: string): string => (process.platform === "win32" ? join(home, "AppData", "Local", "verifyanything") : join(home, ".local", "state", "verifyanything"));

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A repo whose check fails, recorded by the person whose home is `home`, with the entry then edited to say it passed. */
async function forgedPass(home: string): Promise<{ repo: string; runId: string }> {
  moveHome(home);
  const repo = makeRepo({ "src/add.js": "export const add = (a, b) => a - b;\n" });
  await runAndRecord(repo, { command: "node -e process.exit(1)", name: "unit" });
  const runId = currentRunId(repo)!;
  const entries = join(repo, ".verify", "runs", runId, "entries");
  for (const f of readdirSync(entries)) {
    const e = JSON.parse(readFileSync(join(entries, f), "utf8"));
    e.result = { ...e.result, passed: true, exitCode: 0, tail: "ok" };
    writeFileSync(join(entries, f), JSON.stringify(e, null, 2));
  }
  return { repo, runId };
}

describe("a run copied with the repo's .git", () => {
  it("does not count on another machine, even unpacked at the same path, and new results start their own run", async () => {
    const { repo, runId } = await forgedPass(tempDir("va-them-"));
    // Ship it as a tarball would, then unpack it where it was, as someone else.
    const shipped = join(tempDir("va-ship-"), "proj");
    cpSync(repo, shipped, { recursive: true });
    rmSync(repo, { recursive: true, force: true });
    cpSync(shipped, repo, { recursive: true });
    moveHome(tempDir("va-me-"));

    expect(loadRun(repo, runId)).toBeUndefined();
    expect(noRun(repo, runId)).toMatch(/has no seal from va in this repository on this machine, so va will not use it as evidence/);
    const md = buildReport(repo).markdown;
    expect(md).not.toContain(runId);
    expect(md).not.toMatch(/\| unit: .*\| pass \|/);
    await runAndRecord(repo, { command: "echo ok", name: "lint" });
    expect(currentRunId(repo)).not.toBe(runId);
    expect(buildReport(repo).markdown).not.toMatch(/\| unit: /);
  });

  it("does not count in a copy at another path on the same machine", async () => {
    const home = tempDir("va-me-");
    const { repo, runId } = await forgedPass(home);
    const copy = join(tempDir("va-copy-"), "proj");
    cpSync(repo, copy, { recursive: true });
    expect(loadRun(copy, runId)).toBeUndefined();
    expect(loadRun(repo, runId)).toBeDefined();
  });

  it("counts where it was recorded, for the same person, in a later process", () => {
    const home = tempDir("va-me-");
    const repo = makeRepo({ "a.txt": "a\n" });
    const env = { ...process.env, ...homeEnv(home) };
    execFileSync(process.execPath, [CLI, "note", "--kind", "note", "seen in the browser"], { cwd: repo, env, stdio: "pipe" });
    const report = execFileSync(process.execPath, [CLI, "report"], { cwd: repo, env, encoding: "utf8" });
    expect(report).toContain("seen in the browser");
    // The person's key lives in their own state folder, not in the repo.
    expect(readdirSync(stateDir(home))).toEqual(["run-seal-key"]);
  });

  it("counts for an MCP server started with the environment an agent passes on", () => {
    const home = tempDir("va-me-");
    const repo = makeRepo({ "a.txt": "a\n" });
    // The person's shell sets more than the agent passes on: a state folder of its own, and a stand-in home for setup.
    const shell = { ...process.env, ...homeEnv(home), XDG_STATE_HOME: tempDir("va-xdg-"), VA_HOME: tempDir("va-setup-") };
    execFileSync(process.execPath, [CLI, "note", "--kind", "note", "seen in the browser"], { cwd: repo, env: shell, stdio: "pipe" });
    // What the MCP SDK passes to a server it starts, when the client adds nothing.
    const agent = { ...getDefaultEnvironment(), ...homeEnv(home) };
    expect(execFileSync(process.execPath, [CLI, "report"], { cwd: repo, env: agent, encoding: "utf8" })).toContain("seen in the browser");
  });
});
