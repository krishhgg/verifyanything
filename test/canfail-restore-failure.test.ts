// can-fail could not put a file back: the check rewrote the broken file, someone edited it, or the write
// failed. It must say so with a non-zero exit, record no proof, keep the lock so checks refuse and
// `va restore` still has the backup, and `va restore` must say what it could not do.
import { afterAll, describe, expect, it } from "vitest";
import { chmodSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const ADD = {
  "src/add.js": "exports.add = (a, b) => a + b;\n",
  "test/add.test.js": 'const { add } = require("../src/add");\nif (add(1, 2) !== 3) { console.error("AssertionError: add(1,2) expected 3 got " + add(1, 2)); process.exit(1); }\n',
};

// Formats code before it tests, as `prettier --write . && npm test` does: it rewrites the broken file.
function formatterRepo(): string {
  const repo = makeRepo(ADD);
  upsertCheck(repo, { id: "fmt", lane: "unit", command: "sed -i.orig 's/a-b/a - b/' src/add.js && rm -f src/add.js.orig && node test/add.test.js" });
  return repo;
}
const SQUEEZE = ["--edit", "src/add.js", "--find", "a + b", "--replace", "a-b"];

describe.skipIf(process.platform === "win32")("a can-fail run that cannot put a file back", () => {
  it("exits 1, records no proof, and keeps checks out until va restore", () => {
    const repo = formatterRepo();
    const cf = va(repo, "can-fail", "--check", "fmt", ...SQUEEZE);
    expect(cf.code).toBe(1);
    expect(cf.out).toMatch(/files restored: NO/);
    expect(readFileSync(join(repo, "src/add.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    const run = va(repo, "run", "--check", "fmt");
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/could not put back src\/add\.js.*Run va restore/);
    // A plain va restore says what it could not do, and how to finish.
    const r = va(repo, "restore");
    expect(r.code).toBe(1);
    expect(r.out).not.toMatch(/^Restored/);
    expect(r.out).toMatch(/src\/add\.js changed while the break was applied/);
    expect(r.out).toMatch(/va restore --original/);
    expect(r.out).toMatch(/va restore --keep/);
    expect(va(repo, "run", "--check", "fmt").code).toBe(1);
    // Taking the original back from the backup ends it.
    const orig = va(repo, "restore", "--original");
    expect(orig.code, orig.out + orig.err).toBe(0);
    expect(readFileSync(join(repo, "src/add.js"), "utf8")).toBe(ADD["src/add.js"]);
    expect(va(repo, "run", "--check", "fmt").code).toBe(0);
    expect(va(repo, "restore").out).toMatch(/Nothing to restore/);
  });

  it("refuses the next can-fail run until it is resolved, and --keep keeps the file as it is", async () => {
    const repo = formatterRepo();
    const res = await checkCanFail(repo, { checkId: "fmt", edits: [{ file: "src/add.js", find: "a + b", replace: "a-b" }] });
    expect(res.entry.restored).toBe(false);
    await expect(checkCanFail(repo, { command: "true", edits: [{ file: "src/add.js", find: "exports.add", replace: "exports.sum" }] })).rejects.toThrow(/could not put back src\/add\.js/);
    const keep = va(repo, "restore", "--keep");
    expect(keep.code).toBe(0);
    expect(readFileSync(join(repo, "src/add.js"), "utf8")).toBe("exports.add = (a, b) => a - b;\n");
    expect(va(repo, "run", "--", "true").code).toBe(0);
  });

  it("va restore exits 1 and says the break is still there when it cannot write the file", () => {
    const repo = makeRepo({ "src/a.js": "export const v = 1;\n" });
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--edit", "src/a.js", "--find", "v = 1", "--replace", "v = 2", "--", "true"], {
      cwd: repo,
      env: { ...process.env, VA_FAULT: "broken-pass" },
    });
    expect(killed.signal).toBe("SIGKILL");
    expect(readFileSync(join(repo, "src/a.js"), "utf8")).toBe("export const v = 2;\n");
    chmodSync(join(repo, "src"), 0o555);
    try {
      const r = va(repo, "restore");
      expect(r.code).toBe(1);
      expect(r.out).not.toMatch(/^Restored/);
      expect(r.out).toMatch(/Could not restore src\/a\.js: EACCES/);
      expect(r.out).toMatch(/still holds the break/);
      const json = JSON.parse(va(repo, "restore", "--json").out) as { retry: boolean };
      expect(json.retry).toBe(true);
    } finally {
      chmodSync(join(repo, "src"), 0o755);
    }
    const r = va(repo, "restore");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^Restored src\/a\.js\./);
    expect(readFileSync(join(repo, "src/a.js"), "utf8")).toBe("export const v = 1;\n");
    expect(readdirSync(join(repo, "src"))).toEqual(["a.js"]);
  });

  it("keeps only the unsettled files in the lock, so va restore --original never touches a file already put back", () => {
    const repo = makeRepo({ "a.txt": "a original\n", "b.txt": "b original\n" });
    const patch = join(repo, "..", `break-${Date.now()}.diff`);
    writeFileSync(patch, ["--- a/a.txt", "+++ b/a.txt", "@@ -1 +1 @@", "-a original", "+a BROKEN", "--- a/b.txt", "+++ b/b.txt", "@@ -1 +1 @@", "-b original", "+b BROKEN", ""].join("\n"));
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--patch", patch, "--", "true"], { cwd: repo, env: { ...process.env, VA_FAULT: "broken-pass" } });
    expect(killed.signal).toBe("SIGKILL");
    writeFileSync(join(repo, "b.txt"), "b edited while broken\n");
    const first = va(repo, "restore");
    expect(first.code).toBe(1);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    // New work in a.txt after the restore put it back.
    writeFileSync(join(repo, "a.txt"), "a new work\n");
    const orig = va(repo, "restore", "--original");
    expect(orig.code, orig.out + orig.err).toBe(0);
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b original\n");
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a new work\n");
  });

  it("keeps the lock when putting back a file's mode fails, so the next va restore tries again", () => {
    const repo = makeRepo({ "tool.sh": "#!/bin/sh\necho hi\n" });
    chmodSync(join(repo, "tool.sh"), 0o755);
    git(repo, "commit", "-qam", "executable");
    const patch = join(repo, "..", `mode-${Date.now()}.diff`);
    writeFileSync(patch, "diff --git a/tool.sh b/tool.sh\nold mode 100755\nnew mode 100644\n");
    const killed = spawnSync(process.execPath, [CLI, "can-fail", "--patch", patch, "--", "true"], { cwd: repo, env: { ...process.env, VA_FAULT: "broken-pass" } });
    expect(killed.signal).toBe("SIGKILL");
    expect(statSync(join(repo, "tool.sh")).mode & 0o111).toBe(0);
    // The chmod fails, as it does on a file a check recreated as another user.
    const failed = spawnSync(process.execPath, [CLI, "restore"], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1", VA_FAIL: "chmod" } });
    expect(failed.status).toBe(1);
    expect(failed.stdout).toMatch(/Could not restore tool\.sh/);
    const again = va(repo, "restore");
    expect(again.code, again.out + again.err).toBe(0);
    expect(again.out).toMatch(/^Restored tool\.sh\./);
    expect(statSync(join(repo, "tool.sh")).mode & 0o111).not.toBe(0);
  });

  it("holds nothing for files the break never reached when the clean pass changed several of them", async () => {
    const repo = makeRepo({ "a.txt": "a original\n", "b.txt": "b original\n" });
    // The clean pass rewrites both files, so the break stops at the first and touches neither.
    const command = "if grep -q original a.txt; then echo a2 > a.txt; echo b2 > b.txt; fi";
    const edits = [
      { file: "a.txt", find: "original", replace: "BROKEN" },
      { file: "b.txt", find: "original", replace: "BROKEN" },
    ];
    await expect(checkCanFail(repo, { command, edits })).rejects.toThrow(/changed while the clean pass ran, so no break was left in place/);
    expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a2\n");
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("b2\n");
    const run = va(repo, "run", "--", "true");
    expect(run.code, run.err).toBe(0);
    expect(va(repo, "restore").out).toMatch(/Nothing to restore/);
  });

  it("holds a file whose mode the check changed again after a mode-only break, until va restore --original", () => {
    const repo = makeRepo({ "tool.sh": "#!/bin/sh\necho hi\n" });
    const initial = statSync(join(repo, "tool.sh")).mode & 0o777;
    expect(initial & 0o111).toBe(0);
    const patch = join(repo, "..", `mode-${Date.now()}.diff`);
    writeFileSync(patch, "diff --git a/tool.sh b/tool.sh\nold mode 100644\nnew mode 100755\n");
    // On the broken run the check sets yet another mode, as a build step might.
    const cf = va(repo, "can-fail", "--patch", patch, "--", "if test -x tool.sh; then chmod 600 tool.sh; exit 1; fi");
    expect(cf.code).toBe(1);
    expect(cf.out).toMatch(/files restored: NO/);
    expect(statSync(join(repo, "tool.sh")).mode & 0o777).toBe(0o600);
    expect(va(repo, "run", "--", "true").code).toBe(1);
    expect(va(repo, "restore").code).toBe(1);
    const orig = va(repo, "restore", "--original");
    expect(orig.code, orig.out + orig.err).toBe(0);
    expect(statSync(join(repo, "tool.sh")).mode & 0o777).toBe(initial);
    expect(va(repo, "run", "--", "true").code).toBe(0);
  });

  // A check that rewrites every broken file, across a 30-file break: each message names a few files and
  // problems, counts the rest, says where to read them all, and still ends with what to do next.
  it("keeps the next step in view when it cannot put back many files", () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 30; i++) files[`src/f${String(i).padStart(2, "0")}.txt`] = "original\n";
    const repo = makeRepo(files);
    for (const f of Object.keys(files)) writeFileSync(join(repo, f), "BROKEN\n");
    const patch = join(repo, "..", `break-${Date.now()}.diff`);
    writeFileSync(patch, git(repo, "diff"));
    git(repo, "checkout", "--", ".");
    const check = 'if grep -q BROKEN src/*.txt; then for f in src/*.txt; do echo rewritten > "$f"; done; exit 1; fi';
    const cf = va(repo, "can-fail", "--patch", patch, "--", check);
    expect(cf.code).toBe(1);
    expect(cf.out).toMatch(/src\/f04\.txt changed while the break was applied[^]*25 more like these are not shown here\. va restore lists each one\. No proof is recorded/);
    expect(cf.out).not.toMatch(/f29/);
    const run = va(repo, "run", "--", "true");
    expect(run.code).toBe(1);
    expect(run.err).toMatch(/could not put back 30 files: src\/f00\.txt, src\/f01\.txt, src\/f02\.txt, src\/f03\.txt, src\/f04\.txt, and 25 more, all listed in \.verify\/can-fail\.lock\/\d+\.json\. They changed while/);
    expect(run.err).toMatch(/Run va restore to see what each held before the run and choose what to keep, then rerun\.\n?$/);
    expect(run.err).not.toMatch(/f29/);
    const again = va(repo, "can-fail", "--edit", "src/f00.txt", "--find", "x", "--replace", "y", "--", "true");
    expect(again.code).toBe(1);
    expect(again.err).not.toMatch(/f29/);
    expect(again.err).toMatch(/Run va restore[^.]*, then rerun[^.]*\.\n?$/);
    expect(va(repo, "restore", "--original").code).toBe(0);
    expect(readFileSync(join(repo, "src/f29.txt"), "utf8")).toBe("original\n");
  });
});
