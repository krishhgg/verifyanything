// Once a credential's name is found, its whole value goes, whatever wraps the literal: a string prefix
// (b'...'), a wrapper (Some("..."), String::from("...")), a call, a YAML tag, or a concatenation. Masking
// that stopped at the wrapper counted the value as masked while the secret went out in the report and the
// pushed artifact. Also the formats the masker missed (API key: x, os.environ["X"] = x, <password>x</password>,
// define('X', 'x')), and compact JSON, whose keys and colons must stay.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { recordArtifact, recordNote } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { maskSecrets, maskText } from "../src/core/secrets.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

// A secret starts with Q7 and ends with Z9, so any piece of either end that survives masking shows.
const secret = fc.stringMatching(/^[A-Za-z0-9!@%^_+.~-]{4,20}$/).map((s) => `Q7${s}Z9`);
const NAMES = ["password", "api_key", "DB_PASSWORD", "apiKey", "client_secret", "token", "access_token", "secret", "X-Api-Key", "auth_token", "privateKey"];
const WRAPPERS: ((s: string) => string)[] = [
  (s) => `b'${s}'`,
  (s) => `rb"${s}"`,
  (s) => `u'${s}'`,
  (s) => `f"${s}"`,
  (s) => `Some("${s}")`,
  (s) => `String::from("${s}")`,
  (s) => `SecretString::new("${s}".into())`,
  (s) => `Secret("${s}")`,
  (s) => `Box::new(Some("${s}"))`,
  (s) => `!!str ${s}`,
  (s) => `!secret ${s}`,
  (s) => `&"${s}"`,
  (s) => `str("${s}")`,
  (s) => `new String("${s}")`,
  (s) => `SecretStr('${s}')`,
  (s) => `Optional.of("${s}")`,
  (s) => `[]byte("${s}")`,
  (s) => `"${s}".to_string()`,
  (s) => `'${s.slice(0, 4)}' + '${s.slice(4)}'`,
  (s) => `"${s.slice(0, 4)}" . "${s.slice(4)}"`,
  (s) => `"${s}"`,
  (s) => `'${s}'`,
  (s) => s,
];
const KEYS: ((n: string) => string)[] = [(n) => n, (n) => `"${n}"`, (n) => `'${n}'`];
const SEPS = ["=", " = ", ": ", ":", " => ", ":="];
const AROUND: ((kv: string) => string)[] = [
  (kv) => kv,
  (kv) => `${kv}\nnext line`,
  (kv) => `{ ${kv} }`,
  (kv) => `{${kv}, user: "bob"}`,
  (kv) => `Config { ${kv}, user: "bob" }`,
  (kv) => `DEBUG config: Config { ${kv} }`,
  (kv) => `  ${kv}\n  host: db\n`,
  (kv) => `User(${kv})`,
  (kv) => `[${kv}]`,
];

describe("a credential's value inside a wrapper", () => {
  it("never survives masking, and its name does", () => {
    fc.assert(
      fc.property(
        secret,
        fc.constantFrom(...NAMES),
        fc.constantFrom(...KEYS),
        fc.constantFrom(...SEPS),
        fc.constantFrom(...WRAPPERS),
        fc.constantFrom(...AROUND),
        (s, name, key, sep, wrap, around) => {
          const text = around(`${key(name)}${sep}${wrap(s)}`);
          const out = maskSecrets(text);
          expect(out, text).not.toMatch(/Q7|Z9/);
          expect(out, text).toContain(name);
        },
      ),
      { numRuns: Number(process.env.FC_RUNS ?? 2000) },
    );
  });

  it("is masked whole in the findings' examples", () => {
    expect(maskSecrets("DEBUG login form: {'username': 'admin', 'password': b'Hunter2!prod'}")).toBe("DEBUG login form: {'username': 'admin', 'password': ***}");
    expect(maskSecrets('DEBUG config: Config { api_key: Some("live_9f8e7d6c5b4a"), user: "bob" }')).toBe('DEBUG config: Config { api_key: ***, user: "bob" }');
    expect(maskSecrets("password=b'hunter2secret'")).toBe("password=***");
    expect(maskSecrets('api_key: String::from("abcdef123456")')).toBe("api_key: ***");
    expect(maskSecrets("password: !!str hunter2secret")).toBe("password: ***");
    expect(maskSecrets("app --token=b'abc123' --verbose")).toBe("app --token=*** --verbose");
  });

  it("masks at least what a plain value masks, and stops a flag at the quote that closes the string holding it", () => {
    expect(maskSecrets("password: Abc(123),XYZ789")).toBe("password: ***");
    expect(maskSecrets('{"command":"app --token=abc123","status":"ok"}')).toBe('{"command":"app --token=***","status":"ok"}');
    expect(maskSecrets("{'cmd': 'app --password=hunter2', 'ok': true}")).toBe("{'cmd': 'app --password=***', 'ok': true}");
  });

  it("is masked in a kept artifact and in the report, and counted once each", () => {
    const repo = makeRepo({ "debug.log": "DEBUG login form: {'username': 'admin', 'password': b'Hunter2!prod'}\nDEBUG config: Config { api_key: Some(\"live_9f8e7d6c5b4a\"), user: \"bob\" }\n" });
    const kept = recordArtifact(repo, { path: "debug.log", label: "debug log" });
    expect(kept.maskedValues).toBe(2);
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(copy).not.toMatch(/Hunter2|live_9f8e/);
    recordNote(repo, "note", 'Config { password: Some("Hunter2prod") }');
    expect(buildReport(repo).markdown).not.toContain("Hunter2");
  });
});

describe("credential formats the masker missed", () => {
  it.each([
    ["API key: 7f3a9c2e5b1d4f6a8c0e2b4d6f8a0c2e", "API key: ***"],
    ["Logged in to staging with API key: 7f3a9c2e5b1d4f6a8c0e2b4d6f8a0c2e", "Logged in to staging with API key: ***"],
    ["Secret key: x", "Secret key: ***"],
    ['os.environ["STRIPE_KEY"] = "rk_9f8e7d6c5b4a3f2e1d0c"', 'os.environ["STRIPE_KEY"] = "***"'],
    ["config['password'] = 'hunter2'", "config['password'] = '***'"],
    ['headers["X-Api-Key"] = "abc123"', 'headers["X-Api-Key"] = "***"'],
    ["<password>Sup3rS3cretMaven</password>", "<password>***</password>"],
    ["<server><id>repo</id><ns:password> pw </ns:password></server>", "<server><id>repo</id><ns:password> *** </ns:password></server>"],
    ['<add key="ClearTextPassword" value="pw123"/>', '<add key="ClearTextPassword" value="***"/>'],
    ['<property name="db.password" value="pw123"/>', '<property name="db.password" value="***"/>'],
    ["define('DB_PASSWORD', 'x1y2z3');", "define('DB_PASSWORD', '***');"],
    ['System.setProperty("db.password", "s3cr3t");', 'System.setProperty("db.password", "***");'],
  ])("masks %j", (text, masked) => {
    expect(maskSecrets(text)).toBe(masked);
  });

  it.each([
    "the key: enter",
    "Primary key: id",
    "Cache key: v1",
    "true auth:e2e",
    '<label for="token">Token</label>',
    'it("masks the password", () => {})',
    'map.put("name", "ada")',
  ])("keeps %j", (text) => {
    expect(maskSecrets(text)).toBe(text);
  });

  it("masks every one of them in a kept log", () => {
    const repo = makeRepo({ "smoke.log": ["Starting smoke test", "DB_PASSWORD=hunter2hunter2", "API key: 7f3a9c2e5b1d4f6a8c0e2b4d6f8a0c2e", 'os.environ["STRIPE_KEY"] = "rk_9f8e7d6c5b4a3f2e1d0c"', "<password>Sup3rS3cretMaven</password>", "Smoke test passed", ""].join("\n") });
    const kept = recordArtifact(repo, { path: "smoke.log", label: "smoke log" });
    expect(kept.maskedValues).toBe(4);
  });
});

describe("compact JSON under a secret key", () => {
  it("keeps every key and colon, so the line still parses", () => {
    const line = '{"level":30,"msg":"token refreshed","token":{"expires_in":3600,"token_type":"Bearer","access_token":"abc123def456ghi789"}}';
    const out = maskText(`${line}\n`, ".log").text;
    expect(out).toBe('{"level":30,"msg":"token refreshed","token":{"expires_in":"***","token_type":"***","access_token":"***"}}\n');
    expect(() => JSON.parse(out)).not.toThrow();
    expect(maskSecrets('Login returned {"password":{"minLength":8,"requireDigits":true}} with no error')).toBe('Login returned {"password":{"minLength":"***","requireDigits":true}} with no error');
  });

  it("keeps a JSON file that does not parse as one value readable", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    writeFileSync(join(repo, "server.log"), '{"token":{"expires_in":3600,"access_token":"abc123"}}\n');
    const kept = recordArtifact(repo, { path: "server.log", label: "server log" });
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(JSON.parse(copy)).toEqual({ token: { expires_in: "***", access_token: "***" } });
  });
});
