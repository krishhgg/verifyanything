// Rules from src/core/publish.ts that no test held until a mutation run planted breaks in them.
// docs/mutation.md lists the mutants each test kills and how to rerun the run.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { addEntry, currentRun, recordNote, type ArtifactEntry } from "../../src/core/evidence.js";
import { gitPushEnv, planPublish, publishEvidence, pushFailure } from "../../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

const HEX = "0123456789abcdef0123456789abcdef01234567";

/** A repo whose run holds one note, with a github.com origin that pushes to a local bare repo. */
function withEvidence(opts: { ssh?: string } = {}): string {
  const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
  fakeGitHub(repo, opts);
  recordNote(repo, "note", "checked the cart by hand");
  return repo;
}

/** Records an artifact entry the way an older va may have, without attach's checks, with this file content. */
function oldArtifact(repo: string, file: string, source: string, content: string): void {
  const run = currentRun(repo);
  mkdirSync(join(run.dir, "artifacts"), { recursive: true });
  writeFileSync(join(run.dir, "artifacts", file), content);
  const entry: ArtifactEntry = { type: "artifact", id: `a-${file}`, at: new Date().toISOString(), label: file, path: `artifacts/${file}`, source, kind: "text", bytes: content.length };
  addEntry(run, entry);
}

describe("a failed push, as publish reports it", () => {
  it("masks credentials in the URLs git prints", () => {
    const message = pushFailure("fatal: unable to access 'https://user:ghp_secret123@github.com/acme/leap.git/': The requested URL returned error: 403\n", "origin", "b").message;
    expect(message).toBe("git push to origin failed: fatal: unable to access 'https://***@github.com/acme/leap.git/': The requested URL returned error: 403");
  });

  it("keeps git's last three lines, trimmed and joined, without hint or blank lines, and then what the remote said", () => {
    expect(pushFailure("error: first\n  error: second  \nremote: noise\n\nhint: more\n", "origin", "b").message).toBe("git push to origin failed: error: first error: second origin said: noise");
    expect(pushFailure("error: one\nerror: two\nerror: three (remote: origin)\nerror: four\n", "origin", "b").message).toBe(
      "git push to origin failed: error: two error: three (remote: origin) error: four",
    );
  });

  it("says no output when git printed nothing", () => {
    expect(pushFailure("", "origin", "b").message).toBe("git push to origin failed: no output");
  });
});

describe("the ssh command publish gives git", () => {
  const env = (extra: NodeJS.ProcessEnv): string | undefined => gitPushEnv(makeRepo({ "a.txt": "a\n" }), { PATH: process.env.PATH, ...extra }).GIT_SSH_COMMAND;

  it("adds -batch for PuTTY's programs, found by name or in quotes with a space", () => {
    expect(env({ GIT_SSH_COMMAND: "'/opt/My Tools/plink.exe' -P 22" })).toBe("'/opt/My Tools/plink.exe' -P 22 -batch");
    expect(env({ GIT_SSH_COMMAND: "putty" })).toBe("putty -batch");
    expect(env({ GIT_SSH_COMMAND: "tortoiseplink.exe" })).toBe("tortoiseplink.exe -batch");
  });

  it("goes by the program's name when the variant is auto, and by the variant when it names one", () => {
    expect(env({ GIT_SSH_COMMAND: "plink", GIT_SSH_VARIANT: "auto" })).toBe("plink -batch");
    expect(env({ GIT_SSH_COMMAND: "ssh", GIT_SSH_VARIANT: "tortoiseplink" })).toBe("ssh -batch");
  });
});

describe("the earlier push a publish builds on", () => {
  const record = (repo: string, fields: Record<string, unknown>): void => {
    writeFileSync(join(currentRun(repo).dir, "published.json"), JSON.stringify({ remote: "origin", urls: ["git@github.com:acme/leap.git"], branch: "b", commit: HEX, ...fields }));
  };

  it("is the commit published.json names for this remote and these URLs", () => {
    const repo = withEvidence();
    record(repo, {});
    expect(planPublish(repo).previous).toBe(HEX);
  });

  it("is none when the recorded commit is not a full commit id", () => {
    const repo = withEvidence();
    for (const commit of ["not-a-commit", `zz${HEX}`, `${HEX}zz`, 42]) {
      record(repo, { commit });
      expect(planPublish(repo).previous, String(commit)).toBeUndefined();
    }
  });

  it("is the earlier push to the same GitHub repository under any remote name, and none once this remote points elsewhere", () => {
    const repo = withEvidence();
    git(repo, "remote", "add", "backup", "git@github.com:acme/leap.git");
    record(repo, {});
    expect(planPublish(repo, { remote: "backup" }).previous).toBe(HEX);
    record(repo, { urls: ["git@github.com:acme/old.git"] });
    expect(planPublish(repo).previous).toBeUndefined();
  });
});

describe("where publish refuses to push", () => {
  it("names the host a remote points at when it is not github.com", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    git(repo, "remote", "add", "origin", "https://gitlab.com/acme/leap.git");
    recordNote(repo, "note", "x");
    expect(() => planPublish(repo)).toThrow('Remote "origin" points at gitlab.com, not github.com, and publishing supports github.com only.');
  });

  it("lists every repository a remote pushes to when there is more than one", () => {
    const repo = withEvidence();
    git(repo, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/a.git");
    git(repo, "remote", "set-url", "--add", "--push", "origin", "git@github.com:acme/b.git");
    expect(() => planPublish(repo)).toThrow('Remote "origin" pushes to more than one repository (git@github.com:acme/a.git, git@github.com:acme/b.git).');
  });

  it("says there is no such run", async () => {
    await expect(publishEvidence(withEvidence(), { runId: "nope" })).rejects.toThrow('No run "nope".');
  });

});

describe("what a publish plan holds", () => {
  it("names artifacts whose file was deleted, and only those", () => {
    const repo = withEvidence();
    oldArtifact(repo, "kept.txt", "kept.txt", "kept\n");
    oldArtifact(repo, "gone.txt", "gone.txt", "gone\n");
    rmSync(join(currentRun(repo).dir, "artifacts", "gone.txt"));
    const plan = planPublish(repo);
    expect(plan.missing).toEqual(["gone.txt"]);
    expect(plan.files).toEqual(["REPORT.md", "artifacts/kept.txt"]);
  });

  it("refuses an older artifact that attach would refuse now: a secret by its name, or an HTTP archive", () => {
    const repo = withEvidence();
    oldArtifact(repo, "env.txt", ".env", "TOKEN=abc\n");
    oldArtifact(repo, "trace.json", "trace.json", '{"log": {"entries": []}}\n');
    const refused = planPublish(repo).refused ?? [];
    expect(refused.map((r) => r.label)).toEqual(["env.txt", "trace.json"]);
    expect(refused[0]!.why).toBe("It looks like a secret because it is named .env.");
    expect(refused[1]!.why).toBe("It is an HTTP archive (HAR), which holds every request's cookies and headers.");
  });
});
