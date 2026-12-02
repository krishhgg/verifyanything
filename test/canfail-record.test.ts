import { afterAll, describe, expect, it } from "vitest";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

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
    writeFileSync(join(dir, "broken-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }] });
    await reached(join(dir, "broken"));
    // Another agent changes the check's command while the old one runs.
    upsertCheck(repo, { id: "a", lane: "unit", command: "true" });
    rmSync(join(dir, "broken-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    const check = loadRegistry(repo).checks[0]!;
    expect(check.command).toBe("true");
    expect(check.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/The check's command changed, it was switched between a repro check and a regular one, or it was removed, while this ran, so the proof was not recorded\. Rerun can-fail on the check as it is now\./);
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
    writeFileSync(join(dir, "broken-hold"), "");
    const proof = checkCanFail(repo, { checkId: "a", edits: BREAK });
    await reached(join(dir, "broken"));
    upsertCheck(repo, { id: "a", lane: "unit", command, reproduces: "bug 1: a.txt says BROKEN" });
    rmSync(join(dir, "broken-hold"));
    const res = await proof;
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(res.explanation).toMatch(/proof was not recorded/);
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
    const state = join(tempDir("va-state-"), "state");
    const command = `if [ -f ${state} ]; then exit 0; fi; if grep -q FIXED f.txt; then touch ${state}; exit 0; fi; echo "bug: f.txt says BUG" >&2; exit 1`;
    upsertCheck(repo, { id: "repro", lane: "unit", command, reproduces: "f.txt says BUG" });
    const res = await checkCanFail(repo, { checkId: "repro", edits: [{ file: "f.txt", find: "BUG", replace: "FIXED" }], description: "f.txt is fixed" });
    expect(res.entry.verdict).toBe("flaky");
    expect(res.explanation).toMatch(/then passed on the restored code too/);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    const md = buildReport(repo).markdown;
    expect(md).toMatch(/`repro` depends on state an earlier run left behind\.\*\* It passed when f\.txt is fixed, and again on the restored code\./);
  });
});
