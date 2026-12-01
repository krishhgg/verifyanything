import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, LEAP_REPO, makeRepo } from "../helpers.js";
import { va } from "./support.js";

afterAll(cleanupTemp);

interface SameEntry {
  commands: string[];
  verdict: string;
  runs: { label: string }[];
}

function same(repo: string, args: string[]): SameEntry {
  const r = va(["same", "--repo", repo, "--json", ...args]);
  return JSON.parse(r.out) as SameEntry;
}

describe("va same --also", () => {
  it("takes --also after the command, the form va --help and the README show", () => {
    const repo = makeRepo(LEAP_REPO);
    const e = same(repo, ["--", "node", "-p", "6 * 7", "--also", "node -p 42"]);
    expect(e.commands).toEqual(["node -p '6 * 7'", "node -p 42"]);
    expect(e.runs.map((r) => r.label)).toEqual(["command 1 run 1", "command 2 run 1"]);
    expect(e.verdict).toBe("deterministic");
  });

  it("takes several --also commands after the command, in order, including --also=<command>", () => {
    const repo = makeRepo(LEAP_REPO);
    const e = same(repo, ["--", "node", "-p", "42", "--also", "node -p 40+2", "--also=node -p 84/2"]);
    expect(e.commands).toEqual(["node -p 42", "node -p 40+2", "node -p 84/2"]);
    expect(e.verdict).toBe("deterministic");
  });

  it("still takes --also before --", () => {
    const repo = makeRepo(LEAP_REPO);
    const e = same(repo, ["--also", "node -p 42", "--", "node", "-p", "42"]);
    expect(e.commands).toEqual(["node -p 42", "node -p 42"]);
  });

  it("leaves an --also that is not at the end inside the command", () => {
    const repo = makeRepo(LEAP_REPO);
    const e = same(repo, ["--times", "2", "--", "node", "-e", "console.log(process.argv.slice(1).join(' '))", "--", "--also", "x", "--end"]);
    expect(e.commands).toEqual(["node -e 'console.log(process.argv.slice(1).join('\\'' '\\''))' -- --also x --end"]);
    expect(e.verdict).toBe("deterministic");
  });
});
