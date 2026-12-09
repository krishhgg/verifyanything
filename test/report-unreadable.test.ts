// git lists file names as bytes. Linux allows a name that is not UTF-8, and va used to read every name as
// UTF-8: such a name read back as another name, with U+FFFD where its bytes were, so va saw the file as
// deleted both before and after it changed, and the report vouched for a pass the file no longer gave.
// gitList now keeps such a name exactly, and va reads the file by its bytes. macOS and Windows store names
// as Unicode, so only Linux can make such a file.
import { spawnSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

/** The path of `prefix`, the raw bytes, then `suffix`, in the repo. */
const raw = (repo: string, prefix: string, bytes: number[], suffix: string): Buffer => Buffer.concat([Buffer.from(join(repo, prefix)), Buffer.from(bytes), Buffer.from(suffix)]);

describe.skipIf(process.platform !== "linux")("an uncommitted file whose name is not UTF-8", () => {
  it("counts a result as on this code while the file is unchanged, and as stale once it changes", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const name = raw(repo, "caf", [0xe9], ".txt");
    writeFileSync(name, "ok\n");
    const r = await runAndRecord(repo, { command: "sh -c 'grep -qx ok caf*.txt'", name: "cafe" });
    expect(r.result.passed).toBe(true);
    const now = buildReport(repo).markdown;
    expect(now).not.toContain("not UTF-8");
    expect(now).toContain("Recorded with uncommitted changes on top of this commit: `cafe`.");
    writeFileSync(name, "broken\n");
    const md = buildReport(repo).markdown;
    expect(md).toContain("Uncommitted files changed after these ran: `cafe`.");
    expect(md).not.toContain("Recorded with uncommitted changes on top of this commit");
  });

  // Both names read as "caf�.txt" when decoded as plain UTF-8, so the rename looked like no change.
  it("sees a rename between two names that differ only in bytes that are not UTF-8", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(raw(repo, "caf", [0xe9], ".txt"), "ok\n");
    await runAndRecord(repo, { command: "sh -c 'grep -qx ok caf*.txt'", name: "cafe" });
    renameSync(raw(repo, "caf", [0xe9], ".txt"), raw(repo, "caf", [0xe8], ".txt"));
    expect(buildReport(repo).markdown).toContain("Uncommitted files changed after these ran: `cafe`.");
  });

  // git hash-object takes such a name on stdin, where git reads a line that starts with a quote as C-quoted.
  it.each([
    ["holds a line break", "caf", "\n.txt"],
    ["starts with a quote", '"caf', ".txt"],
  ])("follows a name that is not UTF-8 and %s by its content", async (_, prefix, suffix) => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const name = raw(repo, prefix, [0xe9], suffix);
    writeFileSync(name, "ok\n");
    await runAndRecord(repo, { command: "true", name: "cafe" });
    expect(buildReport(repo).markdown).toContain("Recorded with uncommitted changes on top of this commit: `cafe`.");
    writeFileSync(name, "broken\n");
    const md = buildReport(repo).markdown;
    expect(md).toContain("Uncommitted files changed after these ran: `cafe`.");
    expect(md).not.toContain("not UTF-8");
  });

  // va cannot run git inside a folder whose name it cannot pass as text, so a dirty submodule there is
  // unknown, and no result counts as recorded on this code.
  it("keeps every result off this code while a submodule's name is not UTF-8, and says why", async () => {
    const lib = makeRepo({ "a.txt": "v1\n" });
    const repo = makeRepo({ "a.txt": "a\n" });
    const sub = Buffer.concat([Buffer.from("sub"), Buffer.from([0xe9])]);
    const add = spawnSync("sh", ["-c", 'git -c protocol.file.allow=always submodule -q add "$1" "$(printf "sub\\351")" && git commit -q -m sub', "sh", lib], { cwd: repo });
    expect(add.status, add.stderr?.toString()).toBe(0);
    await runAndRecord(repo, { command: "true", name: "cafe" });
    writeFileSync(Buffer.concat([Buffer.from(`${repo}/`), sub, Buffer.from("/a.txt")]), "v2\n");
    const md = buildReport(repo).markdown;
    expect(md).toContain("1 uncommitted submodule has a name that is not UTF-8, so va cannot see its changes and counts no result as recorded on this code. Rename or commit it, then rerun.");
    expect(md).not.toContain("Recorded with uncommitted changes on top of this commit");
  });

  it("does not count a valid UTF-8 name that holds U+FFFD itself", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "caf�.txt"), "ok\n");
    await runAndRecord(repo, { command: "sh -c 'grep -qx ok caf*.txt'", name: "cafe" });
    const md = buildReport(repo).markdown;
    expect(md).not.toContain("not UTF-8");
    expect(md.split("\n\n")[1]!.split("\n")).toEqual([expect.stringMatching(/^Commit `[0-9a-f]{10}` on `main`, 1 uncommitted file\. Run /), "Recorded with uncommitted changes on top of this commit: `cafe`."]);
  });
});
