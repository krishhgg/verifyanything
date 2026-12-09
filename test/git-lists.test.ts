// git status in a repo with hundreds of thousands of files can print more than 64 MB. The output used to
// go through a 64 MB buffer, and past it the call failed and dirtyFiles returned no files, so a run with
// uncommitted changes was filed as clean and the survey said 0 uncommitted files. Lists of paths now have
// no size cap.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkedOut } from "../src/core/evidence.js";
import { changedFilesSince, decodeName, dirtyFiles, hasRawBytes, listGitFiles, nameBytes, untrackedFiles, worktreeBlobs } from "../src/core/git.js";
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

// A name git prints is bytes. Read as plain UTF-8, every byte that does not decode became U+FFFD, so the name
// matched no file on disk and two names could read as one.
describe("names that are not UTF-8", () => {
  it("decode to strings that give back the exact bytes, and stay apart", () => {
    const seen = new Map<string, string>();
    const samples: Buffer[] = [Buffer.from("café.txt"), Buffer.from("caf�.txt"), Buffer.from("\u{10080}"), Buffer.from([0x63, 0xe9]), Buffer.from([0x63, 0xe8]), Buffer.from([0xed, 0xa0, 0x80]), Buffer.from([0xc0, 0xaf]), Buffer.from([0xf4, 0x90, 0x80, 0x80]), Buffer.from([0xe2, 0x82])];
    for (let i = 0; i < 2000; i++) samples.push(Buffer.from(Array.from({ length: 1 + (i % 12) }, () => 1 + Math.floor(Math.random() * 255))));
    for (const bytes of samples) {
      const name = decodeName(bytes);
      expect(nameBytes(name).equals(bytes), bytes.toString("hex")).toBe(true);
      if (!hasRawBytes(name)) expect(name).toBe(bytes.toString("utf8"));
      const before = seen.get(name);
      if (before !== undefined) expect(before).toBe(bytes.toString("hex"));
      seen.set(name, bytes.toString("hex"));
    }
  });

  // TextDecoder drops a leading U+FEFF as a byte order mark unless told not to, and the file has it.
  it("keep a name that starts with U+FEFF", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "\uFEFFb.txt"), "x\n");
    expect(untrackedFiles(repo)).toEqual(["\uFEFFb.txt"]);
    expect(worktreeBlobs(repo)!.map((b) => b.path)).toContain("\uFEFFb.txt");
  });

  it.runIf(process.platform === "linux")("are listed so that va finds the file on disk", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(Buffer.concat([Buffer.from(join(repo, "caf")), Buffer.from([0xe9]), Buffer.from(".txt")]), "x\n");
    const [name] = untrackedFiles(repo);
    expect(nameBytes(name!).equals(Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x2e, 0x74, 0x78, 0x74]))).toBe(true);
    expect(dirtyFiles(repo)).toEqual([name]);
  });
});
