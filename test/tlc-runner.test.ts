import { describe, expect, it } from "vitest";
import { finalStates, outcome, parseExpectation } from "../scripts/tlc.mjs";

// Shortened from a real TLC 1.7.4 run on specs/setup/SetupConfig.cfg.
const LONG_RUN = `Starting... (2026-12-01 12:01:02)
Computing initial states...
Progress(14) at 2026-12-01 12:02:02: 412,880 states generated (412,880 s/min), 50,856 distinct states found, 21,409 states left on queue.
Progress(31) at 2026-12-01 12:02:40: 2,193,551 states generated, 301,874 distinct states found, 0 states left on queue.
Model checking completed. No error has been found.
2,193,551 states generated, 301,874 distinct states found, 0 states left on queue.
Finished in 01min 38s at (2026-12-01 12:02:40)`;

describe("TLC runner", () => {
  it("reports the final state count, not a progress line", () => {
    expect(finalStates(LONG_RUN)).toBe("301,874");
    expect(finalStates("no counts here")).toBeUndefined();
  });

  it("reads what each config expects", () => {
    expect(parseExpectation("SPECIFICATION Spec\n")).toEqual({ kind: "pass" });
    expect(parseExpectation("\\* expect: violation NoLostEdits\nSPECIFICATION Spec\n")).toEqual({ kind: "violation", name: "NoLostEdits" });
    expect(parseExpectation("\\* expect: violation temporal\n")).toEqual({ kind: "violation", name: "temporal" });
    expect(parseExpectation("\\* expect: deadlock\n")).toEqual({ kind: "deadlock" });
  });

  it("names the property TLC reports as broken", () => {
    expect(outcome(LONG_RUN)).toEqual({ kind: "pass" });
    expect(outcome("Error: Invariant NoClobber is violated.\n")).toEqual({ kind: "violation", name: "NoClobber" });
    expect(outcome("Error: Action property Moves is violated.\n")).toEqual({ kind: "violation", name: "Moves" });
    expect(outcome("Error: Temporal properties were violated.\n")).toEqual({ kind: "violation", name: "temporal" });
    expect(outcome("Error: Deadlock reached.\n")).toEqual({ kind: "deadlock" });
    expect(outcome("Error: The first argument of Assert evaluated to FALSE\n")).toEqual({ kind: "violation", name: "assert" });
    expect(outcome("***Parse Error***\n")).toEqual({ kind: "error" });
  });
});
