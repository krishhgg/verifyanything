// A proof records a hash of the files the check's covers matched when it ran, and drift compares it with
// those files now. Changing the covers used to keep that hash while drift hashed the new covers' files, so
// a proof read "seen failing on older code" though no file had changed. The warning for a cover that
// matches nothing also missed the [ ] hint for a folder glob, and said drift calls such a check in sync,
// while drift reports it unknown.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { upsertCheck, verificationDrift } from "../src/core/checks.js";
import { cleanupTemp, git, makeRepo, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

const CLI = join(import.meta.dirname, "..", "dist", "cli.js");

function va(cwd: string, ...args: string[]): { code: number | null; out: string; err: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, NO_COLOR: "1" } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** A repo with check t on src/**, proven to fail when src/a.txt breaks. */
function proven(): string {
  const repo = makeRepo({ "src/a.txt": "GOOD\n", "lib/b.txt": "x\n" });
  expect(va(repo, "checks", "add", "t", "--lane", "unit", "--covers", "src/**", "--sync", "--", "grep", "-q", "GOOD", "src/a.txt").code).toBe(0);
  expect(va(repo, "can-fail", "--check", "t", "--edit", "src/a.txt", "--find", "GOOD", "--replace", "BAD").code).toBe(0);
  return repo;
}

const firstLine = (repo: string): string => va(repo, "checks").out.split("\n")[0]!;
const widen = (repo: string): void => {
  expect(va(repo, "checks", "add", "t", "--lane", "unit", "--covers", "src/**,lib/**", "--", "grep", "-q", "GOOD", "src/a.txt").code).toBe(0);
};

describe("changing a proven check's covers", () => {
  it("keeps the proof on the current code when no file changed", () => {
    const repo = proven();
    expect(firstLine(repo)).toBe("t [unit] seen failing, in sync");
    widen(repo);
    expect(firstLine(repo)).toBe("t [unit] seen failing, in sync");
  });

  it("puts the proof on older code once a newly covered file changes", () => {
    const repo = proven();
    widen(repo);
    writeFiles(repo, { "lib/b.txt": "y\n" });
    expect(firstLine(repo)).toMatch(/^t \[unit\] seen failing on older code/);
  });

  it("leaves a proof on older code there", () => {
    const repo = proven();
    writeFiles(repo, { "src/a.txt": "GOOD again\n" });
    expect(firstLine(repo)).toMatch(/^t \[unit\] seen failing on older code/);
    widen(repo);
    expect(firstLine(repo)).toMatch(/^t \[unit\] seen failing on older code/);
  });
});

// A proof's hash names only the files its covers matched when it ran. A file the new covers bring in may
// have changed since then, so the proof moves onto it only when the file is as the proof's commit has it.
// A proof recorded with no covers, or with covers that matched nothing, hashed no files at all.
describe("covers added to a proven check after its code changed", () => {
  const commit = (repo: string, message: string): void => {
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", message);
  };
  const add = (repo: string, ...covers: string[]): void => {
    const r = va(repo, "checks", "add", "t", "--lane", "unit", ...covers.flatMap((c) => ["--covers", c]), "--sync", "--", "grep", "-q", "GOOD", "src/a.txt");
    expect(r.code, r.err).toBe(0);
    commit(repo, "cover the code");
  };
  /** Check t registered with `covers`, proven, committed, and then src/a.txt rewritten in a commit. */
  function provenThenRewritten(covers: string[], rewrite = "src/a.txt"): string {
    const repo = makeRepo({ "src/a.txt": "GOOD\n", "src/b.txt": "b\n", ".gitignore": ".verify/runs/\n" });
    expect(va(repo, "checks", "add", "t", "--lane", "unit", ...covers.flatMap((c) => ["--covers", c]), "--", "grep", "-q", "GOOD", "src/a.txt").code).toBe(0);
    expect(va(repo, "can-fail", "--check", "t", "--edit", "src/a.txt", "--find", "GOOD", "--replace", "BAD").code).toBe(0);
    commit(repo, "prove t");
    writeFiles(repo, { [rewrite]: rewrite === "src/a.txt" ? "GOOD\nrewritten\n" : "rewritten\n" });
    commit(repo, `rewrite ${rewrite}`);
    return repo;
  }
  const strict = (repo: string): { code: number | null; out: string } => va(repo, "drift", "--strict");

  it("puts a proof recorded with no covers on older code", () => {
    const repo = provenThenRewritten([]);
    add(repo, "src/**");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "older-code" });
    const r = strict(repo);
    expect(r.code).toBe(1);
    expect(r.out).toContain("seen failing on older code");
  });

  it("puts a proof whose covers matched nothing on older code", () => {
    const repo = provenThenRewritten(["scr/**"]);
    add(repo, "src/**");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "older-code" });
    expect(strict(repo).code).toBe(1);
  });

  it("puts a proof on older code when its covers widen to a file that changed after it", () => {
    const repo = provenThenRewritten(["src/a.txt"], "src/b.txt");
    add(repo, "src/**");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "older-code" });
    expect(strict(repo).code).toBe(1);
  });

  it("keeps a proof recorded with no covers on the current code when nothing changed since", () => {
    const repo = makeRepo({ "src/a.txt": "GOOD\n", ".gitignore": ".verify/runs/\n" });
    expect(va(repo, "checks", "add", "t", "--lane", "unit", "--", "grep", "-q", "GOOD", "src/a.txt").code).toBe(0);
    expect(va(repo, "can-fail", "--check", "t", "--edit", "src/a.txt", "--find", "GOOD", "--replace", "BAD").code).toBe(0);
    commit(repo, "prove t");
    add(repo, "src/**");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
    expect(strict(repo).code).toBe(0);
  });

  it("keeps a proof on the current code when its covers narrow", () => {
    const repo = provenThenRewritten(["src/**"], "README.md");
    add(repo, "src/a.txt");
    expect(verificationDrift(repo).checks[0]).toMatchObject({ status: "in-sync", failFirstOn: "current-code" });
  });
});

describe("the warning for a cover that matches no file", () => {
  it("explains [ ] in a folder glob, as it does for a file path", () => {
    const repo = makeRepo({ "app/[locale]/page.tsx": "x\n" });
    const res = upsertCheck(repo, { id: "web", lane: "e2e", command: "true", covers: ["app/[locale]/**"] });
    expect(res.warning).toContain(
      `Cover "app/[locale]/**" matches no file in the repo. In a glob, [locale] matches one character, not the text "[locale]". To match the text, write "app/[[]locale]/**".`,
    );
  });

  it("says what drift does with such a cover", () => {
    const repo = makeRepo({ "src/a.ts": "x\n" });
    const res = upsertCheck(repo, { id: "typo", lane: "unit", command: "true", covers: ["scr/**"] });
    expect(res.warning).not.toContain("drift calls it in sync");
    expect(res.warning).toContain("A check whose covers all match nothing shows as unknown in drift.");
  });
});
