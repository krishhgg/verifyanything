// can-fail must never overwrite a file that someone edits while it runs.
// Model: specs/can-fail (properties NoLostContent and SafeRecovery, config CanFail.edit-during-run.cfg).
import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { checkCanFail, recoverInterruptedBreak } from "../src/core/canFail.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// A check that pauses so the test can act mid-pass. It writes <tag>-clean or <tag>-broken when a pass starts,
// waits while <tag>-<pass>-hold exists, then fails if the file holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const [dir, file, tag] = process.argv.slice(2);
const read = () => { try { return fs.readFileSync(file, "utf8"); } catch { return ""; } };
const pass = read().includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, tag + "-" + pass), "");
const hold = path.join(dir, tag + "-" + pass + "-hold");
const until = Date.now() + 30000;
while (fs.existsSync(hold) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(read().includes("BROKEN") ? 1 : 0);
`;

function gate(): { dir: string; command: (file: string, tag: string) => string; hold: (name: string) => void; release: (name: string) => void; reached: (name: string) => Promise<void> } {
  const dir = tempDir("va-gate-");
  writeFileSync(join(dir, "gate.cjs"), GATE);
  return {
    dir,
    command: (file, tag) => `node "${join(dir, "gate.cjs")}" "${dir}" ${file} ${tag}`,
    hold: (name) => writeFileSync(join(dir, `${name}-hold`), ""),
    release: (name) => rmSync(join(dir, `${name}-hold`), { force: true }),
    reached: async (name) => {
      const until = Date.now() + 30_000;
      while (!existsSync(join(dir, name))) {
        if (Date.now() > until) throw new Error(`timed out waiting for ${name}`);
        await new Promise((r) => setTimeout(r, 20));
      }
    },
  };
}

describe("can-fail with a file edited mid-run", () => {
  it("keeps an edit made while the break is applied", async () => {
    const repo = makeRepo({ "a.txt": "original\n" });
    const g = gate();
    g.hold("A-broken");
    const run = checkCanFail(repo, { command: g.command("a.txt", "A"), edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("A-broken");
    writeFileSync(join(repo, "a.txt"), "the person's edit\n");
    g.release("A-broken");
    const res = await run;
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("the person's edit\n");
    expect(res.entry.restored).toBe(false);
    expect(res.explanation).toMatch(/a\.txt changed while the break was applied/);
  });

  it("keeps an edit made during the clean pass and plants no break", async () => {
    const repo = makeRepo({ "a.txt": "original\n" });
    const g = gate();
    g.hold("A-clean");
    const run = checkCanFail(repo, { command: g.command("a.txt", "A"), edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("A-clean");
    writeFileSync(join(repo, "a.txt"), "the person's edit\n");
    g.release("A-clean");
    const message = await run.then(
      () => "finished",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/^a\.txt changed while the clean pass ran, so no break was left in place\./);
    expect(message).not.toMatch(/while the break was applied/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("the person's edit\n");
    expect(existsSync(join(g.dir, "A-broken"))).toBe(false);
  });

  // A chmod, or a git switch that only flips the executable bit, is an edit too.
  it.skipIf(process.platform === "win32")("keeps a mode change made during the clean pass and plants no break", async () => {
    const repo = makeRepo({ "a.txt": "original\n" });
    chmodSync(join(repo, "a.txt"), 0o644);
    const g = gate();
    g.hold("A-clean");
    const run = checkCanFail(repo, { command: g.command("a.txt", "A"), edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("A-clean");
    chmodSync(join(repo, "a.txt"), 0o755);
    g.release("A-clean");
    const message = await run.then(
      () => "finished",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/^a\.txt changed while the clean pass ran, so no break was left in place\./);
    expect(statSync(join(repo, "a.txt")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("original\n");
    expect(existsSync(join(g.dir, "A-broken"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("keeps a mode change made while the break is applied, and puts the original bytes back", async () => {
    const repo = makeRepo({ "a.txt": "original\n" });
    chmodSync(join(repo, "a.txt"), 0o644);
    const g = gate();
    g.hold("A-broken");
    const run = checkCanFail(repo, { command: g.command("a.txt", "A"), edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("A-broken");
    chmodSync(join(repo, "a.txt"), 0o755);
    g.release("A-broken");
    const res = await run;
    expect(res.entry.restored).toBe(true);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("original\n");
    expect(statSync(join(repo, "a.txt")).mode & 0o777).toBe(0o755);
  });

  // After a killed run, recovery keeps a newer mode, unless the person asks for the original: then the mode goes back too.
  it.skipIf(process.platform === "win32").each([
    ["keeps the newer mode", undefined, 0o755],
    ["puts the original mode back with --original", "original" as const, 0o644],
  ])("after a killed run and a chmod, recovery %s", (_what, resolve, mode) => {
    const repo = makeRepo({ "a.txt": "original\n" });
    chmodSync(join(repo, "a.txt"), 0o644);
    const cli = join(import.meta.dirname, "..", "dist", "cli.js");
    const killed = spawnSync(process.execPath, [cli, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", "node", "-e", "process.exit(1)"], {
      cwd: repo,
      env: { ...process.env, VA_FAULT: "broken-pass" },
    });
    expect(killed.signal).toBe("SIGKILL");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("BROKEN\n");
    chmodSync(join(repo, "a.txt"), 0o755);
    const r = recoverInterruptedBreak(repo, resolve ? { resolve } : {});
    expect(r.problems).toEqual([]);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("original\n");
    expect(statSync(join(repo, "a.txt")).mode & 0o777).toBe(mode);
  });

  // git switch to the ref an --against break puts back, or git stash, makes a file hold the break's own bytes
  // without the break writing it. The restore must leave such a file to git, not put the branch's version back.
  it("leaves the checkout as git switch left it when the switch to the --against ref lands during the clean pass", async () => {
    const repo = makeRepo({ "add.mjs": "return a-b\n" });
    git(repo, "switch", "-q", "-c", "fix");
    writeFileSync(join(repo, "add.mjs"), "return a+b\n");
    writeFileSync(join(repo, "helper.mjs"), "export const helper = 1;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fix");
    const g = gate();
    g.hold("A-clean");
    const run = checkCanFail(repo, { command: g.command("add.mjs", "A"), againstRef: "main" });
    await g.reached("A-clean");
    git(repo, "switch", "-q", "main");
    g.release("A-clean");
    const message = await run.then(
      () => "finished",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/changed while the clean pass ran, so no break was left in place\./);
    expect(git(repo, "branch", "--show-current")).toBe("main");
    expect(readFileSync(join(repo, "add.mjs"), "utf8")).toBe("return a-b\n");
    expect(existsSync(join(repo, "helper.mjs"))).toBe(false);
    expect(git(repo, "status", "--porcelain", "--", ".", ":!.verify")).toBe("");
  });

  it("leaves a file someone set to the break's bytes during the clean pass", async () => {
    const repo = makeRepo({ "a.txt": "original\n", "b.txt": "original\n" });
    const g = gate();
    g.hold("A-clean");
    const run = checkCanFail(repo, {
      command: g.command("a.txt", "A"),
      edits: [
        { file: "a.txt", find: "original", replace: "BROKEN" },
        { file: "b.txt", find: "original", replace: "BROKEN" },
      ],
    });
    await g.reached("A-clean");
    // The break writes a.txt first, then finds b.txt changed and stops. b.txt holds the person's bytes,
    // which happen to be the break's.
    writeFileSync(join(repo, "b.txt"), "BROKEN\n");
    g.release("A-clean");
    const message = await run.then(
      () => "finished",
      (e: Error) => e.message,
    );
    expect(message).toMatch(/^b\.txt changed while the clean pass ran/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("original\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("BROKEN\n");
  });
});
