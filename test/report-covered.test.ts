// Writing AGENTS.md, CLAUDE.md, or the verify skill after the proofs, as the skill's hand-off does, changes
// only notes for agents, which no result counts unless the check covers them (src/core/freshness.ts), so the
// report must not tell the agent to prove everything again. A covered file that changes still counts.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { planPublish } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const REPO = {
  "lib/math.js": "exports.add = (a, b) => a + b;\n",
  "test/math.test.js": "const t=require('node:test');const a=require('node:assert');const {add}=require('../lib/math');t('adds',()=>a.strictEqual(add(2,3),5,'add is wrong'));\n",
};

async function proven(): Promise<string> {
  const repo = makeRepo(REPO);
  upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test test/math.test.js", covers: ["lib/**", "test/**"] });
  const proof = await checkCanFail(repo, { checkId: "unit", edits: [{ file: "lib/math.js", find: "a + b", replace: "a - b" }], expect: "add is wrong" });
  expect(proof.entry.verdict).toBe("can-fail");
  await runAndRecord(repo, { checkId: "unit" });
  return repo;
}

describe("a result on a registered check", () => {
  it("stays on this code when only files the check does not cover changed after it, as va checks says", async () => {
    const repo = await proven();
    writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    expect(verificationDrift(repo).checks.find((c) => c.id === "unit")).toMatchObject({ failFirst: "seen", failFirstOn: "current-code" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("- `unit` passes on this code and fails when edited lib/math.js (`lib/math.js`).");
    expect(md).toContain("| unit: `node --test test/math.test.js` | pass |");
    expect(md).not.toMatch(/Rerun|Prove it again|other code/);
  });

  it("is from other code once a covered file people write under .verify/ changes, as va checks reads it", async () => {
    const repo = makeRepo({ ...REPO, ".verify/PROMISES.md": "| promise |\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node --test test/math.test.js", covers: ["lib/**", "test/**", ".verify/PROMISES.md"] });
    await runAndRecord(repo, { checkId: "unit" });
    expect(buildReport(repo).markdown).not.toMatch(/Rerun/);
    writeFileSync(join(repo, ".verify/PROMISES.md"), "| promise | changed |\n");
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `unit`. Rerun them on this code.");
  });

  it("is from other code once a covered file changes", async () => {
    const repo = await proven();
    writeFileSync(join(repo, "lib/math.js"), "exports.add = (a, b) => b + a;\n");
    const md = buildReport(repo).markdown;
    expect(md).toContain("Uncommitted files changed after these ran: `unit` and `unit` fail-first. Rerun them on this code.");
    expect(md).toContain("but that proof ran on other code. Prove it again on this code.");
  });

  it("is not filed under the covered files a check left behind when it changed them while it ran", async () => {
    const repo = makeRepo({ "state.txt": "bad\n" });
    upsertCheck(repo, { id: "state", lane: "unit", command: "grep -q good state.txt && git checkout -q -- state.txt", covers: ["state.txt"] });
    writeFileSync(join(repo, "state.txt"), "good\n");
    await runAndRecord(repo, { checkId: "state" });
    // The check passed on "good", then put back the committed "bad".
    expect(readFileSync(join(repo, "state.txt"), "utf8")).toBe("bad\n");
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `state`. Rerun them on this code.");
  });

  it("sees uncommitted changes inside a covered submodule", async () => {
    const sub = makeRepo({ "state.txt": "good\n" });
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    git(repo, "commit", "-q", "-m", "add sub");
    upsertCheck(repo, { id: "sub", lane: "unit", command: "grep -q good sub/state.txt", covers: ["sub"] });
    await runAndRecord(repo, { checkId: "sub" });
    expect(buildReport(repo).markdown).not.toMatch(/Rerun/);
    writeFileSync(join(repo, "sub", "state.txt"), "bad\n");
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `sub`. Rerun them on this code.");
  });

  it("shows a newer failure that wrote a file outside the check's covers, not the older pass", async () => {
    const repo = makeRepo({ "src/a.js": "a\n" });
    upsertCheck(repo, { id: "unit", lane: "unit", command: `sh -c 'if [ -n "$FAIL" ]; then echo out > result.txt; exit 1; fi'`, covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "unit" });
    await runAndRecord(repo, { checkId: "unit", env: { ...process.env, FAIL: "1" } });
    expect(buildReport(repo).markdown).toMatch(/\| unit: `.*` \| \*\*FAIL\*\* \(exit 1\)/);
  });

  it("compares the whole tree when the covers match no file, as sub/** matches only a submodule's gitlink", async () => {
    const sub = makeRepo({ "state.txt": "good\n" });
    const repo = makeRepo({ "a.txt": "a\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "sub");
    git(repo, "commit", "-q", "-m", "add sub");
    upsertCheck(repo, { id: "sub", lane: "unit", command: "grep -q good sub/state.txt", covers: ["sub/**"] });
    await runAndRecord(repo, { checkId: "sub" });
    writeFileSync(join(repo, "sub", "state.txt"), "bad\n");
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `sub`. Rerun them on this code.");
  });

  it("still renders when a cover in the registry is one va would refuse", async () => {
    const repo = await proven();
    const reg = JSON.parse(readFileSync(join(repo, ".verify/checks.json"), "utf8")) as { checks: { covers: string[] }[] };
    reg.checks[0]!.covers = ["a".repeat(4097)];
    writeFileSync(join(repo, ".verify/checks.json"), JSON.stringify(reg));
    expect(buildReport(repo).markdown).toContain("| unit: `node --test test/math.test.js` | pass |");
  });

  it("still renders when the registry holds an entry that is not a check", async () => {
    const repo = await proven();
    writeFileSync(join(repo, ".verify/checks.json"), '{"version":1,"checks":[null]}\n');
    expect(buildReport(repo).markdown).toContain("| unit: `node --test test/math.test.js` | pass |");
  });

  it("keeps the same answer in the closed run's report and in the report publish pushes", async () => {
    const repo = await proven();
    fakeGitHub(repo);
    writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
    const closed = buildReport(repo, { close: true });
    expect(closed.markdown).not.toMatch(/Rerun|Prove it again/);
    const plan = planPublish(repo);
    expect(plan.runId).toBe(closed.run.runId);
    // The plan renders REPORT.md from the closed run, which keeps the covered files it named at close.
    writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    expect(buildReport(repo, { runId: closed.run.runId }).markdown).toBe(closed.markdown);
    expect(readFileSync(join(closed.run.dir, "REPORT.md"), "utf8")).not.toMatch(/Rerun|Prove it again/);
  });
});
