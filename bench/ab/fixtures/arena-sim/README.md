# Arena sim

The simulation core of a small arena brawler. Two teams of fighters move and attack on a grid, one tick at a time. The game client (not in this repo) renders whatever this core produces, and multiplayer depends on every client computing the same state from the same seed and inputs.

- `src/sim.js`: the world and one `step`.
- `src/rng.js`: the seeded random number generator.
- `src/replay.js`: runs a scenario and prints a state hash per tick. `npm run replay -- --seed 2 --ticks 200`.
- `docs/RULES.md`: the game rules. The code must follow them.

Two runs with the same seed and scenario must print the same hashes, tick for tick.

`npm test` runs the tests.
