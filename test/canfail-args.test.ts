// can-fail input that va would otherwise drop without a word: a command after -- next to --check, --keep
// without --against, and --all without --edit. va run refuses the first one already.
import { afterAll, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { checkCanFail } from "../src/core/canFail.js";
import { getCheck, upsertCheck } from "../src/core/checks.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function repo(): string {
  const r = makeRepo({ "t.js": "process.exit(0)\n" });
  upsertCheck(r, { id: "u", lane: "unit", command: "node t.js" });
  return r;
}
const EDIT = ["--edit", "t.js", "--find", "exit(0)", "--replace", "exit(1)"];

describe("can-fail refuses input it would ignore", () => {
  it("refuses --check together with a command after --, and records nothing", () => {
    const r = repo();
    const res = va(r, "can-fail", "--check", "u", ...EDIT, "--", "sh", "-c", "exit 3");
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/Pass --check or a command after --, not both/);
    expect(getCheck(r, "u").failFirst).toBeUndefined();
  });

  it("refuses a check id and a command together in the core, as check_can_fail gets them", async () => {
    const r = repo();
    await expect(checkCanFail(r, { checkId: "u", command: "sh -c 'exit 3'", edits: [{ file: "t.js", find: "exit(0)", replace: "exit(1)" }] })).rejects.toThrow(/Pass a check id or a command, not both/);
    expect(getCheck(r, "u").failFirst).toBeUndefined();
  });

  it("refuses --keep without --against", async () => {
    const r = repo();
    const res = va(r, "can-fail", "--check", "u", ...EDIT, "--keep", "src/**");
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/--keep works only with --against/);
    await expect(checkCanFail(r, { checkId: "u", keep: ["src/**"], edits: [{ file: "t.js", find: "exit(0)", replace: "exit(1)" }] })).rejects.toThrow(/keep works only with againstRef/);
  });

  it("refuses --all without --edit", () => {
    const r = repo();
    const res = va(r, "can-fail", "--check", "u", "--against", "HEAD", "--all");
    expect(res.code).toBe(2);
    expect(res.err).toMatch(/--all works only with --edit/);
  });
});
