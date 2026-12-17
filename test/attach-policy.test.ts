// What attach keeps (src/core/keep.ts). Evidence can be pushed to GitHub, so attach keeps images and
// video byte for byte, masks text, and refuses files that hold credentials and data it cannot read: an
// archive such as a Playwright trace, a database, a packet capture, a PDF, or bytes it does not recognize.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterAll, describe, expect, it } from "vitest";
import { currentRun, readEntries, recordArtifact } from "../src/core/evidence.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

/** A zip archive with stored (uncompressed) entries, as a Playwright trace is laid out. */
function zip(files: Record<string, string>): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text);
    const nameBytes = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(nameBytes.length, 28);
    entry.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    central.push(entry, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}

const NETWORK = '{"type":"resource-snapshot","snapshot":{"request":{"method":"GET","url":"https://api.example.com/me","headers":[{"name":"Authorization","value":"Bearer sk_live_51HsecretTOKEN0123"},{"name":"Cookie","value":"session=LEAKEDsessioncookie"}]}}}\n';

describe("attach refuses data it cannot mask", () => {
  it("refuses a Playwright trace.zip, which holds every request's headers and cookies, and keeps nothing from it", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    writeFileSync(join(dir, "trace.zip"), zip({ "trace.trace": "{}\n", "trace.network": NETWORK }));
    expect(() => recordArtifact(repo, { path: join(dir, "trace.zip"), label: "Playwright trace" })).toThrow(
      /Refused to keep .*trace\.zip\. It is a zip archive \(a Playwright trace is one\), so va cannot mask the credentials it can hold\. Attach the screenshots or video from it/,
    );
    expect(readEntries(currentRun(repo))).toEqual([]);
  });

  it("refuses every archive, database, packet capture, PDF, and unknown binary, whatever it is named", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    const files: [string, Buffer, RegExp][] = [
      ["logs.tar.gz", gzipSync(Buffer.from("TOKEN=ghp_x\n")), /a gzip archive/],
      ["shot.png", zip({ "a.txt": "x" }), /a zip archive/],
      ["report.docx", zip({ "word/document.xml": "<w/>" }), /a zip archive/],
      ["cookies.db", Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(84)]), /a SQLite database\b.*Attach a text export/],
      ["capture.pcap", Buffer.from("d4c3b2a1020004000000000000000000", "hex"), /a packet capture/],
      ["report.pdf", Buffer.from("%PDF-1.7\n1 0 obj\n<< /Length 5 >>\nstream\nTOKEN\nendstream\n"), /a PDF.*Attach a screenshot of the page/],
      ["core.bin", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]), /a binary file va cannot read/],
      ["dump.png", Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 1, 2]), /a binary file va cannot read/],
      ["notes.txt", Buffer.from("h\0i\0", "latin1"), /named as text but is not UTF-8/],
      ["shot.bin", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), /an image named shot\.bin.*Name it with a \.png/],
    ];
    for (const [name, data, why] of files) {
      writeFileSync(join(dir, name), data);
      expect(() => recordArtifact(repo, { path: join(dir, name), label: name }), name).toThrow(why);
    }
    expect(readEntries(currentRun(repo))).toEqual([]);
  });

  it("refuses text built to carry every request's credentials, and text that embeds an archive in base64", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    const files: [string, string, RegExp][] = [
      ["network.json", JSON.stringify({ log: { version: "1.2", creator: { name: "x" }, entries: [] } }), /an HTTP archive \(HAR\)/],
      ["requests.txt", NETWORK, /a Playwright trace's network log/],
      ["index.html", `<script>window.playwrightReportBase64 = "data:application/zip;base64,${zip({ "report.json": "x".repeat(400) }).toString("base64")}";</script>`, /a base64-encoded archive/],
    ];
    for (const [name, text, why] of files) {
      writeFileSync(join(dir, name), text);
      expect(() => recordArtifact(repo, { path: join(dir, name), label: name }), name).toThrow(why);
    }
  });

  it("masks a text file named as an image, since its bytes are text", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    writeFileSync(join(dir, "fake.png"), "TOKEN=ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
    const e = recordArtifact(repo, { path: join(dir, "fake.png"), label: "fake" });
    expect(readFileSync(join(currentRun(repo).dir, e.path), "utf8")).toBe("TOKEN=***\n");
  });

  it("keeps images and video byte for byte", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    const media: [string, Buffer][] = [
      ["a.png", Buffer.from("89504e470d0a1a0a0000000d49484452", "hex")],
      ["b.jpg", Buffer.from("ffd8ffe000104a46494600", "hex")],
      ["c.gif", Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00", "latin1")],
      ["d.webp", Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 ")])],
      ["e.mp4", Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypmp42"), Buffer.alloc(8)])],
      ["f.webm", Buffer.from("1a45dfa39f4286810142f7810142f2", "hex")],
    ];
    for (const [name, data] of media) {
      writeFileSync(join(dir, name), data);
      const e = recordArtifact(repo, { path: join(dir, name), label: name });
      expect(readFileSync(join(currentRun(repo).dir, e.path)).equals(data), name).toBe(true);
      expect(e).not.toHaveProperty("masked");
    }
  });
});

// The stored name goes into the report, the PR, and the branch publish pushes, so it holds only the label's
// slug and the file's extension in plain letters and digits, whatever bytes the original name had.
describe("the name attach stores a file under", () => {
  it("keeps only letters and digits of the extension, never a control byte or other text after it", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    const cases: [string, string][] =
      process.platform === "win32"
        ? [
            // Windows NTFS forbids control bytes (0x00-0x1f) in filenames; use non-alphanumeric suffixes instead.
            ["shot.md[k", "shot.md"],
            ["notes.TXT", "notes.txt"],
            ["notes.\u202etxt", "notes"],
            ["page.html;1", "page.html"],
          ]
        : [
            ["shot.md\u001b[k", "shot.md"],
            ["notes.TXT", "notes.txt"],
            ["notes.\u202etxt", "notes"],
            ["page.html\u0007", "page.html"],
          ];
    const stored = cases.map(([name]) => {
      writeFileSync(join(dir, name), "# heading\n");
      return recordArtifact(repo, { path: join(dir, name), label: "Shot" }).path;
    });
    expect(stored).toEqual(["artifacts/01-shot.md", "artifacts/02-shot.txt", "artifacts/03-shot", "artifacts/04-shot.html"]);
    expect(readEntries(currentRun(repo)).map((e) => (e as { path?: string }).path)).toEqual(stored);
  });
});

describe("attach refuses credential files by name", () => {
  it("refuses an editor backup or copy of a credential file", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    for (const name of [".env~", "#.env#", ".#.env", ".env.bak", ".env.swp", "credentials.json.orig", "id_rsa.old", ".npmrc~"]) {
      writeFileSync(join(dir, name), "RAILS_MASTER_KEY=6f1c0d7e9a8b4c3d2e1f0a9b8c7d6e5f\n");
      expect(() => recordArtifact(repo, { path: join(dir, name), label: name }), name).toThrow(`It looks like a secret because it is named ${name}.`);
    }
    // A template's backup holds no values.
    writeFileSync(join(dir, ".env.example~"), "RAILS_MASTER_KEY=\n");
    expect(recordArtifact(repo, { path: join(dir, ".env.example~"), label: "template" }).label).toBe("template");
  });

  it("refuses kubeconfig files, a trace's network log, a browser's saved session, and heap snapshots", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir("va-ev-");
    mkdirSync(join(dir, "playwright", ".auth"), { recursive: true });
    for (const path of ["kind-kubeconfig.yaml", "kubeconfig", "trace.network", "storageState.json", "storage-state.json", "Heap.heapsnapshot", "playwright/.auth/user.json"]) {
      writeFileSync(join(dir, path), "{}\n");
      expect(() => recordArtifact(repo, { path: join(dir, path), label: path }), path).toThrow(/It looks like a secret because it is (named|inside a \.auth folder)/);
    }
  });
});
