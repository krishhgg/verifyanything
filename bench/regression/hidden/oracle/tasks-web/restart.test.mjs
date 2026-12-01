// Tasks and ids survive a server restart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startServer } from "./support.mjs";

test("ids stay unique after a delete and a restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-tasks-"));
  const env = { DATA_FILE: join(dir, "tasks.json") };
  let server;
  try {
    server = await startServer("server.js", env);
    const post = (title) => server.json("/api/tasks", { method: "POST", body: JSON.stringify({ title }) });
    const a = (await post("a")).body;
    const b = (await post("b")).body;
    const c = (await post("c")).body;
    assert.equal((await server.json(`/api/tasks/${b.id}`, { method: "DELETE" })).status, 204);
    await server.stop();
    server = await startServer("server.js", env);
    const d = (await server.json("/api/tasks", { method: "POST", body: JSON.stringify({ title: "d" }) })).body;
    assert.ok(![a.id, c.id].includes(d.id), `new task got id ${d.id}, already used by a or c`);
    await server.json(`/api/tasks/${d.id}`, { method: "PATCH", body: JSON.stringify({ done: true }) });
    const list = (await server.json("/api/tasks")).body;
    assert.deepEqual(list.map((t) => [t.title, t.done]), [["a", false], ["c", false], ["d", true]]);
  } finally {
    await server?.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
