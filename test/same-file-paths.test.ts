// va same --file and check_determinism's files name files the command writes. An absolute path names
// that file, and a relative path given to the CLI starts at the current folder, as --edit, --patch, and
// va attach read theirs. Each run here writes different bytes, so every form must find the difference.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { checkDeterminism } from "../src/core/determinism.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

/** A command that writes random bytes to `file`, a path from the repo root, where va runs it. */
const writes = (file: string): string => `node -e "require('fs').writeFileSync('${file}', String(Math.random()))"`;

function same(cwd: string, ...args: string[]): { verdict: string; reason: string } {
  const r = spawnSync(process.execPath, [CLI, "same", "--json", "--times", "2", ...args], { cwd, encoding: "utf8" });
  return JSON.parse(r.stdout) as { verdict: string; reason: string };
}

describe("files a va same run compares", () => {
  it("compares a file named by its absolute path", async () => {
    const repo = makeRepo({ "src/a.js": "x\n" });
    expect(same(repo, "--file", join(repo, "out.txt"), "--", writes("out.txt")).verdict).toBe("nondeterministic");
    const e = await checkDeterminism(repo, { commands: [writes("out.txt")], times: 2, files: [join(repo, "out.txt")] });
    expect(e.verdict).toBe("nondeterministic");
  });

  it("reads a relative --file from the current folder, as --edit does", () => {
    const repo = makeRepo({ "src/a.js": "x\n" });
    mkdirSync(join(repo, "src", "deep"), { recursive: true });
    expect(same(join(repo, "src"), "--file", "out.txt", "--", writes("src/out.txt")).verdict).toBe("nondeterministic");
    expect(same(repo, "--file", "out.txt", "--", writes("out.txt")).verdict).toBe("nondeterministic");
  });
});

// A FIFO never ends until a writer closes it, and a link to a device such as /dev/zero never ends at all. va
// same used to hash them with a plain read: it hung, or took memory until the system stopped it.
describe.skipIf(process.platform === "win32")("a listed file that is not a regular file", () => {
  it("is refused before the first run, as a FIFO or a link to one", () => {
    const repo = makeRepo({ "src/a.js": "x\n" });
    expect(spawnSync("mkfifo", [join(repo, "pipe")]).status).toBe(0);
    symlinkSync(join(repo, "pipe"), join(repo, "link"));
    const marker = join(repo, "ran");
    for (const file of ["pipe", "link"]) {
      const r = spawnSync(process.execPath, [CLI, "same", "--times", "2", "--file", file, "--", `touch ${marker}`], { cwd: repo, encoding: "utf8", timeout: 30_000 });
      expect(r.signal).toBeNull();
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${file} is not a regular file, so va same does not read it. Pass a file the command writes.`);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it("is refused when the command turns it into one, instead of hanging", () => {
    const repo = makeRepo({ "src/a.js": "x\n" });
    const r = spawnSync(process.execPath, [CLI, "same", "--times", "2", "--file", "out", "--", "rm -f out; mkfifo out"], { cwd: repo, encoding: "utf8", timeout: 30_000 });
    expect(r.signal).toBeNull();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("out is not a regular file, so va same does not read it.");
  });
});
