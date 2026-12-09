// What attach keeps and names. A credential in a label was masked in the report's link text but kept in
// the stored file name, which the link points at and publish pushes. A repo under ~/.codex/worktrees had
// every artifact refused, because the folders above the repo were judged as if the file sat in them. And
// a blank note printed an empty bullet in the PR report, which also hid the "Nothing recorded" reminder.
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, readEntries, recordArtifact, recordNote } from "../src/core/evidence.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");
const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");

describe("the name attach stores a file under", () => {
  it("holds no credential the label carried, in the report's links or the pushed branch", async () => {
    const repo = makeRepo({ "a.txt": "a\n", "shot.txt": "dashboard loaded\n", "out.txt": "ok\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    const a = recordArtifact(repo, { path: "shot.txt", label: "Signed in as admin with password=hunter2zz" });
    const b = recordArtifact(repo, { path: "out.txt", label: "token ghp_abcdefghijklmnopqrstuvwxyz0123456789" });
    expect([a.path, b.path]).toEqual(["artifacts/01-signed-in-as-admin-with-password.txt", "artifacts/02-token.txt"]);
    const md = buildReport(repo).markdown;
    expect(md).not.toMatch(/hunter2zz|ghp_/);
    const plan = planPublish(repo);
    const pushed = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(git(bare, "ls-tree", "-r", "--name-only", pushed.commit)).not.toMatch(/hunter2zz|ghp_/);
    expect(pushed.markdown).not.toMatch(/hunter2zz|ghp_/);
  });
});

describe("attach in a repo inside a folder that holds credentials elsewhere", () => {
  it("keeps a screenshot from a repo under .codex, .auth, gcloud, or .docker, and still refuses one in the repo's own .auth folder", () => {
    const root = tempDir("va-above-");
    for (const above of [".codex/worktrees/1a2b", ".auth", "gcloud", ".docker"]) {
      const repo = join(root, above, "myapp");
      mkdirSync(repo, { recursive: true });
      git(repo, "init", "-q", "-b", "main");
      writeFileSync(join(repo, "home.png"), PNG);
      expect(recordArtifact(repo, { path: "home.png", label: "home page" }).path, above).toBe("artifacts/01-home-page.png");
      mkdirSync(join(repo, "playwright", ".auth"), { recursive: true });
      writeFileSync(join(repo, "playwright", ".auth", "shot.png"), PNG);
      expect(() => recordArtifact(repo, { path: "playwright/.auth/shot.png", label: "session" }), above).toThrow("It looks like a secret because it is inside a .auth folder.");
    }
  });
});

describe("a note with no text", () => {
  it("is refused by record_note and by the report, which then writes nothing", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const run = currentRun(repo);
    for (const text of ["", "   ", "\n\t"]) expect(() => recordNote(repo, "finding", text)).toThrow("A note is empty.");
    expect(() => buildReport(repo, { notVerified: ["Safari", " "] })).toThrow("A not-verified entry is empty.");
    expect(() => buildReport(repo, { findings: [""] })).toThrow("A finding is empty.");
    expect(readEntries(run)).toEqual([]);
    expect(readdirSync(run.dir)).not.toContain("REPORT.md");
    expect(buildReport(repo).markdown).toContain("- Nothing recorded. Before merging, list what this run did not cover.");
  });

  it("is a usage error in the CLI, exit 2", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    for (const args of [["note", ""], ["note", "--kind", "finding", "   "], ["report", "--not-verified", ""], ["report", "--finding", " "]]) {
      const r = spawnSync(process.execPath, [CLI, ...args], { cwd: repo, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
      expect(r.status, args.join(" ")).toBe(2);
    }
    expect(readEntries(currentRun(repo))).toEqual([]);
  });
});
