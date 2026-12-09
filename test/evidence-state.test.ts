// The files va keeps under .verify/ come from the repo too. A clone can bring a .verify that is a link to
// a folder outside the repo, and a crash or a hand edit can leave run.json or an entry file half written.
// va must never write outside the repo, and a broken file must name itself and the next step.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, readEntries, recordNote } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

afterAll(cleanupTemp);

function va(cwd: string, ...args: string[]): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

/** A clone whose commit holds `link` -> `target`, next to a folder outside it. */
function cloneWithLink(link: string, target: string): { clone: string; outside: string } {
  const top = tempDir("va-link-");
  const outside = join(top, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep.txt"), "mine\n");
  const repo = join(top, "repo");
  mkdirSync(repo);
  writeFileSync(join(repo, "index.js"), "console.log(1);\n");
  if (link.startsWith(".verify/")) mkdirSync(join(repo, ".verify"));
  symlinkSync(target, join(repo, link));
  git(repo, "init", "-q", "-b", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "init");
  const clone = join(top, "clone");
  git(top, "clone", "-q", repo, clone);
  return { clone, outside };
}

describe.skipIf(process.platform === "win32")("a .verify link committed in the repo", () => {
  for (const [link, target] of [
    [".verify", "../outside"],
    [".verify/runs", "../../outside"],
    [".verify/.gitignore", "../../outside/keep.txt"],
  ] as const) {
    it(`stops va note, va run, and checks add when ${link} is a link, and writes nothing outside the repo`, () => {
      const { clone, outside } = cloneWithLink(link, target);
      for (const args of [["note", "hello"], ["run", "--", "node", "-e", "0"], ["checks", "add", "unit", "--lane", "unit", "--", "node", "-e", "0"]]) {
        const r = va(clone, ...args);
        expect(r.code, r.out).not.toBe(0);
        expect(r.out).toContain(`${link} is a symbolic link`);
      }
      expect(readdirSync(outside)).toEqual(["keep.txt"]);
      expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("mine\n");
    });
  }
});

describe("a broken file in the current run", () => {
  it("names run.json and the next step, and va new-run starts a fresh run", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const run = currentRun(repo);
    writeFileSync(join(run.dir, "run.json"), '{"runId": "');
    const r = va(repo, "note", "hello");
    expect(r.code).not.toBe(0);
    expect(r.out).toContain(`.verify/runs/${run.runId}/run.json is not valid JSON`);
    expect(r.out).toContain("va new-run");
    expect(r.out).not.toMatch(/^SyntaxError/m);
    const fresh = va(repo, "new-run");
    expect(fresh.code, fresh.out).toBe(0);
    expect(currentRun(repo).runId).not.toBe(run.runId);
    expect(va(repo, "note", "hello").code).toBe(0);
    // The broken run stays on disk for the person to look at.
    expect(readFileSync(join(run.dir, "run.json"), "utf8")).toBe('{"runId": "');
  });

  it("names the broken entry file and how to drop it", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    recordNote(repo, "note", "one");
    const run = currentRun(repo);
    const dir = join(run.dir, "entries");
    const [file] = readdirSync(dir);
    writeFileSync(join(dir, file!), "{");
    expect(() => readEntries(run)).toThrow(`.verify/runs/${run.runId}/entries/${file} is not valid JSON`);
    expect(() => buildReport(repo)).toThrow(/Fix the file, or move it out of .*entries/);
    expect(existsSync(join(dir, file!))).toBe(true);
  });
});

// A va same comparison can keep 1,000 runs of several commands in one entry, past any small cap. Run files
// are read only as regular files, which always end, so the cap is the largest text JSON.parse can take.
describe("a large entry va wrote", () => {
  it("is read back, not refused for its size", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "note", "big");
    const run = currentRun(repo);
    const dir = join(run.dir, "entries");
    const file = join(dir, readdirSync(dir).find((f) => f.endsWith(".json"))!);
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), padding: "x".repeat(17 * 1024 * 1024) }));
    expect(readEntries(run)).toHaveLength(1);
  });
});
