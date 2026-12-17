// Modules in src/ import each other in cycles: checks.ts and canFail.ts import each other, and both import
// evidence.ts. Which module of a cycle runs its top level first depends on which one something imports
// first. A value a module reads from another while they are still loading, such as a constant in a
// top-level template string, then throws "Cannot access 'X' before initialization" for one first import
// and not another. So each module is loaded first in a fresh Node: alone, and then the rest in several
// orders. The modules come from dist/, as Node loads them once installed.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const DIST = join(import.meta.dirname, "..", "dist");
const CLI = join(DIST, "cli.js");

/** Every module in dist/ but cli.js, which runs the CLI when it loads. */
function modules(dir = DIST): string[] {
  return readdirSync(dir, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? modules(join(dir, e.name)) : e.name.endsWith(".js") ? [join(dir, e.name)] : []))
    .filter((f) => f !== CLI)
    .sort();
}

/** Imports the modules one after another in a fresh Node. Returns the error a load threw, or "". */
function load(order: string[]): string {
  const urls = order.map((f) => pathToFileURL(f).href);
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `for (const url of ${JSON.stringify(urls)}) await import(url);`], { encoding: "utf8" });
  return r.status === 0 ? "" : r.stderr.split("\n").filter((l) => /Error|^\s+at /.test(l)).slice(0, 3).join("\n") || `exit ${r.status}`;
}

/** The modules shuffled by a fixed seed, so a failing order can be run again. */
function shuffled(list: string[], seed: number): string[] {
  const out = [...list];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2 ** 31;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe("each module in src/", () => {
  const all = modules();

  it("is found in dist/", () => {
    expect(all.map((f) => relative(DIST, f).replace(/\\/g, "/"))).toEqual(expect.arrayContaining(["core/canFail.js", "core/checks.js", "core/evidence.js", "mcp/server.js"]));
  });

  it("loads when it is the first module imported", () => {
    const failed = all.map((f) => [relative(DIST, f), load([f])] as const).filter(([, err]) => err);
    expect(Object.fromEntries(failed)).toEqual({});
  }, 120_000);

  it("loads with the others in several orders", () => {
    const orders = [all, [...all].reverse(), ...[1, 2, 3].map((seed) => shuffled(all, seed))];
    const failed = orders.map((order) => [order.map((f) => relative(DIST, f)).join(" "), load(order)] as const).filter(([, err]) => err);
    expect(Object.fromEntries(failed)).toEqual({});
  }, 120_000);

  it("loads through the CLI", () => {
    const r = spawnSync(process.execPath, [CLI, "version"], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
  });
});
