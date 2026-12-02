import { test } from "node:test";
import assert from "node:assert/strict";
import { freePort, removeDir, request, startServer, tempDir } from "./support.mjs";

test("bookings survive a restart and still block their slot", async () => {
  const data = tempDir("rb-oracle-");
  const port = await freePort();
  let server;
  try {
    server = await startServer("node", ["server.js"], { port, env: { DATA_DIR: data }, ready: "/api/rooms" });
    const a = await request(port, "POST", "/api/bookings", { room: "atlas", title: "Kickoff", date: "2026-10-05", start: "09:00", end: "10:00", zone: "Europe/Berlin" });
    assert.equal(a.status, 201, a.text);
    const b = await request(port, "POST", "/api/bookings", { room: "cirrus", title: "Retro", date: "2026-10-05", start: "16:00", end: "17:30", zone: "Europe/Berlin", attendees: 9 });
    assert.equal(b.status, 201, b.text);
    await server.stop("SIGTERM");

    server = await startServer("node", ["server.js"], { port, env: { DATA_DIR: data }, ready: "/api/rooms" });
    const list = await request(port, "GET", "/api/bookings?date=2026-10-05&zone=Europe%2FBerlin");
    assert.equal(list.status, 200, list.text);
    assert.deepEqual(
      list.json.map((x) => [x.title, x.room, x.start, x.end, x.attendees]),
      [
        ["Kickoff", "atlas", "2026-10-05T07:00:00.000Z", "2026-10-05T08:00:00.000Z", 1],
        ["Retro", "cirrus", "2026-10-05T14:00:00.000Z", "2026-10-05T15:30:00.000Z", 9],
      ],
    );
    const clash = await request(port, "POST", "/api/bookings", { room: "atlas", title: "Clash", date: "2026-10-05", start: "09:30", end: "10:00", zone: "Europe/Berlin" });
    assert.equal(clash.status, 409, clash.text);
    const ics = await request(port, "GET", `/api/bookings/${a.json.id}.ics`);
    assert.equal(ics.status, 200, ics.text);
  } finally {
    await server?.stop();
    removeDir(data);
  }
});
