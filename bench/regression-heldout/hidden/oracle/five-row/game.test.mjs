import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { freePort, removeDir, request, sleep, startServer, tempDir } from "./support.mjs";

let server;
let data;
const api = (method, path, body) => request(server.port, method, path, body);
const move = (g, who, row, col) => api("POST", `/games/${g.id}/moves`, { token: g[who], row, col });

async function newGame() {
  const created = await api("POST", "/games");
  assert.equal(created.status, 201, created.text);
  const joined = await api("POST", `/games/${created.json.game.id}/join`);
  assert.equal(joined.status, 200, joined.text);
  return { id: created.json.game.id, X: created.json.token, O: joined.json.token, created: created.json, joined: joined.json };
}

/** Plays moves in order, X first, asserting each is accepted. */
async function play(g, moves) {
  let last;
  for (const [i, [r, c]] of moves.entries()) {
    last = await move(g, i % 2 === 0 ? "X" : "O", r, c);
    assert.equal(last.status, 200, `move ${i} at ${r},${c}: ${last.text}`);
  }
  return last.json;
}

before(async () => {
  data = tempDir("five-oracle-");
  server = await startServer("node", ["server.js"], { port: await freePort(), env: { DATA_DIR: data, TURN_SECONDS: "60", WAIT_SECONDS: "10" }, ready: "/games/none" });
});

after(async () => {
  await server?.stop();
  removeDir(data);
});

test("two players join, X moves first, and tokens never show in a game's state", async () => {
  const g = await newGame();
  assert.equal(g.created.player, "X");
  assert.equal(g.created.game.status, "waiting");
  assert.equal(g.joined.player, "O");
  assert.deepEqual([g.joined.game.status, g.joined.game.turn], ["playing", "X"]);
  assert.notEqual(g.X, g.O);
  const state = await api("GET", `/games/${g.id}`);
  assert.equal(state.status, 200);
  for (const t of [g.X, g.O]) assert.ok(!state.text.includes(t), "a player's token is visible to anyone");
  assert.ok(!JSON.stringify(g.joined.game).includes(g.X), "X's token is visible to the joining player");
});

test("a third player cannot join, and the second player keeps their seat", async () => {
  const g = await newGame();
  const third = await api("POST", `/games/${g.id}/join`);
  assert.equal(third.status, 409, third.text);
  assert.equal((await move(g, "X", 7, 7)).status, 200);
  const o = await move(g, "O", 7, 8);
  assert.equal(o.status, 200, o.text);
});

test("moves out of turn, onto taken points, or off the board are refused and change nothing", async () => {
  const g = await newGame();
  assert.equal((await move(g, "O", 0, 0)).status, 409, "O moved first");
  assert.equal((await move(g, "X", 7, 7)).status, 200);
  assert.equal((await move(g, "X", 7, 8)).status, 409, "X moved twice");
  assert.equal((await move(g, "O", 7, 7)).status, 409, "O moved onto X's stone");
  for (const [r, c] of [
    [15, 0],
    [0, 15],
    [-1, 3],
    [3, 1.5],
  ]) {
    const r1 = await move(g, "O", r, c);
    assert.equal(r1.status, 400, `${r},${c}: ${r1.status} ${r1.text}`);
  }
  const bad = await api("POST", `/games/${g.id}/moves`, { token: "nope", row: 1, col: 1 });
  assert.equal(bad.status, 403);
  const state = (await api("GET", `/games/${g.id}`)).json;
  assert.equal(state.moves, 1);
  assert.equal(state.turn, "O");
  assert.equal(state.board.join("").replace(/\./g, ""), "X");
});

test("five across that ends at the board's edge wins, and the game then takes no moves", async () => {
  const g = await newGame();
  const end = await play(g, [
    [0, 14],
    [14, 0],
    [0, 13],
    [14, 1],
    [0, 12],
    [14, 2],
    [0, 11],
    [14, 3],
    [0, 10],
  ]);
  assert.deepEqual([end.status, end.winner, end.reason, end.turn], ["won", "X", "five", null]);
  for (const [who, r, c] of [
    ["O", 14, 4],
    ["X", 13, 13],
  ]) {
    const late = await move(g, who, r, c);
    assert.equal(late.status, 409, `${who} moved after the game ended: ${late.text}`);
  }
  assert.equal((await api("GET", `/games/${g.id}`)).json.moves, 9);
});

test("five on the rising diagonal wins", async () => {
  const g = await newGame();
  const end = await play(g, [
    [4, 8],
    [0, 0],
    [5, 7],
    [0, 2],
    [6, 6],
    [0, 4],
    [7, 5],
    [0, 6],
    [8, 4],
  ]);
  assert.deepEqual([end.status, end.winner], ["won", "X"]);
});

test("six in a row wins too", async () => {
  const g = await newGame();
  const end = await play(g, [
    [2, 2],
    [10, 0],
    [2, 3],
    [10, 2],
    [2, 4],
    [10, 4],
    [2, 6],
    [10, 6],
    [2, 7],
    [10, 8],
    [2, 5],
  ]);
  assert.deepEqual([end.status, end.winner, end.reason], ["won", "X", "five"]);
});

test("two moves sent at the same moment place one stone", async () => {
  for (let round = 0; round < 5; round++) {
    const g = await newGame();
    const rs = await Promise.all([move(g, "X", 3, 3), move(g, "X", 9, 9)]);
    assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409], rs.map((r) => r.text).join("\n"));
    const state = (await api("GET", `/games/${g.id}`)).json;
    assert.equal(state.board.join("").replace(/\./g, ""), "X");
    assert.deepEqual([state.moves, state.turn], [1, "O"]);
  }
});

test("a waiting client hears about a move right away", async () => {
  const g = await newGame();
  const v = (await api("GET", `/games/${g.id}`)).json.version;
  const t0 = Date.now();
  const waiting = api("GET", `/games/${g.id}/wait?since=${v}`);
  await sleep(300);
  assert.equal((await move(g, "X", 5, 5)).status, 200);
  const r = await waiting;
  const ms = Date.now() - t0;
  assert.equal(r.status, 200);
  assert.ok(r.json.version > v);
  assert.equal(r.json.board[5][5], "X");
  assert.ok(ms < 2000, `the wait answered after ${ms} ms`);
});

test("a body over 64 KB is refused and the server keeps going", async () => {
  const g = await newGame();
  const r = await api("POST", `/games/${g.id}/moves`, { token: g.X, row: 1, col: 1, pad: "x".repeat(70_000) });
  assert.equal(r.status, 413, r.text);
  assert.equal((await move(g, "X", 1, 1)).status, 200);
});

test("a broken request body gets 400 and the server keeps going", async () => {
  const g = await newGame();
  for (const body of ["{oops", "null", "[]", "7"]) {
    const bad = await request(server.port, "POST", `/games/${g.id}/moves`, body, { raw: true, headers: { "content-type": "application/json" } });
    assert.equal(bad.status, 400, `${body}: ${bad.status} ${bad.text}`);
  }
  const ok = await move(g, "X", 1, 1);
  assert.equal(ok.status, 200, ok.text);
});
