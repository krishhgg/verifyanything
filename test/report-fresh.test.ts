// The report vouches for a result only while it still describes the code: the same check, on the same
// files. These are the cases the rule in src/core/freshness.ts was written against; the property test in
// report-fresh-model.test.ts compares the rule with a model over generated histories.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

/** The paragraph under "## Verification", line by line. */
const header = (md: string): string[] => md.split("\n\n")[1]!.split("\n");

const SRC = {
  "src/a.js": "module.exports = 1;\n",
  "test.js": 'if (require("./src/a.js") !== 1) { console.error("bad"); process.exit(1); }\n',
};

describe("a check registered again with another command", () => {
  it("does not credit the old command's fail-first proof to the new command", async () => {
    const repo = makeRepo(SRC);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node test.js", covers: ["src/**"] });
    const proof = await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/a.js", find: "= 1", replace: "= 2" }], description: "src/a.js exports 2" });
    expect(proof.entry.verdict).toBe("can-fail");
    upsertCheck(repo, { id: "unit", lane: "unit", command: "sh -c 'node test.js || true'", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "unit" });
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("`unit` passes on this code and fails when");
    expect(md).toContain("- `unit` fails when src/a.js exports 2 (`src/a.js`), but that proof is for another command or expect than the check has now. Prove it again.");
    expect(header(md)[1]).toBe("Recorded for the check before its command or expect changed: `unit` fail-first. They do not count for the check as registered now.");
  });

  it("keeps the old command's failure on this code in its own row, not folded into the new command's pass", async () => {
    const repo = makeRepo(SRC);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node test.js", covers: ["src/**"] });
    writeFileSync(join(repo, "src/a.js"), "module.exports = 2;\n");
    expect((await runAndRecord(repo, { checkId: "unit" })).result.passed).toBe(false);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "sh -c 'node test.js || true'", covers: ["src/**"] });
    expect((await runAndRecord(repo, { checkId: "unit" })).result.passed).toBe(true);
    const md = buildReport(repo).markdown;
    expect(md).toContain("| unit: `node test.js` | **FAIL** (exit 1) |");
    expect(md).toMatch(/\| unit: `sh -c 'node test\.js \\\|\\\| true'` \| pass \|/);
    expect(md).not.toContain("runs, latest shown");
    expect(header(md)[1]).toBe("Recorded for the check before its command or expect changed: `unit` (`node test.js`). They do not count for the check as registered now.");
  });
});

describe("a registered check's result after a file outside its covers changes", () => {
  const ADD = {
    "src/add.mjs": "export function add(a,b){return a+b}\n",
    "test.mjs": 'import {add} from "./src/add.mjs"; if (add(2,3)!==5){console.error("FAIL add wrong"); process.exit(1)} console.log("ok")\n',
    "package.json": '{"type":"module"}\n',
  };

  it("is from other files once the check's own test file changes, uncommitted or committed", async () => {
    const repo = makeRepo(ADD);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { command: "node test.mjs", name: "plain" });
    writeFileSync(join(repo, "test.mjs"), ADD["test.mjs"].replace("!==5", "!==6"));
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t1` and `plain`. Rerun them on this code.");
    const before = git(repo, "rev-parse", "HEAD");
    git(repo, "commit", "-qam", "change the test");
    expect(header(buildReport(repo).markdown)[1]).toBe(`Recorded on another commit: \`t1\` and \`plain\` on \`${before.slice(0, 10)}\`.`);
  });

  it("stays on this code after a commit that changes no file, and after a squash that keeps the same files", async () => {
    const repo = makeRepo(ADD);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t1" });
    git(repo, "commit", "-q", "--allow-empty", "-m", "nothing");
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
    const squashed = git(repo, "commit-tree", "HEAD^{tree}", "-m", "squash");
    git(repo, "update-ref", "refs/heads/main", squashed);
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
  });

  it("stays on this code when only notes for agents changed, unless the check covers them", async () => {
    const repo = makeRepo(ADD);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    upsertCheck(repo, { id: "t2", lane: "unit", command: "node test.mjs", covers: ["src/**", "AGENTS.md"] });
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { checkId: "t2" });
    writeFileSync(join(repo, "AGENTS.md"), "# Rules\n");
    writeFileSync(join(repo, "CLAUDE.md"), "@AGENTS.md\n");
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t2`. Rerun them on this code.");
  });

  it("is from other files once a script under a skills folder changes, while a skill's Markdown stays a note", async () => {
    for (const dir of [".agents/skills/check", ".claude/skills/check"]) {
      const repo = makeRepo({ ...ADD, [`${dir}/SKILL.md`]: "# Check\n", [`${dir}/run.sh`]: "node test.mjs\n" });
      upsertCheck(repo, { id: "t1", lane: "unit", command: `sh ${dir}/run.sh`, covers: ["src/**"] });
      await runAndRecord(repo, { checkId: "t1" });
      writeFileSync(join(repo, dir, "SKILL.md"), "# Check, reworded\n");
      expect(header(buildReport(repo).markdown)).toHaveLength(1);
      writeFileSync(join(repo, dir, "run.sh"), "exit 0\n");
      expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t1`. Rerun them on this code.");
    }
  });
});

describe("a repository with no commits", () => {
  it("does not say a result was recorded on top of a commit", async () => {
    const repo = makeRepo({ "a.js": "console.log(1)\n" }, { git: false });
    git(repo, "init", "-q", "-b", "main");
    upsertCheck(repo, { id: "c1", lane: "unit", command: "node a.js", covers: ["*.js"] });
    await runAndRecord(repo, { checkId: "c1" });
    expect(header(buildReport(repo).markdown)).toEqual([expect.stringMatching(/^No commits yet on `main`, 1 uncommitted file\. Run `/)]);
  });
});
