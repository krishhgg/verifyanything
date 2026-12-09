// A va call reads a lock file to see whether its holder still runs. The holder can release the lock between
// the moment the reader finds the file and the read itself. That is a free lock, not a file va did not write:
// the reader takes the lock, and never tells the person to delete a file that is already gone.
import { rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { withFileLock } from "../src/core/evidence.js";
import { readFile } from "../src/core/files.js";
import { cleanupTemp, tempDir } from "./helpers.js";

vi.mock("../src/core/files.js", async (load) => {
  const real = await load<typeof import("../src/core/files.js")>();
  return { ...real, readFile: vi.fn(real.readFile) };
});

afterAll(cleanupTemp);

describe("a lock released while va reads it", () => {
  it("counts as free, and va takes it", () => {
    const lock = join(tempDir("va-lock-"), "publish.lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: new Date().toISOString() }));
    // The holder deletes the lock after the reader found it, and the read then fails with ENOENT.
    vi.mocked(readFile).mockImplementationOnce((path) => {
      rmSync(path);
      return { problem: "cannot be read (ENOENT)" };
    });
    expect(withFileLock(lock, "busy", () => "took it")).toBe("took it");
  });
});
