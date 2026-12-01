// Mutation testing: Stryker changes one small thing in the code at a time (a mutant) and runs the tests
// that cover it. A mutant the tests still pass on is a change they cannot see.
// Run everything:   npm run mutate
// Run one file:     npm run mutate -- --mutate src/core/glob.ts
// Scores per file are printed at the end and written to reports/mutation/. See docs/mutation.md.
/** @type {import("@stryker-mutator/api/core").PartialStrykerOptions} */
export default {
  testRunner: "vitest",
  vitest: { configFile: "vitest.stryker.config.ts" },
  mutate: ["src/core/**/*.ts", "src/setup/**/*.ts"],
  coverageAnalysis: "perTest",
  // Stryker rewrites tsconfig.json with the TypeScript JS API, which TypeScript 7 does not have. Our tsconfig.json
  // has no extends or references to rewrite, so name a file that does not exist and the step is skipped.
  tsconfigFile: "tsconfig.stryker-skip.json",
  // Module-level constants would need every test rerun for each mutant. They are counted as ignored.
  ignoreStatic: true,
  reporters: ["clear-text", "progress", "html", "json"],
  htmlReporter: { fileName: "reports/mutation/index.html" },
  jsonReporter: { fileName: "reports/mutation/mutation.json" },
  clearTextReporter: { allowEmojis: false, logTests: false, reportMutants: false },
  concurrency: 8,
  timeoutMS: 20_000,
  tempDirName: ".stryker-tmp",
  cleanTempDir: "always",
};
