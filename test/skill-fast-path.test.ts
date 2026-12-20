// The fast path in the bundled skill is the part every agent runs, so what it requires decides what every
// first pass covers. These pin the drives the held-out benchmark showed agents skip when the skill lets them.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SKILL = readFileSync(join(import.meta.dirname, "..", "skill", "verify-anything", "SKILL.md"), "utf8");
const fastPath = SKILL.slice(SKILL.indexOf("### 2. Fast path"), SKILL.indexOf("### 3. "));

describe("the skill's fast path", () => {
  it("keeps the existing gate, avoids duplicate execution and updates the same rule", () => {
    expect(SKILL).toContain("va init --dry-run");
    expect(fastPath).toContain("project");
    expect(fastPath).toContain("twice");
    const deepen = SKILL.slice(SKILL.indexOf("### 4. Deepen"), SKILL.indexOf("### 5. "));
    expect(deepen).toContain("registration strategy");
    expect(deepen).not.toContain("add to `verify.sh`, register,");
    expect(SKILL).toContain("verify-anything:begin");
  });
  it("drives a package users install through the installed copy, and does not accept the install as not covered", () => {
    expect(fastPath).toMatch(/runs the installed copy: pack it, install it into a fresh prefix or venv/);
    expect(fastPath).toContain("references/e2e.md#installed-the-way-users-get-it");
    expect(fastPath).toMatch(/`not covered` does not finish this step/);
  });

  it("drives a web UI in a real browser with the on-screen helper, and does not accept an API drive or a no-dependencies README instead", () => {
    expect(fastPath).toMatch(/A web UI\?[^\n]*real browser drive, even when an HTTP API sits behind the page/);
    expect(fastPath).toMatch(/expectOnScreen[^\n]*pressOnScreen/);
    expect(fastPath).toMatch(/An API drive alone does not finish this step/);
    expect(fastPath).toMatch(/"no dependencies" is no reason to skip the browser/);
  });
});
