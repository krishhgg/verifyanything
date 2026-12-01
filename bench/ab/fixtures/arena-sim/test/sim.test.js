import { test } from "node:test";
import assert from "node:assert/strict";
import { createWorld, step } from "../src/sim.js";
import { createRng } from "../src/rng.js";

test("the generator repeats for a seed", () => {
  const a = createRng(7);
  const b = createRng(7);
  for (let i = 0; i < 5; i++) assert.equal(a(), b());
});

test("fighters move by their velocity and stop at the edge", () => {
  const world = createWorld(1, [{ id: 1, team: "red", x: 99, y: 5, vx: 3, vy: -1 }]);
  step(world);
  assert.deepEqual([world.fighters[0].x, world.fighters[0].y], [100, 4]);
});

test("a fighter in range hits the nearest enemy", () => {
  const world = createWorld(1, [
    { id: 1, team: "red", x: 10, y: 10, attack: 5 },
    { id: 2, team: "blue", x: 11, y: 10, hp: 20, attackEvery: 99, cooldown: 99 },
  ]);
  step(world);
  assert.equal(world.fighters[1].hp, 15);
});
