// Cross-file checks for the bundled verify-anything skill: every relative Markdown link stays inside
// the skill and resolves (including heading anchors), no reference runs npx inside an untrusted repo
// or relies on GNU timeout, the TLA+ seeded-bug example matches va formal's parser, and all shipped
// CLI capabilities are wired cleanly into the skill and its references.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseExpectation, parseOutcome } from "../src/core/formal.js";

const SKILL_DIR = join(import.meta.dirname, "..", "skill", "verify-anything");
const SHELL_LANGS = new Set(["bash", "sh", "shell", "zsh"]);

function markdownFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return markdownFiles(full);
    return name.endsWith(".md") ? [full] : [];
  });
}

function read(rel: string): string {
  return readFileSync(join(SKILL_DIR, rel), "utf8");
}

interface Chunk {
  fenced: boolean;
  lang: string;
  text: string;
}

/** Splits Markdown into prose and fenced code chunks honoring CommonMark fence lengths (e.g. ```` wrapping ```). */
function splitMarkdown(markdown: string): Chunk[] {
  const chunks: Chunk[] = [];
  let buf: string[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let lang = "";

  const flush = (fenced: boolean) => {
    if (buf.length > 0) chunks.push({ fenced, lang, text: buf.join("\n") });
    buf = [];
  };

  for (const line of markdown.split("\n")) {
    if (!fenceChar) {
      const open = /^\s*(`{3,}|~{3,})([^\n]*)$/.exec(line);
      if (open) {
        const marker = open[1]!;
        const info = open[2]!.trim();
        // CommonMark: backtick info strings cannot contain backticks.
        if (marker[0] !== "`" || !info.includes("`")) {
          flush(false);
          fenceChar = marker[0]!;
          fenceLen = marker.length;
          lang = info.split(/\s+/)[0]?.toLowerCase() ?? "";
          continue;
        }
      }
      buf.push(line);
    } else {
      const close = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
      if (close.test(line)) {
        flush(true);
        fenceChar = "";
        fenceLen = 0;
        lang = "";
        continue;
      }
      buf.push(line);
    }
  }
  flush(Boolean(fenceChar));
  return chunks;
}

/** GitHub-style heading slug for verifying intra-skill #anchor links. */
function slugify(heading: string): string {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, "")
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .replace(/\s+/g, "-");
}

function headings(markdown: string): Set<string> {
  const out = new Set<string>();
  const seen = new Map<string, number>();
  for (const chunk of splitMarkdown(markdown)) {
    if (chunk.fenced) continue;
    for (const line of chunk.text.split("\n")) {
      const m = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
      if (!m) continue;
      const base = slugify(m[1]!);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      out.add(n === 0 ? base : `${base}-${n}`);
    }
  }
  return out;
}

function isInside(rootDir: string, targetPath: string): boolean {
  const rel = relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function findBrokenLinks(file: string, markdown: string, rootDir: string): string[] {
  const broken: string[] = [];
  for (const chunk of splitMarkdown(markdown)) {
    if (chunk.fenced) continue;
    for (const [, target] of chunk.text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (!target || /^(?:https?:|mailto:)/.test(target)) continue;
      const [relPath = "", anchor] = target.split("#");
      const dest = relPath ? resolve(dirname(file), relPath) : file;
      if (!isInside(rootDir, dest)) {
        broken.push(`${file}: target escapes skill root ${target}`);
        continue;
      }
      if (!existsSync(dest)) {
        broken.push(`${file}: missing target ${target}`);
        continue;
      }
      if (anchor && dest.endsWith(".md")) {
        const targetHeadings = headings(readFileSync(dest, "utf8"));
        if (!targetHeadings.has(anchor)) broken.push(`${file}: missing anchor #${anchor} in ${relPath || "(self)"}`);
      }
    }
  }
  return broken;
}

function findUnsafeNpx(file: string, markdown: string): string[] {
  const bad: string[] = [];
  for (const chunk of splitMarkdown(markdown)) {
    if (chunk.fenced) {
      if (!SHELL_LANGS.has(chunk.lang)) continue;
      for (const line of chunk.text.split("\n")) {
        if (/^\s*#/.test(line)) continue;
        // Strip safe `(cd ~ && npx ...)` subshells before checking for any remaining `npx <arg>`.
        const remainder = line.replace(/\(\s*cd\s+~\s*&&\s*npx\b[^)]*\)/g, "");
        if (/\bnpx\s+\S/.test(remainder)) bad.push(`${file} (fenced): ${line.trim()}`);
      }
      continue;
    }
    for (const block of chunk.text.split(/\n\s*\n/)) {
      for (const m of block.matchAll(/`([^`\n]*\bnpx\s+\S[^`\n]*)`/g)) {
        const cmd = m[1] ?? "";
        const idx = m.index ?? 0;
        const before = block.slice(Math.max(0, idx - 40), idx);
        const remainder = cmd.replace(/\(\s*cd\s+~\s*&&\s*npx\b[^)]*\)/g, "");
        if (!/\bnpx\s+\S/.test(remainder)) continue;
        if (/^npx verifyanything setup$/.test(cmd) && /home folder/i.test(block)) continue;
        if (/\bnever(?:\s+run)?\s+$/i.test(before)) continue;
        bad.push(`${file}: \`${cmd}\``);
      }
    }
  }
  return bad;
}

const GNU_TIMEOUT_RE = /(?:^|[;&|()]|\s)timeout\s+(?:-[^\s]+\s+)*\d/;

function findGnuTimeout(file: string, markdown: string): string[] {
  const bad: string[] = [];
  for (const chunk of splitMarkdown(markdown)) {
    if (chunk.fenced) {
      if (!SHELL_LANGS.has(chunk.lang)) continue;
      for (const line of chunk.text.split("\n")) {
        if (/^\s*#/.test(line)) continue;
        if (GNU_TIMEOUT_RE.test(line)) bad.push(`${file} (fenced): ${line.trim()}`);
      }
      continue;
    }
    for (const m of chunk.text.matchAll(/`([^`\n]+)`/g)) {
      const cmd = m[1] ?? "";
      if (GNU_TIMEOUT_RE.test(cmd)) bad.push(`${file}: \`${cmd}\``);
    }
  }
  return bad;
}

describe("bundled skill references and links", () => {
  it("resolves every relative link and heading anchor inside skill/verify-anything", () => {
    const broken = markdownFiles(SKILL_DIR).flatMap((file) => findBrokenLinks(file, readFileSync(file, "utf8"), SKILL_DIR));
    expect(broken).toEqual([]);
  });

  it("never tells an agent to run npx inside an untrusted repo (e.g. npx stryker, npx playwright)", () => {
    const bad = markdownFiles(SKILL_DIR).flatMap((file) => findUnsafeNpx(file, readFileSync(file, "utf8")));
    expect(bad).toEqual([]);
  });

  it("never uses bare GNU timeout in fenced shell blocks or inline commands (portable va run --timeout instead)", () => {
    const bad = markdownFiles(SKILL_DIR).flatMap((file) => findGnuTimeout(file, readFileSync(file, "utf8")));
    expect(bad).toEqual([]);
  });

  it("negative fixtures: guards catch escaping links, bad anchors, inline/compound GNU timeout, and unsafe npx", () => {
    const skillFile = join(SKILL_DIR, "SKILL.md");
    expect(findBrokenLinks(skillFile, "See [readme](../../README.md).", SKILL_DIR)).toEqual([expect.stringContaining("escapes skill root")]);
    expect(findBrokenLinks(skillFile, "See [missing](references/formal.md#no-such-heading).", SKILL_DIR)).toEqual([expect.stringContaining("missing anchor")]);

    expect(findGnuTimeout(skillFile, "```shell\nnpm test && timeout 30 node e2e.mjs\n```")).toHaveLength(1);
    expect(findGnuTimeout(skillFile, "```bash\ntimeout -k 5 60 node server.js\n```")).toHaveLength(1);
    expect(findGnuTimeout(skillFile, "Run `timeout 30 npm test` here.")).toHaveLength(1);
    expect(findGnuTimeout(skillFile, "Run `va run --timeout 30 -- npm test` here.")).toEqual([]);

    expect(findUnsafeNpx(skillFile, "Run `npx stryker run` now. Never run `npx verifyanything` inside a repo.")).toEqual([expect.stringContaining("npx stryker run")]);
    expect(findUnsafeNpx(skillFile, "```shell\n(cd ~ && npx -y verifyanything@latest --repo /tmp/r survey) && npx evil\n```")).toHaveLength(1);
  });

  it("matches the TLA+ seeded-bug example in references/formal.md against va formal's parser and module rules", () => {
    const formal = read("references/formal.md");
    const chunks = splitMarkdown(formal);
    const tlaChunk = chunks.find((c) => c.fenced && c.lang === "tla" && c.text.includes("MODULE Session"));
    expect(tlaChunk, "Session.tla block in references/formal.md").toBeDefined();
    const tla = tlaChunk!.text;
    expect(tla).toMatch(/^Spec\s*==/m);
    expect(tla).toMatch(/^SpecBug\s*==/m);
    expect(tla).toMatch(/^RecoverBug\s*==/m);

    // Config naming rule from src/core/formal.ts: module = file.split(".")[0]
    expect(formal).toContain("`Session.bug.cfg`");
    expect(formal).not.toContain("SessionBug.cfg");
    expect("Session.bug.cfg".split(".")[0]).toBe("Session");

    const cfgChunks = chunks.filter((c) => c.fenced && c.lang === "" && c.text.includes("SPECIFICATION Spec"));
    const cleanCfg = cfgChunks.find((c) => /^SPECIFICATION Spec$/m.test(c.text));
    const bugCfg = cfgChunks.find((c) => /^SPECIFICATION SpecBug$/m.test(c.text));
    expect(cleanCfg, "Session.cfg block").toBeDefined();
    expect(bugCfg, "Session.bug.cfg block").toBeDefined();

    expect(parseExpectation(cleanCfg!.text)).toEqual({ kind: "pass" });
    const bugExpected = parseExpectation(bugCfg!.text);
    expect(bugExpected).toEqual({ kind: "violation", name: "temporal" });

    // TLC prints "Error: Temporal properties were violated." for PROPERTY failures; verify exact match.
    const actual = parseOutcome("Model checking...\nError: Temporal properties were violated.\n");
    expect(actual).toEqual(bugExpected);
  });

  it("wires complete command forms, proof-bar rules, --expect examples, and Gemini CLI notes across the skill", () => {
    const skill = read("SKILL.md");
    expect(skill).toMatch(/From your home folder[^\n]*absolute path/);
    expect(skill).toMatch(/`va checks add <id>[^\n]*--bounds/);
    expect(skill).toMatch(/`va run --check <id>[^\n]*--repeat N/);
    expect(skill).toMatch(/`va same[^\n]*--against <ref>/);
    expect(skill).toMatch(/`va formal \[path\]\.\.\.`/);
    expect(skill).toMatch(/`va report \[--base <ref>\]/);
    expect(skill).toMatch(/never special-case product code to satisfy one test/);
    expect(skill).toMatch(/dry run or test mode, observe what it actually skips/);

    const formal = read("references/formal.md");
    expect(formal).toContain("va formal specs/");
    expect(formal).toContain("Docker");
    expect(formal).toContain("\\* expect: violation temporal");
    expect(formal).toContain("--bounds");
    expect(formal).toContain("Verus");
    expect(formal).toMatch(/never `va formal`/);
    expect(formal).toMatch(/va can-fail --check claim-trace[^\n]*--expect/);

    const det = read("references/determinism.md");
    expect(det).toContain("va same --against");

    const e2e = read("references/e2e.md");
    expect(e2e).toMatch(/va run --repeat 10 -- <command>/);
    expect(e2e).toMatch(/va run --check <id> --repeat 10/);
    expect(e2e).toContain("va run --timeout");
    expect(e2e).toMatch(/--times 3[^\n]*seven times/);
    expect(e2e).toMatch(/On Windows, va terminates the process tree/);

    const mutation = read("references/mutation.md");
    expect(mutation).toContain("./node_modules/.bin/stryker");
    expect(mutation).not.toMatch(/`npx stryker run\b/);
    expect(mutation).toContain("mutmut show");
    expect(mutation).toMatch(/va can-fail --check unit[\s\S]*?--expect/);

    const property = read("references/property.md");
    expect(property).toMatch(/va can-fail --check store-model[^\n]*--expect "AssertionError\.\*get\\\\\("/);

    const verifyChange = read("references/verify-change.md");
    expect(verifyChange).toContain("GEMINI.md");
    expect(verifyChange).toContain(".gemini/skills/");
    expect(verifyChange).toContain("va same --against");
    expect(verifyChange).toContain("va report --base");
    expect(verifyChange).toMatch(/standalone `va formal` checks specs interactively without writing an evidence entry/);
    expect(verifyChange).toMatch(/substantive `\.verify\/checks\.json` check changes/);
    expect(verifyChange).toMatch(/up to 20 files/);

    const repoRules = read("references/repo-rules.md");
    expect(repoRules).toContain("GEMINI.md");
  });
});
