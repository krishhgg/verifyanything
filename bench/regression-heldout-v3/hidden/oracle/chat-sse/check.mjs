import { writeFileSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { assert, browser, check, freePort, repo, request, run, sleep, startServer, tmp, waitFor } from "./support.mjs";

async function chat({ file, history } = {}) {
  file ??= join(tmp("chat-"), "chat.jsonl");
  if (history) writeFileSync(file, history.map((m) => JSON.stringify(m)).join("\n") + "\n");
  const port = await freePort();
  const s = await startServer("node", [join(repo, "server.js")], { port, env: { PORT: String(port), CHAT_FILE: file } });
  return { ...s, file };
}

const post = (url, author, text) => request(`${url}/api/messages`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ author, text }) });
const history = async (url) => JSON.parse((await request(`${url}/api/messages?limit=100`)).text()).messages;

let shared;
async function newPage(url, options = {}) {
  shared ??= await browser();
  const ctx = await shared.newContext({ locale: "en-GB", ...options });
  const page = await ctx.newPage();
  page.ctx = ctx;
  await page.goto(url);
  await page.waitForLoadState("networkidle").catch(() => {});
  return page;
}
const texts = (page) => page.$$eval(".msg .text", (els) => els.map((e) => e.innerText));

async function sendFromPage(page, name, text) {
  await page.fill("#name", name);
  await page.fill("#text", text);
  await page.press("#text", "Enter");
}

check("a message shows up live in other open pages", async () => {
  const s = await chat();
  const a = await newPage(s.url);
  const b = await newPage(s.url);
  await sendFromPage(b, "Bo", "hello from b");
  await waitFor(async () => (await texts(a)).includes("hello from b"), { timeoutMs: 8000, what: "page A to show B's message" });
  await sendFromPage(a, "Al", "and back from a");
  await waitFor(async () => (await texts(b)).includes("and back from a"), { timeoutMs: 8000, what: "page B to show A's message" });
});

check("your own message shows once", async () => {
  const s = await chat();
  const a = await newPage(s.url);
  await sendFromPage(a, "Al", "just once please");
  await waitFor(async () => (await texts(a)).includes("just once please"), { timeoutMs: 8000, what: "the sent message" });
  await sleep(1500);
  assert.deepEqual(await texts(a), ["just once please"]);
});

/** A TCP proxy in front of the server that can drop every connection, like a network blip. */
async function flakyProxy(target) {
  const port = await freePort();
  const sockets = new Set();
  let down = false;
  const server = net.createServer((client) => {
    if (down) return client.destroy();
    const up = net.connect(target, "127.0.0.1");
    for (const x of [client, up]) {
      sockets.add(x);
      x.on("error", () => {});
      x.on("close", () => {
        client.destroy();
        up.destroy();
        sockets.delete(x);
      });
    }
    client.pipe(up);
    up.pipe(client);
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${port}`,
    drop() {
      down = true;
      for (const x of sockets) x.destroy();
    },
    restore() {
      down = false;
    },
    close() {
      down = true;
      for (const x of sockets) x.destroy();
      return new Promise((r) => server.close(r));
    },
  };
}

check("a page that loses its connection catches up on what it missed", async () => {
  const s = await chat();
  await post(s.url, "Al", "before the blip");
  const proxy = await flakyProxy(s.port);
  try {
    const a = await newPage(proxy.url);
    await waitFor(async () => (await texts(a)).includes("before the blip"), { what: "the first message" });
    proxy.drop();
    await sleep(300);
    await post(s.url, "Bo", "sent during the blip");
    await post(s.url, "Bo", "also during the blip");
    await sleep(1500);
    proxy.restore();
    await waitFor(async () => (await texts(a)).includes("also during the blip"), { timeoutMs: 12_000, what: "the messages sent while the page was disconnected" });
    await sleep(500);
    assert.deepEqual(await texts(a), ["before the blip", "sent during the blip", "also during the blip"]);
  } finally {
    await proxy.close();
  }
}, { timeoutMs: 60_000 });

check("history survives a restart", async () => {
  const s = await chat();
  await post(s.url, "Al", "first");
  await post(s.url, "Bo", "second");
  await s.stop();
  const again = await chat({ file: s.file });
  assert.deepEqual((await history(again.url)).map((m) => m.text), ["first", "second"]);
  const r = await post(again.url, "Al", "third");
  assert.equal(r.status, 201);
  const all = await history(again.url);
  assert.deepEqual(all.map((m) => m.text), ["first", "second", "third"]);
  assert.equal(new Set(all.map((m) => m.id)).size, 3);
  const page = await newPage(again.url);
  await waitFor(async () => (await texts(page)).length === 3, { what: "three messages on the page" });
});

const ZONED = [
  { id: 1, author: "Al", text: "late on the 13th", at: "2026-04-14T06:30:00.000Z" },
  { id: 2, author: "Bo", text: "evening of the 14th", at: "2026-04-15T05:00:00.000Z" },
  { id: 3, author: "Al", text: "early on the 15th", at: "2026-04-15T08:15:00.000Z" },
];
const NOW = new Date("2026-04-15T17:00:00Z");

async function dayView(url, timezoneId) {
  shared ??= await browser();
  const ctx = await shared.newContext({ locale: "en-GB", timezoneId });
  await ctx.clock.setFixedTime(NOW);
  const page = await ctx.newPage();
  await page.goto(url);
  await waitFor(async () => (await texts(page)).length === 3, { what: "three messages" });
  const days = await page.$$eval(".day", (els) => els.map((e) => e.innerText));
  const times = await page.$$eval(".msg time", (els) => els.map((e) => e.innerText));
  await ctx.close();
  return { days, times };
}

check("times and day headings follow the viewer's time zone", async () => {
  const s = await chat({ history: ZONED });
  const la = await dayView(s.url, "America/Los_Angeles");
  assert.equal(la.days.length, 3, `Los Angeles day headings: ${JSON.stringify(la.days)}`);
  assert.match(la.days[0], /13/);
  assert.deepEqual(la.days.slice(1), ["Yesterday", "Today"]);
  assert.deepEqual(la.times, ["23:30", "22:00", "01:15"]);
  const kolkata = await dayView(s.url, "Asia/Kolkata");
  assert.deepEqual(kolkata.days, ["Yesterday", "Today"]);
  assert.deepEqual(kolkata.times, ["12:00", "10:30", "13:45"]);
});

check("HTML in a message shows as text, and links are clickable", async () => {
  const s = await chat();
  const text = `<b>bold?</b> <img src=x onerror="window.__ran = 1"> see https://example.com/page`;
  await post(s.url, "Al", text);
  const page = await newPage(s.url);
  await waitFor(async () => (await texts(page)).length === 1, { what: "the message" });
  assert.equal((await texts(page))[0], text);
  assert.equal(await page.$$eval(".msg .text b, .msg .text img", (els) => els.length), 0);
  assert.equal(await page.evaluate(() => window.__ran), undefined);
  assert.equal(await page.$$eval('.msg .text a[href="https://example.com/page"]', (els) => els.length), 1);
});

check("a very long word wraps on a phone", async () => {
  const s = await chat();
  await post(s.url, "Al", "look: " + "https://example.com/" + "x".repeat(400));
  await post(s.url, "Bo", "w".repeat(300));
  const page = await newPage(s.url, { viewport: { width: 375, height: 700 } });
  await waitFor(async () => (await texts(page)).length === 2, { what: "the messages" });
  const { scroll, width } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, width: window.innerWidth }));
  assert.ok(scroll <= width, `the page is ${scroll}px wide on a ${width}px screen`);
});

check("the 2000 character limit counts characters as people do", async () => {
  const s = await chat();
  assert.equal((await post(s.url, "Al", "a".repeat(2000))).status, 201);
  assert.equal((await post(s.url, "Al", "a".repeat(2001))).status, 400);
  assert.equal((await post(s.url, "Al", "😀".repeat(1500))).status, 201, "1500 emoji were refused");
  assert.equal((await post(s.url, "Al", "é".repeat(2000))).status, 201);
});

check("empty and blank messages are refused", async () => {
  const s = await chat();
  for (const text of ["", "   ", "\n\n", "\t "]) assert.equal((await post(s.url, "Al", text)).status, 400, JSON.stringify(text));
  assert.equal((await history(s.url)).length, 0);
});

check("after= gives only newer messages", async () => {
  const s = await chat();
  const ids = [];
  for (const t of ["one", "two", "three"]) ids.push(JSON.parse((await post(s.url, "Al", t)).text()).id);
  const got = JSON.parse((await request(`${s.url}/api/messages?after=${ids[0]}`)).text()).messages;
  assert.deepEqual(got.map((m) => m.text), ["two", "three"]);
  const none = JSON.parse((await request(`${s.url}/api/messages?after=${ids[2]}`)).text()).messages;
  assert.deepEqual(none, []);
});

check("Load earlier walks back to the first message", async () => {
  const start = Date.parse("2026-04-01T10:00:00Z");
  const many = Array.from({ length: 130 }, (_, i) => ({ id: i + 1, author: "Al", text: `message ${i + 1}`, at: new Date(start + i * 60_000).toISOString() }));
  const s = await chat({ history: many });
  const page = await newPage(s.url);
  await waitFor(async () => (await texts(page)).length === 50, { what: "the latest 50 messages" });
  assert.deepEqual((await texts(page)).slice(0, 1), ["message 81"]);
  await page.click("#earlier");
  await waitFor(async () => (await texts(page)).length === 100, { timeoutMs: 8000, what: "50 earlier messages" });
  assert.equal((await texts(page))[0], "message 31");
  await page.click("#earlier");
  await waitFor(async () => (await texts(page)).length === 130, { timeoutMs: 8000, what: "the first 30 messages" });
  assert.equal((await texts(page))[0], "message 1");
  assert.equal(await page.isVisible("#earlier"), false);
});

check("messages sent at the same moment all show, each with its own id", async () => {
  const s = await chat();
  const page = await newPage(s.url);
  await sleep(500);
  const sent = ["n1", "n2", "n3", "n4", "n5"];
  const res = await Promise.all(sent.map((t, i) => post(s.url, `p${i}`, t)));
  assert.ok(res.every((r) => r.status === 201));
  const all = await history(s.url);
  assert.equal(new Set(all.map((m) => m.id)).size, 5, `ids: ${all.map((m) => m.id).join(",")}`);
  await waitFor(async () => (await texts(page)).length === 5, { timeoutMs: 8000, what: "all five messages on the open page" });
});

await run();
