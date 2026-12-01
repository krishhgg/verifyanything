import { defineConfig } from "vitest/config";

// The unit and property tests, for mutation runs (npm run mutate). The MCP and CLI tests are left out:
// they build dist/ and run it in a child process, which would rebuild for every mutant.
export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["test/mcp-cli.test.ts", "test/e2e/**"],
    testTimeout: 60_000,
    hookTimeout: 60_000,
  },
});
