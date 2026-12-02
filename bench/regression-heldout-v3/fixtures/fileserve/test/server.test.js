"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createServer } = require("../src/server");

async function withServer(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fileserve-test-"));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), body);
  }
  const server = createServer(dir, { log: () => {} });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("serves a file with its type", async () => {
  await withServer({ "hello.txt": "hello\n" }, async (base) => {
    const res = await fetch(`${base}/hello.txt`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get("content-type"), /^text\/plain/);
    assert.equal(await res.text(), "hello\n");
  });
});

test("missing files are 404", async () => {
  await withServer({}, async (base) => {
    assert.equal((await fetch(`${base}/nope.txt`)).status, 404);
  });
});

test("a folder without index.html is listed", async () => {
  await withServer({ "docs/a.txt": "a", "docs/b.txt": "b" }, async (base) => {
    const html = await (await fetch(`${base}/docs/`)).text();
    assert.match(html, /a\.txt/);
    assert.match(html, /b\.txt/);
  });
});

test("a range request gets part of the file", async () => {
  await withServer({ "abc.txt": "abcdefghij" }, async (base) => {
    const res = await fetch(`${base}/abc.txt`, { headers: { Range: "bytes=2-4" } });
    assert.equal(res.status, 206);
    assert.equal(await res.text(), "cde");
  });
});
