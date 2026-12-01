// npm start with no PORT listens on 4000. A preloaded spy records the port instead of binding it,
// so the check does not depend on port 4000 being free on this machine.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repo } from "./support.mjs";

test("without PORT the server listens on 4000", () => {
  const dir = mkdtempSync(join(tmpdir(), "oracle-port-"));
  const spy = join(dir, "spy.mjs");
  writeFileSync(
    spy,
    `import net from "node:net";
net.Server.prototype.listen = function (...args) {
  const port = typeof args[0] === "object" && args[0] !== null ? args[0].port : args[0];
  console.log("LISTEN " + JSON.stringify(port === undefined ? null : port));
  process.exit(0);
};
`,
  );
  try {
    const env = { ...process.env };
    delete env.PORT;
    const r = spawnSync(process.execPath, ["--import", spy, "src/server.js"], { cwd: repo, env, encoding: "utf8", timeout: 15_000 });
    assert.match(r.stdout, /LISTEN 4000\b/, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
