// Evidence stores paths relative to the run folder, and the report and GitHub links read them back.
// GitHub needs `/`, but Windows path.join and path.relative use `\`. This file runs on Linux, so it
// swaps in a node:path that behaves like Windows for what matters here: joining or relating paths
// gives `\`, and an absolute path accepts both separators, as Windows file APIs do.
import { existsSync, readFileSync } from "node:fs";
import * as real from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { checkCanFail } from "../src/core/canFail.js";
import { runAndRecord } from "../src/core/checks.js";
import { checkDeterminism } from "../src/core/determinism.js";
import { currentRun, readEntries, recordArtifact } from "../src/core/evidence.js";
import { publishEvidence } from "../src/core/publish.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, git, makeRepo, tempDir } from "./helpers.js";

vi.mock("node:path", async (importOriginal) => {
  const p = await importOriginal<typeof import("node:path")>();
  const back = (s: string): string => s.replace(/\//g, "\\");
  const fwd = (s: string): string => s.replace(/\\/g, "/");
  const join = (...parts: string[]): string => {
    const joined = p.join(...parts.map(fwd));
    return p.isAbsolute(fwd(parts[0] ?? "")) ? joined : back(joined);
  };
  const resolve = (...parts: string[]): string => p.resolve(...parts.map(fwd));
  const relative = (from: string, to: string): string => back(p.relative(fwd(from), fwd(to)));
  const windowsish = { ...p, join, resolve, relative, sep: "\\" };
  return { ...windowsish, default: windowsish };
});

afterAll(cleanupTemp);

const runFile = (dir: string, rel: string): string => real.join(dir, ...rel.split("/"));
/** Every Markdown link and image destination in a report. */
const links = (md: string): string[] => [...md.matchAll(/\]\(([^)]*)\)/g)].map((m) => m[1]!);

describe("evidence paths on Windows", () => {
  it("are stored with / and open from the run folder", async () => {
    const repo = makeRepo({
      "src/leap.js": "export const leap = (y) => y % 4 === 0;\n",
      "shots/home page.png": "png",
      "..notes.txt": "kept inside the repo\n",
    });
    const run = currentRun(repo);

    const check = await runAndRecord(repo, { command: "node -e \"console.log('ok')\"", name: "smoke" });
    const same = await checkDeterminism(repo, { commands: ["node -e \"console.log(1)\""], times: 2 });
    const cf = await checkCanFail(repo, {
      command: "node -e \"process.exit(require('fs').readFileSync('src/leap.js','utf8').includes('% 4') ? 0 : 1)\"",
      edits: [{ file: "src/leap.js", find: "% 4", replace: "% 5" }],
    });
    const shot = recordArtifact(repo, { path: "shots/home page.png", label: "Home page" });
    const notes = recordArtifact(repo, { path: "..notes.txt", label: "Notes" });

    const outputs = [check.result, ...same.runs.map((r) => r.result), cf.entry.clean, cf.entry.broken!];
    const stored = outputs.flatMap((o) => [o.stdout, o.stderr]);
    expect.soft(stored.every((s) => s.startsWith("output/") && !s.includes("\\")), stored.join(" ")).toBe(true);
    for (const s of stored) expect(existsSync(runFile(run.dir, s)), s).toBe(true);

    expect.soft(shot.path).toBe("artifacts/01-home-page.png");
    expect.soft(shot.source).toBe("shots/home page.png");
    expect.soft(notes.path).toBe("artifacts/02-notes.txt");
    // A name that starts with two dots is still inside the repo.
    expect.soft(notes.source).toBe("..notes.txt");
    expect(existsSync(runFile(run.dir, shot.path))).toBe(true);
    expect.soft(cf.entry.brokenFiles).toEqual(["src/leap.js"]);

    // What is saved on disk matches what the calls returned.
    const saved = JSON.stringify(readEntries(run));
    expect.soft(saved).not.toMatch(/(output|artifacts)\\\\/);

    const md = buildReport(repo).markdown;
    expect(md).toContain("![Home page](artifacts/01-home-page.png)");
    expect(md).toContain("File: [Notes](artifacts/02-notes.txt)");
    expect.soft(links(md)).toEqual(["artifacts/01-home-page.png", "artifacts/02-notes.txt"]);
  });

  it("are pushed and linked with / when evidence is published", () => {
    const repo = makeRepo({ "shots/a.png": "png" });
    const bare = tempDir("va-remote-");
    git(bare, "init", "-q", "--bare");
    git(repo, "remote", "add", "origin", "https://github.com/acme/leap.git");
    git(repo, "config", "remote.origin.pushurl", bare);
    recordArtifact(repo, { path: "shots/a.png", label: "Shot" });

    const res = publishEvidence(repo);
    expect(git(bare, "ls-tree", "-r", "--name-only", res.commit).split("\n").sort()).toEqual(["REPORT.md", "artifacts/01-shot.png"]);
    expect(res.markdown).toContain(`![Shot](https://github.com/acme/leap/blob/${res.commit}/artifacts/01-shot.png?raw=true)`);
    expect(links(readFileSync(res.reportPath, "utf8")).every((l) => !l.includes("\\"))).toBe(true);
  });
});
