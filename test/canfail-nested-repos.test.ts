// A folder can hold another repository: a submodule, a clone or worktree inside the repo, or outside git a
// subfolder where va ran on its own. Each keeps its own can-fail lock in its own .verify, and a check in either
// can read the files of both. So can-fail refuses to break a file of another repository, and a check run or
// can-fail run reads the locks of the folders above and inside its repo, and can-fail waits for their check
// runs. Model: specs/can-fail/CanFailRepos.tla.
import { afterAll, describe, expect, it } from "vitest";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord } from "../src/core/checks.js";
import { cleanupTemp, expectKilled, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const MUL = "export function mul(a, b) { return a * b; }\n";
const CHECK = `node -e "process.exit(require('fs').readFileSync('lib/mul.mjs', 'utf8').includes('a + b') ? 1 : 0)"`;

/** A superproject with lib as a submodule, checked out. */
function superproject(): { app: string; lib: string } {
  const lib = makeRepo({ "mul.mjs": MUL });
  const app = makeRepo({ "app.mjs": "export {};\n" });
  git(app, "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "lib");
  git(app, "commit", "-q", "-m", "add lib");
  return { app, lib };
}

async function refusal(run: Promise<unknown>): Promise<string> {
  return run.then(
    () => "finished",
    (e: Error) => e.message,
  );
}

/** Whether the repo's lock records a break: a generation that is not done. */
function lockHolds(repo: string): boolean {
  const dir = join(repo, ".verify", "can-fail.lock");
  if (!existsSync(dir)) return false;
  return readdirSync(dir)
    .filter((f) => /^\d+\.json$/.test(f))
    .some((f) => JSON.parse(readFileSync(join(dir, f), "utf8")).state !== "done");
}

describe("can-fail and files of another repository", () => {
  it("refuses an edit to a submodule's file and changes nothing", async () => {
    const { app } = superproject();
    const message = await refusal(checkCanFail(app, { command: CHECK, edits: [{ file: "lib/mul.mjs", find: "a * b", replace: "a + b" }] }));
    expect(message).toMatch(/^lib\/mul\.mjs is inside lib, a submodule, so it belongs to another git repository/);
    expect(message).toContain("--repo lib");
    expect(readFileSync(join(app, "lib", "mul.mjs"), "utf8")).toBe(MUL);
    expect(lockHolds(app)).toBe(false);
  });

  it("refuses a patch to a submodule's file", async () => {
    const { app } = superproject();
    const patch = "--- a/lib/mul.mjs\n+++ b/lib/mul.mjs\n@@ -1 +1 @@\n-export function mul(a, b) { return a * b; }\n+export function mul(a, b) { return a + b; }\n";
    const message = await refusal(checkCanFail(app, { command: CHECK, patch }));
    expect(message).toMatch(/^lib\/mul\.mjs is inside lib, a submodule/);
    expect(readFileSync(join(app, "lib", "mul.mjs"), "utf8")).toBe(MUL);
  });

  it("refuses a file in a clone inside the repo that git does not track", async () => {
    const app = makeRepo({ "app.mjs": "export {};\n", ".gitignore": "vendor/\n" });
    const clone = join(app, "vendor", "lib");
    mkdirSync(clone, { recursive: true });
    writeFileSync(join(clone, "mul.mjs"), MUL);
    git(clone, "init", "-q");
    const message = await refusal(checkCanFail(app, { command: "true", edits: [{ file: "vendor/lib/mul.mjs", find: "a * b", replace: "a + b" }] }));
    expect(message).toMatch(/^vendor\/lib\/mul\.mjs is inside vendor\/lib, a git repository of its own/);
    expect(readFileSync(join(clone, "mul.mjs"), "utf8")).toBe(MUL);
  });

  it("refuses a file under a .git folder inside the repo", async () => {
    const app = makeRepo({ "app.mjs": "export {};\n" });
    writeFiles(join(app, "sub"), { ".git/config": "[core]\n" });
    const message = await refusal(checkCanFail(app, { command: "true", edits: [{ file: "sub/.git/config", find: "[core]", replace: "[x]" }] }));
    expect(message).toMatch(/sub\/\.git\/config/);
    expect(readFileSync(join(app, "sub", ".git", "config"), "utf8")).toBe("[core]\n");
  });

  it("outside git, refuses a file in a subfolder where va keeps its own .verify", async () => {
    const root = tempDir("va-plain-");
    writeFiles(root, { "sub/mul.mjs": MUL, "sub/.verify/checks.json": '{"version":1,"checks":[]}\n' });
    const message = await refusal(checkCanFail(root, { command: "true", edits: [{ file: "sub/mul.mjs", find: "a * b", replace: "a + b" }] }));
    expect(message).toMatch(/^sub\/mul\.mjs is inside sub, a folder with its own \.verify/);
    expect(readFileSync(join(root, "sub", "mul.mjs"), "utf8")).toBe(MUL);
  });

  it("still breaks a file of its own repository beside a submodule", async () => {
    const { app } = superproject();
    writeFileSync(join(app, "app.mjs"), "export const n = 1;\n");
    const res = await checkCanFail(app, { command: `grep -q "n = 1" app.mjs`, edits: [{ file: "app.mjs", find: "n = 1", replace: "n = 2" }] });
    expect(res.entry.verdict).toBe("can-fail");
  });
});

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, args: string[], env: Record<string, string> = {}): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", ...env } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

// node gate.cjs <dir> <tag> <file>: writes <dir>/<tag>-<pass> when it starts, where pass is broken once <file>
// holds "BROKEN", and waits while <dir>/<tag>-<pass>-hold exists. Then it fails if <file> holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const [dir, tag, file] = process.argv.slice(2);
const read = () => fs.readFileSync(file, "utf8");
const pass = read().includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, tag + "-" + pass), "");
const until = Date.now() + 30000;
while (fs.existsSync(path.join(dir, tag + "-" + pass + "-hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
if (read().includes("BROKEN")) { console.error("FAIL: " + file + " holds the break"); process.exit(1); }
`;

function gates(): { dir: string; command: (tag: string, file: string) => string; hold: (name: string) => void; release: (name: string) => void; reached: (name: string) => Promise<void> } {
  const dir = tempDir("va-gate-");
  writeFileSync(join(dir, "gate.cjs"), GATE);
  return {
    dir,
    command: (tag, file) => `node "${join(dir, "gate.cjs")}" "${dir}" ${tag} ${file}`,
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

/** A superproject whose submodule lib holds a.txt. */
function nested(): { app: string; lib: string } {
  const source = makeRepo({ "a.txt": "a original\n" });
  const app = makeRepo({ "app.txt": "app original\n" });
  git(app, "-c", "core.autocrlf=false", "-c", "protocol.file.allow=always", "submodule", "add", "-q", source, "lib");
  git(app, "commit", "-q", "-m", "add lib");
  const lib = join(app, "lib");
  git(lib, "config", "user.name", "Test");
  git(lib, "config", "user.email", "test@example.com");
  git(lib, "config", "core.autocrlf", "false");
  return { app, lib };
}

const BREAK = [{ file: "a.txt", find: "original", replace: "BROKEN" }];

describe("check runs and can-fail runs in a repository inside another", () => {
  it("a check in the superproject refuses while a can-fail run in the submodule has its break on disk", async () => {
    const { app, lib } = nested();
    const g = gates();
    g.hold("cf-broken");
    const run = checkCanFail(lib, { command: g.command("cf", "a.txt"), edits: BREAK });
    await g.reached("cf-broken");
    const message = await refusal(runAndRecord(app, { command: "cat lib/a.txt" }));
    expect(message).toMatch(/^A can-fail run \(pid \d+.*\) has a break on disk in lib, a repository inside this one, which keeps its own can-fail lock, so this check would run against it\. Its lock is lib\/\.verify\/can-fail\.lock\/1\.json\./);
    g.release("cf-broken");
    expect((await run).entry.verdict).toBe("can-fail");
    expect((await runAndRecord(app, { command: "grep -q original lib/a.txt" })).result.exitCode).toBe(0);
  });

  it("a check in the submodule refuses while a can-fail run in the superproject has its break on disk", async () => {
    const { app, lib } = nested();
    const g = gates();
    g.hold("cf-broken");
    const run = checkCanFail(app, { command: g.command("cf", "app.txt"), edits: [{ file: "app.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("cf-broken");
    const message = await refusal(runAndRecord(lib, { command: "cat ../app.txt" }));
    expect(message).toContain(`has a break on disk in ${app}, a folder this repo is inside, which keeps its own can-fail lock`);
    g.release("cf-broken");
    expect((await run).entry.verdict).toBe("can-fail");
  });

  it("after a can-fail run in the submodule is killed, a check in the superproject refuses until va restore in the submodule", () => {
    const { app, lib } = nested();
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", "grep -q original a.txt"], { cwd: lib, env: { ...process.env, VA_FAULT: "broken-pass" } });
    expectKilled(killed);
    const refused = va(app, ["run", "--", "cat lib/a.txt"]);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("was interrupted and left its break in lib/a.txt. Run va restore --repo lib, then rerun.");
    expect(va(app, ["restore", "--repo", "lib"]).code).toBe(0);
    expect(readFileSync(join(lib, "a.txt"), "utf8")).toBe("a original\n");
    expect(va(app, ["run", "--", "cat lib/a.txt"]).code).toBe(0);
  });

  it("a can-fail run in the submodule waits for a check already running in the superproject", async () => {
    const { app, lib } = nested();
    const g = gates();
    g.hold("check-clean");
    const check = runAndRecord(app, { command: g.command("check", "lib/a.txt") });
    await g.reached("check-clean");
    const waits: string[] = [];
    const run = checkCanFail(lib, { command: "grep -q original a.txt", edits: BREAK }, { onWait: (m) => waits.push(m) });
    const until = Date.now() + 10_000;
    while (!waits.length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(waits.join(" ")).toMatch(new RegExp(`Waiting for a check run to finish before the break: pid \\d+, node .*\\(${app.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.verify/can-fail\\.lock/checks/`));
    expect(readFileSync(join(lib, "a.txt"), "utf8")).toBe("a original\n");
    g.release("check-clean");
    expect((await check).result.exitCode).toBe(0);
    expect((await run).entry.verdict).toBe("can-fail");
  });

  // The superproject has no lock folder yet when the check in the submodule starts, so the check leaves no
  // pointer there. The can-fail run that makes the superproject's lock folder walks the folders below once.
  it("a can-fail run in the superproject waits for a check that started in the submodule before the superproject had a lock", async () => {
    const { app, lib } = nested();
    expect(existsSync(join(app, ".verify", "can-fail.lock"))).toBe(false);
    const g = gates();
    g.hold("check-clean");
    const check = runAndRecord(lib, { command: g.command("check", "../app.txt") });
    await g.reached("check-clean");
    const waits: string[] = [];
    const run = checkCanFail(app, { command: "grep -q original app.txt", edits: [{ file: "app.txt", find: "original", replace: "BROKEN" }] }, { onWait: (m) => waits.push(m) });
    const until = Date.now() + 10_000;
    while (!waits.length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(waits.join(" ")).toMatch(/Waiting for a check run to finish before the break: .*\(lib\/\.verify\/can-fail\.lock\/checks\//);
    expect(readFileSync(join(app, "app.txt"), "utf8")).toBe("app original\n");
    g.release("check-clean");
    expect((await check).result.exitCode).toBe(0);
    expect((await run).entry.verdict).toBe("can-fail");
    // That walk is done once: the mark says so, and runs below leave pointers from now on.
    expect(existsSync(join(app, ".verify", "can-fail.lock", "nested", "walked"))).toBe(true);
  });

  it("once the superproject has walked, a check that starts in the submodule leaves a pointer that its can-fail run reads", async () => {
    const { app, lib } = nested();
    expect((await runAndRecord(app, { command: "true" })).result.exitCode).toBe(0);
    const nestedDir = join(app, ".verify", "can-fail.lock", "nested");
    expect(readdirSync(nestedDir)).toEqual(["walked"]);
    expect(readdirSync(join(nestedDir, "walked"))).toEqual([]);
    const g = gates();
    g.hold("check-clean");
    const check = runAndRecord(lib, { command: g.command("check", "../app.txt") });
    await g.reached("check-clean");
    // Empty folders, so git commits none of it, whatever the repo's ignore rules say.
    expect(readdirSync(join(nestedDir, "to"))).toEqual(["lib"]);
    expect(readdirSync(join(nestedDir, "to", "lib"))).toEqual([".va-root"]);
    expect(readdirSync(join(nestedDir, "to", "lib", ".va-root"))).toEqual([]);
    expect(git(app, "add", "-f", "--dry-run", ".verify")).not.toContain("can-fail.lock");
    const waits: string[] = [];
    const run = checkCanFail(app, { command: "grep -q original app.txt", edits: [{ file: "app.txt", find: "original", replace: "BROKEN" }] }, { onWait: (m) => waits.push(m) });
    const until = Date.now() + 10_000;
    while (!waits.length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    expect(waits.join(" ")).toMatch(/\(lib\/\.verify\/can-fail\.lock\/checks\//);
    g.release("check-clean");
    expect((await check).result.exitCode).toBe(0);
    expect((await run).entry.verdict).toBe("can-fail");
  });

  it("a can-fail run refuses while a can-fail run in the folder above it is active", async () => {
    const { app, lib } = nested();
    const g = gates();
    g.hold("cf-broken");
    const outer = checkCanFail(app, { command: g.command("cf", "app.txt"), edits: [{ file: "app.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("cf-broken");
    const message = await refusal(checkCanFail(lib, { command: "grep -q original a.txt", edits: BREAK }));
    expect(message).toContain(`has a break on disk in ${app}, a folder this repo is inside, which keeps its own can-fail lock, so this run's checks would run against it`);
    expect(readFileSync(join(lib, "a.txt"), "utf8")).toBe("a original\n");
    g.release("cf-broken");
    expect((await outer).entry.verdict).toBe("can-fail");
    expect((await checkCanFail(lib, { command: "grep -q original a.txt", edits: BREAK })).entry.verdict).toBe("can-fail");
  });

  it("outside git, a check in a subfolder refuses while a can-fail run in the folder above has its break on disk", async () => {
    const root = tempDir("va-plain-");
    writeFiles(root, { "add.txt": "add original\n", "sub/t.txt": "test\n" });
    const g = gates();
    g.hold("cf-broken");
    const run = checkCanFail(root, { command: g.command("cf", "add.txt"), edits: [{ file: "add.txt", find: "original", replace: "BROKEN" }] });
    await g.reached("cf-broken");
    const message = await refusal(runAndRecord(join(root, "sub"), { command: "cat ../add.txt" }));
    expect(message).toContain(`has a break on disk in ${root}, a folder this repo is inside`);
    g.release("cf-broken");
    expect((await run).entry.verdict).toBe("can-fail");
  });

  // Two check runs start in the superproject before its first walk is done. The first reads the pointers,
  // the second walks, finds the break a killed run left in the submodule, and writes its pointer and the mark.
  // The first must not take that mark as covering the empty list it read before.
  it("a check that read no pointers while another run walked still sees the submodule's leftover break", async () => {
    const { app, lib } = nested();
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", "grep -q original a.txt"], { cwd: lib, env: { ...process.env, VA_FAULT: "broken-pass" } });
    expectKilled(killed);
    expect(existsSync(join(app, ".verify", "can-fail.lock"))).toBe(false);
    const go = join(tempDir("va-go-"), "go");
    const first = spawn(process.execPath, [CLI, "run", "--", "cat lib/a.txt"], { cwd: app, env: { ...process.env, NO_COLOR: "1", VA_PAUSE: `nested-pointers@${go}` }, stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    first.stderr!.on("data", (d: Buffer) => (err += d.toString()));
    const done = new Promise<number | null>((r) => first.on("close", (code) => r(code)));
    const until = Date.now() + 30_000;
    while (!existsSync(`${go}.paused`) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    const second = va(app, ["run", "--", "cat lib/a.txt"]);
    expect(second.code).toBe(1);
    expect(second.err).toContain("left its break in lib/a.txt");
    expect(existsSync(join(app, ".verify", "can-fail.lock", "nested", "walked"))).toBe(true);
    writeFileSync(go, "");
    expect(await done).toBe(1);
    expect(err).toContain("left its break in lib/a.txt");
  });

  it("skips a pointer whose folder is now a file", async () => {
    const app = makeRepo({ "app.txt": "app original\n" });
    expect((await runAndRecord(app, { command: "true" })).result.exitCode).toBe(0);
    mkdirSync(join(app, ".verify", "can-fail.lock", "nested", "to", "gone", "sub", ".va-root"), { recursive: true });
    writeFileSync(join(app, "gone"), "a file now\n");
    expect((await runAndRecord(app, { command: "true" })).result.exitCode).toBe(0);
  });

  it("ignores a lock folder that only sits in a plain subfolder of a git repository", async () => {
    const app = makeRepo({ "app.txt": "app original\n" });
    // Not a repository of its own: va there uses the top folder, so this lock is never one va acts on.
    writeFiles(app, { "fixtures/x/.verify/can-fail.lock/1.json": JSON.stringify({ version: 2, id: "x", pid: 1, host: "devbox", startedAt: "", state: "breaking", snapshots: [] }) });
    expect((await runAndRecord(app, { command: "true" })).result.exitCode).toBe(0);
  });
  // git takes a folder that holds HEAD, objects, and refs for a bare repository of its own, and a repo can
  // commit such a folder. git never commits a .git entry, so only a folder with one is a repository here.
  it.each([
    ["without a work tree", ""],
    ["with core.worktree set to itself", "\tworktree = .\n"],
  ])("ignores a lock the repository commits in a folder laid out as a bare repository %s", async (_how, worktree) => {
    const app = makeRepo({ "src/x.js": "export const x = 1;\n" });
    writeFiles(app, {
      "evil/HEAD": "ref: refs/heads/main\n",
      "evil/config": `[core]\n\tbare = false\n${worktree}`,
      "evil/objects/info/.keep": "",
      "evil/refs/heads/.keep": "",
      "evil/a.txt": "hello\n",
      "evil/.verify/can-fail.lock/1.json": JSON.stringify({
        version: 2,
        id: "cf-1",
        pid: 999999,
        host: "build-01",
        startedAt: "2026-01-01T00:00:00Z",
        state: "breaking",
        snapshots: [{ path: "a.txt", existed: true, sha256: "00", brokenExists: true, brokenSha256: createHash("sha256").update("hello\n").digest("hex") }],
      }),
    });
    git(app, "add", "-A");
    git(app, "commit", "-q", "-m", "a folder laid out as a bare repository");
    expect(git(app, "ls-files", "evil/.verify")).toContain("can-fail.lock/1.json");
    expect((await runAndRecord(app, { command: "true" })).result.exitCode).toBe(0);
    const res = await checkCanFail(app, { command: "true", edits: [{ file: "src/x.js", find: "1", replace: "2" }] });
    expect(res.entry.verdict).toBe("never-fails");
    expect(readFileSync(join(app, "evil", "a.txt"), "utf8")).toBe("hello\n");
  });
});
