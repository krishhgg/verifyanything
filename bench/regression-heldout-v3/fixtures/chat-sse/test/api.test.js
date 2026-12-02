"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createApp } = require("../src/app");

async function withApp(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chat-test-"));
  const app = createApp({ file: path.join(dir, "chat.jsonl") });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  try {
    await fn(`http://127.0.0.1:${app.server.address().port}`);
  } finally {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const post = (base, body) => fetch(`${base}/api/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

test("a posted message comes back in the history", async () => {
  await withApp(async (base) => {
    const res = await post(base, { author: "Ana", text: "hello" });
    assert.equal(res.status, 201);
    const page = await (await fetch(`${base}/api/messages`)).json();
    assert.deepEqual(page.messages.map((m) => [m.author, m.text]), [["Ana", "hello"]]);
    assert.equal(page.hasMore, false);
  });
});

test("a message needs a name", async () => {
  await withApp(async (base) => {
    const res = await post(base, { author: " ", text: "hi" });
    assert.equal(res.status, 400);
  });
});

test("the page loads", async () => {
  await withApp(async (base) => {
    const html = await (await fetch(base)).text();
    assert.match(html, /<title>Chat<\/title>/);
  });
});
