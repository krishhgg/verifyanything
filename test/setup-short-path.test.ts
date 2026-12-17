import { lstatSync, mkdirSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { planSetup, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, tempDir } from "./helpers.js";

// On Windows, an 8.3 short name (such as C:\Users\RUNNER~1) reports isSymbolicLink() === false from
// lstatSync while realpathSync.native expands it to the long name (C:\Users\runneradmin). Simulating
// that with a symlink named LONGNA~1 whose lstatSync reports a plain directory exercises the ancestor
// canonicalization inside resolvePathFollowingSymlinks on every platform.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return { ...real, lstatSync: vi.fn(real.lstatSync) };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterAll(cleanupTemp);

let shortAliasDir = "";

beforeEach(() => {
  shortAliasDir = "";
  vi.mocked(lstatSync).mockImplementation(((p: Parameters<typeof lstatSync>[0], opts?: Parameters<typeof lstatSync>[1]) => {
    const st = realFs.lstatSync(p, opts as never);
    if (shortAliasDir && typeof p === "string" && p === shortAliasDir && st) {
      return Object.assign(Object.create(Object.getPrototypeOf(st) as object), st, {
        isSymbolicLink: () => false,
        isDirectory: () => true,
      });
    }
    return st;
  }) as typeof lstatSync);
});

describe("stand-in home containment with Windows 8.3-style short ancestor names", () => {
  it("allows nonexistent targets inside a stand-in home reached by a short ancestor name", () => {
    const root = tempDir("va-short-");
    const longHome = join(root, "longname-runneradmin");
    const shortHome = join(root, "LONGNA~1");
    mkdirSync(longHome, { recursive: true });
    symlinkSync(longHome, shortHome, "dir");
    shortAliasDir = shortHome;

    const ctx: SetupContext = {
      home: shortHome,
      realHome: false,
      launcher: { kind: "local", command: process.execPath, args: [join(import.meta.dirname, "..", "dist", "cli.js"), "mcp"] },
    };
    const actions = planSetup(ctx, { clients: ["claude-code"], skill: true, mcp: true });
    expect(actions.length).toBeGreaterThan(0);
    expect(actions.filter((a) => a.blocked)).toEqual([]);
  });

  it("still refuses symlinks inside that stand-in home that escape outside it", () => {
    const root = tempDir("va-short-escape-");
    const longHome = join(root, "longname-runneradmin");
    const shortHome = join(root, "LONGNA~1");
    const outside = join(root, "outside");
    mkdirSync(join(longHome, ".claude"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    symlinkSync(longHome, shortHome, "dir");
    symlinkSync(outside, join(longHome, ".claude", "skills"), "dir");
    shortAliasDir = shortHome;

    const ctx: SetupContext = {
      home: shortHome,
      realHome: false,
      launcher: { kind: "local", command: process.execPath, args: [join(import.meta.dirname, "..", "dist", "cli.js"), "mcp"] },
    };
    const actions = planSetup(ctx, { clients: ["claude-code"], skill: true, mcp: false });
    const skillAction = actions.find((a) => a.kind === "install-skill");
    expect(skillAction?.blocked).toMatch(/outside stand-in home/);
    expect(basename(shortHome)).toBe("LONGNA~1");
  });
});
