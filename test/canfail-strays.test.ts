// A check that starts a server in a process group of its own and then times out on the broken code leaves
// that server running the break from memory: the files are restored, but the next run of the check talks
// to the broken server. can-fail must say so, with the pid to stop.
import { afterAll, describe, expect, it } from "vitest";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

// On the broken code it starts a detached "server", records its pid, and hangs past the timeout.
const CHECK = `
const fs = require("node:fs"), { spawn } = require("node:child_process");
if (!fs.readFileSync("a.txt", "utf8").includes("BROKEN")) process.exit(0);
const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
fs.writeFileSync(process.argv[2], String(server.pid));
server.unref();
setInterval(() => {}, 1000);
`;

describe.skipIf(process.platform !== "linux")("a broken run that leaves a process running", () => {
  it("is named in the explanation with its pid", async () => {
    const repo = makeRepo({ "a.txt": "a original\n" });
    const dir = tempDir("va-stray-");
    writeFileSync(join(dir, "check.cjs"), CHECK);
    const pidFile = join(dir, "server.pid");
    let pid = 0;
    try {
      const res = await checkCanFail(repo, { command: `node "${join(dir, "check.cjs")}" "${pidFile}"`, edits: [{ file: "a.txt", find: "original", replace: "BROKEN" }], timeoutSeconds: 2 });
      pid = Number(readFileSync(pidFile, "utf8"));
      expect(res.entry.verdict).toBe("wrong-reason");
      expect(res.entry.restored).toBe(true);
      expect(res.explanation).toMatch(new RegExp(`WARNING: pid ${pid} \\(.*setInterval.*\\) started during the broken run and is still running in this repo`));
      expect(res.explanation).toContain(`kill ${pid}`);
    } finally {
      if (pid) process.kill(pid, "SIGKILL");
    }
  }, 30_000);
});
