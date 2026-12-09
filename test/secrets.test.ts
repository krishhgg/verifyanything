// Evidence can be pushed to GitHub and pasted into a PR. The report masks credentials, and attach keeps
// no file that holds them: credential files are refused by name or folder, va's own command logs stay
// local, and a text artifact is masked the way the report is.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, recordArtifact } from "../src/core/evidence.js";
import { maskSecrets } from "../src/core/report.js";
import { maskJsonText } from "../src/core/secrets.js";
import { expectLinear } from "./growth.js";
import { cleanupTemp, makeRepo, tempDir, writeFiles } from "./helpers.js";

afterAll(cleanupTemp);

describe("maskSecrets", () => {
  // Each line holds one credential, written the way it shows up in commands, logs, and notes.
  const leaks: [string, string][] = [
    ['curl -H "Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b"', "9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b"],
    ["Authorization: Digest username=admin, response=6629fae49393a05397450978507c4ef1", "6629fae49393a05397450978507c4ef1"],
    ["Authorization: Bot MTk4NjIyNDgzNDcxOTI1MjQ4.Cl2FMQ", "MTk4NjIyNDgzNDcxOTI1MjQ4"],
    ["X-Api-Key: Token abc123secret", "abc123secret"],
    ["curl -u admin:hunter2 localhost:5984", "hunter2"],
    ["curl --user=admin:hunter2 https://e.co", "hunter2"],
    ['curl -u "admin:correct horse battery staple" https://e.co', "horse battery staple"],
    ["curl -u 'admin:it\"s a secret' https://e.co", "s a secret"],
    ["DB_PASS=hunter2 true", "hunter2"],
    ["mysql -uroot -phunter2 app", "hunter2"],
    ['{"passphrase": "hunter2"}', "hunter2"],
    ['{"pass": "hunter2"}', "hunter2"],
    ['{"auth": "hunter2"}', "hunter2"],
    ["AccountKey=abc123def456==;EndpointSuffix=core.windows.net", "abc123def456"],
    ["https://acct.blob.core.windows.net/c?sv=2022&sig=Zm9vYmFyYmF6cXV4", "Zm9vYmFyYmF6cXV4"],
    ["GITLAB=glpat-xxxxxxxxxxxxxxxxxxxx1", "glpat-xxxxxxxxxxxxxxxxxxxx1"],
    ["npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["hf_abcdefghijklmnopqrstuvwxyz0123456789", "hf_abcdefghijklmnopqrstuvwxyz0123456789"],
    ["SG.abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ab", "SG.abcdefghijklmnopqrstuv"],
    ["https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX", "XXXXXXXXXXXXXXXXXXXXXXXX"],
    ["GOCSPX-abcdefghijklmnopqrstuvwxyz12", "GOCSPX-abcdefghijklmnopqrstuvwxyz12"],
    ["postgres://app:pa@ssword@db:5432/app", "ssword"],
    ["postgres://app:a/b@db/app", "a/b"],
    ["postgres://app:pa'ssword@db/app", "ssword"],
    ["postgres://o'brien:hunter2@db/app", "hunter2"],
    ["Cookie: connect.sid=s%3Aabc.def; theme=dark", "s%3Aabc"],
    ["set-cookie: session=abc123xyz; Path=/; HttpOnly", "abc123xyz"],
    ['curl -b "sid=abc123xyz" https://e.co', "abc123xyz"],
    ["Cookie: locale=o'brien; session=tok123456", "tok123456"],
    [`curl -H "Cookie: locale=o'brien; session=tok123456" https://e.co`, "tok123456"],
    [`curl -b "locale=o'brien; session=tok123456" https://e.co`, "tok123456"],
    ['Authorization: Digest username="admin", response="6629fae49393a05397"', "6629fae49393a05397"],
    [`TOKEN=${"a".repeat(6000)}b`, "ab"],
    [`curl -H "Authorization: Bearer ${"c".repeat(6000)}d"`, "cd"],
    [`https://x-access-token:${"e".repeat(5000)}f@github.com/acme/app.git`, "ef"],
    ["DB_PASSWORD=ab\\cdefgh true", "cdefgh"],
    ['echo "{\\"password\\":\\"hunter2\\"}"', "hunter2"],
    ["AKIAIOSFODNN7EXAMPLE", "AKIAIOSFODNN7EXAMPLE"],
    ["aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "wJalrXUtnFEMI"],
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_abcdefghijklmnopqrstuvwxyz0123456789"],
  ];
  for (const [text, secret] of leaks) {
    it(`masks ${secret.slice(0, 12)}... in ${JSON.stringify(text.slice(0, 40))}`, () => {
      expect(maskSecrets(text)).not.toContain(secret);
    });
  }

  it("keeps the scheme word of an Authorization header and masks what follows it", () => {
    expect(maskSecrets('curl -H "Authorization: Token 9944b09199c62bcf9418ad846dd0e4bbdfc6ee4b" https://e.co')).toBe('curl -H "Authorization: Token ***" https://e.co');
    expect(maskSecrets("Authorization: Bearer abc.def.ghi")).toBe("Authorization: Bearer ***");
  });

  it("masks a whole PEM private key, across lines or cut off", () => {
    const pem = "/debug returns -----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB7MaKdW2yvjwqVxGkVk\n-----END RSA PRIVATE KEY----- and more";
    expect(maskSecrets(pem)).toBe("/debug returns -----BEGIN RSA PRIVATE KEY-----\n***\n-----END RSA PRIVATE KEY----- and more");
    expect(maskSecrets("-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nb3BlbnNz")).not.toContain("b3BlbnNz");
  });

  it("takes linear time on inputs built to make a rule rescan", () => {
    // Each input repeats a piece k times. The time from k = n to k = 16n must grow as linear work does.
    const texts: [string, (k: number) => string, number][] = [
      ["x://a:", (k) => `${"x://a:".repeat(k)}@h`, 1250],
      ["x://a/", (k) => `${"x://a/".repeat(k)}@h`, 1250],
      ['token=\\"', (k) => 'token=\\"'.repeat(k), 1250],
      ["Authorization: ", (k) => "Authorization: ".repeat(k), 1250],
      ["-p", (k) => "-p".repeat(k), 2500],
      ["mysql -p", (k) => `mysql ${" -p".repeat(k)}`, 1875],
      ["password: [a] ", (k) => "password: [a] ".repeat(k), 625],
      ["password: [\\n", (k) => "password: [\n".repeat(k), 625],
      ["password='\\n", (k) => "password='\n".repeat(k), 625],
      ["--token '\\n", (k) => "--token '\n".repeat(k), 625],
      // Wrapped values run to the end of the line or a delimiter; each scan must start where the last ended.
      ["password: Some(", (k) => "password: Some(".repeat(k), 625],
      ["password: b'", (k) => "password: b'".repeat(k), 625],
      ["password: new x", (k) => "password: new x".repeat(k), 625],
      ["password = 'a' + ", (k) => "password = 'a' + ".repeat(k), 625],
      ["password: []x, ", (k) => "password: []x, ".repeat(k), 625],
      ["API key: ", (k) => "API key: ".repeat(k), 625],
      // Prose that names a credential with no value after it reads only a short window past each name.
      ["invalid token: expired ", (k) => "invalid token: expired ".repeat(k), 625],
      // A quoted string that holds a name and a value is closed by its own quote, found without reading the whole line.
      ['"DB_PASSWORD=abc123" ', (k) => '"DB_PASSWORD=abc123" '.repeat(k), 625],
      ["<password>", (k) => "<password>".repeat(k), 1250],
      ["<a key='password' ", (k) => "<a key='password' ".repeat(k), 1250],
      ['("password", ', (k) => '("password", '.repeat(k), 1250],
    ];
    for (const [label, make, n] of texts) expectLinear(label, make, n, maskSecrets);
    const json = (k: number): string => `[${'{"a":"x://u:p@h","password":1},'.repeat(k)}0]`;
    expect(maskJsonText(json(20000))).not.toContain("u:p@");
    expectLinear("JSON objects", json, 1250, maskJsonText);
  });

  it("masks HTTP header pairs written as JSON, as a HAR or trace lists them", () => {
    const headers = JSON.stringify([{ name: "Cookie", value: "connect.sid=s%3Aabc" }, { value: "Bearer tok123456789", name: "authorization" }, { name: "Accept", value: "text/html" }]);
    const masked = maskJsonText(headers);
    expect(masked).not.toContain("s%3Aabc");
    expect(masked).not.toContain("tok123456789");
    expect(JSON.parse(masked)).toContainEqual({ name: "Accept", value: "text/html" });
    // Other members can sit between name and value.
    const spaced = maskJsonText(JSON.stringify({ headers: [{ name: "Cookie", type: "header", value: "sid=opaque-session" }, { value: "x-token-value", comment: "", name: "X-Api-Key" }] }));
    expect(spaced).not.toContain("opaque-session");
    expect(spaced).not.toContain("x-token-value");
  });

  it("masks cookie headers kept as JSON members", () => {
    const masked = maskJsonText(JSON.stringify({ headers: { Cookie: "session=opaque-session", "Set-Cookie": "id=opaque-id; Path=/", "X-Api-Key": "opaque-api-key", Accept: "*/*" } }));
    expect(JSON.parse(masked)).toEqual({ headers: { Cookie: "***", "Set-Cookie": "***", "X-Api-Key": "***", Accept: "*/*" } });
  });

  it("keeps the text around a masked header or value: quotes and the rest of a command, but not markup after an unquoted value", () => {
    expect(maskSecrets(`curl -H "Cookie: locale=o'brien; session=tok123456" https://e.co`)).toBe('curl -H "Cookie: ***" https://e.co');
    expect(maskSecrets('<svg xmlns="http://www.w3.org/2000/svg"><text>TOKEN=abc</text></svg>')).toBe('<svg xmlns="http://www.w3.org/2000/svg"><text>TOKEN=***');
    expect(maskSecrets("<pre>Authorization: Bearer abc.def.ghi</pre><p>ok</p>")).toBe("<pre>Authorization: Bearer ***");
    expect(maskSecrets('{"Cookie": "a=1; b=2", "x": 1}')).toBe('{"Cookie": "***", "x": 1}');
  });

  it("masks a YAML block value under a secret key, and keeps the YAML valid", () => {
    const yaml = "db:\n  db_password: |\n    opaque-credential\n    second-line\n  host: db\nkey: >-\n  folded\n";
    expect(maskSecrets(yaml)).toBe("db:\n  db_password: |\n    ***\n  host: db\nkey: >-\n  folded\n");
    expect(maskSecrets("api_token: >\n\n  opaque\n")).toBe("api_token: >\n  ***\n");
    expect(maskSecrets("api_token: | # credential\n  opaque-credential\n")).toBe("api_token: | # credential\n  ***\n");
  });

  it("leaves ordinary words alone", () => {
    for (const text of ["bypass: true", "author: Ada", "Key points below", "the passenger count", "PWD=/home/ada/app", "git push -u origin main", "ssh://git@github.com/acme/app.git"]) {
      expect(maskSecrets(text)).toBe(text);
    }
  });
});

describe("attach", () => {
  it("refuses credential files by name, the agents' own credential files, and gh's hosts.yml", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const home = tempDir("va-home-");
    writeFiles(repo, {
      ".envrc": "export AWS_SECRET_ACCESS_KEY=x\n",
      "docker.env": "DATABASE_URL=postgres://app:s3cr3t@db/app\n",
      ".env-production": "X=1\n",
      "credentials.json": '{"installed":{"client_secret":"GOCSPX-abc"}}\n',
      "client_secret_123.apps.googleusercontent.com.json": "{}\n",
      "auth.json": '{"http-basic":{}}\n',
    });
    writeFiles(home, {
      ".claude/.credentials.json": '{"claudeAiOauth":{}}\n',
      ".claude.json": "{}\n",
      ".codex/auth.json": '{"tokens":{}}\n',
      ".config/gh/hosts.yml": "github.com:\n    oauth_token: gho_x\n",
    });
    writeFiles(repo, { "trace.har": '{"log":{"entries":[]}}\n' });
    const paths = ["trace.har", ".envrc", "docker.env", ".env-production", "credentials.json", "client_secret_123.apps.googleusercontent.com.json", "auth.json", ...[".claude/.credentials.json", ".claude.json", ".codex/auth.json", ".config/gh/hosts.yml"].map((p) => join(home, p))];
    for (const path of paths) expect(() => recordArtifact(repo, { path, label: "proof" }), path).toThrow(/looks like a secret/);
    // A template holds no values.
    writeFiles(repo, { ".env.example": "X=\n" });
    expect(recordArtifact(repo, { path: ".env.example", label: "template" }).source).toBe(".env.example");
  });

  it("refuses va's own command logs, which stay local because they can hold secrets", async () => {
    const repo = makeRepo({ "a.txt": "a\n", ".gitignore": ".verify/\n" });
    const entry = await runAndRecord(repo, { command: "echo token ghp_abcdefghijklmnopqrstuvwxyz0123456789", name: "deploy" });
    const log = join(currentRun(repo).dir, entry.result.stdout);
    expect(() => recordArtifact(repo, { path: log, label: "deploy transcript" })).toThrow(/command log va keeps on this machine/);
  });

  it("masks credentials in a text artifact, as the report does, and keeps other files byte for byte", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-art-");
    writeFileSync(join(dir, "transcript.log"), "$ my-cli login\nusing GITHUB_TOKEN=ghp_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA\nok\n");
    mkdirSync(join(dir, "shots"));
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, ...Buffer.from("password=hunter2")]);
    writeFileSync(join(dir, "shots", "home.png"), png);

    const text = recordArtifact(repo, { path: join(dir, "transcript.log"), label: "login transcript" });
    const kept = readFileSync(join(currentRun(repo).dir, text.path), "utf8");
    expect(kept).toBe("$ my-cli login\nusing GITHUB_TOKEN=***\nok\n");
    expect(text).toMatchObject({ masked: true, bytes: kept.length });

    // An asciinema recording holds terminal output as JSON strings, with quotes escaped.
    const cast = [JSON.stringify({ version: 2, width: 80, height: 24 }), JSON.stringify([0.1, "o", 'export TOKEN="opaque-credential-123"\r\n']), JSON.stringify([0.2, "o", "done\r\n"])].join("\n") + "\n";
    writeFileSync(join(dir, "session.cast"), cast);
    const rec = recordArtifact(repo, { path: join(dir, "session.cast"), label: "session" });
    const keptCast = readFileSync(join(currentRun(repo).dir, rec.path), "utf8");
    expect(keptCast).not.toContain("opaque-credential");
    expect(keptCast.trim().split("\n").map((l) => JSON.parse(l) as unknown)[1]).toEqual([0.1, "o", 'export TOKEN="***"\r\n']);

    writeFileSync(join(dir, "config.json"), JSON.stringify({ db: { password: "hunter2", host: "db" }, users: ["ada"] }));
    const conf = recordArtifact(repo, { path: join(dir, "config.json"), label: "config" });
    expect(JSON.parse(readFileSync(join(currentRun(repo).dir, conf.path), "utf8"))).toEqual({ db: { password: "***", host: "db" }, users: ["ada"] });

    // Rewriting masks only the credential: a number past JavaScript's safe range keeps every digit.
    writeFileSync(join(dir, "row.json"), '{"id": 9223372036854775807, "password": "hunter2"}\n');
    const row = recordArtifact(repo, { path: join(dir, "row.json"), label: "row" });
    expect(readFileSync(join(currentRun(repo).dir, row.path), "utf8")).toBe('{"id": 9223372036854775807, "password": "***"}\n');

    const image = recordArtifact(repo, { path: join(dir, "shots", "home.png"), label: "home" });
    expect(readFileSync(join(currentRun(repo).dir, image.path)).equals(png)).toBe(true);
    expect(image).not.toHaveProperty("masked");
  });
});
