// The report vouches for a result only while it still describes the code: the same check, on the same
// files. These are the cases the rule in src/core/freshness.ts was written against; the property test in
// report-fresh-model.test.ts compares the rule with a model over generated histories.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { performAffected } from "../src/core/affected.js";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord, upsertCheck } from "../src/core/checks.js";
import { currentRun } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

/** The paragraph under "## Verification", line by line. */
const header = (md: string): string[] => md.split("\n\n")[1]!.split("\n");

const SRC = {
  "src/a.js": "module.exports = 1;\n",
  "test.js": 'if (require("./src/a.js") !== 1) { console.error("bad"); process.exit(1); }\n',
};

describe("separate attempts on the same files", () => {
  it("keeps a confirmed reproduction when strict verification rejects the bug", async () => {
    const repo = makeRepo(SRC);
    upsertCheck(repo, { id: "unit", command: "node test.js", lane: "unit", covers: ["src/**"], reproduces: "wrong value", expect: "bad" });
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "register reproduction");
    writeFiles(repo, { "src/a.js": "module.exports = 2;\n" });
    const proof = await checkCanFail(repo, {
      checkId: "unit", edits: [{ file: "src/a.js", find: "= 2", replace: "= 1" }], description: "the value returns to 1",
    });
    expect(proof.entry.verdict).toBe("reproduces");
    const result = await performAffected(repo, { base: "HEAD", run: true, strict: true });
    expect(result.issues).toMatchObject([{ code: "reproduction" }]);
    const md = buildReport(repo, { close: true }).markdown;
    expect(md).toContain("### Reproduced bugs");
    expect(md).toContain("Fails on this code and passes when the value returns to 1");
    expect(md).not.toContain("conflicting results on this code");
    expect(md).toMatch(/### Not verified[\s\S]*Strict verification failed.*still reproduces a known bug/);
  });

  it("keeps a failing run visible after a single passing retry, including after close", async () => {
    const repo = makeRepo({
      "retry.cjs": "const fs = require('node:fs'); if (!fs.existsSync('.seen')) { fs.writeFileSync('.seen', '1'); process.exit(1); }\n",
      ".gitignore": ".seen\n.verify/runs/\n",
    });
    const command = "node retry.cjs";
    expect((await runAndRecord(repo, { command })).result.passed).toBe(false);
    git(repo, "commit", "-q", "--allow-empty", "-m", "same files");
    expect((await runAndRecord(repo, { command })).result.passed).toBe(true);
    const closed = buildReport(repo, { close: true });
    expect(closed.markdown).toContain("| `node retry.cjs` | **flaky** (passed 1 of 2 across 2 runs)");
    expect(buildReport(repo, { runId: closed.run.runId }).markdown).toBe(closed.markdown);
    await runAndRecord(repo, { command });
    expect(buildReport(repo).markdown).toContain("| `node retry.cjs` | pass |");
  });

  it("distinguishes a reproduction from a different failure on the same code", async () => {
    const repo = makeRepo({
      "bug.cjs": "const fs = require('node:fs'); console.error(fs.existsSync('.seen') ? 'missing item' : 'offline'); fs.writeFileSync('.seen', '1'); process.exit(1);\n",
      ".gitignore": ".seen\n.verify/runs/\n",
    });
    upsertCheck(repo, { id: "search", command: "node bug.cjs", lane: "unit", covers: ["bug.cjs"], reproduces: "search skips an item", expect: "missing item" });
    await runAndRecord(repo, { checkId: "search" });
    await runAndRecord(repo, { checkId: "search", name: "retry" });
    const md = buildReport(repo).markdown;
    expect(md).toContain("**flaky** (reproduced 1 of 2, passed 0 of 2 across 2 runs)");
    expect(md).not.toContain("### Reproduced bugs");
  });

  it("separates attempts judged against different failure patterns", async () => {
    const repo = makeRepo({ "bug.cjs": "console.error('missing item'); process.exit(1);\n" });
    for (const pattern of ["offline", "missing item"]) {
      upsertCheck(repo, { id: "search", command: "node bug.cjs", lane: "unit", covers: ["bug.cjs"], reproduces: "search skips an item", expect: pattern });
      await runAndRecord(repo, { checkId: "search" });
    }
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("**flaky**");
    expect(md).toContain("### Reproduced bugs");
  });

  it("excludes a stale attempt when only that attempt covered a newly added note", async () => {
    const repo = makeRepo({ "check.cjs": "process.exit(Number(process.env.TEST_EXIT));\n" });
    const check = { id: "unit", lane: "unit" as const, command: "node check.cjs", covers: ["check.cjs"] };
    upsertCheck(repo, check);
    await runAndRecord(repo, { checkId: "unit", env: { TEST_EXIT: "0" } });
    upsertCheck(repo, { ...check, covers: [...check.covers, "AGENTS.md"] });
    await runAndRecord(repo, { checkId: "unit", env: { TEST_EXIT: "1" } });
    writeFiles(repo, { "AGENTS.md": "Run the tests.\n" });
    upsertCheck(repo, check);
    const md = buildReport(repo, { close: true }).markdown;
    expect(md).toContain("| unit: `node check.cjs` | pass |");
    expect(md).not.toContain("**flaky**");
    expect(md).not.toContain("**FAIL**");
  });

  it("keeps a missed expectation visible and reports a later reproduction with a different timeout", async () => {
    const repo = makeRepo({ "bug.cjs": "console.error(process.env.MESSAGE); process.exit(1);\n" });
    upsertCheck(repo, { id: "search", command: "node bug.cjs", lane: "unit", covers: ["bug.cjs"], reproduces: "search skips an item", expect: "missing item" });
    const run = (timeoutSeconds: number, MESSAGE: string) => runAndRecord(repo, { checkId: "search", timeoutSeconds, env: { MESSAGE } });
    await run(10, "missing item");
    const failed = await run(10, "offline");
    expect(failed.notReproduced).toContain("missing item");
    const before = buildReport(repo).markdown;
    expect.soft(before).toContain(failed.notReproduced!);
    expect(before).not.toContain("### Reproduced bugs");
    await run(20, "missing item");
    const after = buildReport(repo).markdown;
    expect(after).toContain("**flaky** (reproduced 1 of 2, passed 0 of 2 across 2 runs) (timeout: 10s)");
    expect(after).toContain("reproduces the bug (timeout: 20s)");
    expect(after).toContain("### Reproduced bugs");
  });

  it("shows the earlier conflict even after a change of timeout or formal bounds", async () => {
    const repo = makeRepo({ "verify.cjs": "process.exit(Number(process.env.TEST_EXIT));\n" });
    const check = { id: "model", command: "node verify.cjs", lane: "formal" as const, covers: ["verify.cjs"] };
    upsertCheck(repo, { ...check, bounds: "two workers" });
    for (const [timeoutSeconds, exit] of [[10, "1"], [10, "0"], [20, "0"]] as const) {
      await runAndRecord(repo, { checkId: "model", timeoutSeconds, env: { TEST_EXIT: exit } });
    }
    upsertCheck(repo, { ...check, bounds: "three workers" });
    await runAndRecord(repo, { checkId: "model", timeoutSeconds: 10, env: { TEST_EXIT: "0" } });
    const md = buildReport(repo).markdown;
    expect(md).toContain("**flaky** (passed 1 of 2 across 2 runs) (bounds: two workers) (timeout: 10s)");
    expect(md).toContain("| pass (bounds: two workers) (timeout: 20s)");
    expect(md).toContain("| pass (bounds: three workers) (timeout: 10s)");
  });

  it("reports differing outcomes without inferring a flake when there is no Git snapshot", async () => {
    const repo = tempDir("va-retry-");
    for (const exit of [1, 0]) {
      writeFiles(repo, { "app.cjs": `process.exit(${exit});\n` });
      await runAndRecord(repo, { command: "node app.cjs" });
    }
    const md = buildReport(repo).markdown;
    expect(md).toContain("**results differ, files unknown** (passed 1 of 2 across 2 runs)");
    expect(md).not.toContain("**flaky**");
  });
});

describe("a check registered again with another command", () => {
  it("does not credit the old command's fail-first proof to the new command", async () => {
    const repo = makeRepo(SRC);
    upsertCheck(repo, { id: "unit", lane: "unit", command: "node test.js", covers: ["src/**"] });
    const proof = await checkCanFail(repo, { checkId: "unit", edits: [{ file: "src/a.js", find: "= 1", replace: "= 2" }], description: "src/a.js exports 2" });
    expect(proof.entry.verdict).toBe("can-fail");
    upsertCheck(repo, { id: "unit", lane: "unit", command: 'node -e "process.exit(0)"', covers: ["src/**"] });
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
    upsertCheck(repo, { id: "unit", lane: "unit", command: 'node -e "process.exit(0)"', covers: ["src/**"] });
    expect((await runAndRecord(repo, { checkId: "unit" })).result.passed).toBe(true);
    const md = buildReport(repo).markdown;
    expect(md).toContain("| unit: `node test.js` | **FAIL** (exit 1) |");
    expect(md).toMatch(/\| unit: `node -e "process\.exit\(0\)"` \| pass \|/);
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

describe("an untracked file that git does not ignore", () => {
  const WRITES = {
    "src/add.mjs": "export function add(a,b){return a+b}\n",
    // The test writes a report beside it, as a test runner, a screenshot step, or a log does.
    "test.mjs": 'import {add} from "./src/add.mjs"; import {mkdirSync, writeFileSync} from "node:fs"; writeFileSync("report.xml", String(Date.now()) + Math.random()); mkdirSync("shots", {recursive: true}); writeFileSync("shots/home.txt", String(Math.random())); if (add(2,3)!==5) process.exit(1)\n',
    "package.json": '{"type":"module"}\n',
  };

  it("does not keep a check from being current when the check itself writes it on every run", async () => {
    const repo = makeRepo(WRITES);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { command: "node test.mjs", name: "plain" });
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
  });

  it("still counts when no command wrote it: a new source file, or an input a test finds by a glob", async () => {
    const repo = makeRepo(WRITES);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    upsertCheck(repo, { id: "t2", lane: "unit", command: "sh -c 'cat fixtures/*.txt'", covers: ["lib/**"] });
    writeFiles(repo, { "fixtures/b.txt": "1\n" });
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { checkId: "t2" });
    expect(header(buildReport(repo).markdown).slice(1)).toEqual(["Recorded with uncommitted changes on top of this commit: `t1` and `t2`."]);
    writeFiles(repo, { "fixtures/b.txt": "2\n" });
    expect(header(buildReport(repo).markdown).slice(1)).toEqual(["Uncommitted files changed after these ran: `t1` and `t2`. Rerun them on this code."]);
    await runAndRecord(repo, { checkId: "t1" });
    await runAndRecord(repo, { checkId: "t2" });
    writeFileSync(join(repo, "src", "new.mjs"), "export const n = 1;\n");
    expect(header(buildReport(repo).markdown).slice(1)).toEqual(["Uncommitted files changed after these ran: `t1` and `t2`. Rerun them on this code."]);
  });

  it("counts a file the covers name, even when it changed while the check ran", async () => {
    const repo = makeRepo(WRITES);
    writeFiles(repo, { "data/in.txt": "1\n" });
    // The command changes its input as it runs, as a person or another agent editing it meanwhile would.
    upsertCheck(repo, { id: "t3", lane: "unit", command: "sh -c 'cat data/in.txt && echo 2 > data/in.txt'", covers: ["data/**"] });
    await runAndRecord(repo, { checkId: "t3" });
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t3`. Rerun them on this code.");
  });

  it("keeps counting a file the covers named when the check ran, after the covers drop it", async () => {
    const repo = makeRepo(WRITES);
    writeFiles(repo, { "data/in.txt": "1\n" });
    const command = "sh -c 'cat data/in.txt && echo 2 > data/in.txt'";
    upsertCheck(repo, { id: "t5", lane: "unit", command, covers: ["data/**"] });
    await runAndRecord(repo, { checkId: "t5" });
    // The same command with narrower covers is the same check, so its result stays in the report.
    upsertCheck(repo, { id: "t5", lane: "unit", command, covers: ["src/**"] });
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t5`. Rerun them on this code.");
    // A note the covers named, edited after they drop it.
    const notes = makeRepo({ ...WRITES, "AGENTS.md": "# notes\n" });
    upsertCheck(notes, { id: "t6", lane: "unit", command: "cat AGENTS.md", covers: ["AGENTS.md"] });
    await runAndRecord(notes, { checkId: "t6" });
    upsertCheck(notes, { id: "t6", lane: "unit", command: "cat AGENTS.md", covers: ["src/**"] });
    writeFiles(notes, { "AGENTS.md": "# notes, edited\n" });
    expect(header(buildReport(notes).markdown)[1]).toBe("Uncommitted files changed after these ran: `t6`. Rerun them on this code.");
  });

  it("counts an untracked file named __proto__", async () => {
    const repo = makeRepo(WRITES);
    writeFileSync(join(repo, "__proto__"), "ok\n");
    upsertCheck(repo, { id: "t4", lane: "unit", command: "grep -qx ok __proto__", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t4" });
    writeFileSync(join(repo, "__proto__"), "no\n");
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t4`. Rerun them on this code.");
  });

  it("counts once it is tracked, like any file", async () => {
    const repo = makeRepo(WRITES);
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t1" });
    git(repo, "add", "report.xml");
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t1`. Rerun them on this code.");
  });
});

describe("a result a va from before fingerprint sums recorded", () => {
  it("stays current while the files are as they were, and goes stale when one changes", async () => {
    const repo = makeRepo({ "src/a.mjs": "export const a = 1;\n", "test.mjs": 'import "./src/a.mjs";\n' });
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.mjs", covers: ["src/**"] });
    await runAndRecord(repo, { checkId: "t1" });
    const dir = join(currentRun(repo).dir, "entries");
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    const { untrackedBlobs: _u, wrote: _w, ...entry } = JSON.parse(readFileSync(file, "utf8"));
    // That va's fingerprint: one sha256 over every file but its state and the notes, in path order.
    const hash = createHash("sha256");
    for (const line of git(repo, "ls-files", "-s").split("\n")) {
      const [, mode, id, path] = /^(\d+) ([0-9a-f]+) \d+\t(.*)$/.exec(line)!;
      hash.update(path!).update(`\0${mode} ${id}\n`);
    }
    writeFileSync(file, JSON.stringify({ ...entry, code: `sha256:${hash.digest("hex")}` }));
    expect(header(buildReport(repo).markdown)).toHaveLength(1);
    writeFiles(repo, { "src/a.mjs": "export const a = 2;\n" });
    expect(header(buildReport(repo).markdown)[1]).toBe("Uncommitted files changed after these ran: `t1`. Rerun them on this code.");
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
