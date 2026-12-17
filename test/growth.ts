// A wall-clock limit such as "masking takes under 400 ms" fails on a busy machine: the time the process
// waits for a CPU counts too. expectLinear shows linear time another way. It times the code on an input and
// on one 16 times its size, by the CPU time this process spends, and compares the two. Linear work grows
// about 16 times, and work that grows with the square of the input about 256 times.
//
// The step is 16, not 4, because CPU time is noisy too on a busy machine: a collection of garbage that
// earlier tests left, or another program on the same core, can double one run. Measured under load, linear
// inputs grew at most 34 times over a 16 times step, and a quadratic one about 200 times.
import { expect } from "vitest";

/** How many times larger the larger input is. */
export const STEP = 16;

/** Growth over one step past which the work counts as worse than linear: 4 times linear, a quarter of quadratic. */
export const LINEAR_GROWTH = 64;

/** A ceiling on the larger input's CPU time, so code that is linear but takes seconds still fails. */
const MAX_CPU_MS = 5000;

/** CPU time this process spends in `fn`, in ms. Time spent waiting for a CPU does not count. */
function cpuMs(fn: () => unknown): number {
  const start = process.cpuUsage();
  fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000;
}

/**
 * The CPU time `run` takes on `make(n)` and on `make(STEP * n)`, and their ratio. Each input runs three
 * times and keeps its fastest run, after one run of the smaller input that warms up the code. A larger
 * input that already takes more than 5 s fails whatever the other runs show, so it is not run again.
 */
export function growth<T>(make: (n: number) => T, n: number, run: (input: T) => unknown): { small: number; large: number; ratio: number } {
  const smallInput = make(n);
  const largeInput = make(STEP * n);
  run(smallInput);
  let small = Infinity;
  let large = Infinity;
  for (let i = 0; i < 3; i++) {
    small = Math.min(small, cpuMs(() => run(smallInput)));
    large = Math.min(large, cpuMs(() => run(largeInput)));
    if (large > MAX_CPU_MS) break;
  }
  // On Windows, process.cpuUsage() advances in ~15.6 ms system clock ticks, so a real ~5 ms small run can
  // quantize to 0.0 ms while 16n measures ~78 ms (ratio 78/1 >= 64). When small fell below a couple of ticks
  // and the single-call ratio would fail, batch smallInput until the batch spans >= 64 ms and keep the
  // fastest of 3 batches so a GC spike cannot inflate small and hide quadratic growth.
  if (small < 32 && large <= MAX_CPU_MS && large / Math.max(small, 1) >= LINEAR_GROWTH) {
    let reps = 4;
    let probe = 0;
    while (reps < 256) {
      probe = cpuMs(() => {
        for (let j = 0; j < reps; j++) run(smallInput);
      });
      if (probe >= 64) break;
      reps *= 2;
    }
    let bestBatch = probe >= 64 ? probe : Infinity;
    for (let i = bestBatch === Infinity ? 0 : 1; i < 3; i++) {
      const ms = cpuMs(() => {
        for (let j = 0; j < reps; j++) run(smallInput);
      });
      bestBatch = Math.min(bestBatch, ms);
    }
    if (Number.isFinite(bestBatch) && bestBatch > 0) small = bestBatch / reps;
  }
  // A run under 1 ms counts as 1 ms, so a little noise on a very short run cannot make a large ratio.
  return { small, large, ratio: large / Math.max(small, 1) };
}

/** Fails unless `run` takes linear time from `make(n)` to `make(16 * n)`, and under 5 s of CPU on the larger. */
export function expectLinear<T>(label: string, make: (n: number) => T, n: number, run: (input: T) => unknown): void {
  const g = growth(make, n, run);
  const seen = `${label}: ${g.small.toFixed(1)} ms of CPU at n=${n}, ${g.large.toFixed(1)} ms at ${STEP}n`;
  expect(g.ratio, seen).toBeLessThan(LINEAR_GROWTH);
  expect(g.large, seen).toBeLessThan(MAX_CPU_MS);
}
