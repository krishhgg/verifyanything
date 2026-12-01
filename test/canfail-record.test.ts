import { afterAll, describe, expect, it } from "vitest";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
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
    expect(res.explanation).toMatch(/The check's command changed, or the check was removed, while this ran, so the proof was not recorded\. Rerun can-fail on the check as it is now\./);
  });
});
