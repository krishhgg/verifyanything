export class BuildError extends Error {}

/**
 * Splits "---\ntitle: Hello\ndate: 2026-03-04\ndraft: true\n---\n" off the top of a page. Returns { meta, body }.
 * A broken header stops the build with a message that names the file.
 */
export function splitFrontMatter(text, file) {
  const lines = text.replace(/^﻿/, "").split(/\r?\n/);
  if (lines[0] !== "---") return { meta: { draft: false }, body: text };
  const end = lines.indexOf("---", 1);
  if (end === -1) throw new BuildError(`${file}: the front matter has no closing ---`);
  const meta = {};
  for (const line of lines.slice(1, end)) {
    if (!line.trim()) continue;
    const m = /^([A-Za-z_]\w*):\s*(.*?)\s*$/.exec(line);
    if (!m) throw new BuildError(`${file}: cannot read front matter line "${line}"`);
    meta[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2");
  }
  if (meta.date !== undefined) {
    const d = meta.date;
    const t = /^\d{4}-\d{2}-\d{2}$/.test(d) ? new Date(`${d}T00:00:00Z`) : null;
    const ok = t !== null && !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
    if (!ok) throw new BuildError(`${file}: date must be a real date written YYYY-MM-DD, got "${d}"`);
  }
  if (meta.draft !== undefined && meta.draft !== "true" && meta.draft !== "false") throw new BuildError(`${file}: draft must be true or false, got "${meta.draft}"`);
  meta.draft = meta.draft === "true";
  return { meta, body: lines.slice(end + 1).join("\n") };
}
