// Plural names (secrets, tokens, passwords, api_keys) hold credentials as surely as singular ones, and
// session ids are credentials outside a Cookie header too. Masking read neither, so the values under
// secrets:, API_TOKENS=, and "passwords" and a jsessionid in a redirect URL were kept and pushed.
import { afterAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recordArtifact } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { maskSecrets, maskText } from "../src/core/secrets.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

describe("a plural secret name", () => {
  it("masks every value under it in a kept log", () => {
    const log = 'Loaded config:\nsecrets:\n  stripe: rk_prod_Zq9vR4tW8xY2abcd\n  db: Pw-Zq9vR4tW8xY2\nAPI_TOKENS=tok-Zq9vR4tW8xY2a,tok-Zq9vR4tW8xY2b\n{"passwords": {"admin": "adm-Zq9vR4tW8xY2"}}\n';
    const repo = makeRepo({ "boot.log": log });
    const kept = recordArtifact(repo, { path: "boot.log", label: "server boot log" });
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(copy).not.toContain("Zq9vR4tW8xY2");
    expect(copy).toContain("secrets:\n  stripe: ***\n");
    expect(kept.maskedValues).toBe(4);
  });

  it.each([
    "SECRETS=Q7abc123",
    "APP_SECRETS=Q7abc123",
    "TOKENS=Q7abc123",
    "PASSWORDS=Q7abc123",
    "API_KEYS=Q7abc123",
    "apiKeys: [Q7abc123, Q7def456]",
    "passphrases: Q7abc123",
    '{"secrets": {"a": "Q7abc123"}}',
    '{"apiTokens": ["Q7abc123"]}',
  ])("masks %j", (text) => {
    expect(maskSecrets(text)).not.toContain("Q7");
  });

  it("masks the values under it in a JSON file", () => {
    const out = maskText('{"secrets": {"stripe": "Q7abc123", "retries": 3}, "tokens": ["Q7def456"]}', ".json");
    expect(out.text).toBe('{"secrets": {"stripe": "***", "retries": "***"}, "tokens": ["***"]}');
    expect(out.count).toBe(3);
  });

  it("keeps a count, and the names of secrets a compose file lists", () => {
    for (const text of ["tokens: 3", "max_tokens: 1024\ntokens: 3", '{"usage":{"prompt_tokens":12,"completion_tokens":50,"total_tokens":62}}', "secrets:\n  - db_password\nservices:\n  app:\n    secrets: [db_password]\n"]) {
      expect(maskSecrets(text)).toBe(text);
    }
    // Only a list's own items name secrets. A value inside an object in the list, or after a key, is masked.
    expect(maskSecrets("secrets: [{password: db_password}]")).toBe("secrets: [{password: ***}]");
    expect(maskSecrets("secrets: [db_password, [db_token]]")).toBe("secrets: [db_password, [***]]");
    expect(maskSecrets("secrets: [a: db_password]")).toBe("secrets: [a: ***]");
    expect(maskSecrets('secrets: ["a": db_password]')).toBe('secrets: ["a": ***]');
    // In a YAML block too: only the list's own items, not items under a key or a deeper list.
    expect(maskSecrets("secrets:\n  password:\n    - my_password_123\n")).toBe("secrets:\n  password:\n    - ***\n");
    expect(maskSecrets("secrets:\n  - db_password\n  - nested:\n      - db_token\n")).toBe("secrets:\n  - db_password\n  - nested:\n      - ***\n");
    expect(maskSecrets("secrets:\n  - - db_password\n")).toBe("secrets:\n  - - ***\n");
    // A count is exempt only as the whole value, like any literal: words after it may be the credential.
    expect(maskSecrets("passwords: 2 rotated")).toBe("passwords: ***");
    const usage = '{"usage":{"prompt_tokens":12,"total_tokens":62}}';
    expect(maskText(usage, ".json")).toEqual({ text: usage, count: 0 });
  });
});

describe("a session id", () => {
  it.each([
    ["302 Location: https://app.example.com/home;jsessionid=0a1b2c3d4e5f60718293a4b5", "302 Location: https://app.example.com/home;jsessionid=***"],
    ["PHPSESSID=q8w7e6r5t4y3u2i1", "PHPSESSID=***"],
    ["sessionid=q8w7e6r5t4y3u2i1", "sessionid=***"],
    ["session_id: q8w7e6r5t4y3u2i1", "session_id: ***"],
    ["connect.sid=s%3Aq8w7e6r5t4y3.u2i1", "connect.sid=***"],
    ["ASP.NET_SessionId=q8w7e6r5t4y3u2i1", "ASP.NET_SessionId=***"],
    ['{"sessionId":"q8w7e6r5t4y3u2i1"}', '{"sessionId":"***"}'],
  ])("masks %j", (text, masked) => {
    expect(maskSecrets(text)).toBe(masked);
  });

  it("keeps a word that only starts like one", () => {
    for (const text of ["session: started", "session_timeout: 30", "Sessions: 4 active"]) expect(maskSecrets(text)).toBe(text);
  });
});
