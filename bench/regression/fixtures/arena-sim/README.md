# Arena sim

The simulation core of a small arena brawler. Two teams of fighters move and attack on a grid, one tick at a time. The game client (not in this repo) renders whatever this core produces, and multiplayer depends on every client computing the same state from the same seed and inputs.

- `src/sim.js`: the world and one `step`.
- `src/rng.js`: the seeded random number generator.
- `src/replay.js`: the built-in scenarios (`skirmish`, `brawl`), and a runner that prints a state hash per tick. `npm run replay -- --seed 2 --ticks 200 --scenario brawl`.
- `docs/RULES.md`: the game rules. The code must follow them.

## Replays

- Two runs with the same seed and scenario must print the same hashes, tick for tick, on every machine.
- Players share replays as a seed and a scenario. A replay recorded with an earlier version must replay the same way, so for a given seed and scenario the per-tick hashes must not change unless the rules in `docs/RULES.md` change.
- Different seeds give different games: the seed drives critical hits and where unplaced fighters spawn.

`npm test` runs the tests.
