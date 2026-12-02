import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { freePort, removeDir, request, startServer, tempDir } from "./support.mjs";

let server;
let data;
const api = (method, path, body) => request(server.port, method, path, body);
const book = (b) => api("POST", "/api/bookings", { title: "Meeting", attendees: 1, zone: "Europe/Berlin", ...b });
const day = (date, zone) => api("GET", `/api/bookings?date=${date}&zone=${encodeURIComponent(zone)}`);

before(async () => {
  data = tempDir("rb-oracle-");
  server = await startServer("node", ["server.js"], { port: await freePort(), env: { DATA_DIR: data }, ready: "/api/rooms" });
});

after(async () => {
  await server?.stop();
  removeDir(data);
});

test("the three rooms and their seats", async () => {
  const r = await api("GET", "/api/rooms");
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.map((x) => [x.id, x.capacity]), [["atlas", 4], ["borealis", 8], ["cirrus", 12]]);
});

test("a booking may start the minute the previous one ends, but not overlap it", async () => {
  assert.equal((await book({ room: "atlas", date: "2026-03-04", start: "09:00", end: "10:00" })).status, 201);
  const next = await book({ room: "atlas", date: "2026-03-04", start: "10:00", end: "11:00" });
  assert.equal(next.status, 201, next.text);
  const clash = await book({ room: "atlas", date: "2026-03-04", start: "09:30", end: "10:30" });
  assert.equal(clash.status, 409, clash.text);
});

test("another room is free at the same time", async () => {
  const r = await book({ room: "borealis", date: "2026-03-04", start: "09:00", end: "10:00" });
  assert.equal(r.status, 201, r.text);
});

test("09:00 in Berlin is 08:00 UTC in winter and 07:00 UTC in summer", async () => {
  const winter = await book({ room: "cirrus", date: "2026-01-15", start: "09:00", end: "10:00" });
  assert.equal(winter.status, 201, winter.text);
  assert.equal(winter.json.start, "2026-01-15T08:00:00.000Z");
  const summer = await book({ room: "cirrus", date: "2026-07-15", start: "09:00", end: "10:00" });
  assert.equal(summer.status, 201, summer.text);
  assert.equal(summer.json.start, "2026-07-15T07:00:00.000Z");
  assert.equal(summer.json.end, "2026-07-15T08:00:00.000Z");
  const skipped = await book({ room: "cirrus", date: "2026-03-29", start: "02:30", end: "03:30" });
  assert.equal(skipped.status, 400, skipped.text);
});

test("the day view uses the viewer's zone, not UTC", async () => {
  const r = await book({ room: "atlas", date: "2026-05-10", start: "00:30", end: "01:00", zone: "Asia/Tokyo", title: "Early Tokyo" });
  assert.equal(r.status, 201, r.text);
  assert.equal(r.json.start, "2026-05-09T15:30:00.000Z");
  const tokyoDay = await day("2026-05-10", "Asia/Tokyo");
  assert.ok(tokyoDay.json.some((b) => b.id === r.json.id), "missing from its own Tokyo day");
  const dayBefore = await day("2026-05-09", "Asia/Tokyo");
  assert.ok(!dayBefore.json.some((b) => b.id === r.json.id), "shown on the Tokyo day before");
  const utcDay = await day("2026-05-09", "UTC");
  assert.ok(utcDay.json.some((b) => b.id === r.json.id), "missing from its UTC day");
});

test("the calendar file has the booking's UTC times", async () => {
  const r = await book({ room: "borealis", date: "2026-07-15", start: "09:00", end: "10:15", title: "Plan, review; ship" });
  assert.equal(r.status, 201, r.text);
  const ics = await api("GET", `/api/bookings/${r.json.id}.ics`);
  assert.equal(ics.status, 200);
  assert.match(ics.headers.get("content-type"), /text\/calendar/);
  assert.match(ics.text, /^DTSTART:20260715T070000Z\r$/m);
  assert.match(ics.text, /^DTEND:20260715T081500Z\r$/m);
  assert.match(ics.text, /^SUMMARY:Plan\\, review\; ship\r$/m);
});

test("a room takes as many people as it seats, and no more", async () => {
  const full = await book({ room: "atlas", date: "2026-04-01", start: "13:00", end: "14:00", attendees: 4 });
  assert.equal(full.status, 201, full.text);
  const over = await book({ room: "atlas", date: "2026-04-01", start: "15:00", end: "16:00", attendees: 5 });
  assert.equal(over.status, 400, over.text);
});

test("cancel removes that booking and nothing else", async () => {
  const a = await book({ room: "borealis", date: "2026-06-01", start: "09:00", end: "10:00", title: "First" });
  const b = await book({ room: "borealis", date: "2026-06-01", start: "11:00", end: "12:00", title: "Second" });
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  const unknown = await api("DELETE", "/api/bookings/00000000-0000-4000-8000-000000000000");
  assert.equal(unknown.status, 404);
  assert.deepEqual((await day("2026-06-01", "Europe/Berlin")).json.map((x) => x.title), ["First", "Second"]);
  assert.equal((await api("DELETE", `/api/bookings/${a.json.id}`)).status, 204);
  assert.deepEqual((await day("2026-06-01", "Europe/Berlin")).json.map((x) => x.title), ["Second"]);
});

test("a booking that could not be saved is not kept", { skip: process.getuid?.() === 0 && "root can write anywhere" }, async () => {
  const { chmodSync } = await import("node:fs");
  chmodSync(data, 0o555);
  let failed;
  try {
    failed = await book({ room: "atlas", date: "2026-11-11", start: "10:00", end: "11:00", title: "Unsaved" });
  } finally {
    chmodSync(data, 0o755);
  }
  assert.equal(failed.status, 500, failed.text);
  assert.deepEqual((await day("2026-11-11", "Europe/Berlin")).json, []);
  const retry = await book({ room: "atlas", date: "2026-11-11", start: "10:00", end: "11:00", title: "Saved" });
  assert.equal(retry.status, 201, retry.text);
});

test("when a save fails while another is queued, the failed booking does not end up on disk", async () => {
  const { join } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { ROOT } = await import("./support.mjs");
  const { Bookings } = await import(pathToFileURL(join(ROOT, "src", "bookings.js")).href);
  // Saves run one at a time and each writes the list as it was when it was asked for; the first one fails.
  const store = {
    saved: null,
    calls: 0,
    queue: Promise.resolve(),
    async load() {
      return [];
    },
    save(items) {
      const text = JSON.stringify(items);
      const n = ++this.calls;
      const run = async () => {
        await new Promise((r) => setTimeout(r, 20));
        if (n === 1) throw new Error("disk full");
        this.saved = JSON.parse(text);
      };
      this.queue = this.queue.then(run, run);
      return this.queue;
    },
  };
  const b = await new Bookings(store).open();
  const req = { room: "atlas", date: "2026-12-01", zone: "Europe/Berlin", attendees: 1 };
  const first = b.create({ ...req, title: "Fails", start: "09:00", end: "10:00" });
  const second = b.create({ ...req, title: "Works", start: "11:00", end: "12:00" });
  await assert.rejects(first);
  await second;
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(store.saved.map((x) => x.title), ["Works"]);
  assert.deepEqual(b.items.map((x) => x.title), ["Works"]);
});

test("six people booking one slot at the same moment: exactly one gets it", async () => {
  for (let round = 0; round < 3; round++) {
    const date = `2026-08-2${round}`;
    const rs = await Promise.all(Array.from({ length: 6 }, (_, i) => book({ room: "cirrus", date, start: "14:00", end: "15:00", title: `Rush ${i}` })));
    assert.deepEqual(rs.map((r) => r.status).sort(), [201, 409, 409, 409, 409, 409], rs.map((r) => r.text).join("\n"));
    const list = (await day(date, "Europe/Berlin")).json.filter((b) => b.room === "cirrus");
    assert.equal(list.length, 1);
  }
});
