// The report's header counts uncommitted files, and each row says whether its result ran with uncommitted
// changes. The two came from different file sets, so the header could say the commit was clean while the
// rows said they ran with uncommitted changes: for a file under .verify/ that is not va's own state, such
// as an e2e driver, and for an untracked file inside a submodule, such as a build output.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

/** The header line and the lines that say which results ran on other code. */
function header(repo: string): { head: string; uncommitted: boolean; changed: boolean } {
  const md = buildReport(repo).markdown;
  return { head: md.split("\n")[2] ?? "", uncommitted: md.includes("Recorded with uncommitted changes on top of this commit"), changed: md.includes("Uncommitted files changed after these ran") };
}

describe("the report's uncommitted count and its rows", () => {
  it("count an edited file under .verify/ that is not va's own state the same way", async () => {
    const repo = makeRepo({ ".verify/e2e/drive.mjs": "console.log('drive')\n", "a.txt": "a\n" });
    await runAndRecord(repo, { command: "echo ok", name: "ok" });
    writeFileSync(join(repo, ".verify", "e2e", "drive.mjs"), "console.log('drive v2')\n");
    await runAndRecord(repo, { command: "echo ok", name: "ok" });
    const h = header(repo);
    expect(h.uncommitted).toBe(true);
    expect(h.head).toMatch(/, 1 uncommitted file\. Run /);
  });

  it("leave out an untracked file inside a submodule, which no commit in the superproject could take", async () => {
    const lib = makeRepo({ "lib.c": "v1\n" });
    const app = makeRepo({ "README.md": "x\n" });
    git(app, "-c", "protocol.file.allow=always", "submodule", "-q", "add", lib, "lib");
    git(app, "commit", "-q", "-m", "add lib");
    await runAndRecord(app, { command: "echo ok", name: "ok" });
    writeFileSync(join(app, "lib", "build.log"), "built\n");
    let h = header(app);
    expect(h.head).not.toMatch(/uncommitted file/);
    expect(h.changed).toBe(false);
    await runAndRecord(app, { command: "echo ok", name: "ok" });
    h = header(app);
    expect(h.head).not.toMatch(/uncommitted file/);
    expect(h.uncommitted).toBe(false);
    // An edit to a file the submodule tracks still counts.
    writeFileSync(join(app, "lib", "lib.c"), "v2\n");
    await runAndRecord(app, { command: "echo ok", name: "ok" });
    h = header(app);
    expect(h.head).toMatch(/, 1 uncommitted file\. Run /);
    expect(h.uncommitted).toBe(true);
  });
});
