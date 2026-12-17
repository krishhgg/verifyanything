import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { checkCanFail, loadCrash, recoverInterruptedBreak } from "../src/core/canFail.js";
import { getCheck, upsertCheck } from "../src/core/checks.js";
import { formatRecovery } from "../src/format.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

// main has no century rules and no test for them. The branch "fix" adds both, committed.
function fixBranch(): string {
  const base: Record<string, string> = { ...LEAP_REPO, "src/leap.js": "export function isLeapYear(year) {\n  return year % 4 === 0;\n}\n" };
  delete base["test/leap.test.js"];
  const repo = makeRepo({ ...base, "test/smoke.test.js": "import { test } from 'node:test';\ntest('smoke', () => {});\n" });
  git(repo, "checkout", "-q", "-b", "fix");
  writeFiles(repo, { "src/leap.js": LEAP_REPO["src/leap.js"]!, "test/leap.test.js": LEAP_REPO["test/leap.test.js"]! });
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix");
  return repo;
}

describe("can-fail --against", () => {
  it("leaves untracked files in place during the broken run", async () => {
    const repo = fixBranch();
    writeFileSync(join(repo, "scratch.txt"), "notes\n");
    const seen = join(tempDir("va-seen-"), "seen");
    const command = `node -e "require('fs').appendFileSync(process.argv[1], require('fs').existsSync('scratch.txt') ? 'yes\\n' : 'no\\n')" ${seen} && npm test`;
    const res = await checkCanFail(repo, { command, againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    // Unbroken, broken, and unbroken again after the restore.
    expect(readFileSync(seen, "utf8")).toBe("yes\nyes\nyes\n");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("works beside an untracked symlink that points outside the repo, like node_modules in a worktree", async () => {
    const repo = fixBranch();
    const outside = tempDir("va-modules-");
    mkdirSync(join(outside, "pkg"));
    symlinkSync(outside, join(repo, "node_modules"));
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("lists untracked product files as not touched, with a hint to commit or stage them", async () => {
    const repo = fixBranch();
    writeFiles(repo, { "src/new-rule.js": "export const x = 1;\n", "test/new-rule.test.js": "import { test } from 'node:test';\ntest('x', () => {});\n" });
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.untracked).toEqual(["src/new-rule.js"]);
    expect(res.explanation).toMatch(/Not touched: src\/new-rule\.js \(untracked\)\. If it is part of the change, commit or stage it \(git add\) and rerun\./);
  });

  it("removes a staged new product file for the broken run and brings it back after", async () => {
    const repo = fixBranch();
    writeFiles(repo, { "src/helper.js": "export const y = 2;\n" });
    git(repo, "add", "src/helper.js");
    const res = await checkCanFail(repo, { command: "npm test", againstRef: "main" });
    expect(res.entry.brokenFiles).toEqual(["src/helper.js", "src/leap.js"]);
    expect(readFileSync(join(repo, "src/helper.js"), "utf8")).toBe("export const y = 2;\n");
  });

  // The branch adds an npm script for a new test that asserts nothing. Putting package.json back to main
  // removes the script, so the broken run fails with "Missing script" and never runs the test.
  function scriptBranch(fixToo: boolean): string {
    const repo = makeRepo({
      "package.json": JSON.stringify({ name: "r", private: true, scripts: { test: "node test/add.test.js" } }),
      "src/add.js": "exports.add = (a, b) => a + b;\n",
      "test/add.test.js": "if (require('../src/add').add(1, 2) !== 3) process.exit(1);\n",
    });
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(repo, {
      "package.json": JSON.stringify({ name: "r", private: true, scripts: { test: "node test/add.test.js", "test:mul": "node test/mul.test.js" } }),
      "test/mul.test.js": "console.log('mul ok');\n",
      ...(fixToo ? { "src/add.js": "exports.add = (a, b) => a + b;\nexports.mul = (a, b) => a * b;\n" } : {}),
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add mul");
    return repo;
  }

  it("keeps package.json, so a test that asserts nothing is not seen failing for a missing npm script", async () => {
    const repo = scriptBranch(true);
    upsertCheck(repo, { id: "mul", lane: "unit", command: "npm run test:mul" });
    const res = await checkCanFail(repo, { checkId: "mul", againstRef: "main" });
    expect(res.entry.brokenFiles).toEqual(["src/add.js"]);
    expect(res.entry.verdict).toBe("never-fails");
    expect(res.explanation).toMatch(/Kept as they are now, since they hold dependencies or test settings: package\.json\./);
    expect(getCheck(repo, "mul").failFirst).toBeUndefined();
  });

  it("has nothing to put back when only package.json and tests changed", async () => {
    const repo = scriptBranch(false);
    upsertCheck(repo, { id: "mul", lane: "unit", command: "npm run test:mul" });
    await expect(checkCanFail(repo, { checkId: "mul", againstRef: "main" })).rejects.toThrow(/Nothing to put back/);
    expect(getCheck(repo, "mul").failFirst).toBeUndefined();
  });

  it("puts package.json back when keep names its own globs", async () => {
    const repo = scriptBranch(true);
    const res = await checkCanFail(repo, { command: "npm run test:mul", againstRef: "main", keep: ["test/**"] });
    expect(res.entry.brokenFiles).toEqual(["package.json", "src/add.js"]);
    expect(res.entry.crash).toMatch(/Missing script: "test:mul"/);
  });
});

// .verify/ is va's own state: the check registry, its proofs, and the evidence. A break must never put it
// back to the base, whatever keep globs the person passes, or the broken run sees no checks.json and a
// check registered meanwhile is all checks.json holds afterwards.
describe("can-fail --against with keep globs of your own", () => {
  it("leaves .verify as it is during the broken run", async () => {
    const repo = fixBranch();
    upsertCheck(repo, { id: "leap", lane: "unit", command: "npm test", covers: ["src/**"] });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "register");
    const seen = join(tempDir("va-seen-"), "seen");
    const command = `node -e "require('fs').appendFileSync(process.argv[1], require('fs').existsSync('.verify/checks.json') ? 'present\\n' : 'MISSING\\n')" ${seen} && npm test`;
    const res = await checkCanFail(repo, { command, againstRef: "main", keep: ["test/**"] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
    expect(readFileSync(seen, "utf8")).toBe("present\npresent\npresent\n");
    expect(getCheck(repo, "leap").command).toBe("npm test");
  });
});

// A break that creates a file in a folder that does not exist makes the folder. git status shows nothing
// for an empty folder, but Python imports it as a namespace package and plugin loaders list it.
describe("folders a break creates", () => {
  it("are removed with the file after the restore", async () => {
    const repo = fixBranch();
    const patch = ["--- /dev/null", "+++ b/src/plugins/extra/x.js", "@@ -0,0 +1 @@", "+module.exports = 1;", ""].join("\n");
    const res = await checkCanFail(repo, { command: "test ! -e src/plugins/extra/x.js", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(existsSync(join(repo, "src", "plugins"))).toBe(false);
  });

  it("are removed after --against brings back a folder the branch deleted", async () => {
    const repo = fixBranch();
    git(repo, "checkout", "-q", "main");
    writeFiles(repo, { "src/old/legacy.js": "module.exports = 'old';\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "legacy");
    git(repo, "checkout", "-q", "fix");
    git(repo, "merge", "-q", "--no-edit", "main");
    git(repo, "rm", "-q", "-r", "src/old");
    git(repo, "commit", "-q", "-m", "drop legacy");
    const res = await checkCanFail(repo, { command: "test ! -e src/old && npm test", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(existsSync(join(repo, "src", "old"))).toBe(false);
  });

  it("are kept when something else was put in them meanwhile", async () => {
    const repo = fixBranch();
    const patch = ["--- /dev/null", "+++ b/src/plugins/x.js", "@@ -0,0 +1 @@", "+module.exports = 1;", ""].join("\n");
    const command = `node -e "const fs=require('node:fs'); if(fs.existsSync('src/plugins/x.js')){fs.writeFileSync('src/plugins/notes.txt','mine\\n'); process.exit(1);}"`;
    const res = await checkCanFail(repo, { command, patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(existsSync(join(repo, "src", "plugins", "x.js"))).toBe(false);
    expect(readFileSync(join(repo, "src", "plugins", "notes.txt"), "utf8")).toBe("mine\n");
  });
});

// The base lacks add3, so the test cannot even link there: that shows nothing about the bug fix.
describe.skipIf(spawnSync("cc", ["--version"], { stdio: "ignore" }).status !== 0)("can-fail --against on a C check", () => {
  it("counts a link error on the base as the wrong reason and records no proof", async () => {
    const repo = makeRepo({ "lib.c": "int add(int a, int b) { return a + b; }\n", "tests/t.c": '#include <stdio.h>\nint main(void) { printf("PASS\\n"); return 0; }\n', ".gitignore": "t\n" });
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(repo, {
      "lib.c": "int add(int a, int b) { return a + b; }\nint add3(int a, int b, int c) { return a + b + c; }\n",
      "tests/t.c": '#include <stdio.h>\nint add3(int, int, int);\nint main(void) { if (add3(1, 2, 3) != 6) { printf("FAIL\\n"); return 1; } printf("PASS\\n"); return 0; }\n',
    });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "add add3");
    upsertCheck(repo, { id: "t", lane: "unit", command: `cc -o t tests/t.c lib.c && ${process.platform === "win32" ? ".\\t" : "./t"}`, covers: ["lib.c"] });
    const res = await checkCanFail(repo, { checkId: "t", againstRef: "main" });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.entry.crash).toMatch(/undefined reference to `add3'|Undefined symbols|undefined symbol/);
    expect(getCheck(repo, "t").failFirst).toBeUndefined();
  });
});

describe("loadCrash names a check that could not run on the broken code", () => {
  it.each([
    ["npm", 'npm error Missing script: "test:mul"\nnpm error\n', 'npm error Missing script: "test:mul"'],
    ["old npm", 'npm ERR! Missing script: "test:mul"\n', 'npm ERR! Missing script: "test:mul"'],
    ["pnpm", " ERR_PNPM_NO_SCRIPT  Missing script: test:mul\n", "ERR_PNPM_NO_SCRIPT  Missing script: test:mul"],
    ["yarn", 'error Command "test:mul" not found.\n', 'error Command "test:mul" not found.'],
    ["vitest", "No test files found, exiting with code 1\n", "No test files found, exiting with code 1"],
    ["jest", "No tests found, exiting with code 1\n", "No tests found, exiting with code 1"],
    ["pytest", "ERROR: file or directory not found: tests/test_mul.py\n", "ERROR: file or directory not found: tests/test_mul.py"],
    ["sh", "sh: 1: mul-test: not found\n", "sh: 1: mul-test: not found"],
    ["bash", "bash: line 1: mul-test: command not found\n", "bash: line 1: mul-test: command not found"],
  ])("from %s", (_tool, broken, line) => {
    expect(loadCrash("ok\n", broken)).toBe(line.trim());
  });
});

// Each case: the files a checkout of main writes are what the broken run must see.
describe.skipIf(process.platform === "win32")("can-fail --against writes what a checkout of the base writes", () => {
  /** main gets what `base` writes, and the branch fix adds what `change` writes, each as one commit. */
  function branch(base: (repo: string) => void, change: (repo: string) => void): string {
    const repo = makeRepo({ "README.md": "r\n" });
    base(repo);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "base");
    git(repo, "checkout", "-q", "-b", "fix");
    change(repo);
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fix");
    return repo;
  }

  it("points a retargeted symlink back at its old target and leaves both targets alone", async () => {
    const repo = branch(
      (r) => {
        writeFiles(r, { "v1.json": '{"version": 1}\n', "v2.json": '{"version": 2}\n' });
        symlinkSync("v1.json", join(r, "current.json"));
      },
      (r) => {
        rmSync(join(r, "current.json"));
        symlinkSync("v2.json", join(r, "current.json"));
      },
    );
    const seen = join(tempDir("va-seen-"), "seen");
    const command = `{ readlink current.json; cat v1.json v2.json; } >> ${seen}; grep -q '"version": 2' current.json`;
    const res = await checkCanFail(repo, { command, againstRef: "main" });
    expect(res.entry.brokenFiles).toEqual(["current.json"]);
    expect(res.entry.verdict).toBe("can-fail");
    const both = '{"version": 1}\n{"version": 2}\n';
    // The unbroken run, then the broken one; any run after the restore sees the branch again.
    expect(readFileSync(seen, "utf8").startsWith(`v2.json\n${both}v1.json\n${both}`)).toBe(true);
    expect(readlinkSync(join(repo, "current.json"))).toBe("v2.json");
    expect(readFileSync(join(repo, "v2.json"), "utf8")).toBe('{"version": 2}\n');
  });

  // The check retargets the link itself while the break is on disk, so the restore leaves it as it is. The
  // message must say what it was before the run: a link has no backup file, and it did exist.
  it("names the old target of a symlink the restore had to leave, and va restore --original puts it back", async () => {
    const repo = branch(
      (r) => {
        writeFiles(r, { "v1.mjs": "export const v = 1;\n", "v2.mjs": "export const v = 2;\n" });
        symlinkSync("v1.mjs", join(r, "cur.mjs"));
      },
      (r) => {
        rmSync(join(r, "cur.mjs"));
        symlinkSync("v2.mjs", join(r, "cur.mjs"));
      },
    );
    const command = `if [ "$(readlink cur.mjs)" = v1.mjs ]; then rm cur.mjs; ln -s other.mjs cur.mjs; exit 1; fi`;
    const res = await checkCanFail(repo, { command, againstRef: "main" });
    expect(res.entry.restored).toBe(false);
    expect(res.explanation).toMatch(/cur\.mjs changed while the break was applied, so it was left as it is, and may still hold the break\. Before the run it was a symlink to v2\.mjs\./);
    expect(res.explanation).not.toMatch(/did not exist before the run|see the backup/);
    const r = recoverInterruptedBreak(repo);
    expect(r.problems.join(" ")).toMatch(/Before the run it was a symlink to v2\.mjs\./);
    // A link has no backup file, so the next step must not send the person to one.
    const shown = formatRecovery(r);
    expect(shown).not.toMatch(/backup/);
    expect(shown).toMatch(/To put back what it held before the run: va restore --original\./);
    recoverInterruptedBreak(repo, { resolve: "original" });
    expect(readlinkSync(join(repo, "cur.mjs"))).toBe("v2.mjs");
  });

  it("restores a dangling tracked symlink as a symlink", async () => {
    const repo = branch(
      (r) => {
        writeFiles(r, { "a.txt": "a\n" });
        symlinkSync("gone.txt", join(r, "link"));
      },
      (r) => {
        rmSync(join(r, "link"));
        symlinkSync("also-gone.txt", join(r, "link"));
        writeFiles(r, { "a.txt": "a fixed\n" });
      },
    );
    const res = await checkCanFail(repo, { command: "grep -q fixed a.txt", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.restored).toBe(true);
    expect(lstatSync(join(repo, "link")).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(repo, "link"))).toBe("also-gone.txt");
  });

  it("runs the smudge filter, as a checkout does for Git LFS and other filters", async () => {
    const repo = branch(
      (r) => {
        git(r, "config", "filter.rot.clean", "tr a-z n-za-m");
        git(r, "config", "filter.rot.smudge", "tr a-z n-za-m");
        writeFiles(r, { ".gitattributes": "data/*.csv filter=rot\n", "data/prices.csv": "item,price\napple,1\n" });
      },
      (r) => writeFiles(r, { "data/prices.csv": "item,price\napple,1\npear,2\n" }),
    );
    const res = await checkCanFail(repo, { command: "grep -q price data/prices.csv", againstRef: "main" });
    expect(res.entry.verdict).toBe("never-fails");
    expect(readFileSync(join(repo, "data/prices.csv"), "utf8")).toBe("item,price\napple,1\npear,2\n");
  });

  it("writes CRLF line endings where .gitattributes asks for them", async () => {
    const repo = branch(
      (r) => writeFiles(r, { ".gitattributes": "*.txt text eol=crlf\n", "a.txt": "one\r\n" }),
      (r) => writeFiles(r, { "a.txt": "one\r\ntwo\r\n" }),
    );
    const res = await checkCanFail(repo, { command: `node -e "process.exit(require('fs').readFileSync('a.txt', 'utf8').includes('\\r\\n') ? 0 : 1)"`, againstRef: "main" });
    expect(res.entry.verdict).toBe("never-fails");
  });

  it("puts back the executable bit the base had", async () => {
    const repo = branch(
      (r) => {
        writeFiles(r, { "tool.sh": "#!/bin/sh\necho hi\n" });
        chmodSync(join(r, "tool.sh"), 0o755);
      },
      (r) => chmodSync(join(r, "tool.sh"), 0o644),
    );
    expect(statSync(join(repo, "tool.sh")).mode & 0o111).toBe(0);
    const res = await checkCanFail(repo, { command: "test ! -x tool.sh", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(statSync(join(repo, "tool.sh")).mode & 0o111).toBe(0);
  });

  it("leaves a bumped submodule as it is and says so", async () => {
    const lib = makeRepo({ "lib.txt": "v1\n" });
    const repo = makeRepo({ "app.sh": "echo ok\n" });
    git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", lib, "vendor/lib");
    git(repo, "commit", "-q", "-m", "add lib");
    git(repo, "checkout", "-q", "-b", "fix");
    writeFiles(lib, { "lib.txt": "v2\n" });
    git(lib, "commit", "-qam", "v2");
    git(join(repo, "vendor/lib"), "-c", "protocol.file.allow=always", "pull", "-q", "origin", "main");
    writeFiles(repo, { "app.sh": "echo fixed\n" });
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fix and bump");
    const res = await checkCanFail(repo, { command: "grep -q fixed app.sh", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["app.sh"]);
    expect(res.explanation).toMatch(/Left as it is: vendor\/lib \(a submodule\)/);
    expect(existsSync(join(repo, "vendor/lib/lib.txt"))).toBe(true);
  });

  it("uses the base's .gitattributes for line endings when the branch changed them", async () => {
    const repo = branch(
      (r) => writeFiles(r, { ".gitattributes": "*.txt text eol=lf\n", "a.txt": "one\n" }),
      (r) => {
        writeFiles(r, { ".gitattributes": "*.txt text eol=crlf\n" });
        rmSync(join(r, "a.txt"));
        git(r, "checkout", "--", "a.txt");
        writeFiles(r, { "a.txt": "one\r\ntwo\r\n" });
      },
    );
    // Passes only with CRLF line endings, which the branch has and a checkout of main does not.
    const res = await checkCanFail(repo, { command: `node -e "process.exit(require('fs').readFileSync('a.txt', 'utf8').includes('\\r\\n') ? 0 : 1)"`, againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
  });

  it("tells a symlink from a file whose bytes spell the link's hash input", async () => {
    const bytes = "symlink\0target";
    const repo = branch(
      (r) => symlinkSync("target", join(r, "thing")),
      (r) => {
        rmSync(join(r, "thing"));
        writeFileSync(join(r, "thing"), bytes);
      },
    );
    const res = await checkCanFail(repo, { command: "test -f thing && ! test -L thing", againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.restored).toBe(true);
    expect(lstatSync(join(repo, "thing")).isSymbolicLink()).toBe(false);
    expect(readFileSync(join(repo, "thing"), "utf8")).toBe(bytes);
  });

  it("writes a symlink as a plain file holding its target when core.symlinks is false, as a checkout does", async () => {
    const repo = branch(
      (r) => {
        writeFiles(r, { "v1.json": "1\n", "v2.json": "2\n" });
        symlinkSync("v1.json", join(r, "current.json"));
      },
      (r) => {
        rmSync(join(r, "current.json"));
        symlinkSync("v2.json", join(r, "current.json"));
      },
    );
    git(repo, "config", "core.symlinks", "false");
    rmSync(join(repo, "current.json"));
    git(repo, "checkout", "--", "current.json");
    expect(lstatSync(join(repo, "current.json")).isSymbolicLink()).toBe(false);
    // A checkout of either branch leaves a plain file, so this passes on both.
    const seen = join(tempDir("va-seen-"), "seen");
    const res = await checkCanFail(repo, { command: `cat current.json >> ${seen}; echo >> ${seen}; test ! -L current.json`, againstRef: "main" });
    expect(res.entry.verdict).toBe("never-fails");
    expect(readFileSync(seen, "utf8").startsWith("v2.json\nv1.json\n")).toBe(true);
    expect(readFileSync(join(repo, "current.json"), "utf8")).toBe("v2.json");
  });

  it("keeps a symlink target that is not UTF-8 byte for byte", async () => {
    const target = Buffer.from([0x66, 0xff]);
    const repo = branch(
      (r) => {
        writeFiles(r, { "a.txt": "a\n" });
        symlinkSync(target, join(r, "odd"));
      },
      (r) => {
        rmSync(join(r, "odd"));
        symlinkSync("plain", join(r, "odd"));
        writeFiles(r, { "a.txt": "a fixed\n" });
      },
    );
    const seen = join(tempDir("va-seen-"), "seen");
    const res = await checkCanFail(repo, { command: `node -e "require('fs').appendFileSync('${seen}', require('fs').readlinkSync('odd', { encoding: 'buffer' }).toString('hex') + ' ')" && grep -q fixed a.txt`, againstRef: "main" });
    expect(res.entry.verdict).toBe("can-fail");
    // The broken run saw the base's target bytes, f and 0xff, and the branch's link came back.
    expect(readFileSync(seen, "utf8").split(" ")[1]).toBe("66ff");
    expect(readlinkSync(join(repo, "odd"))).toBe("plain");
  });

  it("refuses a file the branch turned into a folder, instead of calling the folder a submodule", async () => {
    const repo = branch(
      (r) => writeFiles(r, { tool: "a file\n" }),
      (r) => {
        rmSync(join(r, "tool"));
        writeFiles(r, { "tool/entry": "in a folder\n" });
      },
    );
    await expect(checkCanFail(repo, { command: "test -d tool", againstRef: "main" })).rejects.toThrow(/tool is a file in main and a folder now/);
    expect(readFileSync(join(repo, "tool/entry"), "utf8")).toBe("in a folder\n");
  });
});
