import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { cleanupTemp, git, makeRepo, tempDir, writeFiles } from "./helpers.js";
import { init, packageFiles, preview } from "./init-fixture.js";

afterAll(cleanupTemp);
const read = (repo: string, file: string) => readFileSync(join(repo, file), "utf8");
const journal = ".git/verify-anything-init.json";

function apply(repo: string, ...args: string[]) {
  const r = init(repo, "--json", "--yes", ...args);
  expect(r.code, r.err || r.text).toBe(0);
  return JSON.parse(r.text);
}

// Interrupt the real CLI after it changes the top-level files and before it writes
// the registry. The injected error exists only in this child process.
function interrupted(repo: string, action: string) {
  return fault(repo, `
    const original = fs.openSync;
    fs.openSync = function (file, flags, ...rest) {
      if (flags === "wx" && path.dirname(file) === path.resolve(".verify")) {
        fs.openSync = original;
        ${action}
      }
      return original(file, flags, ...rest);
    };
  `);
}

function fault(repo: string, inject: string, ...args: string[]) {
  const home = tempDir();
  writeFiles(home, { "fault.cjs": `
    const fs = require("node:fs"), path = require("node:path");
    ${inject}
    require("node:module").syncBuiltinESMExports();
  ` });
  return spawnSync(process.execPath, ["--require", join(home, "fault.cjs"), join(import.meta.dirname, "../dist/cli.js"), "init", "--yes", ...args], {
    cwd: repo, encoding: "utf8", timeout: 20000, env: { ...process.env, HOME: home, VA_HOME: home, NO_COLOR: "1" },
  });
}

describe("applying and undoing project verification", () => {
  it("plans once on --yes and limits file discovery for an explicit command", () => {
    const repo = makeRepo({ "app.py": "print(1)\n", "pkg/AGENTS.md": "Nested directions\n" });
    const trace = join(tempDir(), "git.json");
    const run = fault(repo, `process.env.GIT_TRACE2_EVENT = ${JSON.stringify(trace)};`, "--", "pytest");
    expect(run.status, run.stdout).toBe(0);
    expect(run.stdout).toContain("pkg/AGENTS.md");
    const calls = readFileSync(trace, "utf8").trim().split("\n").map((line) => JSON.parse(line))
      .filter((e) => e.event === "start" && e.argv.includes("ls-files") && e.argv.includes("--others"));
    expect(calls).toHaveLength(1);
    expect(calls[0].argv).toContain(":(glob)**/AGENTS.md");
  });

  it("shows the pending changes without a terminal and writes nothing until approved", () => {
    const repo = makeRepo(packageFiles);
    const pending = init(repo, "--json");
    expect(pending.code).toBe(1);
    expect(JSON.parse(pending.text)).toMatchObject({ status: "needs_confirmation" });
    expect(init(repo).text).toContain("--yes");
    expect(existsSync(join(repo, journal))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
    for (const args of [["--dry-run", "--yes"], ["--undo", "--", "npm", "test"], ["--undo", "--covers", "test/**"],
      ["--plan", "oops", "--yes"], ["--repo", repo, repo, "--yes"]]) {
      expect(init(repo, ...args).code).toBe(2);
    }
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("adds a rule once, keeps native CI, checks the exact plan and restores original bytes and modes", () => {
    const files = { ...packageFiles, "AGENTS.md": "Team rules 🦀\r\nPrivate text", "GEMINI.md": "Notes\n",
      ".github/workflows/team.yml": "name: team\n" };
    const repo = makeRepo(files);
    chmodSync(join(repo, "AGENTS.md"), 0o600);
    const args = ["--covers", "src/**", "--covers", "test/**"];
    const first = preview(repo, ...args);
    const result = apply(repo, "--plan", first.fingerprint, ...args);
    expect(result.status).toBe("applied");
    expect(read(repo, "AGENTS.md")).toContain(files["AGENTS.md"] + "\r\n\r\n<!-- verify-anything");
    expect(read(repo, "CLAUDE.md")).toBe("@AGENTS.md\n");
    expect(read(repo, "GEMINI.md")).toBe("Notes\n\n@AGENTS.md\n");
    expect(read(repo, ".github/workflows/team.yml")).toBe(files[".github/workflows/team.yml"]);
    expect(JSON.parse(read(repo, ".verify/checks.json")).checks[0]).toMatchObject({ command: "./verify.sh", covers: ["src/**", "test/**"] });
    if (process.platform !== "win32") {
      expect(statSync(join(repo, "AGENTS.md")).mode & 0o777).toBe(0o600);
      expect(statSync(join(repo, "verify.sh")).mode & 0o111).toBe(0o111);
      expect(statSync(join(repo, journal)).mode & 0o777).toBe(0o600);
    }
    expect(read(repo, journal)).not.toContain("Private text");
    expect(apply(repo, ...args).status).toBe("up_to_date");
    expect(preview(repo, ...args).changes).toEqual([]);
    const undo = preview(repo, "--undo");
    expect(undo.changes).toHaveLength(first.changes.length);
    expect(JSON.stringify(undo)).not.toContain("Private text");
    expect(read(repo, "AGENTS.md")).toContain("./verify.sh");
    expect(apply(repo, "--undo", "--plan", undo.fingerprint).status).toBe("undone");
    expect(read(repo, "AGENTS.md")).toBe(files["AGENTS.md"]);
    expect(read(repo, "GEMINI.md")).toBe(files["GEMINI.md"]);
    expect(existsSync(join(repo, ".verify"))).toBe(false);
    expect(existsSync(join(repo, journal))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(apply(repo, "--undo").status).toBe("up_to_date");
  });

  it.skipIf(process.platform === "win32")("runs a real clean, broken and restored check without a launcher or global tools", () => {
    const repo = makeRepo({ ...packageFiles, "smoke.cjs": "require('node:assert/strict').equal(require('./src/year.js'), 1900)\n" });
    const home = tempDir();
    const run = () => spawnSync(join(repo, "verify.sh"), [], { cwd: home, env: { HOME: home, PATH: "/bin:/usr/bin" }, encoding: "utf8" });
    apply(repo, "--", process.execPath, "smoke.cjs");
    expect(run().status).toBe(0);
    writeFiles(repo, { "src/year.js": "module.exports = 2024;\n" });
    expect(run().status).toBe(1);
    expect(run().stderr).toContain("2024 !== 1900");
    writeFiles(repo, { "src/year.js": packageFiles["src/year.js"] });
    expect(run().status).toBe(0);
    expect(readdirSync(home)).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("undo accepts Git checkout permissions but still protects executable changes", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Private notes\n" });
    const gate = join(repo, "verify.sh");
    const notes = join(repo, "AGENTS.md");
    chmodSync(notes, 0o600);
    apply(repo);
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "set up");
    git(repo, "switch", "--detach", "-q", "HEAD~1");
    git(repo, "switch", "-q", "main");
    chmodSync(notes, 0o664);
    chmodSync(join(repo, ".verify/checks.json"), 0o664);
    chmodSync(gate, 0o664);
    expect(init(repo, "--undo", "--dry-run").text).toContain("verify.sh has changed");
    for (const mode of [0o775, 0o750, 0o700]) {
      chmodSync(gate, mode);
      expect(preview(repo, "--undo").changes.map((c) => c.path)).toContain("verify.sh");
    }
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(apply(repo, "--undo", "--plan", preview(repo, "--undo").fingerprint).status).toBe("undone");
    expect(read(repo, "AGENTS.md")).toBe("Private notes\n");
    expect(statSync(notes).mode & 0o777).toBe(0o600);
    expect(existsSync(gate)).toBe(false);
  });

  it.skipIf(process.platform === "win32")("undo does not widen permissions tightened after setup", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Notes\n" });
    const notes = join(repo, "AGENTS.md");
    chmodSync(notes, 0o644);
    apply(repo);
    chmodSync(notes, 0o600);
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(statSync(notes).mode & 0o777).toBe(0o600);
  });

  it("blocks stale approvals and refuses to undo over later edits", () => {
    const repo = makeRepo(packageFiles);
    const { fingerprint } = preview(repo);
    writeFiles(repo, { "AGENTS.md": "New team rule\n" });
    const stale = init(repo, "--yes", "--plan", fingerprint);
    expect(stale.code).toBe(1);
    expect(stale.text).toMatch(/changed.*preview/i);
    expect(existsSync(join(repo, "verify.sh"))).toBe(false);
    apply(repo);
    const before = read(repo, "AGENTS.md");
    writeFiles(repo, { "AGENTS.md": before + "Later notes\n" });
    const rejected = init(repo, "--undo", "--yes");
    expect(rejected.code).toBe(1);
    expect(rejected.text).toContain("AGENTS.md");
    expect(read(repo, "AGENTS.md")).toBe(before + "Later notes\n");
    expect(existsSync(join(repo, "verify.sh"))).toBe(true);
    writeFiles(repo, { "AGENTS.md": before });
    apply(repo, "--undo");
    expect(read(repo, "AGENTS.md")).toBe("New team rule\n");
  });

  it.each(["exec", "command"])("pins the npm lock for an existing gate that runs %s npm test", (wrapper) => {
    const repo = makeRepo({ ...packageFiles, "verify.sh": `#!/bin/sh\n${wrapper} npm test\n` });
    chmodSync(join(repo, "verify.sh"), 0o755);
    const p = preview(repo);
    expect(p.changes.find((e) => e.path === "AGENTS.md")?.diff).toContain("npm ci");
    writeFiles(repo, { "package-lock.json": packageFiles["package-lock.json"] + "\n" });
    expect(init(repo, "--yes", "--plan", p.fingerprint).code).toBe(1);
    expect(existsSync(join(repo, "AGENTS.md"))).toBe(false);
  });

  it("preserves ignore rules for local evidence created after setup", () => {
    const repo = makeRepo(packageFiles);
    apply(repo);
    writeFiles(repo, { ".verify/runs/test/log.txt": "local only\n" });
    const undo = apply(repo, "--undo");
    expect(undo.notes.join(" ")).toContain(".verify/.gitignore");
    expect(read(repo, ".verify/runs/test/log.txt")).toBe("local only\n");
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).not.toContain("log.txt");
    expect(existsSync(join(repo, ".verify/checks.json"))).toBe(false);
  });

  it("blocks linked paths and forged undo destinations", () => {
    const repo = makeRepo(packageFiles);
    const other = tempDir();
    writeFiles(other, { "private": "keep" });
    symlinkSync(join(other, "private"), join(repo, journal), "file");
    expect(init(repo, "--yes").code).toBe(1);
    expect(read(other, "private")).toBe("keep");
    unlinkSync(join(repo, journal));
    apply(repo);
    const original = read(repo, journal);
    writeFiles(repo, { [journal]: original.replace("verify.sh", "src/year.js") });
    expect(init(repo, "--yes", "--undo").code).toBe(1);
    expect(read(repo, "src/year.js")).toBe(packageFiles["src/year.js"]);
    writeFiles(repo, { [journal]: original });
    unlinkSync(join(repo, "verify.sh"));
    symlinkSync(join(other, "private"), join(repo, "verify.sh"), "file");
    expect(init(repo, "--yes", "--undo").code).toBe(1);
    expect(read(other, "private")).toBe("keep");
  });

  it("rolls back a failed write without deleting preexisting directories", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Initial rule\n", ".verify/PROMISES.md": "Keep this\n" });
    const result = interrupted(repo, 'throw new Error("failed write");');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("failed write");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, journal))).toBe(false);
    expect(readdirSync(join(repo, ".verify"))).toEqual(["PROMISES.md"]);
  });

  it("leaves replacement workflow directories in place during undo", () => {
    const repo = makeRepo(packageFiles);
    apply(repo);
    apply(repo, "--github");
    renameSync(join(repo, ".github"), join(repo, "previous"));
    mkdirSync(join(repo, ".github/workflows"), { recursive: true });
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(existsSync(join(repo, ".github/workflows"))).toBe(true);
    expect(existsSync(join(repo, "previous/workflows/verify-anything.yml"))).toBe(true);
  });

  it("keeps a workflow directory created by someone else during apply", () => {
    const repo = makeRepo(packageFiles);
    const r = fault(repo, `
      const original = fs.mkdirSync;
      fs.mkdirSync = function (p, ...rest) {
        if (p === path.resolve(".github/workflows")) original(p);
        return original(p, ...rest);
      };
    `, "--github");
    expect(r.status).toBe(1);
    expect(existsSync(join(repo, ".github/workflows"))).toBe(true);
    expect(existsSync(join(repo, ".verify"))).toBe(false);
    expect(existsSync(join(repo, journal))).toBe(false);
  });

  it("recovers the last setup after its process exited between writes", () => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Initial rule\n" });
    const result = interrupted(repo, "process.exit(97);");
    expect(result.status).toBe(97);
    expect(read(repo, "AGENTS.md")).toContain("./verify.sh");
    expect(init(repo, "--yes").text).toContain("va init --undo");
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(read(repo, "AGENTS.md")).toBe("Initial rule\n");
    expect(existsSync(join(repo, ".verify"))).toBe(false);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("reports concurrent edits to an earlier file without overwriting them", () => {
    const repo = makeRepo(packageFiles);
    const result = interrupted(repo, 'fs.writeFileSync("AGENTS.md", "My concurrent changes");');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("AGENTS.md");
    expect(read(repo, "AGENTS.md")).toBe("My concurrent changes");
    expect(existsSync(join(repo, "verify.sh"))).toBe(false);
    expect(existsSync(join(repo, ".verify/checks.json"))).toBe(false);
  });

  it("refuses a combined coverage list that would make the new registry unreadable", () => {
    const repo = makeRepo(packageFiles);
    const heavy = "*a".repeat(120) + "{a,b}".repeat(8);
    const r = init(repo, "--yes", "--covers", heavy, "--covers", heavy + "x");
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/pieces|covers/);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("keeps worktree undo separate with a relative Git backlink", () => {
    const repo = makeRepo(packageFiles);
    const linked = join(tempDir(), "linked");
    git(repo, "worktree", "add", "-q", "--detach", linked, "HEAD");
    const dir = git(linked, "rev-parse", "--absolute-git-dir");
    writeFiles(dir, { gitdir: relative(dir, join(linked, ".git")) + "\n" });
    expect(apply(linked).status).toBe("applied");
    expect(apply(repo, "--undo").status).toBe("up_to_date");
    expect(existsSync(join(linked, "AGENTS.md"))).toBe(true);
    expect(apply(linked, "--undo").status).toBe("undone");
  });

  it("recovers an interruption between creating a new file and unlinking its temporary name", () => {
    const repo = makeRepo(packageFiles);
    const result = fault(repo, `
      const original = fs.linkSync;
      fs.linkSync = (from, to) => {
        original(from, to);
        if (to.endsWith("verify.sh")) process.exit(96);
      };
    `);
    expect(result.status).toBe(96);
    expect(preview(repo, "--undo").changes).toHaveLength(1);
    expect(statSync(join(repo, "verify.sh")).nlink).toBe(2);
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it.each([false, true])("keeps the journal when unlinking the new file's temporary name fails (evidence=%s)", (evidence) => {
    const repo = makeRepo(packageFiles);
    const result = fault(repo, `
      const unlink = fs.unlinkSync;
      fs.unlinkSync = p => {
        const atTarget = ${evidence ? 'path.dirname(p) === path.resolve(".verify") && fs.existsSync(".verify/.gitignore")' : "path.dirname(p) === process.cwd()"};
        if (atTarget && path.basename(p).startsWith(".va-init-")) {
          throw Object.assign(new Error("unlink failed"), { code: "EPERM" });
        }
        unlink(p);
      };
    `);
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("va init --undo");
    expect(existsSync(join(repo, journal))).toBe(true);
    if (evidence) writeFiles(repo, { ".verify/runs/private.txt": "private" });
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(existsSync(join(repo, journal))).toBe(false);
    if (evidence) {
      expect(readdirSync(join(repo, ".verify")).sort()).toEqual([".gitignore", "runs"]);
      expect(git(repo, "status", "--porcelain", "--untracked-files=all")).toBe("?? .verify/.gitignore");
    } else expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it.each([false, true])("recovers a private temporary copy interrupted before rename (undo=%s)", (undo) => {
    const repo = makeRepo({ ...packageFiles, "AGENTS.md": "Private original text\n" });
    if (undo) {
      chmodSync(join(repo, "AGENTS.md"), 0o644);
      apply(repo);
      chmodSync(join(repo, "AGENTS.md"), 0o600);
    }
    const result = fault(repo, `
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to.endsWith("AGENTS.md")) process.exit(94);
        rename(from, to);
      };
    `, ...(undo ? ["--undo"] : []));
    expect(result.status).toBe(94);
    const leftover = readdirSync(repo).find((name) => name.startsWith(".va-init-"))!;
    const text = read(repo, leftover);
    expect(text).toContain("Private original text");
    writeFiles(repo, { [leftover]: "Someone changed this" });
    const refused = init(repo, "--yes", "--undo");
    expect(refused.code).toBe(1);
    expect(refused.text).toContain(leftover);
    expect(read(repo, leftover)).toBe("Someone changed this");
    writeFiles(repo, { [leftover]: text });
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(read(repo, "AGENTS.md")).toBe("Private original text\n");
    if (undo && process.platform !== "win32") expect(statSync(join(repo, "AGENTS.md")).mode & 0o777).toBe(0o600);
    expect(git(repo, "status", "--porcelain")).toBe("");
  });

  it("cleans a verified ignore-file restore copy even if new evidence needs the active rules", () => {
    const repo = makeRepo({ ...packageFiles, ".verify/.gitignore": "old-notes\n" });
    apply(repo);
    const result = fault(repo, `
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to.endsWith(".gitignore")) process.exit(94);
        rename(from, to);
      };
    `, "--undo");
    expect(result.status).toBe(94);
    const temp = readdirSync(join(repo, ".verify")).find((name) => name.startsWith(".va-init-"))!;
    expect(read(repo, ".verify/" + temp)).toBe("old-notes\n");
    writeFiles(repo, { ".verify/runs/private.txt": "local only" });
    expect(apply(repo, "--undo").status).toBe("undone");
    expect(existsSync(join(repo, ".verify", temp))).toBe(false);
    expect(read(repo, ".verify/runs/private.txt")).toBe("local only");
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).not.toContain("private.txt");
  });

  it.each([false, true])("protects logs created after approval during rollback or undo (undo=%s)", (undo) => {
    const repo = makeRepo(packageFiles);
    if (undo) apply(repo);
    const result = fault(repo, `
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        // Intercept undo or the final commit, after the ignore rules are on disk.
        if (to.endsWith("verify-anything-init.json") &&
            JSON.parse(fs.readFileSync(from, "utf8")).at(-1)?.pending === ${undo}) {
          fs.renameSync = rename;
          fs.mkdirSync(".verify/runs", { recursive: true });
          fs.writeFileSync(".verify/runs/private.txt", "local only");
          ${undo ? "" : 'throw new Error("finish failed");'}
        }
        rename(from, to);
      };
    `, ...(undo ? ["--undo"] : []));
    if (!undo) expect(result.status).toBe(1);
    expect(read(repo, ".verify/runs/private.txt")).toBe("local only");
    expect(git(repo, "status", "--porcelain", "--untracked-files=all")).not.toContain("private.txt");
  });
});
