// setTimeout holds at most 2^31-1 ms, about 24.8 days. Past that, Node fires the timer after 1 ms, so a
// runCommand timeout set that high would kill the command at once and report it timed out. Every caller
// checks its timeout today; runCommand clamps it too, so a new caller cannot hit this.
import { afterAll, describe, expect, it } from "vitest";
import { runCommand } from "../src/core/exec.js";
import { cleanupTemp, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

describe("runCommand's timeout", () => {
  it("lets a command finish when the timeout is past what setTimeout can hold", async () => {
    const r = await runCommand(`node -e "setTimeout(() => console.log('done'), 300)"`, { cwd: tempDir(), timeoutMs: 2 ** 31 + 1000 });
    expect(r.timedOut).toBe(false);
    expect(r.exitCode).toBe(0);
    expect(r.stdout).toContain("done");
  });

  it("still stops a command at a timeout it can hold", async () => {
    const r = await runCommand(`node -e "setTimeout(() => {}, 30000)"`, { cwd: tempDir(), timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
  });
});
