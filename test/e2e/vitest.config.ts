import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

// End-to-end tests drive the built CLI, a packed tarball, a real terminal, and real agent CLIs.
// They are slower than `npm test` and stay out of it. Run them with:
//   npx vitest run --config test/e2e/vitest.config.ts
export default defineConfig({
  root: fileURLToPath(new URL("../..", import.meta.url)),
  test: {
    include: ["test/e2e/**/*.e2e.ts"],
    globalSetup: ["test/e2e/global-setup.ts"],
    testTimeout: 180_000,
    hookTimeout: 300_000,
  },
});
