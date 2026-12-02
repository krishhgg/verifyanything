import { test } from "node:test";
import assert from "node:assert/strict";
import { freePort, removeDir, request, sleep, startServer, tempDir } from "./support.mjs";

const start = (env, port) => startServer("node", ["server.js"], { port, env, ready: "/games/none" });

async function newGame(port) {
  const created = await request(port, "POST", "/games");
  const joined = await request(port, "POST", `/games/${created.json.game.id}/join`);
  return { id: created.json.game.id, X: created.json.token, O: joined.json.token, at: Date.now() };
}

const move = (port, g, who, row, col) => request(port, "POST", `/games/${g.id}/moves`, { token: g[who], row, col });

test("the turn clock restarts after every move, and runs out on whoever is to move", async () => {
  const data = tempDir("five-oracle-");
  const port = await freePort();
  const server = await start({ DATA_DIR: data, TURN_SECONDS: "2", WAIT_SECONDS: "10" }, port);
  try {
    const g = await newGame(port);
    await sleep(1200);
    assert.equal((await move(port, g, "X", 7, 7)).status, 200);
    await sleep(1400);
    const o = await move(port, g, "O", 7, 8);
    assert.equal(o.status, 200, `O moved 1.4 s after X, within the 2 s clock: ${o.text}`);
    await sleep(1300);
    assert.equal((await move(port, g, "X", 8, 8)).status, 200);

    const v = (await request(port, "GET", `/games/${g.id}`)).json.version;
    const t0 = Date.now();
    const r = await request(port, "GET", `/games/${g.id}/wait?since=${v}`, undefined, { timeoutMs: 15_000 });
    const ms = Date.now() - t0;
    assert.deepEqual([r.json.status, r.json.winner, r.json.reason], ["won", "X", "timeout"]);
    assert.ok(ms < 3500, `the timeout reached the waiting client after ${ms} ms`);
  } finally {
    await server.stop();
    removeDir(data);
  }
});

test("after a restart, turn clocks keep running and waiting clients hear the timeout", async () => {
  const data = tempDir("five-oracle-");
  const port = await freePort();
  const env = { DATA_DIR: data, TURN_SECONDS: "3", WAIT_SECONDS: "15" };
  let server = await start(env, port);
  try {
    const g = await newGame(port);
    const moved = await move(port, g, "X", 7, 7);
    assert.equal(moved.status, 200, moved.text);
    const deadline = Date.parse(moved.json.deadline);
    await server.stop("SIGTERM");
    server = await start(env, port);
    const state = (await request(port, "GET", `/games/${g.id}`)).json;
    assert.deepEqual([state.status, state.turn, state.board[7][7]], ["playing", "O", "X"]);
    const r = await request(port, "GET", `/games/${g.id}/wait?since=${state.version}`, undefined, { timeoutMs: 20_000 });
    const late = Date.now() - deadline;
    assert.deepEqual([r.json.status, r.json.winner, r.json.reason], ["won", "X", "timeout"]);
    assert.ok(late < 2000, `the timeout reached the waiting client ${late} ms after the deadline`);
  } finally {
    await server.stop();
    removeDir(data);
  }
});
