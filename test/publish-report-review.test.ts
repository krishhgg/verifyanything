// REPORT.md quotes the lines where two runs of va same differ, masked with the same rules as text
// artifacts. Those rules cover common formats, not every one, yet the publish plan listed only artifacts
// for the person to look at, so a session id in a redirect URL reached the pushed report unreviewed.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism } from "../src/core/determinism.js";
import { recordNote } from "../src/core/evidence.js";
import { planPublish } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

describe("the publish plan", () => {
  it("lists REPORT.md for review when the report quotes program output", async () => {
    const repo = makeRepo({ "login.mjs": 'import { randomBytes } from "node:crypto";\nconsole.log(`302 Location: https://app.example.com/home?next=${randomBytes(12).toString("hex")}`);\n' });
    fakeGitHub(repo);
    await checkDeterminism(repo, { commands: ["node login.mjs"], times: 2 });
    const plan = planPublish(repo);
    const report = plan.unmasked.find((u) => u.file === "REPORT.md");
    expect(report?.why).toMatch(/quotes lines of program output from node login\.mjs/);
  });

  it("leaves it out when the report quotes no program output", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    fakeGitHub(repo);
    recordNote(repo, "note", "looked at the login page");
    expect(planPublish(repo).unmasked.map((u) => u.file)).not.toContain("REPORT.md");
  });
});
