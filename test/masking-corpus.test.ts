// The masking policy, tested on credentials written the way real tools print them and on ordinary text
// that must come through unchanged. Every rule in src/core/secrets.ts finds the characters of a value, so
// each expected line below keeps the name, the quotes, the brackets, and the rest of the line.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runAndRecord } from "../src/core/checks.js";
import { currentRun, recordArtifact, recordNote } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { maskSecrets, maskText } from "../src/core/secrets.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

/** Credentials as HTTP clients, servers, config files, and command lines show them, and the masked line. */
const LEAKS: [string, string][] = [
  // HTTP headers
  ["Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "Authorization: Bearer ***"],
  ["authorization: Basic dXNlcjpodW50ZXIy", "authorization: Basic ***"],
  ["Proxy-Authorization: Basic YWxhZGRpbjpvcGVuc2VzYW1l", "Proxy-Authorization: Basic ***"],
  ["X-Api-Key: 3f9a1c2b7d4e", "X-Api-Key: ***"],
  ["X-Auth-Token: 0a1b2c3d4e5f", "X-Auth-Token: ***"],
  ["PRIVATE-TOKEN: glpat-AbCdEfGhIjKlMnOpQrSt", "PRIVATE-TOKEN: ***"],
  ["X-Amz-Security-Token: FwoGZXIvYXdzEJr//////////wEaDOpaque", "X-Amz-Security-Token: ***"],
  ["Set-Cookie: session=s%3Aabc.def; Path=/; HttpOnly; Secure", "Set-Cookie: ***"],
  // Node's res.headers and Go's http.Header
  ['{"set-cookie":["sid=opaque1; Path=/","csrf=opaque2"],"content-type":"text/html"}', "{\"set-cookie\":[\"***\",\"***\"],\"content-type\":\"text/html\"}"],
  ['{"Authorization":["Bearer opaque-token-3"],"Accept":["*/*"]}', "{\"Authorization\":[\"***\"],\"Accept\":[\"*/*\"]}"],
  // Python requests and dict reprs
  ["{'Authorization': 'Bearer opaque-token-4', 'Content-Type': 'application/json'}", "{'Authorization': '***', 'Content-Type': 'application/json'}"],
  // Ruby and PHP
  ['Parameters: {"user"=>{"email"=>"a@b.c", "api_key"=>"live_opaque5"}}', "Parameters: {\"user\"=>{\"email\"=>\"a@b.c\", \"api_key\"=>\"***\"}}"],
  ['Started POST with {:api_key => "opaque6", :page => 2}', "Started POST with {:api_key => \"***\", :page => 2}"],
  ["$config = ['password' => 'opaque7', 'host' => 'db'];", "$config = ['password' => '***', 'host' => 'db'];"],
  // Java, Kotlin, and Go struct printing
  // An unquoted value runs to the end of the line: masking never guesses where a bare value stops.
  ["User(name=ada, password=opaque8)", "User(name=ada, password=***"],
  ["{password=opaque9, user=ada}", "{password=***"],
  ["{User:ada Password:opaque10 Port:5432}", "{User:ada Password:***"],
  // YAML
  ["db:\n  password: opaque11\n  host: db\n", "db:\n  password: ***\n  host: db\n"],
  ["env:\n- name: DB_PASSWORD\n  value: opaque12\n- name: LOG_LEVEL\n  value: info\n", "env:\n- name: DB_PASSWORD\n  value: ***\n- name: LOG_LEVEL\n  value: info\n"],
  ["env:\n  - value: \"opaque13\"\n    name: API_TOKEN\n", "env:\n  - value: \"***\"\n    name: API_TOKEN\n"],
  ["users:\n- name: dev\n  user:\n    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlFb3dJQkFBS0NBUUVB\n", "users:\n- name: dev\n  user:\n    client-key-data: ***\n"],
  ["credentials:\n  username: ada\n  password: opaque14\nhost: db\n", "credentials:\n  username: ***\n  password: ***\nhost: db\n"],
  ["set-cookie:\n  - sid=opaque15\n  - csrf=opaque16\n", "set-cookie:\n  - ***\n  - ***\n"],
  ["smtp: {host: mail, auth: {user: ada, pass: 'opaque17'}}", "smtp: {host: mail, auth: {user: ada, pass: '***'}}"],
  ["services:\n  db:\n    environment:\n      MYSQL_ROOT_PASSWORD: opaque18\n      - POSTGRES_PASSWORD=opaque19\n", "services:\n  db:\n    environment:\n      MYSQL_ROOT_PASSWORD: ***\n      - POSTGRES_PASSWORD=***\n"],
  // .env, TOML, INI, properties
  ["RAILS_MASTER_KEY=6f1c0d7e9a8b4c3d2e1f0a9b8c7d6e5f\nAPP_KEY=base64:Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MDEyMzQ1Ng==\nSECRET_KEY_BASE=opaque20\nENCRYPTION_KEY=opaque21\nSIGNING_KEY=opaque22\nDBPASS=opaque23\n", "RAILS_MASTER_KEY=***\nAPP_KEY=***\nSECRET_KEY_BASE=***\nENCRYPTION_KEY=***\nSIGNING_KEY=***\nDBPASS=***\n"],
  ["export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", "export AWS_SECRET_ACCESS_KEY=***"],
  ['[auth]\ntoken = "opaque24"\npassword = \'opaque25\'\n', "[auth]\ntoken = \"***\"\npassword = '***'\n"],
  ["spring.datasource.password=opaque26\ndb.password = opaque27\n", "spring.datasource.password=***\ndb.password = ***\n"],
  // Connection strings
  ["Server=db;Database=app;User Id=sa;Password=opaque28;", "Server=db;Database=app;User Id=sa;Password=***;"],
  ["Driver={ODBC};Server=db;Uid=sa;Pwd=opaque29;", "Driver={ODBC};Server=db;Uid=sa;Pwd=***;"],
  ["DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=opaque30==;EndpointSuffix=core.windows.net", "DefaultEndpointsProtocol=https;AccountName=acct;AccountKey=***;EndpointSuffix=core.windows.net"],
  ["mongodb+srv://app:opaque31@cluster0.mongodb.net/app?retryWrites=true", "mongodb+srv://***@cluster0.mongodb.net/app?retryWrites=true"],
  ["redis://:opaque32@cache:6379/0", "redis://***@cache:6379/0"],
  ["jdbc:mysql://db/app?user=app&password=opaque33&useSSL=true", "jdbc:mysql://db/app?user=app&password=***&useSSL=true"],
  // Command lines
  ["curl -u admin:opaque34 https://e.co", "curl -u admin:*** https://e.co"],
  ['curl -H "Authorization: Token opaque35" https://e.co', "curl -H \"Authorization: Token ***\" https://e.co"],
  ["curl -b 'sid=opaque36' https://e.co", "curl -b '***' https://e.co"],
  ["mongosh -u admin -p opaque37 --eval 'db.runCommand({ping:1})'", "mongosh -u admin -p *** --eval 'db.runCommand({ping:1})'"],
  ["redis-cli -h cache -a opaque38 ping", "redis-cli -h cache -a *** ping"],
  ["docker login -u ada -p opaque39 ghcr.io", "docker login -u ada -p *** ghcr.io"],
  ["sshpass -p opaque40 ssh ada@host", "sshpass -p *** ssh ada@host"],
  ["sqlcmd -S db -U sa -P opaque41 -Q 'select 1'", "sqlcmd -S db -U sa -P *** -Q 'select 1'"],
  ["mysql -uroot -popaque42 app", "mysql -uroot -p*** app"],
  ["ldapsearch -x -D cn=admin -w opaque43 -b dc=x", "ldapsearch -x -D cn=admin -w *** -b dc=x"],
  ["openssl pkcs12 -in a.p12 -passin pass:opaque44 -nokeys", "openssl pkcs12 -in a.p12 -passin pass:*** -nokeys"],
  ["keytool -list -keystore k.jks -storepass opaque45", "keytool -list -keystore k.jks -storepass ***"],
  ["app --db-password=opaque46 --verbose", "app --db-password=*** --verbose"],
  ["gh api --token opaque47 /user", "gh api --token *** /user"],
  ["aws configure set aws_secret_access_key opaque48", "aws configure set aws_secret_access_key ***"],
  ["npm config set //registry.npmjs.org/:_authToken opaque49", "npm config set //registry.npmjs.org/:_authToken ***"],
  ["kubectl create secret generic app --from-literal=api-url=opaque50", "kubectl create secret generic app --from-literal=api-url=***"],
  ["gh secret set DEPLOY_KEY --body opaque51", "gh secret set DEPLOY_KEY --body ***"],
  ["machine api.example.com login ada password opaque52", "machine api.example.com login ada password ***"],
  // Tokens with a known prefix
  ["ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789", "***"],
  ["github_pat_11ABCDEFG0123456789_abcdefghijklmnopqrstuvwxyz", "***"],
  ["glptt-0123456789abcdef0123", "***"],
  ["gldt-AbCdEfGhIjKlMnOpQrSt", "***"],
  ["npm_abcdefghijklmnopqrstuvwxyz0123456789", "***"],
  ["hf_abcdefghijklmnopqrstuvwxyz0123456789", "***"],
  ["sk_live_51HabcdefGHIJ", "***"],
  ["whsec_abcdefghijklmnopqrstuvwxyz012345", "***"],
  ["sk-proj-abcdefghijklmnopqrstuvwxyz0123", "***"],
  ["sk-ant-api03-abcdefghijklmnopqrstuvwxyz", "***"],
  ["xoxb-1234567890-abcdefghij", "***"],
  ["xoxe-1-abcdefghijklmnop", "***"],
  ["AKIAIOSFODNN7EXAMPLE", "***"],
  ["AIzaSyA-abcdefghijklmnopqrstuvwxyz01234", "***"],
  ["ya29.a0AfH6SMBabcdefghijklmnop", "***"],
  ["GOCSPX-abcdefghijklmnopqrstuvwxyz12", "***"],
  ["SG.abcdefghijklmnopqrstuv.abcdefghijklmnopqrstuvwxyz0123456789ab", "***"],
  [`dop_v1_${"a".repeat(64)}`, "***"],
  [`shpat_${"b".repeat(32)}`, "***"],
  [`pypi-${"c".repeat(60)}`, "***"],
  ["hvs.CAESIabcdefghijklmnopqrstuvwxyz", "***"],
  [`AGE-SECRET-KEY-1${"Q".repeat(58)}`, "***"],
  [`dapi${"d".repeat(32)}`, "***"],
  [`lin_api_${"e".repeat(40)}`, "***"],
  [`PMAK-${"f".repeat(24)}-${"0".repeat(34)}`, "***"],
  ["gsk_abcdefghijklmnopqrstuvwxyz0123", "***"],
  [`xai-${"g".repeat(48)}`, "***"],
  [`dckr_pat_${"h".repeat(27)}`, "***"],
  ["tskey-auth-kAbCdEf1CNTRL-abcdefghijklmnop", "***"],
  // Keys
  ["-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0Z3VS5JJcds3xfn\n-----END RSA PRIVATE KEY-----", "-----BEGIN RSA PRIVATE KEY-----\n***\n-----END RSA PRIVATE KEY-----"],
  ['"private_key": "-----BEGIN PRIVATE KEY-----\\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\\n-----END PRIVATE KEY-----\\n"', "\"private_key\": \"***\""],
  // URLs
  ["git clone https://ada:ghp_opaque53abcdefghijklmnopqrstuvw@github.com/acme/app.git", "git clone https://***@github.com/acme/app.git"],
  ["https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX", "https://hooks.slack.com/services/***"],
  ["https://acme.webhook.office.com/webhookb2/0000-1111@2222/IncomingWebhook/abcd/efgh", "https://acme.webhook.office.com/webhookb2/***"],
  ["https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIAEXAMPLE%2F20240101&X-Amz-Signature=opaque54&X-Amz-Expires=60", "https://b.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=***&X-Amz-Signature=***&X-Amz-Expires=60"],
  ["https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=opaque55%3D&se=2024", "https://acct.blob.core.windows.net/c/b?sv=2022-11-02&sig=***&se=2024"],
  ["https://storage.googleapis.com/b/o?X-Goog-Signature=opaque56&X-Goog-Expires=60", "https://storage.googleapis.com/b/o?X-Goog-Signature=***&X-Goog-Expires=60"],
  // Pairs as HAR, Postman, AWS, and ECS list them
  ['{"name": "Cookie", "value": "sid=opaque57"}', "{\"name\": \"Cookie\", \"value\": \"***\"}"],
  ['{"key": "X-Api-Key", "value": "opaque58", "type": "text"}', "{\"key\": \"X-Api-Key\", \"value\": \"***\", \"type\": \"text\"}"],
  ['{"ParameterKey": "DbPassword", "ParameterValue": "opaque59"}', "{\"ParameterKey\": \"DbPassword\", \"ParameterValue\": \"***\"}"],
  ['{"Name": "DB_PASSWORD", "Value": "opaque60"}', "{\"Name\": \"DB_PASSWORD\", \"Value\": \"***\"}"],
  // Docker's config.json
  ['{"auths":{"ghcr.io":{"auth":"b3BhcXVlNjE="}}}', "{\"auths\":{\"ghcr.io\":{\"auth\":\"***\"}}}"],
  // JSON escaped in a log line
  ['level=info body="{\\"password\\":\\"opaque62\\"}"', "level=info body=\"{\\\"password\\\":\\\"***\\\"}\""],
  // Numbered names, short names with =, literal-looking strings, quoted values across lines, and a URL whose user is a reference
  ["PASSWORD1=opaque66\npassword2: \"opaque67\"\napiKey1=opaque68", "PASSWORD1=***\npassword2: \"***\"\napiKey1=***"],
  ["pass=letmein https://example.com/?sig=abcdef&x=1", "pass=***"],
  ["https://example.com/?sig=abcdef&x=1", "https://example.com/?sig=***&x=1"],
  ['{"password": "false", "token": "null", "secret": "yes"}', '{"password": "***", "token": "***", "secret": "***"}'],
  ["app --password 'first\nsecond' --verbose\nDB_PASSWORD=\"one\ntwo\"", "app --password '***' --verbose\nDB_PASSWORD=\"***\""],
  ["https://$USER:hunter2@example.com/repo.git postgres://${DB_USER}:opaque69@db:5432/app", "https://***@example.com/repo.git postgres://***@db:5432/app"],
  // From the second review: numeric curl passwords, Basic without digits, a JSON value on the next line, & in a quoted URL, Ruby instance variables
  ["curl -u 123:456 https://example.com", "curl -u 123:*** https://example.com"],
  ["sent Basic dXNlcjpwYXNz to the proxy", "sent Basic *** to the proxy"],
  ['{"password":\n"opaque70"}', '{"password":\n"***"}'],
  ["curl 'https://example.com/?page=1&size=10' -b 'sid=opaque71'", "curl 'https://example.com/?page=1&size=10' -b '***'"],
  ['#<User:0x0001 @name="ada", @password="opaque72"> @@api_key = \'opaque73\'', '#<User:0x0001 @name="ada", @password="***"> @@api_key = \'***\''],
  // From the third review: a literal value that starts with $, a numbered name with a separator, a flag value that starts with -, scheme words in any case, a password with digits before a /
  ['{"password":"$ecret-P4ssw0rd"}', '{"password":"***"}'],
  ["API_KEY_1=opaque74 DB_PASS_2=opaque75", "API_KEY_1=***"],
  ["API_KEY_1=opaque74\nDB_PASS_2=opaque75", "API_KEY_1=***\nDB_PASS_2=***"],
  ["app --password=-opaque76 --verbose", "app --password=*** --verbose"],
  ["sent bearer abcdef123 and BASIC dXNlcjpwYXNz", "sent bearer *** and BASIC ***"],
  ["postgres://app:1234/secret@db:5432/app", "postgres://***@db:5432/app"],
  // A list cut off on one line does not stop a later list across lines from being masked
  ['level=warn password: [abc\n{"headers": {"set-cookie": [\n  "sid=opaque65"\n]}}\n', 'level=warn password: [***\n{"headers": {"set-cookie": [\n  "***"\n]}}\n'],
  // Prompts and generated passwords
  ["[Entrypoint] GENERATED ROOT PASSWORD: Q2kS9x$opaque63", "[Entrypoint] GENERATED ROOT PASSWORD: ***"],
  ["Enter password: opaque64", "Enter password: ***"],
];

/** Text that holds no credential and must come through byte for byte. */
const ORDINARY: string[] = [
  // Test runner output
  "=== RUN   TestCheckout\n--- PASS: TestCheckout (0.01s)\n--- PASS: TestToken (0.00s)\nPASS\nok  \tgithub.com/acme/app\t0.012s",
  "PASS  src/auth.test.ts\nTests:       12 passed, 12 total",
  "tests/test_auth.py::test_login PASSED                                [ 50%]",
  "PASS: test-token\nFAIL: test-password",
  // npm scripts and dev servers
  '> app@1.0.0 auth:e2e\n> playwright test\n\n{"scripts":{"auth:e2e":"playwright test","test:auth":"vitest"}}',
  "  ➜  Local:   http://localhost:5173/\n  page at http://localhost:5173/@vite/client loaded",
  "http://[::1]:8080/@fs/home/app/src/main.ts\nhttp://127.0.0.1:4173/@id/virtual:pwa and https://registry.example.com:8443/@acme/ui",
  // Container and shell commands
  "docker run -u 1000:1000 -p 8080:80 nginx",
  'docker run -u "$(id -u):$(id -g)" node',
  "echo $GH_TOKEN | docker login ghcr.io -u ada --password-stdin",
  "git push -u origin main",
  "psql -h localhost -p 5432 -U app",
  "redis-cli -p 6379 ping",
  "mysql -p app",
  "ssh -p 2222 ada@host",
  "PWD=/home/ada/app OLDPWD=/tmp",
  // Model usage counts and OAuth metadata
  '{"model":"m","usage":{"prompt_tokens":12,"completion_tokens":50,"total_tokens":62}}',
  "max_tokens: 1024\ntokens: 3",
  '{"token_endpoint":"https://id.example.com/token","token_type":"Bearer","expires_in":3600,"id_token_signing_alg_values_supported":["RS256"]}',
  // Prose
  "Only the basic cases ran; the basic login flow and Basic Auth were not opened.",
  "The bearer token flow is covered. Bearer tokens expire after an hour.",
  "Error: invalid token: expired",
  "failed to refresh token: context deadline exceeded",
  "Password reset emails are sent. Token: none",
  "gpg: Good signature from \"Ada\"",
  // References and placeholders
  "password: ${{ secrets.DB_PASSWORD }}\ntoken: ${{ github.token }}\n",
  "export API_TOKEN=$API_TOKEN\nDB_PASSWORD=${DB_PASSWORD:-}\n",
  'Parameters: {"utf8"=>"✓", "authenticity_token"=>"[FILTERED]"}',
  "  + password = (sensitive value)",
  "API_TOKEN=\nexport API_TOKEN=<your token>",
  // Kubernetes and Compose
  "env:\n- name: DB_PASSWORD\n  valueFrom:\n    secretKeyRef:\n      name: db-creds\n      key: password\n",
  "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db-creds\ntype: Opaque\n",
  "secrets:\n  - db_password\nservices:\n  app:\n    secrets: [db_password]\n",
  // Words that contain secret words
  "bypass: true\nauthor: Ada\nKey points below\nthe passenger count\ntokenizer: bpe\npasswordless: true\n",
  "primary_key: id\npublic_key: ssh-ed25519 AAAAC3Nza\ncache_key: v1\nprivate_key_id: 4f1b\ntoken_count: 7\nsecret_name: db-creds\npassword_hint: pet\n",
  // Logs and stack traces
  "level=info msg=\"token refreshed\" user=ada",
  "KeyError: 'token'\n  File \"auth.py\", line 3, in get_token",
  "TypeError: Cannot read properties of undefined (reading 'token')",
  "12:30:45 GET /api/users?page=2&per_page=50 200",
  "ssh://git@github.com/acme/app.git\ngit@github.com:acme/app.git",
  "Signed-off-by: Ada <ada@example.com>",
  // HTML
  '<input type="password" name="password" placeholder="Password"><label for="token">Token</label>',
];

describe("the masking corpus", () => {
  for (const [text, masked] of LEAKS) {
    it(`masks ${JSON.stringify(text.slice(0, 50))}`, () => {
      expect(maskSecrets(text)).toBe(masked);
    });
  }

  for (const text of ORDINARY) {
    it(`keeps ${JSON.stringify(text.slice(0, 50))}`, () => {
      expect(maskSecrets(text)).toBe(text);
    });
  }
});

describe("masking kept artifacts", () => {
  const keep = (repo: string, dir: string, name: string, text: string): { text: string; masked?: true; maskedValues?: number } => {
    writeFileSync(join(dir, name), text);
    const e = recordArtifact(repo, { path: join(dir, name), label: name });
    return { text: readFileSync(join(currentRun(repo).dir, e.path), "utf8"), masked: e.masked, maskedValues: e.maskedValues };
  };

  it("masks every value in a list, an object, a => pair, and a YAML name/value pair, and keeps the file parsing", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-art-");
    const response = keep(repo, dir, "login-response.json", '{"status": 200, "headers": {"content-type": "application/json", "set-cookie": ["session=s%3AQm9i.LEAKED1; Path=/; HttpOnly"], "x-api-key": ["live_7f3eLEAKED2"]}}\n');
    expect(response).toEqual({ text: '{"status": 200, "headers": {"content-type": "application/json", "set-cookie": ["***"], "x-api-key": ["***"]}}\n', masked: true, maskedValues: 2 });
    const log = keep(repo, dir, "server.log", '{"level":"info","msg":"login","headers":{"set-cookie":["session=s%3AQm9i.LEAKED3; Path=/"]}}\n');
    expect(JSON.parse(log.text)).toEqual({ level: "info", msg: "login", headers: { "set-cookie": ["***"] } });
    expect(keep(repo, dir, "rails.log", 'Parameters: {"user"=>{"email"=>"a@b.c", "api_key"=>"live_LEAKED4"}}\n').text).toBe('Parameters: {"user"=>{"email"=>"a@b.c", "api_key"=>"***"}}\n');
    expect(keep(repo, dir, "deploy.yaml", "env:\n- name: DB_PASSWORD\n  value: LEAKED5\n").text).toBe("env:\n- name: DB_PASSWORD\n  value: ***\n");
    expect(keep(repo, dir, "postman.json", JSON.stringify({ header: [{ key: "X-Api-Key", value: "LEAKED6" }] })).text).not.toContain("LEAKED6");
  });

  it("keeps a log with no credential byte for byte, and does not call it masked", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-art-");
    const go = "=== RUN   TestCheckout\n--- PASS: TestCheckout (0.01s)\n--- PASS: TestRefund (0.02s)\nPASS\n{\"model\":\"m\",\"usage\":{\"prompt_tokens\":12,\"total_tokens\":62}}\n";
    expect(keep(repo, dir, "go-test.log", go)).toEqual({ text: go, masked: undefined, maskedValues: undefined });
  });

  it("masks a credential split across the events of a terminal recording, and keeps one event per line", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-art-");
    const cast = [
      '{"version": 2, "width": 80, "height": 24}',
      '[0.10, "o", "$ export API_TOKEN=s3cr3t-"]',
      '[0.11, "o", "value-123\\r\\n"]',
      '[0.50, "o", "$ gh auth token\\r\\n"]',
      '[0.60, "o", "ghp_aBcD"]',
      '[0.61, "o", "eFgHiJkLmNoPqRsTuVwXyZ0123456789\\r\\n"]',
    ].join("\n") + "\n";
    const kept = keep(repo, dir, "session.cast", cast);
    const events = kept.text.trim().split("\n").slice(1).map((l) => JSON.parse(l) as [number, string, string]);
    expect(events.map((e) => e[2]).join("")).toBe("$ export API_TOKEN=***\r\n$ gh auth token\r\n***\r\n");
    expect(events.map((e) => e[0])).toEqual([0.1, 0.11, 0.5, 0.6, 0.61]);
    expect(kept.maskedValues).toBe(2);
  });

  it("masks a private key that kubeconfig keeps in base64", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-art-");
    const kubeconfig = "users:\n- name: dev\n  user:\n    client-certificate-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUM=\n    client-key-data: LS0tLS1CRUdJTiBSU0EgUFJJVkFURSBLRVktLS0tLQpNSUlFb3dJQkFBS0NBUUVB\n";
    expect(keep(repo, dir, "cluster.yaml", kubeconfig).text).toBe(
      "users:\n- name: dev\n  user:\n    client-certificate-data: LS0tLS1CRUdJTiBDRVJUSUZJQ0FURS0tLS0tCk1JSUM=\n    client-key-data: ***\n",
    );
  });

  it("counts the values a JSON file had masked", () => {
    expect(maskText('{"a": {"password": "x", "token": 12}, "b": "TOKEN=abc def"}', ".json")).toEqual({ text: '{"a": {"password": "***", "token": "***"}, "b": "TOKEN=***"}', count: 3 });
    expect(maskText("nothing here", ".txt")).toEqual({ text: "nothing here", count: 0 });
    // A pair's value that is an object keeps its keys, so the JSON keeps every member.
    expect(maskText('{"name":"password","value":{"a":"one","b":"two"}}', ".json")).toEqual({ text: '{"name":"password","value":{"a":"***","b":"***"}}', count: 2 });
  });
});

describe("the report", () => {
  it("shows labels, commands, and notes without credentials as written, and masks the password flags of database and cache clients", async () => {
    const repo = makeRepo({ "package.json": '{"scripts":{"auth:e2e":"echo ok"}}\n' });
    await runAndRecord(repo, { command: "true auth:e2e", name: "basic login flow" });
    await runAndRecord(repo, { command: "true mongosh -u admin -p Sup3rS3cret --eval x", name: "db up" });
    await runAndRecord(repo, { command: "true redis-cli -a Sup3rS3cret ping", name: "cache up" });
    recordNote(repo, "not-verified", "Only the basic cases ran; the page at http://localhost:5173/@vite/client was not opened");
    const md = buildReport(repo).markdown;
    expect(md).toContain("basic login flow: `true auth:e2e`");
    expect(md).toContain("<http://localhost:5173/@vite/client>");
    expect(md).toContain("`true mongosh -u admin -p *** --eval x`");
    expect(md).toContain("`true redis-cli -a *** ping`");
    expect(md).not.toContain("Sup3rS3cret");
  });
});
