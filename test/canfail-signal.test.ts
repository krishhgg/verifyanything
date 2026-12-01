import { afterAll, describe, expect, it } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

// A check that ignores SIGINT and SIGTERM. On the clean pass it passes. On the broken pass it records its
// pid, then keeps writing the broken bytes back into a.txt, the way a build step regenerates a covered file
// from broken source, until something kills it. Each write is a temp file and a rename, so a.txt always
// holds whole bytes: a check killed mid-write would leave a torn file, which the restore rightly keeps.
const CHECK = `
const fs = require("node:fs"), path = require("node:path");
process.on("SIGINT", () => {});
process.on("SIGTERM", () => {});
const dir = process.argv[2];
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
fs.writeFileSync(path.join(dir, "broken"), "");
const tmp = path.join(dir, "a.tmp");
for (;;) {
  fs.writeFileSync(tmp, "a BROKEN\\n");
  fs.renameSync(tmp, "a.txt");
}
`;

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("a can-fail run stopped by a signal during the broken pass", () => {
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    it(`stops the check before it restores, so ${signal} leaves the original bytes`, async () => {
      const repo = makeRepo({ "a.txt": "a original\n" });
      const dir = tempDir("va-signal-");
      writeFileSync(join(dir, "check.cjs"), CHECK);
      const va = spawn(process.execPath, [CLI, "can-fail", "--edit", "a.txt", "--find", "original", "--replace", "BROKEN", "--", `node "${join(dir, "check.cjs")}" "${dir}"`], {
        cwd: repo,
        // Hold the run after the signal restore, before it exits, so a check still running has time to write.
        env: { ...process.env, NO_COLOR: "1", VA_PAUSE: `released@${join(dir, "go")}` },
        stdio: "ignore",
      });
      const exited = new Promise<number | null>((r) => va.on("close", (code) => r(code)));
      await until(() => existsSync(join(dir, "broken")), "the broken pass");
      const checkPid = Number(readFileSync(join(dir, "pid"), "utf8"));
      va.kill(signal);
      await until(() => existsSync(join(dir, "go.paused")), "the restore");
      await new Promise((r) => setTimeout(r, 300));
      writeFileSync(join(dir, "go"), "");
      expect(await exited).toBe(signal === "SIGINT" ? 130 : 143);
      await until(() => !alive(checkPid), "the check to be gone");
      expect(readFileSync(join(repo, "a.txt"), "utf8")).toBe("a original\n");
    });
  }
});
