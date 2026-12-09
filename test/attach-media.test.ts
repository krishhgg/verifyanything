// attach knows images and video by their first bytes. Any text whose bytes 4 to 8 spelled skip, free,
// wide, mdat, moov, or ftyp ("Run skipped: ...") was called a video, refused, and once renamed .mp4,
// kept byte for byte with its credentials. HEIC and AVIF images were called video too.
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { recordArtifact } from "../src/core/evidence.js";
import { keepingOf } from "../src/core/keep.js";
import { buildReport } from "../src/core/report.js";
import { cleanupTemp, makeRepo, tempDir } from "./helpers.js";

afterAll(cleanupTemp);

const LOG = "Run skipped: login test, token=ghp_abcdefghijklmnopqrstuvwxyz0123456789\nDB_PASSWORD=hunter2secret\n";

/** An ISO media file's first box: its size, its type, and a brand, then binary data. */
function isoBox(type: string, brand: string): Buffer {
  const b = Buffer.alloc(64);
  b.writeUInt32BE(24, 0);
  b.write(type, 4, "latin1");
  b.write(brand, 8, "latin1");
  b.write("isommp41", 16, "latin1");
  return b;
}

describe("text that starts like a video box", () => {
  it.each(["ci.log", "ci.mp4"])("is kept as text, with its credentials masked, when named %s", (name) => {
    const repo = makeRepo({ "a.txt": "a\n" });
    const dir = tempDir();
    writeFileSync(join(dir, name), LOG);
    const kept = recordArtifact(repo, { path: join(dir, name), label: "ci log" });
    const copy = readFileSync(join(repo, ".verify", "runs", buildReport(repo).run.runId, kept.path), "utf8");
    expect(copy).not.toMatch(/ghp_abc|hunter2/);
    expect(kept.maskedValues).toBe(2);
  });

  it.each(["### free tier\n", "The free plan\n", "    skip: true\n", "abcdwide\n", "abcdmdat\n", "abcdmoov\n", "abcdftypisom\n"])("is text: %j", (text) => {
    expect(keepingOf(Buffer.from(text), "x.mp4")).toEqual({ text: true });
  });
});

describe("media va knows by its first bytes", () => {
  it("keeps an MP4 and a QuickTime movie as video", () => {
    expect(keepingOf(isoBox("ftyp", "isom"), "a.mp4")).toEqual({ media: "video" });
    expect(keepingOf(isoBox("ftyp", "qt  "), "a.mov")).toEqual({ media: "video" });
    expect(keepingOf(isoBox("wide", "\0\0\0\0"), "a.mov")).toEqual({ media: "video" });
  });

  it.each([
    ["heic", "a.heic"],
    ["mif1", "a.heic"],
    ["avif", "a.avif"],
    ["avif", "a.mp4"],
  ])("refuses a HEIC or AVIF image (brand %s, named %s) as an image the report cannot show, not as a video", (brand, name) => {
    const k = keepingOf(isoBox("ftyp", brand), name);
    expect("refuse" in k && k.refuse.why).toMatch(/HEIC or AVIF image/);
    expect("refuse" in k && k.refuse.instead).toMatch(/PNG or JPEG/);
  });
});
