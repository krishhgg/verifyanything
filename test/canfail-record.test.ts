import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// Writes <dir>/<pass> when it starts, waits while <dir>/<pass>-hold exists, and fails when a.txt holds the break.
const GATE = `
const fs = require("node:fs"), path = require("node:path");
const dir = process.argv[2];
const pass = fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? "broken" : "clean";
fs.writeFileSync(path.join(dir, pass), "");
const until = Date.now() + 30000;
while (fs.existsSync(path.join(dir, pass + "-hold")) && Date.now() < until) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
process.exit(fs.readFileSync("a.txt", "utf8").includes("BROKEN") ? 1 : 0);
`;

async function reached(file: string): Promise<void> {
  const until = Date.now() + 30_000;
  while (!existsSync(file)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

describe("the fail-first record", () => {
  it("is not stored on a command that changed while can-fail ran the old one", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const dir = tempDir("va-gate-");
    writeFileSync(join(dir, "gate.cjs"), GATE);
    const command = `node "${join(dir, "gate.cjs")}" "${dir}"`;
    upsertCheck(repo, { id: "a", lane: "unit", command });
    // Held in the unbroken pass: registering refuses while a break is on disk, so the change comes first.
    writeFileSync(join(dir, "clean-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await reached(join(dir, "clean"));
    // Another agent changes the check's command while the old one runs.
    upsertCheck(repo, { id: "a", lane: "unit", command: "true" });
    rmSync(join(dir, "clean-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    const check = loadRegistry(repo).checks[0]!;
    expect(check.command).toBe("true");
    expect(check.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/The check's command or expect changed, it was switched between a repro check and a regular one, or it was removed, while this ran, so the proof was not recorded\. Rerun can-fail on the check as it is now\./);
  });

  function gated(files: Record<string, string> = {}): { repo: string; dir: string; command: string } {
    const repo = makeRepo({ "a.txt": "a original\n", ...files });
    const dir = tempDir("va-gate-");
    writeFileSync(join(dir, "gate.cjs"), GATE);
    return { repo, dir, command: `node "${join(dir, "gate.cjs")}" "${dir}"` };
  }
  const BREAK = [{ file: "a.txt", find: "original", replace: "BROKEN" }];

  it("is not stored on a check that became a repro check while can-fail ran", async () => {
    const { repo, dir, command } = gated();
    upsertCheck(repo, { id: "a", lane: "unit", command });
    writeFileSync(join(dir, "clean-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK });
    await reached(join(dir, "clean"));
    upsertCheck(repo, { id: "a", lane: "unit", command, reproduces: "bug 1: a.txt says BROKEN" });
    rmSync(join(dir, "clean-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/proof was not recorded/);
  });

  // The gate, with a failure message for expect to match on the break.
  const failing = (command: string): string => `${command} || node -e "console.error('AssertionError: a.txt holds the break'); process.exit(1)"`;

  it("is not stored on a check whose expect changed while can-fail ran", async () => {
    const { repo, dir, command } = gated();
    upsertCheck(repo, { id: "a", lane: "unit", command: failing(command), expect: "AssertionError" });
    writeFileSync(join(dir, "clean-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK });
    await reached(join(dir, "clean"));
    // Another agent registers the check again, now looking for another failure.
    upsertCheck(repo, { id: "a", lane: "unit", command: failing(command), expect: "TypeError" });
    rmSync(join(dir, "clean-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    const check = loadRegistry(repo).checks[0]!;
    expect(check.expect).toBe("TypeError");
    expect(check.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/The check's command or expect changed, it was switched between a repro check and a regular one, or it was removed, while this ran, so the proof was not recorded\./);
  });

  it("is stored when the check is registered again with the expect the run judged by", async () => {
    const { repo, dir, command } = gated();
    upsertCheck(repo, { id: "a", lane: "unit", command: failing(command) });
    writeFileSync(join(dir, "clean-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK, expect: "AssertionError" });
    await reached(join(dir, "clean"));
    upsertCheck(repo, { id: "a", lane: "unit", command: failing(command), expect: "AssertionError" });
    rmSync(join(dir, "clean-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst?.expect).toBe("AssertionError");
  });

  it("pins the content the unbroken run saw, so drift calls it older code after a covered file changes mid-run", async () => {
    const { repo, dir, command } = gated({ "b.txt": "b\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command, covers: ["a.txt", "b.txt"] });
    writeFileSync(join(dir, "broken-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK });
    await reached(join(dir, "broken"));
    writeFileSync(join(repo, "b.txt"), "b changed\n");
    rmSync(join(dir, "broken-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeDefined();
    expect(verificationDrift(repo).checks[0]!.failFirstOn).toBe("older-code");
    expect(res.explanation).toMatch(/Covered files changed while this ran/);
  });

  it("is not stored when a covered file changed during the unbroken run", async () => {
    const { repo, dir, command } = gated({ "b.txt": "b\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command, covers: ["a.txt", "b.txt"] });
    writeFileSync(join(dir, "clean-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK });
    await reached(join(dir, "clean"));
    writeFileSync(join(repo, "b.txt"), "b changed\n");
    rmSync(join(dir, "clean-hold"));
    const res = await proof;
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/b\.txt changed while the unbroken run ran/);
  });

  it("is not stored for a check that fails because an earlier run left state behind", async () => {
    // Signs up "ann" in a store outside the repo; a second sign-up fails. The break changes only a comment.
    const repo = makeRepo({ "src/add.js": "// adds two numbers\nexports.add = (a, b) => a + b;\n" });
    const db = join(tempDir("va-db-"), "db.json");
    const side = tempDir("va-signup-");
    writeFileSync(
      join(side, "signup.cjs"),
      `const fs = require("fs"); const users = fs.existsSync(${JSON.stringify(db)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(db)})) : [];
if (users.includes("ann")) { console.error("AssertionError: sign-up failed: ann already exists"); process.exit(1); }
users.push("ann"); fs.writeFileSync(${JSON.stringify(db)}, JSON.stringify(users));`,
    );
    upsertCheck(repo, { id: "signup", lane: "e2e", command: `node ${join(side, "signup.cjs")}`, expect: "AssertionError" });
    const res = await checkCanFail(repo, { checkId: "signup", edits: [{ file: "src/add.js", find: "// adds two numbers", replace: "// adds 2 numbers" }] });
    expect(res.entry.verdict).toBe("flaky");
    expect(res.explanation).toMatch(/failed again on the restored code/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(JSON.parse(readFileSync(db, "utf8"))).toEqual(["ann"]);
  });

  it("is not stored for a repro check that passes on the restored code because the fix's run left state behind, and the report says it passed", async () => {
    // Fails on the bug until a state file exists; the run with the fix writes that file.
    const repo = makeRepo({ "f.txt": "BUG\n" });
    const state = join(tempDir("va-state-"), "state").replace(/\\/g, "/");
    const command = `node -e "const fs=require('node:fs'); if(fs.existsSync('${state}')) process.exit(0); if(fs.readFileSync('f.txt','utf8').includes('FIXED')){fs.writeFileSync('${state}',''); process.exit(0);} console.error('bug: f.txt says BUG'); process.exit(1)"`;
    upsertCheck(repo, { id: "repro", lane: "unit", command, reproduces: "f.txt says BUG" });
    const res = await checkCanFail(repo, { checkId: "repro", edits: [{ file: "f.txt", find: "BUG", replace: "FIXED" }], description: "f.txt is fixed" });
    expect(res.entry.verdict).toBe("flaky");
    expect(res.explanation).toMatch(/then passed on the restored code too/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/`repro` depends on state an earlier run left behind\.\*\* It passed when f\.txt is fixed, and again on the restored code\./);
  });
});

// A can-fail run lasts as long as its passes, and another agent can commit or change files meanwhile. The
// entry is evidence for the code the unbroken runs ran on, as a va run entry is, not the code when it is written.
describe("the code a can-fail entry is filed under", () => {
  it("is the commit the unbroken run started on, when HEAD moves while the run goes on", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n", ".gitignore": ".verify/\n" });
    const start = git(repo, "rev-parse", "HEAD");
    // Passes and commits on the unbroken code; fails before committing on the break.
    const command = "grep -q ok a.txt && git -c user.name=t -c user.email=t@t commit -q --allow-empty -m moved";
    upsertCheck(repo, { id: "a", lane: "unit", command, covers: ["a.txt"] });
    const res = await checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "ok", replace: "no" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(start);
    expect(res.entry.head).toBe(start);
    expect(loadRegistry(repo).checks[0]!.failFirst?.commit).toBe(start);
  });

  it("keeps the uncommitted changes the unbroken run started on, when they are committed while the run goes on", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n", "b.txt": "b\n", ".gitignore": ".verify/\n" });
    writeFileSync(join(repo, "b.txt"), "b edited\n");
    const command = `node -e "if(!require('node:fs').readFileSync('a.txt','utf8').includes('ok')) process.exit(1); require('node:child_process').spawnSync('git',['-c','user.name=t','-c','user.email=t@t','commit','-qam','moved'],{stdio:'ignore'})"`;
    const res = await checkCanFail(repo, { command, edits: [{ file: "a.txt", find: "ok", replace: "no" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(res.entry).toMatchObject({ dirty: 1 });
    expect(res.entry.changes).toMatch(/^sha256:/);
  });
});

// The explanation puts the break and the bug in its own sentences. Text an agent passes with a capital
// letter and a closing period must not leave "when Replaced ok.." mid-sentence. The report already does this.
describe("the can-fail explanation", () => {
  it("lowers the break's first letter and drops its period mid-sentence", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "grep -q ok a.txt" });
    const res = await checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "ok", replace: "no" }], description: "Replaced ok with no." });
    expect(res.explanation).toMatch(/^The check passes on the current code and fails when replaced ok with no\. It can catch this break\./);
    expect(res.explanation).not.toMatch(/\.\./);
  });

  it("keeps one period after the fix and the bug in a repro check's sentences", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n" });
    upsertCheck(repo, { id: "r", lane: "unit", command: "grep -q no a.txt", reproduces: "The file says ok." });
    const fixed = await checkCanFail(repo, { checkId: "r", edits: [{ file: "a.txt", find: "ok", replace: "no" }], description: "Wrote no." });
    expect(fixed.explanation).toMatch(/^The check fails on the current code and passes when wrote no\. It reproduces the bug: The file says ok\. /);
    const notFixed = await checkCanFail(repo, { checkId: "r", edits: [{ file: "a.txt", find: "ok", replace: "yes" }], description: "Wrote yes." });
    expect(notFixed.explanation).toMatch(/^The check fails on the current code and still fails when wrote yes\. The fix is incomplete/);
    for (const res of [fixed, notFixed]) expect(res.explanation).not.toMatch(/\.\./);
  });

  it("keeps a break that starts with an acronym as written", async () => {
    const repo = makeRepo({ "a.txt": "a ok\n" });
    upsertCheck(repo, { id: "a", lane: "unit", command: "grep -q ok a.txt" });
    const res = await checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "ok", replace: "no" }], description: "URL parser drops the port." });
    expect(res.explanation).toMatch(/fails when URL parser drops the port\. It can catch this break\./);
  });
});
