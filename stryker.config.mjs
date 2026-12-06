// Mutation testing with StrykerJS. Run it on one file at a time:
//   npm run mutate -- --mutate src/core/glob.ts
// docs/mutation.md has each file's score, every survivor sorted, and the commands to rerun.
// Never gate a PR on the score (skill/verify-anything/references/mutation.md says why).

/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  // Only the test files that import the mutated file, directly or through other modules, run. Forks, as
  // npm test uses: in Stryker's default worker threads, a test that sets process.env.HOME does not change
  // what os.homedir() returns, so the setup tests fail before any mutant runs.
  vitest: { configFile: "vitest.config.ts", related: true, pool: "forks" },
  // Each mutant runs only the tests that reached its code in the first, unmutated run.
  coverageAnalysis: "perTest",
  // The machine is shared. Two workers keep memory use low.
  concurrency: 2,
  // Mutating every file at once takes hours; pass --mutate <file> instead.
  mutate: [],
  reporters: ["clear-text", "progress", "json", "html"],
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  htmlReporter: { fileName: "reports/mutation/mutation.html" },
  clearTextReporter: { allowColor: false, logTests: false, maxTestsToLog: 0 },
  // The benchmarks and docs are large and no unit test reads them.
  ignorePatterns: ["bench", "docs", "reports", ".verify/runs"],
  // Stryker rewrites tsconfig paths that point outside its sandbox copy, through a TypeScript 5 API that
  // TypeScript 7 removed. tsconfig.json points at nothing outside the repo, so naming a file that does not
  // exist skips that step.
  tsconfigFile: "no-tsconfig-to-rewrite.json",
  // Slow tests on a busy machine are not infinite loops.
  timeoutMS: 20_000,
  dryRunTimeoutMinutes: 30,
};
