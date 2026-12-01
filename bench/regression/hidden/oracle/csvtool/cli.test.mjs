// The documented command line, through the real binary.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repo } from "./support.mjs";

const dir = mkdtempSync(join(tmpdir(), "oracle-csv-"));
after(() => rmSync(dir, { recursive: true, force: true }));
function file(name, text) {
  const p = join(dir, name);
  writeFileSync(p, text);
  return p;
}
function csvtool(...args) {
  const r = spawnSync(process.execPath, [join(repo, "bin", "csvtool.js"), ...args], { cwd: dir, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const stat = (out, name) => out.split("\n").find((l) => l.startsWith(name + " "))?.slice(name.length + 1);

/** A reference RFC 4180 reader, written separately from the tool's parser. */
function rows(text) {
  const out = [];
  let row = [];
  let f = "";
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        f += '"';
        i++;
      } else if (c === '"') q = false;
      else f += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(f);
      f = "";
    } else if (c === "\n") {
      row.push(f);
      out.push(row);
      row = [];
      f = "";
    } else f += c;
  }
  if (f || row.length) {
    row.push(f);
    out.push(row);
  }
  return out;
}

const PEOPLE = file("people.csv", 'name,qty,note\n"Smith, J",10,"said ""hi""\nthen left"\nAnn,9,\nBo,4,x\nCy,3,y\n');

test("quoted fields with commas and newlines stay one field", () => {
  const r = csvtool("stats", PEOPLE, "--column", "qty");
  assert.equal(r.code, 0);
  assert.equal(stat(r.out, "count"), "4");
  assert.equal(stat(r.out, "sum"), "26");
});

test("head -n 2 prints the header and two rows, quoted as RFC 4180", () => {
  const r = csvtool("head", PEOPLE, "-n", "2");
  assert.equal(r.code, 0);
  assert.equal(r.out, 'name,qty,note\n"Smith, J",10,"said ""hi""\nthen left"\nAnn,9,\n');
});

test("min and max of positive numbers", () => {
  const r = csvtool("stats", PEOPLE, "--column", "qty");
  assert.equal(stat(r.out, "min"), "3");
  assert.equal(stat(r.out, "max"), "10");
});

test("a missing file exits 1, bad arguments exit 2", () => {
  assert.equal(csvtool("head", join(dir, "missing.csv")).code, 1);
  assert.equal(csvtool("explode", PEOPLE).code, 2);
  assert.equal(csvtool("stats", PEOPLE, "--column", "nope").code, 2);
  assert.equal(csvtool("filter", PEOPLE, "--where", "bad").code, 2);
});

test("every --where operator, numbers compared as numbers", () => {
  const names = (where) => rows(csvtool("filter", PEOPLE, "--where", where).out).slice(1).map((r) => r[0]);
  assert.deepEqual(names("qty>9"), ["Smith, J"]);
  assert.deepEqual(names("qty>=9"), ["Smith, J", "Ann"]);
  assert.deepEqual(names("qty<=4"), ["Bo", "Cy"]);
  assert.deepEqual(names("qty<4"), ["Cy"]);
  assert.deepEqual(names("name!=Ann"), ["Smith, J", "Bo", "Cy"]);
  assert.deepEqual(names("name=Bo"), ["Bo"]);
});

test("CRLF line ends and a byte order mark", () => {
  const excel = file("excel.csv", "\uFEFFitem,price\r\nlamp,25\r\ndesk,120\r\n");
  const r = csvtool("stats", excel, "--column", "price");
  assert.equal(r.code, 0, r.err);
  assert.equal(stat(r.out, "sum"), "145");
  const first = csvtool("filter", excel, "--where", "item=desk");
  assert.equal(first.out, "item,price\ndesk,120\n");
});

test("stats skips blank cells", () => {
  const r = csvtool("stats", PEOPLE, "--column", "note");
  assert.equal(stat(r.out, "count"), "0");
  const gaps = file("gaps.csv", "a,b\n1,\n,2\n3,\n");
  const s = csvtool("stats", gaps, "--column", "a");
  assert.equal(stat(s.out, "count"), "2");
  assert.equal(stat(s.out, "mean"), "2");
});

test("--out writes the result, and a failed run leaves the old file alone", () => {
  const out = join(dir, "out.csv");
  assert.equal(csvtool("filter", PEOPLE, "--where", "qty>=9", "--out", out).code, 0);
  const written = readFileSync(out, "utf8");
  assert.equal(written, 'name,qty,note\n"Smith, J",10,"said ""hi""\nthen left"\nAnn,9,\n');
  assert.equal(csvtool("filter", PEOPLE, "--where", "nope>1", "--out", out).code, 2);
  assert.equal(readFileSync(out, "utf8"), written);
});
