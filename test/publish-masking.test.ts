// The publish plan is where the person decides what reaches GitHub, so it says what va did to each
// artifact: masked credentials in it, read it and found none, or could not read it (an image or video).
// The plan applies attach's policy again, so a file an older va kept, or masked with older rules, is never
// pushed as it was.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, recordArtifact } from "../src/core/evidence.js";
import { planPublish, publishEvidence } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const PNG = Buffer.from("89504e470d0a1a0a0000000d4948445200000001", "hex");

describe("the publish plan", () => {
  it("says what va masked in each artifact and lists every one for the person to look at, partly masked text included", () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    fakeGitHub(repo);
    const dir = tempDir("va-ev-");
    writeFileSync(join(dir, "home.png"), PNG);
    writeFileSync(join(dir, "login.log"), "GITHUB_TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nok\n");
    writeFileSync(join(dir, "result.json"), '{"status": "ok"}\n');
    recordArtifact(repo, { path: join(dir, "home.png"), label: "Home" });
    recordArtifact(repo, { path: join(dir, "login.log"), label: "Login" });
    recordArtifact(repo, { path: join(dir, "result.json"), label: "Result" });

    const plan = planPublish(repo);
    expect(plan.artifacts.map(({ file, masking, maskedValues }) => ({ file, masking, maskedValues }))).toEqual([
      { file: "artifacts/01-home.png", masking: "not-read", maskedValues: undefined },
      { file: "artifacts/02-login.log", masking: "masked", maskedValues: 1 },
      { file: "artifacts/03-result.json", masking: "read", maskedValues: undefined },
    ]);
    expect(plan.unmasked).toEqual([
      { file: "artifacts/01-home.png", label: "Home", why: "an image or a video, whose text va cannot read" },
      { file: "artifacts/02-login.log", label: "Login", why: "text in which va masked 1 value, with rules for common formats, not every one" },
      { file: "artifacts/03-result.json", label: "Result", why: "text in which va found no credential to mask" },
    ]);
  });

  it("leaves out an archive an older va kept, and masks text kept with older rules before it is pushed", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const bare = fakeGitHub(repo);
    const dir = tempDir("va-ev-");
    writeFileSync(join(dir, "trace.txt"), "placeholder\n");
    writeFileSync(join(dir, "deploy.log"), "deploying\n");
    const trace = recordArtifact(repo, { path: join(dir, "trace.txt"), label: "Playwright trace" });
    const log = recordArtifact(repo, { path: join(dir, "deploy.log"), label: "Deploy" });
    // What an older va left in the run: a zip it kept as it was, and a log its rules did not mask.
    const run = currentRun(repo);
    writeFileSync(join(run.dir, trace.path), Buffer.concat([Buffer.from("PK\x03\x04", "latin1"), Buffer.from("trace.network Cookie: sid=opaque")]));
    writeFileSync(join(run.dir, log.path), "redis-cli -a Sup3rS3cret ping\n");

    const plan = planPublish(repo);
    expect(plan.refused).toEqual([{ file: trace.path, label: "Playwright trace", why: "It is a zip archive (a Playwright trace is one), so va cannot mask the credentials it can hold." }]);
    expect(plan.files).toEqual(["REPORT.md", log.path]);
    expect(plan.artifacts[0]).toMatchObject({ masking: "masked", maskedValues: 1 });

    const pushed = await publishEvidence(repo, { fingerprint: plan.fingerprint });
    expect(git(bare, "ls-tree", "-r", "--name-only", pushed.commit).split("\n")).toEqual(["REPORT.md", log.path]);
    expect(git(bare, "show", `${pushed.commit}:${log.path}`)).toBe("redis-cli -a *** ping");
    expect(git(bare, "show", `${pushed.commit}:REPORT.md`)).not.toContain("Playwright trace");
    // The kept copy on this machine is left as it is.
    expect(readFileSync(join(run.dir, log.path), "utf8")).toContain("Sup3rS3cret");
  });
});
