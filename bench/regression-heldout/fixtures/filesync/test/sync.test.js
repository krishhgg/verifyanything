import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isIgnored, parseIgnore } from "../src/ignore.js";
import { sync } from "../src/sync.js";

test("ignore rules: names at any depth, folders only, anchored paths", () => {
  const rules = parseIgnore("*.log\ncache/\n/out\n");
  assert.equal(isIgnored(rules, "a/b/debug.log", false), true);
  assert.equal(isIgnored(rules, "x/cache", true), true);
  assert.equal(isIgnored(rules, "x/cache", false), false);
  assert.equal(isIgnored(rules, "out", true), true);
});

test("copies new files and leaves ignored ones out", () => {
  const root = mkdtempSync(join(tmpdir(), "fs-"));
  try {
    const src = join(root, "src");
    mkdirSync(join(src, "sub"), { recursive: true });
    writeFileSync(join(src, "a.txt"), "hello");
    writeFileSync(join(src, "sub", "b.txt"), "world");
    writeFileSync(join(src, "skip.log"), "noise");
    writeFileSync(join(src, ".syncignore"), "*.log\n");
    const r = sync(src, join(root, "dest"));
    assert.deepEqual(r.copied, [".syncignore", "a.txt", "sub/b.txt"]);
    assert.equal(readFileSync(join(root, "dest", "sub", "b.txt"), "utf8"), "world");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
