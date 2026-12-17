import { lstatSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordArtifact } from "../src/core/evidence.js";
import { planSetup, type SetupContext } from "../src/setup/clients.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

// On Windows, an 8.3 short name (such as C:\Users\RUNNER~1) reports isSymbolicLink() === false from
// lstatSync while realpathSync.native expands it to the long name (C:\Users\runneradmin). Simulating
// that with a symlink named LONGNA~1 whose lstatSync reports a plain directory exercises the ancestor
// canonicalization inside resolvePathFollowingSymlinks on every platform.
vi.mock("node:fs", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs")>();
  return {
    ...real,
    lstatSync: vi.fn(real.lstatSync),
    realpathSync: Object.assign(vi.fn(real.realpathSync), { native: vi.fn(real.realpathSync.native) }),
  };
});
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

afterAll(cleanupTemp);

let shortAliasDir = "";
let shortPathMap: { shortPrefix: string; longPrefix: string } | undefined;
const origPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

beforeEach(() => {
  shortAliasDir = "";
  shortPathMap = undefined;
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
  vi.mocked(realpathSync).mockImplementation(((p: string, opts?: unknown) => {
    if (shortPathMap && typeof p === "string" && p.startsWith(shortPathMap.shortPrefix)) return p;
    return realFs.realpathSync(p, opts as never);
  }) as typeof realpathSync);
  vi.mocked(realpathSync.native).mockImplementation(((p: string, opts?: unknown) => {
    if (shortPathMap && typeof p === "string" && p.startsWith(shortPathMap.shortPrefix)) {
      return shortPathMap.longPrefix + p.slice(shortPathMap.shortPrefix.length);
    }
    return realFs.realpathSync.native(p, opts as never);
  }) as typeof realpathSync.native);
});
afterEach(() => {
  Object.defineProperty(process, "platform", origPlatform);
});

const DIR_LINK = process.platform === "win32" ? "junction" : "dir";

/** On Windows NTFS with 8.3 names enabled, mkdir(longname-runneradmin) already creates LONGNA~1; reuse it. */
function makeShortAlias(longPath: string, shortPath: string): void {
  if (
    process.platform === "win32" &&
    realFs.existsSync(shortPath) &&
    realFs.realpathSync.native(shortPath).toLowerCase() === realFs.realpathSync.native(longPath).toLowerCase()
  ) {
    return;
  }
  symlinkSync(longPath, shortPath, DIR_LINK);
}

describe("stand-in home containment with Windows 8.3-style short ancestor names", () => {
  it("allows nonexistent targets inside a stand-in home reached by a short ancestor name", () => {
    const root = tempDir("va-short-");
    const longHome = join(root, "longname-runneradmin");
    const shortHome = join(root, "LONGNA~1");
    mkdirSync(longHome, { recursive: true });
    makeShortAlias(longHome, shortHome);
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
    makeShortAlias(longHome, shortHome);
    symlinkSync(outside, join(longHome, ".claude", "skills"), DIR_LINK);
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

  it("does not label a Windows 8.3 short-path refusal as a symlink in recordArtifact, while real symlinks still are", () => {
    const root = tempDir("va-attach-short-");
    const longDir = join(root, "longname-runneradmin");
    const shortDir = join(root, "LONGNA~1");
    mkdirSync(longDir, { recursive: true });
    makeShortAlias(longDir, shortDir);
    const repo = makeRepo({ "a.txt": "a\n" }, { git: false });
    const envFile = join(shortDir, ".env");
    writeFileSync(join(longDir, ".env"), "SECRET=abc123\n");
    const linkToEnv = join(longDir, "notes.txt");
    symlinkSync(join(longDir, ".env"), linkToEnv);

    Object.defineProperty(process, "platform", { ...origPlatform, value: "win32" });
    shortPathMap = { shortPrefix: shortDir, longPrefix: longDir };

    // Reached via 8.3 short path only (realpathSync returns unchanged shortDir, native expands to longDir): not a symlink.
    let shortErr = "";
    try {
      recordArtifact(repo, { path: envFile, label: "env" });
    } catch (e) {
      shortErr = (e as Error).message;
    }
    expect(shortErr).toMatch(/Refused to keep/);
    expect(shortErr).not.toContain("(a link to ");

    // A genuine symlink still reports its resolved target.
    let linkErr = "";
    try {
      recordArtifact(repo, { path: linkToEnv, label: "notes" });
    } catch (e) {
      linkErr = (e as Error).message;
    }
    expect(linkErr).toContain("(a link to ");
  });
});
