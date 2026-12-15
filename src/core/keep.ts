// What evidence keeps. An artifact can be pushed to GitHub and linked from a PR, so attach (and publish,
// which checks again) follow one policy:
//
// - A file that holds credentials by its name or folder is refused: .env files, keys, sign-in files, HTTP
//   archives, and a browser's saved session.
// - Images and video, recognized by their first bytes, are kept byte for byte. va cannot read text in them,
//   so the person looks at them before they are pushed.
// - Text is kept with credentials masked (secrets.ts).
// - Any other binary file is refused: an archive (a Playwright trace is a zip), a database, a packet
//   capture, a PDF, or bytes va does not recognize. va can neither mask it nor show what is in it.

import { basename, extname } from "node:path";
import { maskText } from "./secrets.js";

export type ArtifactKind = "image" | "video" | "text" | "other";

const IMAGE = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);
const VIDEO = new Set([".mp4", ".webm", ".mov", ".m4v"]);
const TEXT = new Set([".txt", ".log", ".md", ".json", ".jsonl", ".ndjson", ".cast", ".html", ".yaml", ".yml"]);

export function artifactKind(path: string): ArtifactKind {
  const ext = extname(path).toLowerCase();
  if (IMAGE.has(ext)) return "image";
  if (VIDEO.has(ext)) return "video";
  if (TEXT.has(ext)) return "text";
  return "other";
}

/** Why va will not keep a file, and what to attach instead. */
export interface Refusal {
  why: string;
  instead: string;
}

const SHOW_INSTEAD = "Evidence can be pushed to GitHub, so attach a screenshot or log that shows the result instead.";

// Files that hold credentials by name. .env and its variants (.env.local, .env-production, docker.env,
// .envrc), credential stores, OAuth client secrets, the sign-in files of agents and tools (Claude Code's
// .credentials.json, Codex's and Composer's auth.json, ~/.claude.json, Gemini CLI's oauth_creds.json and
// google_accounts.json), key files, kubeconfig files, HTTP
// archives (.har) and a Playwright trace's network log, which hold every request's cookies and headers,
// a browser's saved session (Playwright's storage state), and V8 heap snapshots, which hold every string
// in memory.
const SECRET_NAME =
  /^(?:\.env(?:[.\-_].+)?|\.envrc|.+\.env|\.netrc|_netrc|\.npmrc|\.pypirc|\.yarnrc\.yml|\.git-credentials|\.pgpass|\.my\.cnf|\.htpasswd|\.?credentials(?:\..+)?|client_secrets?.*\.json|auth\.json|oauth_creds\.json|google_accounts\.json|\.claude\.json|secrets?\.(?:json|ya?ml|toml|env)|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|(?:.+[._-])?kubeconfig(?:[._-].+)?|.*storage[._-]?state.*\.json|.+\.(?:pem|key|p12|pfx|jks|keystore|ppk|gpg|kdbx|har|network|heapsnapshot|heaptimeline))$/i;
const EXAMPLE_NAME = /\.(?:example|sample|template|dist)$/i;
/** Copies and editor backups keep what the file held: .env~, #.env#, .#.env, .env.bak, credentials.json.orig. */
const DECORATION = /^(?:\.?#)|(?:~|#|\.(?:bak|backup|old|orig|save|swp|swo|tmp|copy|prev))$/i;
// Folders that hold credentials. Playwright keeps a signed-in browser's cookies in playwright/.auth.
const SECRET_FOLDERS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", "gcloud", ".git", ".codex", ".gemini", ".auth"]);
/** Folders that hold credentials only inside another folder: gh keeps its tokens in ~/.config/gh. */
const SECRET_SUBFOLDERS: [string, string][] = [[".config", "gh"]];

/** A file name without the marks an editor or a copy adds. */
function undecorated(name: string): string {
  let n = name;
  for (let i = 0; i < 8 && DECORATION.test(n); i++) n = n.replace(DECORATION, "");
  return n || name;
}

/** Why a path names a file that holds credentials, by its name or a folder it is in. */
export function nameRefusal(path: string): Refusal | undefined {
  const parts = path.split(/[\\/]/);
  const name = parts.at(-1) ?? "";
  const plain = undecorated(name);
  if (SECRET_NAME.test(plain) && !EXAMPLE_NAME.test(plain)) {
    return { why: `It looks like a secret because it is named ${name}.`, instead: SHOW_INSTEAD };
  }
  const folders = parts.slice(0, -1);
  const folder = folders.find((part) => SECRET_FOLDERS.has(part));
  if (folder) return { why: `It looks like a secret because it is inside a ${folder} folder.`, instead: SHOW_INSTEAD };
  const pair = SECRET_SUBFOLDERS.find(([a, b]) => folders.some((part, i) => part === a && folders[i + 1] === b));
  if (pair) return { why: `It looks like a secret because it is inside a ${pair.join("/")} folder.`, instead: SHOW_INSTEAD };
  return undefined;
}

const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY[A-Z ]*-----/;

/** Formats that carry data va cannot read to mask, by their first bytes, and what to attach instead. */
const OPAQUE: { test: (b: Buffer) => boolean; what: string; instead: string }[] = [
  { test: (b) => b.subarray(0, 4).equals(Buffer.from("PK\x03\x04", "latin1")) || b.subarray(0, 4).equals(Buffer.from("PK\x05\x06", "latin1")) || b.subarray(0, 4).equals(Buffer.from("PK\x07\x08", "latin1")), what: "a zip archive (a Playwright trace is one)", instead: "" },
  { test: (b) => b[0] === 0x1f && b[1] === 0x8b, what: "a gzip archive", instead: "" },
  { test: (b) => b.subarray(0, 3).toString("latin1") === "BZh", what: "a bzip2 archive", instead: "" },
  { test: (b) => b.subarray(0, 6).equals(Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])), what: "an xz archive", instead: "" },
  { test: (b) => b.subarray(0, 4).equals(Buffer.from([0x28, 0xb5, 0x2f, 0xfd])), what: "a zstd archive", instead: "" },
  { test: (b) => b.subarray(0, 6).equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])), what: "a 7z archive", instead: "" },
  { test: (b) => b.subarray(0, 6).toString("latin1") === "Rar!\x1a\x07", what: "a rar archive", instead: "" },
  { test: (b) => b.subarray(257, 262).toString("latin1") === "ustar", what: "a tar archive", instead: "" },
  { test: (b) => b.subarray(0, 4).equals(Buffer.from([0x04, 0x22, 0x4d, 0x18])), what: "an lz4 archive", instead: "" },
  { test: (b) => b.subarray(0, 8).toString("latin1") === "!<arch>\n", what: "an ar archive", instead: "" },
  { test: (b) => b.subarray(0, 16).toString("latin1") === "SQLite format 3\0", what: "a SQLite database", instead: "Attach a text export of the rows that show the result." },
  {
    test: (b) => ["d4c3b2a1", "a1b2c3d4", "4d3cb2a1", "a1b23c4d", "0a0d0d0a"].includes(b.subarray(0, 4).toString("hex")),
    what: "a packet capture, which holds every request in full",
    instead: "Attach a text file with the lines that show the result.",
  },
  { test: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-", what: "a PDF, and va cannot read the text inside it", instead: "Attach a screenshot of the page that shows the result." },
];
const ARCHIVE_INSTEAD = "Attach the screenshots or video from it, or a text file with the lines that show the result.";

/** Major brands of an ISO media file that is a still image: HEIC, HEIF, and AVIF. */
const ISO_IMAGE_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx", "hevm", "hevs", "mif1", "msf1", "avif", "avis"]);

/** The media formats va knows by their first bytes. heif is a HEIC or AVIF image, which va does not keep. */
function mediaOf(b: Buffer): "image" | "video" | "heif" | undefined {
  const s = (from: number, to: number): string => b.subarray(from, to).toString("latin1");
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image";
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image";
  if (s(0, 6) === "GIF87a" || s(0, 6) === "GIF89a") return "image";
  if (s(0, 4) === "RIFF" && s(8, 12) === "WEBP") return "image";
  // An MP4 or QuickTime file starts with a box: a 4-byte size, then its type. The file is binary, so text
  // whose bytes 4 to 8 spell a box type ("Run skipped", "### free") is not one.
  if (["ftyp", "moov", "mdat", "wide", "free", "skip"].includes(s(4, 8)) && b.subarray(0, 8000).includes(0)) {
    return s(4, 8) === "ftyp" && ISO_IMAGE_BRANDS.has(s(8, 12)) ? "heif" : "video";
  }
  if (b.subarray(0, 4).equals(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]))) return "video";
  return undefined;
}

/** How va keeps a file, judged by its first bytes (at least the first 64 KB, or all of a smaller file). */
export type Keeping = { media: "image" | "video" } | { text: true } | { refuse: Refusal };

export function keepingOf(head: Buffer, path: string): Keeping {
  const kind = artifactKind(path);
  const opaque = OPAQUE.find((f) => f.test(head));
  if (opaque) {
    return { refuse: { why: `It is ${opaque.what}, so va cannot mask the credentials it can hold.`, instead: opaque.instead || ARCHIVE_INSTEAD } };
  }
  const media = mediaOf(head);
  if (media === "heif") return { refuse: { why: "It is a HEIC or AVIF image, which the report cannot show.", instead: "Convert it to PNG or JPEG, then attach that." } };
  if (media && (kind === "image" || kind === "video")) return { media };
  if (media) {
    return {
      refuse: {
        why: `It is ${media === "image" ? "an image" : "a video"} named ${basename(path)}, so the report would not show it as one.`,
        instead: `Name it with a ${media === "image" ? ".png, .jpg, .gif, or .webp" : ".mp4, .mov, .m4v, or .webm"} extension.`,
      },
    };
  }
  // No signature va knows. Bytes with a NUL in the first 8000 are binary, as git judges it; anything else is text.
  if (head.subarray(0, 8000).includes(0)) {
    if (kind === "text") return { refuse: { why: "It is named as text but is not UTF-8, so va cannot mask credentials in it.", instead: "Save it as UTF-8, or attach a screenshot of the part that shows the result." } };
    return { refuse: { why: "It is a binary file va cannot read to mask credentials in.", instead: "Attach a screenshot, a video, or a text file that shows the result." } };
  }
  if (PRIVATE_KEY.test(head.toString("latin1"))) return { refuse: { why: "It looks like a secret because it holds a private key.", instead: SHOW_INSTEAD } };
  return { text: true };
}

/** Text va will not keep even masked: data built to carry every request's credentials, or an archive in base64. */
const TEXT_OPAQUE: { re: RegExp; why: string; instead: string }[] = [
  { re: /^\s*\{\s*"log"\s*:\s*\{[\s\S]{0,65536}?"entries"\s*:/, why: "It is an HTTP archive (HAR), which holds every request's cookies and headers.", instead: SHOW_INSTEAD },
  { re: /"type"\s*:\s*"resource-snapshot"/, why: "It is a Playwright trace's network log, which holds every request's cookies and headers.", instead: SHOW_INSTEAD },
  { re: /^\s*# (?:Netscape )?HTTP Cookie File/, why: "It is a cookie jar, as curl and wget write one, which holds every cookie a sign-in set.", instead: SHOW_INSTEAD },
  // UEsDB is "PK\x03\x04" and H4sI is gzip's header, in base64. A Playwright HTML report embeds its data that way.
  {
    re: /(?:UEsDB|H4sI)[A-Za-z0-9+/]{200}/,
    why: "It holds a base64-encoded archive (a Playwright HTML report embeds its data that way), so va cannot read inside it to mask credentials.",
    instead: "Attach screenshots of the report, or a text file with the lines that show the result.",
  },
];

/** Text bigger than this is refused rather than kept unmasked. */
export const MASK_LIMIT = 32 * 1024 * 1024;
export const TOO_LARGE: Refusal = { why: `va masks credentials in the text it keeps, and this file is over ${MASK_LIMIT / (1024 * 1024)} MB.`, instead: "Attach the part that shows the result." };

/**
 * The bytes to keep for a text file, with credentials masked, and how many values were replaced; or why
 * va will not keep it. UTF-8 is masked as text; any other single-byte text as latin1, so the bytes around
 * a mask stay as they were.
 */
export function maskedText(raw: Buffer, path: string): { data: Buffer; masked: number } | { refuse: Refusal } {
  if (raw.length > MASK_LIMIT) return { refuse: TOO_LARGE };
  let text: string;
  let encoding: BufferEncoding = "utf8";
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(raw);
  } catch {
    encoding = "latin1";
    text = raw.toString("latin1");
  }
  const opaque = TEXT_OPAQUE.find((t) => t.re.test(text));
  if (opaque) return { refuse: { why: opaque.why, instead: opaque.instead } };
  // JSON, JSON lines, and recordings are read as such only in UTF-8; other text is masked as text.
  const out = maskText(text, encoding === "utf8" ? extname(path).toLowerCase() : ".txt");
  return out.count ? { data: Buffer.from(out.text, encoding), masked: out.count } : { data: raw, masked: 0 };
}

/** The bytes to read before keepingOf: enough for every signature and for a private key near the top. */
export const HEAD_BYTES = 64 * 1024;
