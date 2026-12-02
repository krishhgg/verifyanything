import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeDir, ROOT, run, tempDir } from "./support.mjs";

test("the package installs from its tarball and the installed command works", () => {
  const dir = tempDir("fsync-install-");
  try {
    const pack = run("npm", ["pack", "--silent", "--pack-destination", dir], { timeoutMs: 120_000 });
    assert.equal(pack.code, 0, pack.stderr);
    const tarball = join(dir, pack.stdout.trim().split("\n").at(-1));
    const prefix = join(dir, "prefix");
    const inst = run("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "--offline", tarball], { timeoutMs: 120_000 });
    assert.equal(inst.code, 0, inst.stderr);
    const bin = join(prefix, "node_modules", ".bin", "filesync");
    const version = run(bin, ["--version"], { cwd: dir });
    assert.equal(version.code, 0, version.stderr);
    assert.equal(version.stdout.trim(), JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version);
    mkdirSync(join(dir, "s"));
    writeFileSync(join(dir, "s", "f.txt"), "x");
    const r = run(bin, [join(dir, "s"), join(dir, "d")], { cwd: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(readFileSync(join(dir, "d", "f.txt"), "utf8"), "x");
  } finally {
    removeDir(dir);
  }
});
