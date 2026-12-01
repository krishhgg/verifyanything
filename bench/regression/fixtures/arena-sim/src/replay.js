import { createWorld, snapshot, step } from "./sim.js";

export const SCENARIOS = {
  // Red charges a blue line that holds the east wall.
  skirmish: [
    { id: 1, team: "red", x: 80, y: 50, vx: 1, critChance: 0.25 },
    { id: 2, team: "red", x: 84, y: 52, vx: 1, attack: 4, critChance: 0.1 },
    { id: 3, team: "blue", x: 98, y: 50, armor: 1, critChance: 0.2 },
    { id: 4, team: "blue", x: 96, y: 49, range: 3, critChance: 0.3 },
  ],
  // Listed by team, not by id, the way the level editor saves them. No positions: they spawn.
  brawl: [
    { id: 5, team: "red", vx: 2, hp: 30, armor: 4 },
    { id: 2, team: "red", vx: 1, attack: 5, critChance: 0.5 },
    { id: 7, team: "red", vx: 1, range: 4, attackEvery: 1 },
    { id: 1, team: "blue", vx: 1, hp: 25, critChance: 0.3 },
    { id: 6, team: "blue", attack: 6, armor: 2 },
    { id: 3, team: "blue", knockback: 3, critChance: 0.2 },
  ],
};

/** FNV-1a over the JSON snapshot. */
export function hash(value) {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(value)) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

export function replay(seed, ticks, scenario = "skirmish") {
  const world = createWorld(seed, SCENARIOS[scenario]);
  const hashes = [];
  for (let i = 0; i < ticks; i++) hashes.push(hash(snapshot(step(world))));
  return { hashes, final: snapshot(world) };
}

if (process.argv[1] && import.meta.url === new URL(process.argv[1], "file://").href) {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i === -1 ? fallback : process.argv[i + 1];
  };
  const { hashes } = replay(Number(arg("--seed", 1)), Number(arg("--ticks", 100)), arg("--scenario", "skirmish"));
  hashes.forEach((h, i) => console.log(`tick ${i + 1} hash ${h}`));
}
