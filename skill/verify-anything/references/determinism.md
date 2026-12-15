# Make every run repeatable

When the same inputs always produce the same state, "it glitched once" becomes "frame 160, seed 2, here is the state". Every other lane gets easier: replays become regression tests, captures become stable, and a failing check points at one step.

## Find the sources

Start from the plan's determinism evidence, then search the core logic (simulation, scheduler, generator, reducer) for:

- Randomness: `Math.random`, `crypto.randomUUID`, `random.*`, `rand::thread_rng`, `math/rand`, `arc4random`, `UUID()`.
- Time: `Date.now`, `new Date()`, `performance.now`, `time.time`, `datetime.now`, `Instant::now`, `time.Now`, frame deltas from `requestAnimationFrame`.
- Engine-dependent math when the same logic runs in more than one runtime: `Math.sin`, `Math.cos`, `Math.exp`, `Math.pow` can differ in the last bits between engines.
- Unordered iteration: hash map iteration order in Rust and Go, object key order built from external input.
- Concurrency: work that completes in a different order run to run.

I/O at the edges (rendering, audio, network) can stay nondeterministic. The logic you replay cannot.

## Make it deterministic

1. **One seeded generator.** Pass it in; do not reach for a global.

   ```ts
   export function mulberry32(seed: number) {
     let a = seed >>> 0;
     return () => {
       a = (a + 0x6d2b79f5) >>> 0;
       let t = a;
       t = Math.imul(t ^ (t >>> 15), t | 1);
       t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
       return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
     };
   }
   ```

2. **A tick counter instead of a clock.** Step the simulation a fixed amount per tick (for example 1/60 s) and accumulate real time outside it.
3. **Deterministic math** for anything shared across runtimes: a polynomial or table-based `sin`/`cos`, or fixed-point arithmetic.
4. **Stable iteration.** Sort keys before iterating maps whose order matters.
5. **Ban the raw calls.** Add the rule to AGENTS.md ("no Math.random, no wall clock, no browser Math.sin in the simulation") and enforce it with a lint rule where possible, for example ESLint `no-restricted-properties` for `Math.random` scoped to `src/sim/**`.

## Prove it

1. Write a replay that runs a fixed scenario with a fixed seed and prints one line per step: `frame 12 hash 9f3a1c...`. Hash the whole state, with keys in a fixed order, so any difference shows up.
2. Run it several times: `va same --times 3 --match "hash (\\w+)" -- npm run replay`.
   Matching output counts only when every run exits 0. A replay that reproduces a known bug may exit non-zero on purpose. Pass the code it should end with: `va same --times 3 --expect-exit 1 -- npm run replay:bug` (`expectExit: 1` in `check_determinism`). An "inconclusive" result names the run and the exit code that caused it, or the run that timed out. Do not add `--expect-exit` just to turn an unexpected failure into a pass.
3. If it also runs in a browser, compare runtimes in one call: `va same --match "hash (\\w+)" -- npm run replay:node --also "npm run replay:chromium"`. A Playwright script that loads the harness page and prints the same lines from `page.evaluate` is enough for the browser side.
4. Register it: `va checks add replay --lane determinism --covers 'src/sim/**' --proves "the same seed gives the same state hash every frame in Node and Chromium" --sync -- npm run replay:check`, where `replay:check` compares against a committed baseline of hashes, prints `differs at frame <n>`, and exits non-zero on the first differing frame. Add `npm run replay:check` to the gate.
5. Show it can fail: `va can-fail --check replay --edit src/sim/step.ts --find "rng()" --replace "Math.random()" --describe "the step uses an unseeded random number" --expect "differs at frame"`. It must come back `can-fail`.

When it fails for real, the first differing frame and seed is the bug report. Save that seed as a regression scenario.

## Differential testing for refactors

When refactoring code whose behavior must stay identical, compare the working tree directly against a base commit without writing a baseline file:

```bash
va same --against main -- node scripts/replay.mjs
```

`va same --against <ref>` (`check_determinism` with `againstRef`) checks out `<ref>` in a clean temporary worktree, runs the command there and in the current working tree, and compares stdout (add `--stderr`, `--file <path>` for written artifacts, `--ignore <regex>` for timings or PIDs, or `--expect-exit <code>` for expected failures). Any difference names the first diverging line so you can verify whether a refactor changed observable output.
