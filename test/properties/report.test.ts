// Property tests for the PR report. The report is parsed back with marked (GFM) and must keep its shape
// whatever text the entries carry: no user text may add a heading, list, table row, HTML, link, or image,
// every entry must appear in its section with its text intact, and artifact links must point at the file.
import fc from "fast-check";
import { marked, type Token, type Tokens } from "marked";
import { describe, expect, it } from "vitest";
import type { ArtifactEntry, CanFailEntry, CheckEntry, DeterminismEntry, Entry, NoteEntry, OutputSummary, RunInfo } from "../../src/core/evidence.js";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { currentRun, readEntries, recordNote } from "../../src/core/evidence.js";
import { buildReport, encodePath, maskSecrets, mdCode, mdText, renderReport } from "../../src/core/report.js";
import { expectLinear } from "../growth.js";
import { cleanupTemp, makeRepo } from "../helpers.js";

afterAll(cleanupTemp);

const RUNS = Number(process.env.FC_RUNS ?? 300);

const word = fc.constantFrom("a", "fix", "src/x.ts", "npm test", "ok", "1900", "http://e.co/a", "https://e.co/x_(y)?q=1&b=2", "www.e.co/a_b", "user@example.com", "é", "😀");
const special = fc.constantFrom(
  "|", "`", "``", "\n", "\r", "\r\n", "\t", " ", "    ", " ",
  "<b>", "</b>", "<!--", "-->", "<img src=x onerror=alert(1)>", "<http://e.co>",
  "*", "**", "_", "__", "~", "~~", "~~~", "```", "\\", "\\|", "\\`",
  "[", "]", "(", ")", "![x](http://e.co/x.png)", "[x](javascript:alert(1))", "[^1]",
  "#", "## ", "> ", "- ", "+ ", "* ", "1. ", "2) ", "---", "===", "- [ ] ",
  "&lt;", "&amp;", "&#65;", "&copy;", "$", "$x$", ":", "{", "}", "%", "?", "!", "\"", "'",
);
const userText = fc.array(fc.oneof({ weight: 2, arbitrary: word }, { weight: 3, arbitrary: special }), { maxLength: 8 }).map((p) => p.join(""));

const summary = (passed: boolean, extra: Partial<OutputSummary> = {}): OutputSummary => ({
  passed,
  exitCode: passed ? 0 : 1,
  signal: null,
  timedOut: false,
  durationMs: 1234,
  stdout: "output/x.stdout.txt",
  stderr: "output/x.stderr.txt",
  tail: "",
  ...extra,
});

const base = { id: "e", at: "2026-01-01T00:00:00.000Z" };
const checkEntry: fc.Arbitrary<CheckEntry> = fc
  .record({
    name: fc.oneof(fc.constantFrom("unit", "e2e"), userText),
    checkId: fc.option(fc.constantFrom("unit", "prop-glob"), { nil: undefined }),
    command: userText,
    outcome: fc.constantFrom("pass", "fail", "timeout", "spawn"),
  })
  .map(({ name, checkId, command, outcome }) => ({
    ...base,
    type: "check",
    name,
    checkId,
    command,
    result:
      outcome === "pass"
        ? summary(true)
        : outcome === "timeout"
          ? summary(false, { exitCode: null, signal: "SIGKILL", timedOut: true })
          : outcome === "spawn"
            ? summary(false, { exitCode: null, spawnError: "spawn sh ENOENT" })
            : summary(false),
  }));
const canFailEntry: fc.Arbitrary<CanFailEntry> = fc
  .record({
    name: userText,
    checkId: fc.option(userText, { nil: undefined }),
    command: userText,
    verdict: fc.constantFrom("can-fail", "never-fails", "baseline-fails", "inverted", "error"),
    breakDescription: userText,
    brokenFiles: fc.array(userText, { maxLength: 6 }),
  })
  .map((r) => ({ ...base, type: "can-fail", ...r, clean: summary(true), restored: true }));
const detEntry: fc.Arbitrary<DeterminismEntry> = fc
  .record({
    commands: fc.array(userText, { minLength: 1, maxLength: 2 }),
    verdict: fc.constantFrom("deterministic", "nondeterministic", "inconclusive"),
    reason: userText,
    aText: userText,
    bText: userText,
  })
  .map(({ commands, verdict, reason, aText, bText }) => ({
    ...base,
    type: "determinism",
    name: commands.join(" vs "),
    commands,
    runs: [],
    verdict,
    reason,
    divergence: verdict === "nondeterministic" ? { a: "run 1", b: "run 2", line: 3, aText, bText } : undefined,
  }));
// Artifact file names come from a slug of the label plus the source file's extension, which can hold anything.
const ext = fc.array(fc.constantFrom("p", "n", "g", " ", "(", ")", "#", "?", "%", "<", ">", "[", "]", "é", "&", "'"), { maxLength: 5 }).map((c) => `.${c.join("")}`);
const artifactEntry: fc.Arbitrary<ArtifactEntry> = fc
  .record({
    label: userText,
    n: fc.integer({ min: 1, max: 99 }),
    ext,
    kind: fc.constantFrom("image", "video", "text", "other"),
    feature: fc.option(userText, { nil: undefined }),
    proves: fc.option(userText, { nil: undefined }),
  })
  .map(({ label, n, ext, kind, feature, proves }) => ({
    ...base,
    type: "artifact",
    label,
    path: `artifacts/${String(n).padStart(2, "0")}-shot${ext}`,
    source: "shot.png",
    kind,
    bytes: 1,
    feature,
    proves,
  }));
const noteEntry: fc.Arbitrary<NoteEntry> = fc.record({ kind: fc.constantFrom("not-verified", "finding", "note"), text: userText }).map((r) => ({ ...base, type: "note", ...r }));
const entries = fc.array(fc.oneof(checkEntry, canFailEntry, detEntry, artifactEntry, noteEntry), { maxLength: 12 });
const run: fc.Arbitrary<RunInfo> = fc.record({
  runId: fc.constant("20260101-000000-abcd"),
  repo: fc.constant("/r"),
  dir: fc.constant("/r/.verify/runs/x"),
  startedAt: fc.constant(base.at),
  head: fc.option(fc.constant("0123456789abcdef"), { nil: undefined }),
  branch: fc.option(fc.oneof(fc.constantFrom("main", "feat/x"), userText), { nil: undefined }),
  dirtyFiles: fc.nat(3),
});

// What the report promises to show for a piece of user text: one line, whitespace collapsed, credentials masked.
const flat = (s: string): string => maskSecrets(s).replace(/\s+/g, " ").trim();
// Text the report puts mid-sentence: no trailing period, and a capital first letter lowered unless it starts an acronym or is "I".
function clause(s: string): string {
  const t = s.trim().replace(/[\s.]+$/, "");
  return /^[A-Z](?![A-Z0-9])/.test(t) && !/^I\b/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t;
}
// Commands and other code go in a code span: one line, at most 80 characters, backticks shown as quotes.
function codeText(s: string): string {
  const chars = [...flat(s)];
  const short = chars.length > 80 ? `${chars.slice(0, 77).join("")}...` : chars.join("");
  return short.replace(/`/g, "'") || "(empty)";
}

/** Rendered plain text of inline tokens. Fails on anything user text must never become. */
function plain(tokens: Token[] | undefined): string {
  let out = "";
  for (const t of tokens ?? []) {
    switch (t.type) {
      case "text":
        if ("tokens" in t && t.tokens?.length) out += plain(t.tokens);
        else {
          // An entity in a text token would render as another character.
          expect(t.text, "unescaped entity").not.toMatch(/&[a-zA-Z0-9#]+;/);
          out += t.text;
        }
        break;
      case "escape":
      case "codespan":
        out += t.text;
        break;
      case "strong":
      case "em":
        out += plain(t.tokens);
        break;
      case "link":
        // Only bare URLs may become links inside user text, and then the text is the URL.
        out += plain(t.tokens);
        break;
      case "image":
        out += `[image ${t.text}]`;
        break;
      case "br":
        out += " ";
        break;
      default:
        throw new Error(`unexpected inline ${t.type}: ${JSON.stringify(t.raw)}`);
    }
  }
  return out;
}

function walk(tokens: Token[], visit: (t: Token, depth: number) => void, depth = 0): void {
  for (const t of tokens) {
    visit(t, depth);
    if (t.type === "list") walk((t as Tokens.List).items, visit, depth + 1);
    else if (t.type === "table") {
      const tbl = t as Tokens.Table;
      for (const c of [...tbl.header, ...tbl.rows.flat()]) walk(c.tokens, visit, depth + 1);
    } else if (t.type === "image") {
      // Alt text is an attribute. marked re-lexes it after unescaping brackets; GitHub does not.
    } else if ("tokens" in t && t.tokens) walk(t.tokens, visit, depth + 1);
  }
}

function expectedSections(es: Entry[]): string[] {
  const has = (f: (e: Entry) => boolean): boolean => es.some(f);
  return [
    "Verification",
    has((e) => e.type === "can-fail") ? "Seen failing first" : "",
    has((e) => e.type === "determinism") ? "Repeatable" : "",
    has((e) => e.type === "artifact") ? "Evidence" : "",
    has((e) => e.type === "note" && e.kind === "finding") ? "Findings" : "",
    has((e) => e.type === "note" && e.kind === "note") ? "Notes" : "",
    "Not verified",
  ].filter(Boolean);
}

/** Top-level blocks between a heading and the next heading. */
function section(tokens: Token[], title: string): Token[] {
  const start = tokens.findIndex((t) => t.type === "heading" && (t as Tokens.Heading).text === title);
  if (start === -1) return [];
  const rest = tokens.slice(start + 1);
  const end = rest.findIndex((t) => t.type === "heading");
  return (end === -1 ? rest : rest.slice(0, end)).filter((t) => t.type !== "space");
}

const items = (blocks: Token[]): string[] => {
  expect(blocks.map((b) => b.type)).toEqual(blocks.length ? ["list"] : []);
  return blocks.length ? (blocks[0] as Tokens.List).items.map((i) => plain(i.tokens)) : [];
};

const encodeSegment = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const encodedPath = (p: string): string => p.split("/").map(encodeSegment).join("/");

function checkReport(r: RunInfo, es: Entry[], linkFor?: (p: string) => string): void {
  const md = renderReport(r, es, linkFor);
  const tokens = marked.lexer(md, { gfm: true });

  // Shape: only the report's own headings, and no HTML, rules, quotes, code blocks, or nested lists anywhere.
  const headings: string[] = [];
  walk(tokens, (t, depth) => {
    expect(["html", "hr", "blockquote", "code", "def"], `${t.type} in ${JSON.stringify(t.raw)}`).not.toContain(t.type);
    if (t.type === "heading") {
      expect(depth, `nested heading ${JSON.stringify(t.raw)}`).toBe(0);
      headings.push((t as Tokens.Heading).text);
    }
    if (t.type === "list" || t.type === "table") expect(depth, `nested ${t.type} ${JSON.stringify(t.raw)}`).toBe(0);
  });
  expect(headings).toEqual(expectedSections(es));
  const intro = section(tokens, "Verification");

  // One row per check and command. Mixed outcomes must remain visible in either order.
  const checks = es.filter((e): e is CheckEntry => e.type === "check");
  const latest = new Map<string, CheckEntry>();
  const count = new Map<string, number>();
  const passes = new Map<string, number>();
  for (const c of checks) {
    const key = c.checkId !== undefined ? `id ${c.checkId}\u0000${c.command}` : `run ${c.name}\u0000${c.command}`;
    latest.set(key, c);
    count.set(key, (count.get(key) ?? 0) + 1);
    passes.set(key, (passes.get(key) ?? 0) + Number(c.result.passed));
  }
  const tables = intro.filter((t) => t.type === "table") as Tokens.Table[];
  expect(tables).toHaveLength(checks.length ? 1 : 0);
  expect(plain(intro[0]?.type === "paragraph" ? (intro[0] as Tokens.Paragraph).tokens : [])).toContain(r.branch ? codeText(r.branch) : "");
  if (checks.length) {
    const rows = tables[0]!.rows;
    expect(rows).toHaveLength(latest.size);
    [...latest].forEach(([name, c], i) => {
      const cells = rows[i]!.map((cell) => plain(cell.tokens));
      expect(cells).toHaveLength(3);
      const label = c.checkId ? `${c.checkId}: ${codeText(c.command)}` : c.name !== c.command ? `${flat(c.name)}: ${codeText(c.command)}` : codeText(c.command);
      expect(cells[0]).toBe(label);
      const n = count.get(name)!;
      const passed = passes.get(name)!;
      if (passed > 0 && passed < n) {
        const failure = c.result.passed ? "" : c.result.timedOut ? "timed out, " : c.result.spawnError ? "could not start, " : "FAIL (exit 1), ";
        expect(cells[1]).toBe(`${failure}results differ, files unknown (passed ${passed} of ${n} across ${n} runs)`);
        return;
      }
      expect(cells[1]!.startsWith(c.result.passed ? "pass" : c.result.timedOut ? "timed out" : c.result.spawnError ? "could not start" : "FAIL")).toBe(true);
      expect(cells[1]!.includes(`(${count.get(name)} runs, latest shown)`)).toBe(count.get(name)! > 1);
    });
  }

  // Fail-first runs: one item per check and break, the latest attempt, naming the check and the break.
  const latestProof = new Map<string, CanFailEntry>();
  for (const c of es.filter((e): e is CanFailEntry => e.type === "can-fail")) {
    const who = c.checkId !== undefined ? `id ${c.checkId}\u0000${c.command}` : `run ${c.name}\u0000${c.command}`;
    const key = JSON.stringify([who, c.breakDescription, c.brokenFiles]);
    // A Map keeps the order keys first appear in, and set replaces the value: the latest attempt wins.
    latestProof.set(key, c);
  }
  const cfs = [...latestProof.values()];
  const cfItems = items(section(tokens, "Seen failing first"));
  expect(cfItems).toHaveLength(cfs.length);
  cfs.forEach((c, i) => {
    expect(cfItems[i]).toContain(codeText(c.checkId ?? c.name));
    if (c.verdict === "can-fail" || c.verdict === "never-fails") expect(cfItems[i]).toContain(flat(clause(c.breakDescription)));
    if (c.verdict === "can-fail" || c.verdict === "never-fails") for (const f of c.brokenFiles.slice(0, 4)) expect(cfItems[i]).toContain(codeText(f));
  });

  // Determinism: one item each, with both commands.
  const dets = es.filter((e): e is DeterminismEntry => e.type === "determinism");
  const detItems = items(section(tokens, "Repeatable"));
  expect(detItems).toHaveLength(dets.length);
  dets.forEach((d, i) => {
    for (const c of d.commands) expect(detItems[i]).toContain(codeText(c));
    if (d.verdict === "nondeterministic") expect(detItems[i]).toContain(`printed ${codeText(d.divergence!.aText)} where`);
    else expect(detItems[i]).toContain(flat(d.reason));
  });

  // Evidence: one image or link per artifact, pointing at the file, with the label as its text.
  const arts = es.filter((e): e is ArtifactEntry => e.type === "artifact");
  const media: (Tokens.Image | Tokens.Link)[] = [];
  walk(section(tokens, "Evidence"), (t) => {
    if (t.type === "image") media.push(t as Tokens.Image);
    // Bare URLs and emails in user text become links too; those are not artifacts.
    else if (t.type === "link" && ![plain((t as Tokens.Link).tokens), `mailto:${plain((t as Tokens.Link).tokens)}`].includes((t as Tokens.Link).href)) media.push(t as Tokens.Link);
  });
  expect(media).toHaveLength(arts.length);
  arts.forEach((a, i) => {
    const m = media[i]!;
    expect(m.type).toBe(a.kind === "image" ? "image" : "link");
    const label = flat(a.label) || "(no label)";
    // Alt text is an attribute, so nothing in it can become a link. marked re-reads it after unescaping
    // brackets, which GitHub does not, so read the alt string itself with the remaining escapes applied.
    const alt = (text: string): string => text.replace(/(?<!\\)<(https?:\/\/[^<>\s]*)>/g, "$1").replace(/\\([!-/:-@[-`{-~])/g, "$1");
    expect(m.type === "image" ? alt(m.text) : plain(m.tokens)).toBe(label);
    const rel = encodedPath(a.path);
    expect(m.href).toBe(linkFor ? linkFor(rel) : rel);
    if (!linkFor) expect(m.href.split("/").map(decodeURIComponent).join("/")).toBe(a.path);
  });

  // Notes: one item per distinct text, text intact.
  const noteTexts = (kind: NoteEntry["kind"]): string[] => [...new Set(es.filter((e): e is NoteEntry => e.type === "note" && e.kind === kind).map((n) => flat(n.text)))];
  for (const [kind, title] of [["finding", "Findings"], ["note", "Notes"]] as const) {
    expect(items(section(tokens, title))).toEqual(noteTexts(kind));
  }
  const nv = noteTexts("not-verified");
  expect(items(section(tokens, "Not verified"))).toEqual(nv.length ? nv : ["Nothing recorded. Before merging, list what this run did not cover."]);
}

// Seed -754710765, path 260:0:0:0:2:0:0:1:3:6:4:24 found this: a differing line of 81 characters whose last one
// is a space fits one code span once trimmed, and was cut to 77 and dots all the same. Seed -2029965119 found
// the symmetric case: a >80-char line starting with whitespace lost 1 char of window room when mdCode trimmed it.
const fitsOnceTrimmed = (aText: string): [RunInfo, Entry[]] => [
  { runId: "20260101-000000-abcd", repo: "/r", dir: "/r/.verify/runs/x", startedAt: "2026-01-01T00:00:00.000Z", head: undefined, branch: undefined, dirtyFiles: 0 },
  [{ id: "e", at: "2026-01-01T00:00:00.000Z", type: "determinism", name: "", commands: [""], runs: [], verdict: "nondeterministic", reason: "", divergence: { a: "run 1", b: "run 2", line: 3, aText, bText: "" } }],
];

describe("renderReport", () => {
  it("keeps its shape and every entry's text, whatever the entries say", () => {
    fc.assert(
      fc.property(run, entries, (r, es) => checkReport(r, es)),
      {
        numRuns: RUNS,
        examples: [
          fitsOnceTrimmed("|user@example.coma```https://e.co/x_(y)?q=1&b=2<img src=x onerror=alert(1)>- [ ] "),
          fitsOnceTrimmed(` ${"x".repeat(80)}`),
          fitsOnceTrimmed("\r\nhttps://e.co/x_(y)?q=1&b=2```https://e.co/x_(y)?q=1&b=2<http://e.co>http://e.co/a"),
        ],
      },
    );
  });

  it("points artifact links through linkFor when publishing", () => {
    const linkFor = (p: string): string => `https://github.com/o/r/blob/0123abc/${p}?raw=true`;
    fc.assert(
      fc.property(run, fc.array(artifactEntry, { minLength: 1, maxLength: 4 }), (r, es) => checkReport(r, es, linkFor)),
      { numRuns: RUNS },
    );
  });

  it("escapes one-off cases that used to break the report", () => {
    const r: RunInfo = { runId: "x", repo: "/r", dir: "/r/x", startedAt: base.at, head: "0123456789", branch: "a`b", dirtyFiles: 0 };
    const es: Entry[] = [
      { ...base, type: "note", kind: "finding", text: "ok <!-- hides the rest" },
      { ...base, type: "note", kind: "note", text: "line one\n### Seen failing first\n- `unit` passes" },
      { ...base, type: "check", name: "a | b\rc", command: "npm test", result: summary(true) },
      { ...base, type: "artifact", label: "x](http://evil)", path: "artifacts/01-x.p ng)", source: "x", kind: "image", bytes: 1 },
    ];
    checkReport(r, es);
  });
});

// Exact output for one run with every kind of entry. The properties above check shape and text;
// this pins the wording, the durations, and the caps (latest of reruns, four broken files).
describe("renderReport exact output", () => {
  const s = (passed: boolean, extra: Partial<OutputSummary> = {}): OutputSummary => ({ ...summary(passed), durationMs: 999, ...extra });
  const at = base.at;
  const entries: Entry[] = [
    { id: "1", at, type: "check", name: "unit", checkId: "unit", command: "npm test", result: s(true) },
    { id: "2", at, type: "check", name: "unit", checkId: "unit", command: "npm test", result: s(false, { durationMs: 1000 }) },
    { id: "3", at, type: "check", name: "lint", command: "npm run lint", result: s(false, { exitCode: null, signal: "SIGKILL", timedOut: true, durationMs: 61234 }) },
    { id: "4", at, type: "check", name: "npm run x", command: "npm run x", result: s(false, { exitCode: null, signal: "SIGTERM" }) },
    { id: "5", at, type: "check", name: "boot", command: "./boot.sh", result: s(false, { exitCode: null, spawnError: "spawn ENOENT" }) },
    { id: "6", at, type: "can-fail", name: "unit", checkId: "unit", command: "npm test", verdict: "can-fail", breakDescription: "the century rule is removed", brokenFiles: ["a.js", "b.js", "c.js", "d.js", "e.js"], clean: s(true), restored: true },
    { id: "7", at, type: "can-fail", name: "npm test", command: "npm test", verdict: "never-fails", breakDescription: "x is 2", brokenFiles: ["x.js"], clean: s(true), restored: true },
    { id: "8", at, type: "can-fail", name: "e2e", command: "e", verdict: "baseline-fails", breakDescription: "b1", brokenFiles: [], clean: s(false), restored: true },
    { id: "9", at, type: "can-fail", name: "e2e", command: "e", verdict: "inverted", breakDescription: "b2", brokenFiles: [], clean: s(false), restored: true },
    { id: "10", at, type: "can-fail", name: "e2e", command: "e", verdict: "error", breakDescription: "b3", brokenFiles: [], clean: s(false), restored: true },
    { id: "11", at, type: "determinism", name: "r", commands: ["node a", "node b"], runs: [], verdict: "deterministic", reason: "2 runs produced identical output (3 compared lines, digest abc)." },
    { id: "12", at, type: "determinism", name: "r", commands: ["node a"], runs: [], verdict: "nondeterministic", reason: "x", divergence: { a: "run 1", b: "run 2", line: 4, aText: "hash 1", bText: "hash 2" } },
    { id: "13", at, type: "determinism", name: "r", commands: ["node a"], runs: [], verdict: "inconclusive", reason: "The command printed nothing to compare." },
    { id: "14", at, type: "artifact", label: "Checkout", path: "artifacts/01-checkout.png", source: "s", kind: "image", bytes: 1, feature: "checkout", proves: "the coupon applies" },
    { id: "15", at, type: "artifact", label: "Run", path: "artifacts/02-run.webm", source: "s", kind: "video", bytes: 1 },
    { id: "16", at, type: "artifact", label: "Log", path: "artifacts\\03-log (1).txt", source: "s", kind: "text", bytes: 1, proves: "it started" },
    { id: "17", at, type: "note", kind: "finding", text: "2100 was wrong, see http://e.co/a." },
    { id: "18", at, type: "note", kind: "note", text: "12) not a list" },
    { id: "19", at, type: "note", kind: "not-verified", text: "Safari (http://e.co/b)" },
  ];
  const runInfo = (extra: Partial<RunInfo>): RunInfo => ({ runId: "r1", repo: "/r", dir: "/r", startedAt: at, dirtyFiles: 0, ...extra });

  it("renders every section word for word", () => {
    // Every result ran on the files checked out now; the one uncommitted file is a note for agents.
    const here = entries.map((e) => ({ ...e, head: "0123456789abcdef", code: "c" }));
    expect(renderReport(runInfo({ head: "0123456789abcdef", branch: "main", dirtyFiles: 1, code: "c", base: "c" }), here).split("\n")).toEqual([
      "## Verification",
      "",
      "Commit `0123456789` on `main`, 1 uncommitted file. Run `r1`.",
      "",
      "| Check | Result | Time |",
      "| --- | --- | --- |",
      "| unit: `npm test` | **FAIL** (exit 1), **flaky** (passed 1 of 2 across 2 runs) | 1.0s |",
      "| lint: `npm run lint` | **timed out** | 61.2s |",
      "| `npm run x` | **FAIL** (exit SIGTERM) | 999ms |",
      "| boot: `./boot.sh` | **could not start** | 999ms |",
      "",
      "### Seen failing first",
      "",
      "- `unit` caught the break when the century rule is removed (`a.js`, `b.js`, `c.js`, `d.js`, ...), but has **conflicting results on this code**. Investigate the disagreement. After fixing the cause, save this run with `va report --close` and repeat the check and proof in the new run.",
      "- **`npm test` did not fail** when x is 2 (`x.js`). It does not detect that break.",
      "- **`e2e` fails on the unbroken code**, so the fail-first run proves nothing yet.",
      "- **`e2e` fails on this code and passes when broken.** The check or the break is backwards.",
      "- `e2e` could not run.",
      "",
      "### Repeatable",
      "",
      "- `node a` and `node b`: 2 runs produced identical output (3 compared lines, digest abc).",
      "- **`node a` is not deterministic.** run 1 printed `hash 1` where run 2 printed `hash 2` (compared line 4).",
      "- `node a`: inconclusive. The command printed nothing to compare.",
      "",
      "### Evidence",
      "",
      "**Checkout**. feature `checkout`. the coupon applies",
      "",
      "![Checkout](artifacts/01-checkout.png)",
      "",
      "Video: [Run](artifacts/02-run.webm)",
      "",
      "File: [Log](artifacts/03-log%20%281%29.txt). it started",
      "",
      "",
      "### Findings",
      "",
      "- 2100 was wrong, see <http://e.co/a>.",
      "",
      "### Notes",
      "",
      "- 12\\) not a list",
      "",
      "### Not verified",
      "",
      "- Safari (<http://e.co/b>)",
      ""
    ]);
  });

  it("says when the run is not in a git checkout, and counts uncommitted files in the plural", () => {
    expect(renderReport(runInfo({ runId: "r2", dirtyFiles: 2 }), [])).toBe(
      "## Verification\n\nNot a git checkout, 2 uncommitted files. Run `r2`.\n\n### Not verified\n\n- Nothing recorded. Before merging, list what this run did not cover.\n",
    );
  });

  it("words the variants the full render does not show", () => {
    const head = runInfo({ runId: "r3", head: "0123456789abcdef", code: "c", base: "c" });
    const lines = (es: Entry[]): string[] => renderReport(head, es.map((e) => ({ ...e, head: "0123456789abcdef", code: "c" }))).split("\n");
    expect(lines([])[2]).toBe("Commit `0123456789`. Run `r3`.");
    expect(lines([{ id: "c", at, type: "can-fail", name: "u", command: "u", verdict: "can-fail", breakDescription: "b", brokenFiles: [], clean: s(true), restored: true }])).toContain("- `u` passes on this code and fails when b.");
    expect(lines([{ id: "c", at, type: "can-fail", name: "u", command: "u", verdict: "can-fail", breakDescription: "b", brokenFiles: ["1", "2", "3", "4"], clean: s(true), restored: true }])).toContain("- `u` passes on this code and fails when b (`1`, `2`, `3`, `4`).");
    expect(lines([{ id: "d", at, type: "determinism", name: "r", commands: ["node a"], runs: [], verdict: "nondeterministic", reason: "no divergence recorded" }])).toContain("- `node a`: inconclusive. no divergence recorded");
    const art = (kind: ArtifactEntry["kind"], proves?: string): Entry => ({ id: "a", at, type: "artifact", label: "A", path: "artifacts/01-a.x", source: "s", kind, bytes: 1, proves });
    expect(lines([art("image")])).toEqual(expect.arrayContaining(["**A**", "![A](artifacts/01-a.x)"]));
    expect(lines([art("video", "it plays")])).toContain("Video: [A](artifacts/01-a.x). it plays");
    expect(lines([art("other")])).toContain("File: [A](artifacts/01-a.x)");
    expect(lines([art("other", "it logs")])).toContain("File: [A](artifacts/01-a.x). it logs");
  });

  it("keeps a row for each command when two share a label, so a failure stays visible", () => {
    const head = runInfo({ runId: "r4", head: "0123456789abcdef" });
    const failing: Entry = { id: "a", at, type: "check", name: "unit tests", command: "npx vitest checkout", result: s(false), head: "0123456789abcdef" };
    const passing: Entry = { id: "b", at, type: "check", name: "unit tests", command: "npx vitest cart", result: s(true), head: "0123456789abcdef" };
    expect(renderReport(head, [failing, passing]).split("\n").filter((l) => l.startsWith("| unit"))).toEqual([
      "| unit tests: `npx vitest checkout` | **FAIL** (exit 1) | 999ms |",
      "| unit tests: `npx vitest cart` | pass | 999ms |",
    ]);
    // A successful retry of the same command does not clear its failure.
    const rerun: Entry = { ...failing, id: "c", result: s(true) };
    expect(renderReport(head, [failing, passing, rerun]).split("\n").filter((l) => l.startsWith("| "))).toEqual([
      "| Check | Result | Time |",
      "| --- | --- | --- |",
      "| unit tests: `npx vitest checkout` | **flaky** (passed 1 of 2 across 2 runs) | 999ms |",
      "| unit tests: `npx vitest cart` | pass | 999ms |",
    ]);
    // A registered check is one check whatever label a run gave it.
    const registered = (id: string, name: string, passed: boolean): Entry => ({ id, at, type: "check", name, checkId: "unit", command: "npm test", result: s(passed), head: head.head });
    expect(renderReport(head, [registered("d", "unit", false), registered("e", "unit (retry)", true)]).split("\n").filter((l) => l.startsWith("| unit"))).toEqual([
      "| unit: `npm test` | **flaky** (passed 1 of 2 across 2 runs) | 999ms |",
    ]);
    // The header names each command recorded on another commit, even when they share a label.
    const moved = (e: Entry, head: string): Entry => ({ ...e, head });
    expect(renderReport(head, [moved(failing, "1111111111aa"), moved(passing, "2222222222bb")]).split("\n")[3]).toBe(
      "Recorded on other commits: `unit tests` on `1111111111`; `unit tests` on `2222222222`.",
    );
  });

  it("passes the encoded path to linkFor and keeps the URL it returns", () => {
    const art = (path: string): Entry[] => [{ id: "a", at, type: "artifact", label: "A", path, source: "s", kind: "image", bytes: 1 }];
    const link = (md: string): string => /!\[A\]\((.*)\)$/m.exec(md)![1]!;
    expect(link(renderReport(runInfo({}), art("artifacts/04-a*b'c.png"), (p) => `https://h/x/${p}?raw=true`))).toBe("https://h/x/artifacts/04-a%2Ab%27c.png?raw=true");
    expect(link(renderReport(runInfo({}), art("artifacts/05.png"), () => "https://h/a b"))).toBe("<https://h/a b>");
    expect(link(renderReport(runInfo({}), art("artifacts/05.png"), () => "https://h/<x>\\y"))).toBe("https://h/%3Cx%3E%5Cy");
    expect(encodePath("a\\b c/d(e)")).toBe("a/b%20c/d%28e%29");
  });
});

describe("mdText and mdCode edge cases", () => {
  it.each([
    ["see http://e.co/a.b", "see <http://e.co/a.b>"],
    ["(http://e.co/b).", "(<http://e.co/b>)."],
    ["https://e.co/x?a=1&b=2", "<https://e.co/x?a=1&b=2>"],
    ["http://.", "http\\://."],
    ["a 1. b", "a 1. b"],
    ["1. b", "1\\. b"],
    ["12) b", "12\\) b"],
    ["# h", "\\# h"],
    ["- x", "\\- x"],
    ["www.e.co", "www\\.e.co"],
    ["  a \n b  ", "a b"],
  ])("mdText(%j) is %j", (input, want) => {
    expect(mdText(input)).toBe(want);
  });

  it("caps code at 80 characters and shows an empty one as (empty)", () => {
    expect(mdCode("x".repeat(80))).toBe("`" + "x".repeat(80) + "`");
    expect(mdCode("x".repeat(81))).toBe("`" + "x".repeat(77) + "...`");
    expect(mdCode("  ")).toBe("`(empty)`");
    expect(mdCode("a|b")).toBe("`a|b`");
    expect(mdCode("a|b", { table: true })).toBe("`a\\|b`");
    expect(mdCode("a\\|b", { table: true })).toBe("a\\\\\\|b");
  });
});

describe("buildReport", () => {
  it("adds notes, writes REPORT.md, refuses an unknown run, and starts a fresh run when closing", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "note", "first");
    const before = currentRun(repo);
    const r = buildReport(repo, { notVerified: ["Safari"], findings: ["2100 was wrong"], close: true });
    expect(r.path).toBe(join(before.dir, "REPORT.md"));
    expect(existsSync(r.path)).toBe(true);
    expect(r.markdown).toContain("### Findings\n\n- 2100 was wrong\n");
    expect(r.markdown).toContain("### Not verified\n\n- Safari\n");
    expect(readEntries(before).map((e) => (e.type === "note" ? `${e.kind}: ${e.text}` : e.type))).toEqual(["note: first", "not-verified: Safari", "finding: 2100 was wrong"]);
    expect(r.entries).toBe(3);
    expect(currentRun(repo).runId).not.toBe(before.runId);
    expect(() => buildReport(repo, { runId: "no-such-run" })).toThrow(/No run "no-such-run"/);
    expect(buildReport(repo, { runId: before.runId }).entries).toBe(3);
  });
});

// The report can be pushed to GitHub and pasted into a PR. Commands, output lines, and notes can carry
// credentials, so the report masks them. The logs under output/ keep the full text and stay local.
describe("credentials in the report", () => {
  const SECRETS = ["hunter2", "sk_live_abc123def456", "ghp_ABCDEFGHIJKLMNOPQRSTUV1234", "AKIAABCDEFGHIJKLMNOP", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl", "s3cr3t-value"];
  const carrying = fc.constantFrom(
    "env DATABASE_URL=postgres://app:hunter2@db.internal/app npm test",
    "STRIPE_SECRET_KEY=sk_live_abc123def456 npm test",
    "gh auth login --with-token ghp_ABCDEFGHIJKLMNOPQRSTUV1234",
    "AWS_ACCESS_KEY_ID=AKIAABCDEFGHIJKLMNOP aws s3 ls",
    "curl -H 'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.c2lnbmF0dXJl' https://api.e.co",
    "deploy --password s3cr3t-value",
    '{"api_key": "s3cr3t-value"}',
    "2026-01-01T00:00:00Z connected to https://user:hunter2@db.e.co",
  );
  const s = (passed: boolean): OutputSummary => summary(passed);

  it("never shows a credential from a command, an output line, or a note", () => {
    fc.assert(
      fc.property(carrying, carrying, carrying, (command, line, note) => {
        const es: Entry[] = [
          { ...base, type: "check", name: "unit", command, result: s(false) },
          { ...base, type: "determinism", name: "r", commands: [command], runs: [], verdict: "nondeterministic", reason: "x", divergence: { a: "run 1", b: "run 2", line: 1, aText: line, bText: line } },
          { ...base, type: "note", kind: "finding", text: note },
        ];
        const md = renderReport({ runId: "r", repo: "/r", dir: "/r", startedAt: base.at, dirtyFiles: 0 }, es);
        for (const secret of SECRETS) expect(md).not.toContain(secret);
      }),
      { numRuns: 200 },
    );
  });

  it.each([
    ["env DATABASE_URL=postgres://app:hunter2@db.internal/app true", "env DATABASE_URL=postgres://***@db.internal/app true"],
    ["STRIPE_SECRET_KEY=sk_live_abc123def456 npm test", "STRIPE_SECRET_KEY=***"],
    ["deploy --token ghp_ABCDEFGHIJKLMNOPQRSTUV1234 --env prod", "deploy --token *** --env prod"],
    ["curl -H 'Authorization: Bearer abc.def' https://e.co", "curl -H 'Authorization: Bearer ***' https://e.co"],
    ["AKIAABCDEFGHIJKLMNOP", "***"],
    // Case does not matter in a header, and an unquoted value runs to the end of the line.
    ['curl -H "authorization: bearer hunter2" https://e.co', 'curl -H "authorization: bearer ***" https://e.co'],
    ["env PASSWORD=abc,def&x true", "env PASSWORD=***"],
    ['{"api_key": "s3cr3t", "user": "bob"}', '{"api_key": "***", "user": "bob"}'],
    // Not credentials: an ssh login with no password, ordinary assignments, and paths.
    ["git clone ssh://git@github.com/o/r.git", "git clone ssh://git@github.com/o/r.git"],
    ["author=bob PWD=/home/x npm test", "author=bob PWD=/home/x npm test"],
    ["npm run test:unit -- --reporter=dot", "npm run test:unit -- --reporter=dot"],
    ["Use a token from the settings page", "Use a token from the settings page"],
    ["curl -H 'Authorization: token ghp_ABCDEFGHIJKLMNOPQRSTUV1234'", "curl -H 'Authorization: token ***'"],
  ])("maskSecrets(%j) is %j", (input, want) => {
    expect(maskSecrets(input)).toBe(want);
  });

  it("takes linear time on long runs of punctuation-separated words", () => {
    expectLinear("a-", (k) => "a-".repeat(k), 1000, maskSecrets);
    expectLinear("a.", (k) => "a.".repeat(k), 1000, maskSecrets);
    expectLinear("x://aaa", (k) => `x://${"a".repeat(k)}`, 4000, maskSecrets);
    expectLinear("---", (k) => "-".repeat(k), 4000, maskSecrets);
  });

  it("masks credentials in a pushed report end to end", () => {
    const repo = makeRepo({ "a.txt": "a\n" });
    recordNote(repo, "finding", "the job logs postgres://app:hunter2@db.internal on start");
    const md = buildReport(repo).markdown;
    expect(md).toContain("\\*\\*\\*@db.internal");
    expect(md).not.toContain("hunter2");
  });
});

