// A push the remote refuses comes with the remote's reason on lines that start with "remote:": GitHub's
// push protection names the secret it found and the file, and a ruleset says why the branch is blocked.
// publish dropped every such line, so the person learned only that the push failed.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordNote } from "../src/core/evidence.js";
import { publishEvidence, pushFailure } from "../src/core/publish.js";
import { cleanupTemp, fakeGitHub, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

const GH013 = [
  "remote: error: GH013: Repository rule violations found for refs/heads/verify-evidence/r1.",
  "remote: ",
  "remote: - GITHUB PUSH PROTECTION",
  "remote:   —————————————————————————————————————————",
  "remote:     Resolve the following violations before pushing again",
  "remote: ",
  "remote:     - Push cannot contain secrets",
  "remote: ",
  "remote:       —— GitHub Personal Access Token ——————————————————————",
  "remote:        locations:",
  "remote:          - commit: 4f1b2c3d",
  "remote:            path: artifacts/01-boot-log.log:3",
  "remote: ",
  "To github.com:acme/leap.git",
  " ! [remote rejected] verify-evidence/r1 -> verify-evidence/r1 (push declined due to repository rule violations)",
  "error: failed to push some refs to 'github.com:acme/leap.git'",
  "",
].join("\n");

describe("a push the remote refuses", () => {
  it("keeps the remote's reason: the rule, the kind of secret, and the file", () => {
    const message = pushFailure(GH013, "origin", "verify-evidence/r1").message;
    expect(message).toMatch(/^origin refused the push/);
    expect(message).toContain("GH013: Repository rule violations found");
    expect(message).toContain("Push cannot contain secrets");
    expect(message).toContain("GitHub Personal Access Token");
    expect(message).toContain("path: artifacts/01-boot-log.log:3");
    expect(message).not.toMatch(/—{3}/);
  });

  it("masks a credential the remote prints", () => {
    const message = pushFailure("remote: Invalid token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n ! [remote rejected] b -> b (pre-receive hook declined)\n", "origin", "b").message;
    expect(message).not.toContain("ghp_abc");
    expect(message).toContain("Invalid token");
  });

  it("masks a key the remote prints over several lines, and the reason in brackets when no remote line gives one", () => {
    const body = "MIIEowIBAAKCAQEAq7Zl9vR4tW8xY2pL7sK3dJ0mN5bV1cX6zQ4hG8fT2yU9iO3pA7sD";
    const pem = ["remote: -----BEGIN RSA PRIVATE KEY-----", `remote: ${body}`, `remote: ${body.split("").reverse().join("")}`, "remote: -----END RSA PRIVATE KEY-----", " ! [remote rejected] b -> b (pre-receive hook declined)", ""].join("\n");
    const message = pushFailure(pem, "origin", "b").message;
    expect(message).toMatch(/^origin refused the push/);
    expect(message).not.toContain(body);
    expect(message).not.toContain(body.split("").reverse().join(""));
    const bare = pushFailure(" ! [remote rejected] b -> b (invalid credential https://alice:my-password@example.com)\n", "origin", "b").message;
    expect(bare).toMatch(/^origin refused the push: invalid credential/);
    expect(bare).not.toContain("my-password");
    const token = pushFailure(" ! [remote rejected] b -> b (token ghp_abcdefghijklmnopqrstuvwxyz0123456789 revoked)\n", "origin", "b").message;
    expect(token).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
  });

  it("reaches the person through va publish", async () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const bare = fakeGitHub(repo);
    const hook = join(bare, "hooks", "pre-receive");
    writeFileSync(hook, '#!/bin/sh\necho "error: GH013: Repository rule violations found" >&2\necho "  Push cannot contain secrets, path: artifacts/01-boot-log.log:3" >&2\nexit 1\n');
    chmodSync(hook, 0o755);
    recordNote(repo, "note", "gap");
    await expect(publishEvidence(repo)).rejects.toThrow(/origin refused the push.*GH013: Repository rule violations found.*path: artifacts\/01-boot-log\.log:3/);
  });
});
