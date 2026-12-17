// The browser drive recipe in the e2e reference. An agent may set it up in a repo it does not trust yet,
// and npm reads the .npmrc and package files of the folder it installs into, which can name the registry,
// and so the code, that installs and runs. test/install-commands.test.ts runs the recipe in such a repo.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const E2E = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "references", "e2e.md"), "utf8");
const section = E2E.slice(E2E.indexOf("### A web UI gets a browser drive"), E2E.indexOf("## Run-time behavior"));

describe("the browser drive recipe", () => {
  it("installs Playwright in a new temp folder with scripts off, where no file in the repo reaches npm", () => {
    const installs = [...section.matchAll(/`([^`]*\bnpm (?:install|i|ci)\b[^`]*)`/g)].map((m) => m[1] ?? "");
    expect(installs.length).toBeGreaterThan(0);
    for (const cmd of installs) {
      expect(cmd, cmd).toContain("--ignore-scripts");
      // npm ci there is the gate's own line in verify.sh, which installs what the repo's files say.
      if (!/^npm ci\b/.test(cmd)) expect(cmd, cmd).toMatch(/^T=\$\(mktemp -d\) && npm install --prefix "\$T" /);
    }
  });

  it("runs Playwright's own installer by path, never through npx in the repo", () => {
    expect(section).not.toMatch(/`npx [^`]*playwright/);
    expect(section).toContain("node tests/e2e/node_modules/playwright/cli.js install chromium");
  });

  it("checks PLAYWRIGHT_BROWSERS_PATH and existing Chrome/Chromium before downloading a browser", () => {
    expect(section).toContain("PLAYWRIGHT_BROWSERS_PATH");
    expect(section).toContain('chromium.launch({ channel: "chrome" })');
    expect(section.indexOf("PLAYWRIGHT_BROWSERS_PATH")).toBeLessThan(section.indexOf("playwright/cli.js install chromium"));
  });
});
