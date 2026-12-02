// A check that hit its timeout needs a longer timeout or a fix that lets it finish, not a bug hunt. Every
// surface must say it timed out: va run does, and so must va can-fail's lines and the MCP results of
// run_affected_checks and check_can_fail, which used to read as a plain failure with exit null.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with one check that never finishes inside its 1 second timeout. */
function hangRepo(): string {
  const repo = makeRepo({ "a.txt": "ok\n" });
  const add = va(repo, "checks", "add", "hang", "--lane", "e2e", "--timeout", "1", "--", 'node -e "console.log(\'starting server\'); setTimeout(() => {}, 30000)"');
  expect(add.code, add.err).toBe(0);
  return repo;
}

describe("a check that timed out", () => {
  it("va can-fail says the unbroken and broken runs timed out, not exit null", () => {
    const repo = hangRepo();
    const r = va(repo, "can-fail", "--check", "hang", "--edit", "a.txt", "--find", "ok", "--replace", "no");
    expect(r.out).toMatch(/unbroken: timed out after [\d.]+s, broken: /);
    expect(r.out).not.toMatch(/exit null/);
  });

  it("run_affected_checks and check_can_fail return timedOut: true", async () => {
    const repo = hangRepo();
    const client = new Client({ name: "test", version: "0" });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"], cwd: repo, stderr: "ignore" }));
    try {
      const text = async (name: string, args: Record<string, unknown>): Promise<string> =>
        ((await client.callTool({ name, arguments: { repo, ...args } })).content as { text: string }[])[0]!.text;
      const affected = JSON.parse(await text("run_affected_checks", {})) as { results: Record<string, unknown>[] };
      expect(affected.results).toEqual([expect.objectContaining({ id: "hang", passed: false, timedOut: true })]);
      const proof = JSON.parse(await text("check_can_fail", { checkId: "hang", edits: [{ file: "a.txt", find: "ok", replace: "no" }] })) as Record<string, Record<string, unknown>>;
      expect(proof.clean).toMatchObject({ passed: false, timedOut: true });
    } finally {
      await client.close();
    }
  });
});
