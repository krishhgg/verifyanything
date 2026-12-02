// A repo can point git at hooks it commits (husky sets core.hooksPath on npm install). va's own git calls,
// the evidence push included, must run none of them: a hook is the repo's code.
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordNote } from "../src/core/evidence.js";
import { publishEvidence } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, git, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const HOOKS = ["pre-push", "reference-transaction", "post-checkout", "post-commit", "pre-commit"];

function plantHooks(repo: string): string {
  const marker = join(repo, "hook-ran.txt");
  mkdirSync(join(repo, ".husky"), { recursive: true });
  for (const name of HOOKS) {
    const file = join(repo, ".husky", name);
    writeFileSync(file, `#!/bin/sh\necho ${name} >> "${marker}"\n`);
    chmodSync(file, 0o755);
  }
  git(repo, "config", "core.hooksPath", ".husky");
  return marker;
}

describe("va's git calls run no repo hooks", () => {
  it.skipIf(process.platform === "win32")("publishing evidence runs no pre-push or reference-transaction hook from the repo", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\nhook-ran.txt\n" });
    const bare = fakeGitHub(repo);
    const marker = plantHooks(repo);
    recordNote(repo, "note", "evidence");
    const pushed = await publishEvidence(repo);
    expect(git(bare, "rev-parse", `refs/heads/${pushed.branch}`)).toBe(pushed.commit);
    expect(existsSync(marker)).toBe(false);
  });
});
