// Credential files under another name: a curl cookie jar, a .netrc laid out one token per line (as heroku
// login writes it), and a Kubernetes Secret manifest. attach kept each byte for byte and said nothing was
// masked.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordArtifact } from "../src/core/evidence.js";
import { buildReport } from "../src/core/report.js";
import { maskSecrets, maskText } from "../src/core/secrets.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const JAR = "# Netscape HTTP Cookie File\n# https://curl.se/docs/http-cookies.html\n#HttpOnly_app.example.com\tFALSE\t/\tTRUE\t0\tsessionid\tq8w7e6r5t4y3u2i1o0p9a8s7d6f5g4h3\n";

describe("a cookie jar", () => {
  it("is refused on attach, as a browser's saved session is", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir();
    writeFileSync(join(dir, "cookies.txt"), JAR);
    expect(() => recordArtifact(repo, { path: join(dir, "cookies.txt"), label: "cookies" })).toThrow(/cookie jar/);
  });

  it("has each cookie's value masked where a log prints its lines", () => {
    expect(maskSecrets("saved: #HttpOnly_app.example.com\tFALSE\t/\tTRUE\t0\tsessionid\tq8w7e6r5t4y3u2i1\n")).toBe("saved: #HttpOnly_app.example.com\tFALSE\t/\tTRUE\t0\tsessionid\t***\n");
    expect(maskSecrets(".example.com\tTRUE\t/\tFALSE\t1767225600\tprefs\tdark\n")).toBe(".example.com\tTRUE\t/\tFALSE\t1767225600\tprefs\t***\n");
  });
});

describe("a .netrc", () => {
  it("has its password masked when each token is on its own line", () => {
    const text = "machine api.heroku.com\n  login me@example.com\n  password 01234567-89ab-cdef-0123-456789abcdef\nmachine git.heroku.com\n  login me@example.com\n  password fedcba98-7654-3210-fedc-ba9876543210\n";
    const out = maskSecrets(text);
    expect(out).not.toMatch(/01234567|fedcba98/);
    expect(out).toContain("  password ***\n");
  });

  it("has its password masked on one line too, and in any order", () => {
    expect(maskSecrets("machine h login u password p4ss")).toBe("machine h login u password ***");
    expect(maskSecrets("machine h password p4ss login u")).toBe("machine h password *** login u");
    expect(maskSecrets("default login anonymous password me@example.com")).toBe("default login anonymous password ***");
  });
});

describe("a Kubernetes Secret", () => {
  const yaml = "apiVersion: v1\nkind: Secret\nmetadata:\n  name: app\ndata:\n  url: cG9zdGdyZXM6Ly9hcHA6aHVudGVyMkBkYi9hcHA=\nstringData:\n  smtp: Zq9vR4tW8xY2smtp\ntype: Opaque\n";

  it("has a block scalar under stringData masked whole, whatever its lines look like", () => {
    const doc = "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db\nstringData:\n  password: |-\n    #pA55word!\n  config: >\n    first: second\n    third line\n  token: Q7abc123\n";
    const out = maskSecrets(doc);
    for (const leaked of ["pA55word", "first", "second", "third", "Q7abc123"]) expect(out).not.toContain(leaked);
    expect(out).toContain("  name: db\n");
    expect(out).toContain("  password: |-\n");
    // The same holds under any secret's name, and for a list item that is a block scalar.
    const plural = maskSecrets("secrets:\n  db: |-\n    #pA55word!\n  - |\n    key: Q7abc123\n");
    for (const leaked of ["pA55word", "Q7abc123", "key:"]) expect(plural).not.toContain(leaked);
  });

  it("has every value under data and stringData masked, whatever its key", () => {
    const out = maskSecrets(yaml);
    expect(out).not.toMatch(/cG9zdGdyZXM|Zq9vR4tW8xY2smtp/);
    expect(out).toContain("data:\n  url: ***\nstringData:\n  smtp: ***\n");
    expect(out).toContain("metadata:\n  name: app\n");
  });

  it("is masked in kubectl's JSON, in a kept file", () => {
    const json = JSON.stringify({ apiVersion: "v1", kind: "Secret", metadata: { name: "app" }, data: { url: "cG9zdGdyZXM6Ly9hcHA6aHVudGVyMkBkYi9hcHA=" } }, null, 2);
    expect(JSON.parse(maskText(json, ".json").text)).toEqual({ apiVersion: "v1", kind: "Secret", metadata: { name: "app" }, data: { url: "***" } });
    expect(maskSecrets(JSON.stringify(JSON.parse(json)))).not.toContain("cG9zdGdyZXM");
    const repo = makeRepo({ "kubectl-get-secret.log": yaml });
    const kept = recordArtifact(repo, { path: "kubectl-get-secret.log", label: "secret" });
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(copy).not.toMatch(/cG9zdGdyZXM|Zq9vR4tW8xY2smtp/);
    expect(kept.maskedValues).toBe(2);
  });

  it("keeps a ConfigMap's data, and a Secret with none", () => {
    const configMap = "apiVersion: v1\nkind: ConfigMap\ndata:\n  log_level: debug\n";
    expect(maskSecrets(configMap)).toBe(configMap);
    const empty = "apiVersion: v1\nkind: Secret\nmetadata:\n  name: db-creds\ntype: Opaque\n";
    expect(maskSecrets(empty)).toBe(empty);
  });
});
