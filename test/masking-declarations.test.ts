// A typed declaration puts a type between a credential's name and its value: apiKey: string = "x".
// Masking read the type as the value, replaced the word string, left the literal, and counted it as
// masked. Once a line names a credential, everything after the name goes to the end of the line, unless
// a quote or a bracket closes the value for certain.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordArtifact } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { maskSecrets, maskText } from "../src/core/secrets.js";
import { cleanupTemp, makeRepo } from "./helpers.js";

afterAll(cleanupTemp);

// Each secret starts with Q7, so any part of it that survives shows.
const DECLARATIONS = [
  'export const apiKey: string = "Q7oovR4tW8xY2pL7sK3dJ";',
  'export const dbPassword: string = "Q7-Zq9vR4tW8xY2";',
  'api_key: str = "Q7abcdef123456"',
  'DB_PASSWORD: Final[str] = "Q7abcdef123456"',
  'val dbPassword: String = "Q7abcdef123456"',
  'let password: String = "Q7abcdef123456"',
  'private readonly secret: string = "Q7abcdef123456";',
  "  private static final String password = \"Q7abcdef123456\";",
  'var token: Option<String> = Some("Q7abcdef123456")',
  'const clientSecret: Record<string, string> = { prod: "Q7abcdef123456" };',
  "password: correct Q7horse battery staple",
  "DB_PASSWORD=Q7hunter2 npm test",
  "token: Q7abc def",
];

describe("a typed declaration of a credential", () => {
  it.each(DECLARATIONS)("leaves no part of the value in %j", (line) => {
    const out = maskSecrets(line);
    expect(out).not.toContain("Q7");
    expect(out).not.toBe(line);
  });

  it("keeps the name and masks the rest of the line", () => {
    expect(maskSecrets('export const apiKey: string = "Qm9vR4tW8xY2pL7sK3dJ";')).toBe("export const apiKey: ***");
    expect(maskSecrets('let password: String = "Pw-Zq9vR4tW8xY2"')).toBe("let password: ***");
  });

  it("counts only values whose bytes are gone, in a kept artifact", () => {
    const log = ['-export const apiKey: string = "Qm9vR4tW8xY2pL7sK3dJ";', '+export const apiKey: string = process.env.API_KEY ?? "";', ' export const dbPassword: string = "Pw-Zq9vR4tW8xY2";', ""].join("\n");
    const masked = maskText(log, ".log");
    expect(masked.text).not.toMatch(/Qm9vR4tW8xY2pL7sK3dJ|Pw-Zq9vR4tW8xY2/);
    expect(masked.text).toContain("apiKey: ***");
    const repo = makeRepo({ "config.log": log });
    const kept = recordArtifact(repo, { path: "config.log", label: "config change" });
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(copy).not.toMatch(/Qm9vR4tW8xY2pL7sK3dJ|Pw-Zq9vR4tW8xY2/);
    expect(kept.maskedValues).toBe(masked.count);
  });

  it("reads the word after a scheme as the value in prose", () => {
    expect(maskSecrets("Received token: Bot abc123secret")).toBe("Received token: Bot ***");
    expect(maskSecrets("Logged in with API key: Token abc123secret")).toBe("Logged in with API key: Token ***");
    expect(maskSecrets("token: Bearer $TOKEN")).toBe("token: Bearer $TOKEN");
  });

  it("masks a value behind a string prefix or a wrapper in prose", () => {
    expect(maskSecrets("Received password: b'c4d1f9a2e7b6'")).toBe("Received password: ***");
    expect(maskSecrets('Got token: new String("c4d1f9a2e7b6")')).toBe("Got token: ***");
    expect(maskSecrets("Received secret: Some(c4d1f9a2e7b6)")).toBe("Received secret: ***");
    expect(maskSecrets("Received password: r\"c4d1f9a2e7b6\"\nnext")).toBe("Received password: ***\nnext");
  });

  it("masks a value that only starts with a literal or a reference", () => {
    expect(maskSecrets("password: no escape(abc123secret)")).toBe("password: ***");
    expect(maskSecrets("token: $PREFIX-abc123secret tail")).toBe("token: ***");
    expect(maskSecrets("password: none\ntoken: true # set later\n{password: null, user: ada}")).toBe("password: none\ntoken: true # set later\n{password: null, user: ada}");
  });

  it("masks a shell fragment attached after the quote that closes a string, and reads a doubled quote as part of the string", () => {
    expect(maskSecrets("export 'DB_PASSWORD=b'abc123secret")).toBe("export 'DB_PASSWORD=***");
    expect(maskSecrets('field,"password=Some(""Q7abc123SECRET"")",other')).toBe('field,"password=***",other');
    expect(maskSecrets('curl -H "X-Api-Key: abc123secret" https://api.example.com')).toBe('curl -H "X-Api-Key: ***" https://api.example.com');
  });

  it("still keeps prose and a value a quote closes", () => {
    for (const text of ["Error: invalid token: expired", "failed to refresh token: context deadline exceeded", "Password reset emails are sent. Token: none"]) expect(maskSecrets(text)).toBe(text);
    expect(maskSecrets('{"password":"hunter2","user":"ada"}')).toBe('{"password":"***","user":"ada"}');
    expect(maskSecrets("connect(password='hunter2', user='ada')")).toBe("connect(password='***', user='ada')");
  });
});
