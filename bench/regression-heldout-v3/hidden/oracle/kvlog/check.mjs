import { appendFileSync, statSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { assert, check, freePort, repo, request, run, sh, sleep, spawnProc, startServer, tmp, waitFor } from "./support.mjs";

let built;
function binary() {
  if (built) return built;
  const r = sh("cargo", ["build", "--release", "--offline", "--quiet"], { timeoutMs: 600_000 });
  assert.equal(r.code, 0, `cargo build failed: ${r.stderr.slice(-2000)}`);
  built = join(repo, "target", "release", "kvlog");
  return built;
}

async function kvlog(data = tmp("kv-")) {
  const port = await freePort();
  const s = await startServer(binary(), ["serve", "--data", data, "--port", String(port)], { port, readyPath: "/stats" });
  return { ...s, data };
}
const restart = async (s) => {
  await s.stop();
  return kvlog(s.data);
};

const key = (k) => encodeURIComponent(k);
const put = async (s, k, v) => {
  const r = await request(`${s.url}/kv/${key(k)}`, { method: "PUT", body: v });
  assert.equal(r.status, 204, `PUT ${k}: ${r.status} ${r.text()}`);
};
const get = async (s, k) => {
  const r = await request(`${s.url}/kv/${key(k)}`);
  return r.status === 200 ? r.text() : r.status;
};
const del = (s, k) => request(`${s.url}/kv/${key(k)}`, { method: "DELETE" });
const keys = async (s, prefix) => JSON.parse((await request(`${s.url}/keys${prefix === undefined ? "" : `?prefix=${encodeURIComponent(prefix)}`}`)).text());
const incr = async (s, k, body) => (await request(`${s.url}/incr/${key(k)}`, { method: "POST", body })).text().trim();

check("an overwritten key keeps its latest value after a restart", async () => {
  let s = await kvlog();
  await put(s, "color", "red");
  await put(s, "color", "green");
  await put(s, "color", "blue");
  await put(s, "size", "L");
  s = await restart(s);
  assert.equal(await get(s, "color"), "blue");
  assert.equal(await get(s, "size"), "L");
});

check("deleted keys stay deleted after a restart", async () => {
  let s = await kvlog();
  await put(s, "keep", "1");
  await put(s, "gone", "2");
  assert.equal((await del(s, "gone")).status, 204);
  s = await restart(s);
  assert.equal(await get(s, "gone"), 404);
  assert.deepEqual(await keys(s), ["keep"]);
});

check("writes made after a compaction survive a restart", async () => {
  let s = await kvlog();
  for (let i = 0; i < 5; i++) await put(s, `k${i}`, `v${i}`);
  await put(s, "k0", "v0b");
  assert.equal((await request(`${s.url}/compact`, { method: "POST" })).status, 200);
  await put(s, "after", "compaction");
  await put(s, "k1", "changed");
  await del(s, "k2");
  s = await restart(s);
  assert.equal(await get(s, "after"), "compaction");
  assert.equal(await get(s, "k1"), "changed");
  assert.equal(await get(s, "k0"), "v0b");
  assert.equal(await get(s, "k2"), 404);
});

check("empty values survive a compaction and a restart", async () => {
  let s = await kvlog();
  await put(s, "empty", "");
  await put(s, "full", "1");
  await put(s, "full", "2");
  assert.equal((await request(`${s.url}/compact`, { method: "POST" })).status, 200);
  s = await restart(s);
  assert.equal(await get(s, "empty"), "");
  assert.deepEqual(await keys(s), ["empty", "full"]);
});

check("long keys survive a restart", async () => {
  let s = await kvlog();
  const k300 = "k".repeat(300);
  const k512 = "x".repeat(512);
  await put(s, k300, "three hundred");
  await put(s, k512, "five twelve");
  await put(s, "short", "after them");
  s = await restart(s);
  assert.equal(await get(s, k300), "three hundred");
  assert.equal(await get(s, k512), "five twelve");
  assert.equal(await get(s, "short"), "after them");
});

check("a + in a key is a plus sign", async () => {
  const s = await kvlog();
  const r = await request(`${s.url}/kv/a+b`, { method: "PUT", body: "plus" });
  assert.equal(r.status, 204);
  assert.deepEqual(await keys(s), ["a+b"]);
  assert.equal(await get(s, "a+b"), "plus");
});

check("the write that starts an automatic compaction is kept", async () => {
  let s = await kvlog();
  let previous = -1;
  let last;
  for (let i = 1; i <= 3000; i++) {
    last = `value ${i}`;
    await put(s, "counter", last);
    const { stale_records: stale } = JSON.parse((await request(`${s.url}/stats`)).text());
    if (stale < previous) break;
    previous = stale;
  }
  assert.ok(previous > 0 && last !== "value 3000", "no automatic compaction happened");
  s = await restart(s);
  assert.equal(await get(s, "counter"), last);
}, { timeoutMs: 180_000 });

check("a write cut short by a crash loses only that write", async () => {
  let s = await kvlog();
  await put(s, "x", "before the crash");
  await put(s, "y", "also before");
  await s.stop("SIGKILL");
  // Half of a record: a header promising more bytes than follow.
  appendFileSync(join(s.data, "kvlog.dat"), Buffer.from([0x11, 0x22, 0x33, 0x44, 0x01, 0x05, 0, 0, 0, 0x40, 0, 0, 0, 0x7a, 0x7a]));
  s = await kvlog(s.data);
  assert.equal(await get(s, "x"), "before the crash");
  assert.equal(await get(s, "y"), "also before");
  await put(s, "z", "after the crash");
  s = await restart(s);
  assert.equal(await get(s, "z"), "after the crash");
  assert.equal(await get(s, "x"), "before the crash");
});

check("increments from many clients at once are never lost", async () => {
  const s = await kvlog();
  const clients = 8;
  const each = 25;
  await Promise.all(Array.from({ length: clients }, async () => {
    for (let i = 0; i < each; i++) await incr(s, "hits");
  }));
  assert.equal(await get(s, "hits"), String(clients * each));
});

check("a stalled client does not hold up the others", async () => {
  const s = await kvlog();
  await put(s, "k", "v");
  const stalled = net.connect(s.port, "127.0.0.1");
  await new Promise((r) => stalled.on("connect", r));
  stalled.on("error", () => {});
  // Headers promising a 100-byte value, then only 3 bytes of it.
  stalled.write("PUT /kv/slow HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc");
  try {
    await sleep(300);
    const t0 = Date.now();
    const r = await request(`${s.url}/kv/k`, { timeoutMs: 5000 }).catch((e) => ({ status: e.message }));
    assert.equal(r.status, 200, `another client waited ${Date.now() - t0} ms and got ${r.status}`);
  } finally {
    stalled.destroy();
  }
});

check("incr adds the number it is given, and refuses to overflow", async () => {
  const s = await kvlog();
  await put(s, "big", "9223372036854775806");
  assert.equal(await incr(s, "big"), "9223372036854775807");
  const over = await request(`${s.url}/incr/big`, { method: "POST", body: "1" });
  assert.equal(over.status, 409);
  assert.equal(await get(s, "big"), "9223372036854775807");
  assert.equal(await incr(s, "c", "5"), "5");
  assert.equal(await incr(s, "c", "-2"), "3");
  assert.equal(await incr(s, "c"), "4");
});

check("large values come back whole", async () => {
  const s = await kvlog();
  for (const size of [100 * 1024, 3 * 1024 * 1024]) {
    const value = "abcdefghij".repeat(size / 10);
    await put(s, `big${size}`, value);
    const back = await get(s, `big${size}`);
    assert.equal(typeof back === "string" ? back.length : back, value.length, `a ${size}-byte value came back as ${typeof back === "string" ? back.length : back}`);
    assert.ok(back === value);
  }
  const max = "m".repeat(8 * 1024 * 1024);
  await put(s, "max", max);
  assert.equal((await get(s, "max")).length, max.length);
  const tooBig = await request(`${s.url}/kv/huge`, { method: "PUT", body: "x".repeat(8 * 1024 * 1024 + 1) }).catch((e) => ({ status: e.code }));
  assert.equal(tooBig.status, 413);
}, { timeoutMs: 180_000 });

check("every export line is valid JSON, whatever the value holds", async () => {
  const s = await kvlog();
  const values = { quote: 'say "hi"', slash: "a\\b", lines: "one\ntwo\r\nthree", tab: "a\tb", bell: "ding\u0007\u0001", emoji: "ok 😀 ✓" };
  for (const [k, v] of Object.entries(values)) await put(s, k, v);
  const lines = (await request(`${s.url}/export`)).text().split("\n").filter(Boolean);
  assert.equal(lines.length, Object.keys(values).length, `export has ${lines.length} lines for ${Object.keys(values).length} keys`);
  const back = Object.fromEntries(lines.map((l) => {
    const o = JSON.parse(l);
    return [o.key, o.value];
  }));
  assert.deepEqual(back, values);
  const jq = sh("jq", ["-c", "."], { input: lines.join("\n") + "\n" });
  if (jq.code !== null) assert.equal(jq.code, 0, `jq rejected the export: ${jq.stderr}`);
});

check("keys in other scripts are listed as given", async () => {
  const s = await kvlog();
  await put(s, "café", "1");
  await put(s, "日本", "2");
  await put(s, "plain", "3");
  assert.deepEqual(await keys(s), ["café", "plain", "日本"]);
  const exported = (await request(`${s.url}/export`)).text().split("\n").filter(Boolean).map((l) => JSON.parse(l).key);
  assert.deepEqual(exported, ["café", "plain", "日本"]);
  assert.equal(await get(s, "café"), "1");
});

check("a key written over and over does not grow the log forever", async () => {
  const s = await kvlog();
  const value = "v".repeat(100);
  for (let w = 0; w < 4; w++) {
    await Promise.all(Array.from({ length: 4 }, async (_, c) => {
      for (let i = 0; i < 200; i++) await put(s, "counter", `${value}${w}${c}${i}`);
    }));
  }
  const size = statSync(join(s.data, "kvlog.dat")).size;
  // 3200 writes of ~120 bytes is ~380 KB; with compaction the log stays near 1000 records.
  assert.ok(size < 200_000, `the log is ${size} bytes after 3200 writes to one key`);
  const stats = JSON.parse((await request(`${s.url}/stats`)).text());
  assert.ok(stats.stale_records < 1100, `stale_records is ${stats.stale_records}`);
}, { timeoutMs: 180_000 });

check("a second kvlog on the same folder exits with code 3", async () => {
  const a = await kvlog();
  await put(a, "k", "v");
  const port = await freePort();
  const b = spawnProc(binary(), ["serve", "--data", a.data, "--port", String(port)]);
  const result = await Promise.race([b.exited, sleep(4000).then(() => "still running")]);
  assert.notEqual(result, "still running", "the second kvlog kept running on a folder in use");
  assert.equal(result.code, 3);
  assert.equal(await get(a, "k"), "v");
});

check("prefix lists only keys that start with it, in byte order", async () => {
  const s = await kvlog();
  for (const k of ["user:2", "user:10", "user;x", "users", "usex", "admin", "user:"]) await put(s, k, "1");
  assert.deepEqual(await keys(s, "user:"), ["user:", "user:10", "user:2"]);
  assert.deepEqual(await keys(s, "zzz"), []);
});

check("keys of 512 bytes work and longer ones are refused", async () => {
  const s = await kvlog();
  const k512 = "k".repeat(512);
  await put(s, k512, "ok");
  assert.equal(await get(s, k512), "ok");
  assert.equal(await get(s, "é".repeat(256)), 404);
  const r = await request(`${s.url}/kv/${"k".repeat(513)}`, { method: "PUT", body: "x" });
  assert.equal(r.status, 400);
});

await run();
