// The suite builds dist/ once before any test. A build the system kills under load must say so, not
// show up as a test failure that a can-fail run would read as failing for the wrong reason.
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { buildFailure } from "./build.js";

describe("a build that does not finish", () => {
  it("names the signal when the system killed a build step, from npm's exit code or its own signal", () => {
    expect(buildFailure({ status: 137, signal: null })).toMatch(/^npm run build was stopped by SIGKILL \(exit 137\), so no test ran\. This is not a test failure\./);
    expect(buildFailure({ status: null, signal: "SIGTERM" })).toMatch(/^npm run build was stopped by SIGTERM, so no test ran\./);
  });

  it("says a compile error is a failed build, with its output above", () => {
    expect(buildFailure({ status: 2, signal: null })).toBe("npm run build failed (exit 2), so no test ran. Its output is above.");
  });

  it("is how both global setups build", () => {
    for (const file of ["global-setup.ts", "e2e/global-setup.ts"]) expect(readFileSync(join(import.meta.dirname, file), "utf8"), file).toMatch(/buildOnce\(root\)/);
  });
});
