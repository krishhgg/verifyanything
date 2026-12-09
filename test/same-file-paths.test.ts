// va same --file and check_determinism's files name files the command writes. An absolute path names
// that file, and a relative path given to the CLI starts at the current folder, as --edit, --patch, and
// va attach read theirs. Each run here writes different bytes, so every form must find the difference.
import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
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
