// git status in a repo with hundreds of thousands of files can print more than 64 MB. The output used to
// go through a 64 MB buffer, and past it the call failed and dirtyFiles returned no files, so a run with
// uncommitted changes was filed as clean and the survey said 0 uncommitted files. Lists of paths now have
// no size cap.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkedOut } from "../src/core/evidence.js";
import { changedFilesSince, dirtyFiles, listGitFiles, untrackedFiles } from "../src/core/git.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

// Paths near 4,000 bytes need Linux's 4,096-byte path limit; macOS allows 1,024 and would need four times
// the files. The code path is the same on every platform.
describe.runIf(process.platform === "linux")("path lists over 64 MB", () => {
  it("lists every uncommitted file", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    // One deep folder of long names: each status entry is about 4,000 bytes, so 17,000 files pass 64 MB.
    const segment = "d".repeat(250);
    const depth = Math.floor((3900 - repo.length - 250) / 251);
    const dir = join(repo, ...Array<string>(depth).fill(segment));
    mkdirSync(dir, { recursive: true });
    const entry = 3 + (dir.length - repo.length) + 246 + 1;
    const count = Math.ceil((64 * 1024 * 1024) / entry) + 200;
    for (let i = 0; i < count; i++) writeFileSync(join(dir, `${String(i).padStart(6, "0")}${"f".repeat(240)}`), "");

    expect(dirtyFiles(repo)).toHaveLength(count);
    expect(untrackedFiles(repo)).toHaveLength(count);
    expect(listGitFiles(repo)).toHaveLength(count + 1);
    expect(changedFilesSince(repo, "HEAD")).toHaveLength(count);
    expect(checkedOut(repo).dirtyFiles).toBe(count);
  }, 120_000);
});
