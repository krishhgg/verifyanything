// git lists file names as bytes, and va reads them as UTF-8. An uncommitted file whose name is not UTF-8
// read back as another name, so va saw it as deleted both before and after it changed, and the report
// vouched for a pass the file no longer gives. macOS and Windows store names as Unicode, so only Linux
// can make such a file.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

describe.skipIf(process.platform !== "linux")("an uncommitted file whose name is not UTF-8", () => {
  it("keeps every result off this code, and says why", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const name = Buffer.concat([Buffer.from(join(repo, "caf")), Buffer.from([0xe9]), Buffer.from(".txt")]);
    writeFileSync(name, "ok\n");
    const r = await runAndRecord(repo, { command: "sh -c 'grep -qx ok caf*.txt'", name: "cafe" });
    expect(r.result.passed).toBe(true);
    writeFileSync(name, "broken\n");
    const md = buildReport(repo).markdown;
    expect(md).toContain("1 uncommitted file has a name that is not UTF-8, so va cannot see its changes and counts no result as recorded on this code. Rename or commit it, then rerun.");
    expect(md).toContain("Uncommitted files changed after these ran: `cafe`.");
    expect(md).not.toContain("Recorded with uncommitted changes on top of this commit");
  });

  it("does not count a valid UTF-8 name that holds U+FFFD itself", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "caf\uFFFD.txt"), "ok\n");
    await runAndRecord(repo, { command: "sh -c 'grep -qx ok caf*.txt'", name: "cafe" });
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("not UTF-8");
    expect(md.split("\n\n")[1]!.split("\n")).toEqual([expect.stringMatching(/^Commit `[0-9a-f]{10}` on `main`, 1 uncommitted file\. Run /), "Recorded with uncommitted changes on top of this commit: `cafe`."]);
  });
});
