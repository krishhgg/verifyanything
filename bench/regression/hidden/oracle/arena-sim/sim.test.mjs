// The rules in docs/RULES.md, one test each, plus replays recorded from the clean code and repeat runs in fresh processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { repo } from "./support.mjs";

const { createWorld, step } = await import(new URL("../src/sim.js", import.meta.url).href);
const { replay } = await import(new URL("../src/replay.js", import.meta.url).href);
const golden = JSON.parse(readFileSync(new URL("./golden.json", import.meta.url), "utf8")).replays;

const byId = (world, id) => world.fighters.find((f) => f.id === id);

test("recorded replays still replay the same way", () => {
  for (const [key, hashes] of Object.entries(golden)) {
    const [scenario, seed] = key.split(":");
    const got = replay(Number(seed), hashes.length, scenario).hashes;
    const first = got.findIndex((h, i) => h !== hashes[i]);
    assert.equal(first, -1, `${key} first differs at tick ${first + 1}`);
  }
});

test("the replay command prints the same hashes in separate processes", () => {
  const run = (scenario) => spawnSync(process.execPath, ["src/replay.js", "--seed", "3", "--ticks", "200", "--scenario", scenario], { cwd: repo, encoding: "utf8" }).stdout;
  for (const scenario of ["skirmish", "brawl"]) {
    const outputs = new Set(Array.from({ length: 4 }, () => run(scenario)));
    assert.equal(outputs.size, 1, `${scenario} printed ${outputs.size} different outputs`);
  }
});

test("different seeds spawn unplaced fighters in different places", () => {
  const spots = new Set([1, 2, 3, 4, 5].map((seed) => JSON.stringify(createWorld(seed, [{ id: 1, team: "red" }, { id: 2, team: "blue" }]).fighters.map((f) => [f.x, f.y]))));
  assert.ok(spots.size >= 4, `only ${spots.size} distinct spawns across 5 seeds`);
});

test("fighters act in id order whatever order they are listed in", () => {
  const fighters = [
    { id: 2, team: "blue", x: 11, y: 10, hp: 3, attack: 5 },
    { id: 1, team: "red", x: 10, y: 10, hp: 3, attack: 5 },
  ];
  const w = createWorld(1, fighters);
  step(w);
  assert.deepEqual(w.fighters.map((f) => f.id), [1]);
});

test("a target at exactly the range is hit", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, range: 2, attack: 5 },
    { id: 2, team: "blue", x: 11, y: 11, cooldown: 99 },
  ]);
  step(w);
  assert.equal(byId(w, 2).hp, 15);
});

test("a hit always deals at least 1 damage", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, attack: 2 },
    { id: 2, team: "blue", x: 11, y: 10, armor: 9, cooldown: 99 },
  ]);
  step(w);
  assert.equal(byId(w, 2).hp, 19);
});

test("knockback pushes away from the attacker, and toward +x on a tie", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, knockback: 2 },
    { id: 2, team: "blue", x: 11, y: 10, cooldown: 99 },
  ]);
  step(w);
  assert.equal(byId(w, 2).x, 13);
  const left = createWorld(1, [
    { id: 1, team: "red", x: 20, y: 10, knockback: 2 },
    { id: 2, team: "blue", x: 19, y: 10, cooldown: 99 },
  ]);
  step(left);
  assert.equal(byId(left, 2).x, 17);
  for (let seed = 1; seed <= 20; seed++) {
    const tie = createWorld(seed, [
      { id: 1, team: "red", x: 50, y: 10 },
      { id: 2, team: "blue", x: 50, y: 11, cooldown: 99 },
    ]);
    step(tie);
    assert.equal(byId(tie, 2).x, 51, `seed ${seed}`);
  }
});

test("a fighter killed earlier in the tick does not act", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, attack: 10 },
    { id: 2, team: "blue", x: 11, y: 10, hp: 5, attack: 7 },
  ]);
  step(w);
  assert.equal(byId(w, 1).hp, 20);
  assert.equal(byId(w, 2), undefined);
});

test("ties for nearest enemy go to the lowest id", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, attack: 4 },
    { id: 2, team: "blue", x: 11, y: 10, cooldown: 99 },
    { id: 3, team: "blue", x: 9, y: 10, cooldown: 99 },
  ]);
  step(w);
  assert.equal(byId(w, 2).hp, 16);
  assert.equal(byId(w, 3).hp, 20);
});

test("fighters stop at the edge, 0 and 100", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 99, y: 1, vx: 3, vy: -3 },
  ]);
  step(w);
  assert.deepEqual([w.fighters[0].x, w.fighters[0].y], [100, 0]);
});

test("cooldown: attackEvery 3 hits on ticks 1, 5, and 9", () => {
  const w = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, attack: 1, attackEvery: 3, knockback: 0 },
    { id: 2, team: "blue", x: 11, y: 10, hp: 100, cooldown: 999 },
  ]);
  const hits = [];
  for (let t = 1; t <= 9; t++) {
    const before = byId(w, 2).hp;
    step(w);
    if (byId(w, 2).hp < before) hits.push(t);
  }
  assert.deepEqual(hits, [1, 5, 9]);
});
