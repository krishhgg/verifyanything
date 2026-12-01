import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../src/cli.js";

function csv(text) {
  const file = join(mkdtempSync(join(tmpdir(), "csvtool-")), "data.csv");
  writeFileSync(file, text);
  return file;
}

const SALES = csv("item,qty,price\nlamp,2,-5\nchair,4,40\ndesk,1,120\n");

test("stats of a column", () => {
  const r = run(["stats", SALES, "--column", "price"]);
  assert.equal(r.code, 0);
  assert.match(r.stdout, /count 3/);
  assert.match(r.stdout, /sum 155/);
  assert.match(r.stdout, /max 120/);
});

test("filter with =", () => {
  const r = run(["filter", SALES, "--where", "item=chair"]);
  assert.equal(r.stdout, "item,qty,price\nchair,4,40\n");
});

test("unknown command is a usage error", () => {
  assert.equal(run(["explode", SALES]).code, 2);
});
