// Property tests for the PR report. The report is parsed back with marked (GFM) and must keep its shape
// whatever text the entries carry: no user text may add a heading, list, table row, HTML, link, or image,
// every entry must appear in its section with its text intact, and artifact links must point at the file.
import fc from "fast-check";
import { marked, type Token, type Tokens } from "marked";
import { describe, expect, it } from "vitest";
import type { ArtifactEntry, CanFailEntry, CheckEntry, DeterminismEntry, Entry, NoteEntry, OutputSummary, RunInfo } from "../../src/core/evidence.js";
import { renderReport } from "../../src/core/report.js";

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

// What the report promises to show for a piece of user text: one line, whitespace collapsed.
const flat = (s: string): string => s.replace(/\s+/g, " ").trim();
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

  // Checks: one row per check name, latest result, label intact.
  const checks = es.filter((e): e is CheckEntry => e.type === "check");
  const latest = new Map<string, CheckEntry>();
  const count = new Map<string, number>();
  for (const c of checks) {
    latest.set(c.name, c);
    count.set(c.name, (count.get(c.name) ?? 0) + 1);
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
      expect(cells[1]!.startsWith(c.result.passed ? "pass" : c.result.timedOut ? "timed out" : c.result.spawnError ? "could not start" : "FAIL")).toBe(true);
      expect(cells[1]!.includes(`(${count.get(name)} runs, latest shown)`)).toBe(count.get(name)! > 1);
    });
  }

  // Fail-first runs: one item each, naming the check and the break.
  const cfs = es.filter((e): e is CanFailEntry => e.type === "can-fail");
  const cfItems = items(section(tokens, "Seen failing first"));
  expect(cfItems).toHaveLength(cfs.length);
  cfs.forEach((c, i) => {
    expect(cfItems[i]).toContain(codeText(c.checkId ?? c.name));
    if (c.verdict === "can-fail" || c.verdict === "never-fails") expect(cfItems[i]).toContain(flat(c.breakDescription));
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

  // Notes: one item each, text intact.
  for (const [kind, title] of [["finding", "Findings"], ["note", "Notes"]] as const) {
    expect(items(section(tokens, title))).toEqual(es.filter((e): e is NoteEntry => e.type === "note" && e.kind === kind).map((n) => flat(n.text)));
  }
  const nv = es.filter((e): e is NoteEntry => e.type === "note" && e.kind === "not-verified").map((n) => flat(n.text));
  expect(items(section(tokens, "Not verified"))).toEqual(nv.length ? nv : ["Nothing recorded. Before merging, list what this run did not cover."]);
}

describe("renderReport", () => {
  it("keeps its shape and every entry's text, whatever the entries say", () => {
    fc.assert(
      fc.property(run, entries, (r, es) => checkReport(r, es)),
      { numRuns: RUNS },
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
