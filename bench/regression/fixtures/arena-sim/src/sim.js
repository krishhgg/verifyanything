import { createRng } from "./rng.js";

export const ARENA = 100;

const DEFAULTS = { vx: 0, vy: 0, hp: 20, attack: 3, armor: 0, range: 2, attackEvery: 3, cooldown: 0, critChance: 0, knockback: 1 };

export function createWorld(seed, fighters) {
  const world = {
    tick: 0,
    rng: createRng(seed),
    fighters: fighters.map((f) => ({ ...DEFAULTS, ...f })).sort((a, b) => a.id - b.id),
  };
  spawn(world);
  return world;
}

/** Fighters without a position start on a random cell in their team's half, drawn from the world's generator. */
function spawn(world) {
  for (const f of world.fighters) {
    if (f.x === undefined) f.x = f.team === "red" ? Math.floor(world.rng() * 50) : 51 + Math.floor(world.rng() * 50);
    if (f.y === undefined) f.y = 45 + Math.floor(world.rng() * 11);
  }
}

const clamp = (v) => Math.max(0, Math.min(ARENA, v));
const distance = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);

function nearestEnemy(world, fighter) {
  let best;
  for (const other of world.fighters) {
    if (other.team === fighter.team || other.hp <= 0) continue;
    if (!best || distance(fighter, other) < distance(fighter, best)) best = other;
  }
  return best;
}

export function step(world) {
  world.tick += 1;

  for (const f of world.fighters) {
    f.x = clamp(f.x + f.vx);
    f.y = clamp(f.y + f.vy);
  }

  for (const f of world.fighters) {
    if (f.hp <= 0) continue;
    if (f.cooldown > 0) {
      f.cooldown -= 1;
      continue;
    }
    const target = nearestEnemy(world, f);
    if (!target || distance(f, target) > f.range) continue;
    const crit = world.rng() < f.critChance;
    const damage = Math.max(1, f.attack * (crit ? 2 : 1) - target.armor);
    target.hp -= damage;
    const away = Math.sign(target.x - f.x) || 1;
    target.x = clamp(target.x + away * f.knockback);
    f.cooldown = f.attackEvery;
  }

  world.fighters = world.fighters.filter((f) => f.hp > 0);
  return world;
}

/** A stable snapshot of everything that matters for replay. */
export function snapshot(world) {
  return { tick: world.tick, fighters: world.fighters.map(({ id, team, x, y, hp, cooldown }) => ({ id, team, x, y, hp, cooldown })) };
}
