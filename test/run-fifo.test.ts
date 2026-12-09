// va fingerprints the uncommitted files before it runs a command, so a result is filed under the code it
// ran on. A FIFO in place of a tracked file used to be read like a file, and opening a FIFO waits for a
// writer, so va run hung before it started the command.
import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, makeRepo, writeFiles } from "./helpers.js";

afterAll(() => cleanupTemp());

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; signal: NodeJS.Signals | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", timeout: 20_000, env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, signal: r.signal, out: r.stdout + r.stderr };
}

/** checkedOut(repo).changes, read in a child process: on a FIFO the read used to block the whole process. */
function changes(repo: string): string | undefined {
  const evidence = join(import.meta.dirname, "..", "dist", "core", "evidence.js");
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const m = await import(${JSON.stringify(evidence)}); console.log(JSON.stringify(m.checkedOut(${JSON.stringify(repo)}).changes ?? null));`], { encoding: "utf8", timeout: 20_000 });
  expect(r.signal).toBeNull();
  return JSON.parse(r.stdout) ?? undefined;
}

function withFifo(): string {
  const repo = makeRepo({ "src/a.txt": "a\n", "src/b.txt": "b\n" });
  rmSync(join(repo, "src", "b.txt"));
  expect(spawnSync("mkfifo", [join(repo, "src", "b.txt")]).status).toBe(0);
  return repo;
}

describe.skipIf(process.platform === "win32")("a FIFO in place of a tracked file", () => {
  it("does not stop va run from running the command and recording it", () => {
    const repo = withFifo();
    const r = va(repo, "run", "--", "true");
    expect(r.signal).toBeNull();
    expect(r.code).toBe(0);
    expect(va(repo, "report").code).toBe(0);
  });

  it("counts as unreadable in the fingerprint, which changes when a file takes its place again", () => {
    const repo = withFifo();
    const fifo = changes(repo);
    expect(fifo).toMatch(/^sha256:/);
    rmSync(join(repo, "src", "b.txt"));
    writeFiles(repo, { "src/b.txt": "c\n" });
    expect(changes(repo)).not.toBe(fifo);
  });
});
