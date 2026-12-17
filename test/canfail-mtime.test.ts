// Build caches trust a file's mtime: CPython's .pyc compares the source's mtime in whole seconds plus its
// size, and make compares mtimes. So every file can-fail writes, the break and then the restore, must get an
// mtime at least one whole second past the content it replaces, and never one in the past.
import { afterAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { lstatSync, readFileSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const has = (cmd: string, args: string[]): boolean => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
const python = has("python3", ["--version"]);
const make = has("make", ["--version"]) && has("cc", ["--version"]);

// Appends the mtime lib.txt has during each pass to <side>/mtimes, then fails on the break.
const RECORD = `
const fs = require("node:fs");
const broken = fs.readFileSync("lib.txt", "utf8").includes("BROKEN");
fs.appendFileSync(process.argv[2], JSON.stringify({ broken, mtimeMs: fs.statSync("lib.txt").mtimeMs }) + "\\n");
process.exit(broken ? 1 : 0);
`;

describe("can-fail and file mtimes", () => {
  it("gives the break and the restore each an mtime a whole second past the content they replace", async () => {
    const repo = makeRepo({ "lib.txt": "x = 1\n" });
    const side = tempDir("va-mtime-");
    writeFileSync(join(side, "record.cjs"), RECORD);
    const log = join(side, "mtimes");
    // Saved just now, as an agent does right before it proves a check.
    const now = new Date();
    utimesSync(join(repo, "lib.txt"), now, now);
    const original = statSync(join(repo, "lib.txt")).mtimeMs;
    const res = await checkCanFail(repo, { command: `node "${join(side, "record.cjs")}" "${log}"`, edits: [{ file: "lib.txt", find: "x = 1", replace: "x = BROKEN" }] });
    expect(res.entry.verdict).toBe("can-fail");
    const seen = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { broken: boolean; mtimeMs: number });
    const broken = seen.find((s) => s.broken)!.mtimeMs;
    const restored = statSync(join(repo, "lib.txt")).mtimeMs;
    expect(readFileSync(join(repo, "lib.txt"), "utf8")).toBe("x = 1\n");
    // A timestamp goes through seconds as a float on its way to the filesystem, so it can read back a few
    // nanoseconds short of the millisecond it was set to.
    expect(broken).toBeGreaterThan(original + 999);
    expect(restored).toBeGreaterThan(broken + 999);
    // Whole seconds, as a .pyc header stores them.
    expect(Math.floor(broken / 1000)).toBeGreaterThan(Math.floor(original / 1000));
    expect(Math.floor(restored / 1000)).toBeGreaterThan(Math.floor(broken / 1000));
  });

  it("never gives a file an mtime earlier than the time it is written", async () => {
    const repo = makeRepo({ "lib.txt": "x = 1\n" });
    const side = tempDir("va-mtime-");
    writeFileSync(join(side, "record.cjs"), RECORD);
    const log = join(side, "mtimes");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(join(repo, "lib.txt"), old, old);
    const start = Date.now();
    await checkCanFail(repo, { command: `node "${join(side, "record.cjs")}" "${log}"`, edits: [{ file: "lib.txt", find: "x = 1", replace: "x = BROKEN" }] });
    const broken = JSON.parse(readFileSync(log, "utf8").split("\n").find((l) => l.includes('"broken":true'))!) as { mtimeMs: number };
    // A filesystem can round a timestamp down to its own granularity.
    expect(broken.mtimeMs).toBeGreaterThanOrEqual(start - 1000);
    expect(statSync(join(repo, "lib.txt")).mtimeMs).toBeGreaterThanOrEqual(broken.mtimeMs);
  });

  // Whole-second build tools such as Apple's GNU Make 3.81 on macOS rebuild only when the source's whole-second
  // mtime is strictly greater than the artifact's. When an older source file is compiled during the clean pass,
  // the artifact gets Date.now(); writing the break at Date.now() lands in the same whole second and skips the rebuild.
  it("invalidates a whole-second build artifact compiled from an older source file during the clean pass", async () => {
    const fixedNow = Math.floor(Date.now() / 1000) * 1000 + 250;
    const repo = makeRepo({ "lib.txt": "x = 1\n", ".gitignore": "built.txt\n" });
    const old = new Date(fixedNow - 60_000);
    utimesSync(join(repo, "lib.txt"), old, old);
    const side = tempDir("va-mtime-");
    writeFileSync(
      join(side, "whole-second-make.cjs"),
      [
        'const fs = require("node:fs");',
        "const fixedNow = Number(process.argv[2]);",
        'const src = fs.statSync("lib.txt");',
        'const out = fs.existsSync("built.txt") ? fs.statSync("built.txt") : null;',
        'if (!out || Math.floor(src.mtimeMs / 1000) > Math.floor(out.mtimeMs / 1000)) {',
        '  fs.writeFileSync("built.txt", fs.readFileSync("lib.txt", "utf8"));',
        "  const builtAt = new Date(Math.max(fixedNow, src.mtimeMs));",
        '  fs.utimesSync("built.txt", builtAt, builtAt);',
        "}",
        'const built = fs.readFileSync("built.txt", "utf8");',
        'process.exit(built.includes("BROKEN") ? 1 : 0);',
      ].join("\n"),
    );
    const cmd = `node "${join(side, "whole-second-make.cjs")}" ${fixedNow}`;
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(fixedNow);
    try {
      const res = await checkCanFail(repo, { command: cmd, edits: [{ file: "lib.txt", find: "x = 1", replace: "x = BROKEN" }] });
      expect(res.entry.verdict).toBe("can-fail");
    } finally {
      nowSpy.mockRestore();
    }
    const after = spawnSync(process.execPath, [join(side, "whole-second-make.cjs"), String(fixedNow)], { cwd: repo, encoding: "utf8" });
    expect(after.status).toBe(0);
    expect(readFileSync(join(repo, "built.txt"), "utf8")).toBe("x = 1\n");
  });
});

describe.skipIf(process.platform === "win32")("can-fail over a symlink that leads nowhere", () => {
  it("puts the file back over a symlink to itself that the break wrote", async () => {
    const repo = makeRepo({ "keep.txt": "keep\n" });
    symlinkSync("loop", join(repo, "loop"));
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a symlink to itself");
    git(repo, "switch", "-q", "-c", "fix");
    git(repo, "rm", "-q", "loop");
    writeFileSync(join(repo, "loop"), "a file now\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "a file");
    const res = await checkCanFail(repo, { command: "node -e \"require('fs').readFileSync('loop')\"", againstRef: "main" });
    expect(res.entry.restored).toBe(true);
    expect(lstatSync(join(repo, "loop")).isFile()).toBe(true);
    expect(readFileSync(join(repo, "loop"), "utf8")).toBe("a file now\n");
  });
});

// A same-size break, return 1 to return 2, in a check that finishes well inside one second.
const LIB = "def f():\n    return 1\n";
const TEST = 'import lib, sys\nprint("f() =", lib.f())\nsys.exit(0 if lib.f() == 1 else 1)\n';

describe.skipIf(!python)("can-fail on a Python check", () => {
  const pyRepo = (lib: string): string => {
    const repo = makeRepo({ "lib.py": lib, "test_lib.py": TEST });
    upsertCheck(repo, { id: "py", lane: "unit", command: "python3 test_lib.py", covers: ["lib.py"] });
    return repo;
  };
  const runPython = (repo: string) => spawnSync("python3", ["test_lib.py"], { cwd: repo, encoding: "utf8" });

  it("proves the check, and Python then runs the restored source, not the break's bytecode", async () => {
    const repo = pyRepo(LIB);
    // Saved a while ago, so the break lands in a later second than the original.
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(repo, "lib.py"), old, old);
    const res = await checkCanFail(repo, { checkId: "py", edits: [{ file: "lib.py", find: "return 1", replace: "return 2" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(readFileSync(join(repo, "lib.py"), "utf8")).toBe(LIB);
    const after = runPython(repo);
    expect(after.stdout.replace(/\r\n/g, "\n")).toBe("f() = 1\n");
    expect(after.status).toBe(0);
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeDefined();
  });

  it("proves the check when the source was saved in the same second the break is written", async () => {
    const repo = pyRepo(LIB);
    const now = new Date();
    utimesSync(join(repo, "lib.py"), now, now);
    const res = await checkCanFail(repo, { checkId: "py", edits: [{ file: "lib.py", find: "return 1", replace: "return 2" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(runPython(repo).status).toBe(0);
  });

  it("leaves a repro check's buggy source running as the bug, not as the fix", async () => {
    const repo = makeRepo({ "lib.py": "def f():\n    return 2\n", "test_lib.py": TEST });
    upsertCheck(repo, { id: "bug", lane: "unit", command: "python3 test_lib.py", covers: ["lib.py"], reproduces: "f returns 2 instead of 1" });
    const old = new Date(Date.now() - 60_000);
    utimesSync(join(repo, "lib.py"), old, old);
    const res = await checkCanFail(repo, { checkId: "bug", edits: [{ file: "lib.py", find: "return 2", replace: "return 1" }] });
    expect(res.entry.verdict).toBe("reproduces");
    const after = runPython(repo);
    expect(after.stdout.replace(/\r\n/g, "\n")).toBe("f() = 2\n");
    expect(after.status).toBe(1);
  });
});

describe.skipIf(!make)("can-fail on a make-built C check", () => {
  it("makes the check rebuild from the restored source", async () => {
    const repo = makeRepo({
      "lib.c": "int add(int a, int b) { return a + b; }\n",
      "t.c": '#include <stdio.h>\nint add(int, int);\nint main(void) { if (add(2, 3) != 5) { printf("FAIL\\n"); return 1; } printf("PASS\\n"); return 0; }\n',
      Makefile: "t: t.c lib.c\n\tcc -o t t.c lib.c\n",
      ".gitignore": "t\n",
    });
    const runBin = process.platform === "win32" ? ".\\t" : "./t";
    upsertCheck(repo, { id: "c", lane: "unit", command: `make -s t && ${runBin}`, covers: ["lib.c"] });
    const res = await checkCanFail(repo, { checkId: "c", edits: [{ file: "lib.c", find: "a + b", replace: "a - b" }] });
    expect(res.entry.verdict).toBe("can-fail");
    expect(spawnSync("make", ["-s", "t"], { cwd: repo, encoding: "utf8" }).status).toBe(0);
    const after = spawnSync(join(repo, process.platform === "win32" ? "t.exe" : "t"), [], { cwd: repo, encoding: "utf8" });
    expect(after.stdout.replace(/\r\n/g, "\n")).toBe("PASS\n");
  });
});
