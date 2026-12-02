import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeDir, run, tempDir } from "./support.mjs";

let dir;
const clean = (args, opts = {}) => run("python3", ["-m", "expenseclean", ...args], { timeoutMs: 30_000, ...opts });

const MESSY = [
  "Date , Description,  AMOUNT ,Currency",
  '2026-03-04,Coffee   beans ,"$1,234.50",',
  "2026-03-04,Refund,(45.00),USD",
  "03/05/2026,Lunch,-12,",
  "4 Mar 2026,Taxi,12 €,EUR",
  "2026-03-04T23:30:00-05:00,Late snack,3.10,",
  "2026-03-04T00:30:00+09:00,Early train,7.20,",
  '"Mar 6, 2026","Hotel, two nights",¥21000,JPY',
  '2026-03-06,Hotel tax,"¥1,200",',
  '2026-03-07,Coffee beans,"$1,234.50",',
  "2026-03-04,Coffee beans,1234.50,USD",
  "02/30/2026,Bad date,5,",
  "2026-03-08,Too precise,$1.005,",
  "2026-03-08,Yen fraction,10.5,JPY",
  "03/08/26,Short year,5,",
  "2026-03-09,Symbol clash,€5,USD",
  "",
].join("\n");

const EXPECTED = [
  "date,description,amount,currency",
  "2026-03-04,Coffee beans,1234.50,USD",
  "2026-03-04,Refund,-45.00,USD",
  "2026-03-04,Taxi,12.00,EUR",
  "2026-03-04,Late snack,3.10,USD",
  "2026-03-04,Early train,7.20,USD",
  "2026-03-05,Lunch,-12.00,USD",
  '2026-03-06,"Hotel, two nights",21000,JPY',
  "2026-03-06,Hotel tax,1200,JPY",
  "2026-03-07,Coffee beans,1234.50,USD",
  "",
].join("\n");

before(() => {
  dir = tempDir("ec-oracle-");
  writeFileSync(join(dir, "messy.csv"), "﻿" + MESSY);
});

after(() => removeDir(dir));

test("a messy export comes out as the README says, with rejects and exact totals", () => {
  const r = clean([join(dir, "messy.csv"), "--out", join(dir, "out.csv"), "--rejects", join(dir, "rejects.csv")]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(join(dir, "out.csv"), "utf8"), EXPECTED);
  assert.match(r.stderr, /^read 15 rows: 9 written, 1 duplicate dropped, 5 rejected$/m);
  const totals = r.stderr.split("\n").filter((l) => /^\s+2026-/.test(l)).map((l) => l.trim());
  assert.deepEqual(totals, ["2026-03 EUR 12.00", "2026-03 JPY 22200", "2026-03 USD 2422.30"]);
  const rejects = readFileSync(join(dir, "rejects.csv"), "utf8").trim().split("\n").slice(1).map((l) => l.split(",")[0]);
  assert.deepEqual(rejects, ["12", "13", "14", "15", "16"]);
});

test("--day-first reads 03/05/2026 as 3 May", () => {
  const r = clean([join(dir, "messy.csv"), "--day-first"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /^2026-05-03,Lunch,-12\.00,USD$/m);
  assert.doesNotMatch(r.stdout, /2026-03-05,Lunch/);
});

test("stdout holds the clean CSV and nothing else", () => {
  const r = clean([join(dir, "messy.csv")]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, EXPECTED);
});

test("the result is the same in every time zone", () => {
  for (const TZ of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles", "Asia/Kolkata"]) {
    const r = clean([join(dir, "messy.csv")], { env: { TZ } });
    assert.equal(r.stdout, EXPECTED, `TZ=${TZ}`);
  }
});

test("the same input gives the same output on every run", () => {
  const outs = new Set();
  for (let i = 0; i < 6; i++) outs.add(clean([join(dir, "messy.csv")]).stdout);
  assert.equal(outs.size, 1, `${outs.size} different outputs from 6 runs`);
});

test("--strict exits 1 when rows were rejected and 0 when none were", () => {
  assert.equal(clean([join(dir, "messy.csv"), "--strict"]).code, 1);
  writeFileSync(join(dir, "tidy.csv"), "date,description,amount\n2026-01-02,Rent,1500\n");
  const ok = clean([join(dir, "tidy.csv"), "--strict"]);
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(ok.stdout, "date,description,amount,currency\n2026-01-02,Rent,1500.00,USD\n");
});

test("--out may be the input file", () => {
  const f = join(dir, "inplace.csv");
  writeFileSync(f, MESSY);
  const r = clean([f, "--out", f]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(readFileSync(f, "utf8"), EXPECTED);
});

test("separators that don't group in threes are rejected, and short rows are read as empty cells", () => {
  writeFileSync(join(dir, "edge.csv"), "date,description,amount,currency\n2026-02-01,Euro style,\"1,23\",\n2026-02-02,Short row,4.50\n2026-02-03,Grouped,\"12,345,678.90\",\n");
  const r = clean([join(dir, "edge.csv")]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "date,description,amount,currency\n2026-02-02,Short row,4.50,USD\n2026-02-03,Grouped,12345678.90,USD\n");
  assert.match(r.stderr, /^read 3 rows: 2 written, 0 duplicates dropped, 1 rejected$/m);
});

test("an amount with too many decimals is rejected even when the currency comes from --currency", () => {
  writeFileSync(join(dir, "plain.csv"), "date,description,amount\n2026-02-01,Fee,1.005\n2026-02-02,Fee,10.5\n");
  const usd = clean([join(dir, "plain.csv"), "--strict"]);
  assert.equal(usd.code, 1, usd.stdout + usd.stderr);
  assert.equal(usd.stdout, "date,description,amount,currency\n2026-02-02,Fee,10.50,USD\n");
  const yen = clean([join(dir, "plain.csv"), "--currency", "JPY"]);
  assert.equal(yen.stdout, "date,description,amount,currency\n");
  assert.match(yen.stderr, /2 rejected/);
});

test("an input that can't be read stops with exit code 2 and a message", () => {
  const r = clean([dir]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stderr, /Traceback/);
});

test("a file without an amount column stops with exit code 2", () => {
  writeFileSync(join(dir, "noamount.csv"), "date,description,total\n2026-01-02,Rent,1500\n");
  const r = clean([join(dir, "noamount.csv")]);
  assert.equal(r.code, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /amount/);
});

test("50,000 rows take seconds, not minutes", () => {
  const lines = ["date,description,amount,currency"];
  for (let i = 0; i < 50_000; i++) lines.push(`2026-${String(1 + (i % 12)).padStart(2, "0")}-${String(1 + (i % 28)).padStart(2, "0")},Order ${i},${(i % 997) + 0.25},USD`);
  for (let i = 0; i < 500; i++) lines.push(lines[1 + i * 7]);
  writeFileSync(join(dir, "big.csv"), lines.join("\n") + "\n");
  const t0 = Date.now();
  const r = clean([join(dir, "big.csv"), "--out", join(dir, "big.out.csv")], { timeoutMs: 20_000 });
  const ms = Date.now() - t0;
  assert.equal(r.signal, null, `killed after ${ms} ms`);
  assert.equal(r.code, 0, r.stderr);
  assert.ok(ms < 10_000, `took ${ms} ms`);
  assert.match(r.stderr, /^read 50500 rows: 50000 written, 500 duplicates dropped, 0 rejected$/m);
});
