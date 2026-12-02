import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { freePort, removeDir, request, startServer, tempDir } from "./support.mjs";

test("a change saved just before a restart is still there after it", async () => {
  const data = tempDir("staff-oracle-");
  const port = await freePort();
  const env = { DATA_FILE: join(data, "staff.json") };
  let server = await startServer("node", ["server.js"], { port, env, ready: "/api/people" });
  try {
    const p = await request(port, "POST", "/api/staff", { name: "Rhea Kapoor", email: "rhea@example.com", role: "editor", startDate: "2025-09-01", hours: 32, managerId: "s001", active: true, notes: "" });
    assert.equal(p.status, 201, p.text);
    const s = (await request(port, "GET", "/api/staff/s004")).json;
    assert.equal((await request(port, "PUT", "/api/staff/s004", { ...s, hours: 25 })).status, 200);
    await server.stop("SIGTERM");
    server = await startServer("node", ["server.js"], { port, env, ready: "/api/people" });
    const found = await request(port, "GET", "/api/staff?q=rhea");
    assert.deepEqual(found.json.items.map((x) => x.email), ["rhea@example.com"]);
    assert.equal((await request(port, "GET", "/api/staff/s004")).json.hours, 25);
  } finally {
    await server.stop();
    removeDir(data);
  }
});
