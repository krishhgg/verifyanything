// The browser drive recipe in the e2e reference. An agent may set it up in a repo it does not trust yet,
// and npm reads that repo's .npmrc, which can name the registry, and so the code, that installs and runs.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const E2E = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "references", "e2e.md"), "utf8");
const section = E2E.slice(E2E.indexOf("### A web UI gets a browser drive"), E2E.indexOf("## Run-time behavior"));

describe("the browser drive recipe", () => {
  it("installs Playwright from the public registry with scripts off, whatever the repo's .npmrc says", () => {
    const installs = [...section.matchAll(/`(npm (?:install|i|ci)\b[^`]*)`/g)].map((m) => m[1] ?? "");
    expect(installs.length).toBeGreaterThan(0);
    for (const cmd of installs) {
      expect(cmd, cmd).toContain("--ignore-scripts");
      if (!/^npm ci\b/.test(cmd)) expect(cmd, cmd).toContain("--registry=https://registry.npmjs.org/");
    }
  });

  it("runs Playwright's own installer by path, never through npx in the repo", () => {
    expect(section).not.toMatch(/`npx [^`]*playwright/);
    expect(section).toContain("node tests/e2e/node_modules/playwright/cli.js install chromium");
  });
});
