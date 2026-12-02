import { afterAll, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { cleanupTemp, git, LEAP_REPO, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const HUNK = [
  "@@ -1,5 +1,4 @@",
  " export function isLeapYear(year) {",
  "-  if (year % 400 === 0) return true;",
  "   if (year % 100 === 0) return false;",
  "   return year % 4 === 0;",
  " }",
];

describe("can-fail --patch", () => {
  it("applies a diff whose paths have no a/ and b/ prefixes, as mutmut show prints them", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- src/leap.js", "+++ src/leap.js", ...HUNK].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
    expect(git(repo, "status", "--porcelain", "--", "src", "test")).toBe("");
  });

  it("still applies a diff with a/ and b/ prefixes", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- a/src/leap.js", "+++ b/src/leap.js", ...HUNK].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("says why when a diff applies with neither -p1 nor -p0", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- a/src/nope.js", "+++ b/src/nope.js", ...HUNK].join("\n");
    await expect(checkCanFail(repo, { command: "npm test", patch })).rejects.toThrow(/The patch does not apply/);
  });

  it("applies a git patch only at the paths it names: a new file that already exists is refused, never created under b/", async () => {
    // -p1 rightly refuses to add src/leap.js, which exists. Retrying with -p0 created b/src/leap.js
    // instead, so the check ran against unchanged code and can-fail said never-fails.
    const repo = makeRepo(LEAP_REPO);
    const patch = ["diff --git a/src/leap.js b/src/leap.js", "new file mode 100644", "--- /dev/null", "+++ b/src/leap.js", "@@ -0,0 +1 @@", "+export const isLeapYear = () => false;"].join("\n");
    await expect(checkCanFail(repo, { command: "npm test", patch })).rejects.toThrow(/The patch does not apply: .*src\/leap\.js: already exists/s);
    expect(existsSync(join(repo, "b"))).toBe(false);
  });

  it("applies a diff between two folders, as diff -ru old new prints it", async () => {
    const repo = makeRepo(LEAP_REPO);
    const patch = ["--- leap.orig/src/leap.js", "+++ leap/src/leap.js", ...HUNK].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["src/leap.js"]);
  });

  it("refuses a patch that writes some paths with a/ and b/ and others without, since it cannot tell which files it changes", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "src/other.js": "export const x = 1;\n" });
    const other = ["--- src/other.js", "+++ src/other.js", "@@ -1 +1 @@", "-export const x = 1;", "+export const x = 2;"];
    const patch = ["--- a/src/leap.js", "+++ b/src/leap.js", ...HUNK, ...other].join("\n");
    await expect(checkCanFail(repo, { command: "npm test", patch })).rejects.toThrow(/some paths with a\/ and b\/ prefixes and some without/);
  });

  it("does not read a removed line that starts with -- as a file header", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "src/q.sql": "-- keep\nselect 1;\n" });
    // The hunk's removed line "-- keep" reads "--- keep", and its added "++ x" reads "+++ x".
    const patch = ["--- a/src/q.sql", "+++ b/src/q.sql", "@@ -1,2 +1,2 @@", "--- keep", "+++ x", " select 1;"].join("\n");
    const res = await checkCanFail(repo, { command: "npm test", patch });
    expect(res.entry.brokenFiles).toEqual(["src/q.sql"]);
  });

  it("gives a file the patch adds as executable its mode in the broken pass", async () => {
    // Written without its mode, the script failed with Permission denied, not with the break.
    const repo = makeRepo({ ...LEAP_REPO, "check.sh": "if [ -e hook.sh ]; then ./hook.sh; fi\n" });
    const patch = ["diff --git a/hook.sh b/hook.sh", "new file mode 100755", "--- /dev/null", "+++ b/hook.sh", "@@ -0,0 +1,2 @@", "+#!/bin/sh", "+echo BREAK SEEN; exit 1"].join("\n");
    const res = await checkCanFail(repo, { command: "sh check.sh", patch, expect: "BREAK SEEN" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(existsSync(join(repo, "hook.sh"))).toBe(false);
  });

  it("reads the prefixes from a git header whatever they are, as diff.mnemonicPrefix writes i/ and w/", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "check.sh": "if [ -e hook.sh ]; then ./hook.sh; fi\n" });
    const patch = ["diff --git i/hook.sh w/hook.sh", "new file mode 100755", "--- /dev/null", "+++ w/hook.sh", "@@ -0,0 +1,2 @@", "+#!/bin/sh", "+echo BREAK SEEN; exit 1"].join("\n");
    const res = await checkCanFail(repo, { command: "sh check.sh", patch, expect: "BREAK SEEN" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.brokenFiles).toEqual(["hook.sh"]);
    expect(existsSync(join(repo, "w"))).toBe(false);
  });

  it("applies a patch that only changes a file's mode, and puts the mode back", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "tool.sh": "echo hi\n" });
    chmodSync(join(repo, "tool.sh"), 0o644);
    const patch = ["diff --git a/tool.sh b/tool.sh", "old mode 100644", "new mode 100755"].join("\n");
    const res = await checkCanFail(repo, { command: "test ! -x tool.sh", patch });
    expect(res.entry.verdict).toBe("can-fail");
    expect(statSync(join(repo, "tool.sh")).mode & 0o777).toBe(0o644);
  });

  it("leaves a mode someone else set while the break was applied, and says so", async () => {
    const repo = makeRepo({ ...LEAP_REPO, "tool.sh": "echo hi\n" });
    chmodSync(join(repo, "tool.sh"), 0o644);
    const patch = ["diff --git a/tool.sh b/tool.sh", "old mode 100644", "new mode 100755"].join("\n");
    // The broken pass finds tool.sh executable, as the break left it, and sets its own mode.
    const res = await checkCanFail(repo, { command: "if [ -x tool.sh ]; then chmod 600 tool.sh; exit 1; fi", patch });
    expect(res.entry.restored).toBe(false);
    expect(res.explanation).toMatch(/tool\.sh's mode changed while the break was applied, so it was left as it is/);
    expect(statSync(join(repo, "tool.sh")).mode & 0o777).toBe(0o600);
  });

  it("says the patch is empty instead of asking for one break", async () => {
    const repo = makeRepo(LEAP_REPO);
    await expect(checkCanFail(repo, { command: "npm test", patch: "" })).rejects.toThrow(/The patch is empty/);
    await expect(checkCanFail(repo, { command: "npm test", patch: "\n  \n" })).rejects.toThrow(/The patch is empty/);
  });

  it("names the empty patch file on the command line", () => {
    const repo = makeRepo(LEAP_REPO);
    const file = join(tempDir("va-patch-"), "break.diff");
    writeFileSync(file, "");
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), "can-fail", "--patch", file, "--", "npm", "test"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/The patch is empty/);
  });
});

// Patches that `git apply --check` accepts in the repo must apply as the break, byte for byte.
describe("can-fail --patch applies what git apply accepts", () => {
  const ADD = {
    "src/add.js": "exports.add = (a, b) => a + b;\n",
    "test/add.test.js": 'const { add } = require("../src/add");\nif (add(1, 2) !== 3) { console.error("AssertionError: add(1,2) expected 3 got " + add(1, 2)); process.exit(1); }\n',
  };
  const cli = (cwd: string, ...args: string[]): { code: number | null; out: string; err: string } => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "..", "dist", "cli.js"), ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
    return { code: r.status, out: r.stdout, err: r.stderr };
  };
  /** The patch `git diff` prints for what `change` does, with the repo put back after. */
  const diffOf = (repo: string, change: () => void, staged = false): string => {
    change();
    if (staged) git(repo, "add", "-A");
    const patch = git(repo, "diff", ...(staged ? ["--cached"] : [])) + "\n";
    git(repo, "reset", "-q", "--hard");
    return patch;
  };

  it("applies a rename, as plain git diff writes it, and puts both paths back", async () => {
    const repo = makeRepo(ADD);
    const patch = diffOf(repo, () => git(repo, "mv", "src/add.js", "src/sum.js"), true);
    expect(patch).toMatch(/rename from src\/add\.js/);
    const res = await checkCanFail(repo, { command: "node test/add.test.js", patch });
    expect(res.entry.brokenFiles.sort()).toEqual(["src/add.js", "src/sum.js"]);
    expect(res.entry.broken?.passed).toBe(false);
    expect(readFileSync(join(repo, "src/add.js"), "utf8")).toBe(ADD["src/add.js"]);
    expect(existsSync(join(repo, "src/sum.js"))).toBe(false);
  });

  it("applies a patch to a file checked out with CRLF line endings, and keeps them", async () => {
    const repo = makeRepo({ ...ADD, ".gitattributes": "*.js text eol=crlf\n" });
    rmSync(join(repo, "src/add.js"));
    git(repo, "checkout", "--", "src/add.js");
    expect(readFileSync(join(repo, "src/add.js"), "utf8")).toBe("exports.add = (a, b) => a + b;\r\n");
    const patch = diffOf(repo, () => writeFiles(repo, { "src/add.js": "exports.add = (a, b) => a - b;\r\n" }));
    const seen = join(tempDir("va-seen-"), "seen");
    const res = await checkCanFail(repo, { command: `node -e "require('fs').appendFileSync('${seen}', require('fs').readFileSync('src/add.js'))" && node test/add.test.js`, patch, expect: "AssertionError" });
    expect(res.entry.verdict).toBe("can-fail");
    // Unbroken, broken, and unbroken again after the restore.
    expect(readFileSync(seen, "utf8")).toBe("exports.add = (a, b) => a + b;\r\nexports.add = (a, b) => a - b;\r\nexports.add = (a, b) => a + b;\r\n");
  });

  const LATIN1 = Buffer.from("exports.add = (a, b) => a + b; // r\xe9sum\xe9\n", "latin1");
  // Prints "broken add" when add subtracts, and fails without it if a non-UTF-8 byte was lost.
  const BYTES_CHECK = `node -e "const b = require('fs').readFileSync('src/add.js'); if (!b.includes(0xe9)) { console.error('lost a byte'); process.exit(2); } if (b.includes('a - b')) { console.error('broken add'); process.exit(1); }"`;

  it("applies a patch to a Latin-1 file from the command line without changing its other bytes", () => {
    const repo = makeRepo(ADD);
    writeFileSync(join(repo, "src/add.js"), LATIN1);
    git(repo, "commit", "-qam", "latin1");
    writeFileSync(join(repo, "src/add.js"), Buffer.from(LATIN1.toString("latin1").replace("a + b", "a - b"), "latin1"));
    const patchFile = join(tempDir("va-patch-"), "latin1.diff");
    writeFileSync(patchFile, execFileSync("git", ["diff"], { cwd: repo }));
    git(repo, "checkout", "--", "src/add.js");
    const r = cli(repo, "can-fail", "--patch", patchFile, "--expect", "broken add", "--", BYTES_CHECK);
    expect(r.out, r.err).toMatch(/^can fail/);
    expect(readFileSync(join(repo, "src/add.js"))).toEqual(LATIN1);
  });

  it("edits a Latin-1 file without changing its other bytes", async () => {
    const repo = makeRepo(ADD);
    writeFileSync(join(repo, "src/add.js"), LATIN1);
    git(repo, "commit", "-qam", "latin1");
    const res = await checkCanFail(repo, { command: BYTES_CHECK, edits: [{ file: "src/add.js", find: "a + b", replace: "a - b" }], expect: "broken add" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(readFileSync(join(repo, "src/add.js"))).toEqual(LATIN1);
  });
});
