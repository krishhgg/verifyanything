// A check's expect is the failure it exists to report. A proof counts for the check only if its broken
// output matched that expect (sameCheck in freshness.ts). So an expect given to one can-fail run narrows the
// check's own, and never replaces it.
import { afterAll, describe, expect, it } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { loadRegistry, upsertCheck, verificationDrift } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const LIB = "module.exports = 1;\n";
const TEST = 'const x = require("./lib.cjs");\nif (x === 1) console.log("PASS");\nelse { console.log("FAIL: x is " + x); process.exit(1); }\n';

/** A repo with check t1, registered with expect "FAIL: x is", committed and synced. */
function repoWithCheck(): string {
  const repo = makeRepo({ "lib.cjs": LIB, "test.cjs": TEST });
  upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.cjs", covers: ["lib.cjs"], expect: "FAIL: x is" });
  return repo;
}

const CRASH = [{ file: "lib.cjs", find: "module.exports = 1;", replace: 'console.log("unrelated crash"); process.exit(3);' }];
const WRONG = [{ file: "lib.cjs", find: "module.exports = 1;", replace: "module.exports = 2;" }];

describe("can-fail with an expect of its own on a check that has one", () => {
  it("still requires the check's expect, so a crash the run's expect matches is no proof", async () => {
    const repo = repoWithCheck();
    const res = await checkCanFail(repo, { checkId: "t1", edits: CRASH, expect: "crash" });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.explanation).toContain("/FAIL: x is/");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("never");
  });

  it("names the run's expect when only that one missed", async () => {
    const repo = repoWithCheck();
    const res = await checkCanFail(repo, { checkId: "t1", edits: WRONG, expect: "FAIL: x is 7" });
    expect(res.entry.verdict).toBe("wrong-reason");
    expect(res.entry.expect).toBe("FAIL: x is 7");
    expect(res.explanation).toContain("/FAIL: x is 7/");
    expect(loadRegistry(repo).checks[0]!.failFirst).toBeUndefined();
  });

  it("records a proof that matched both as a proof of the check's expect, which drift and the report both accept", async () => {
    const repo = repoWithCheck();
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "checks");
    const res = await checkCanFail(repo, { checkId: "t1", edits: WRONG, expect: "FAIL: x is 2" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(res.entry.expect).toBe("FAIL: x is");
    expect(res.explanation).toContain("/FAIL: x is 2/");
    const check = loadRegistry(repo).checks[0]!;
    expect(check.failFirst?.expect).toBe("FAIL: x is");
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("seen");
    const md = buildReport(repo).markdown;
    expect(md).toContain("passes on this code and fails when");
    expect(md).not.toContain("another command or expect");
  });
});

describe("can-fail with an expect on a check that has none", () => {
  it("records the run's expect, as before", async () => {
    const repo = makeRepo({ "lib.cjs": LIB, "test.cjs": TEST });
    upsertCheck(repo, { id: "t1", lane: "unit", command: "node test.cjs", covers: ["lib.cjs"] });
    const res = await checkCanFail(repo, { checkId: "t1", edits: WRONG, expect: "FAIL: x is 2" });
    expect(res.entry.verdict).toBe("can-fail");
    expect(loadRegistry(repo).checks[0]!.failFirst?.expect).toBe("FAIL: x is 2");
    expect(verificationDrift(repo).checks[0]!.failFirst).toBe("seen");
  });
});
