import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { BuildError, splitFrontMatter } from "./frontmatter.js";
import { escapeHtml, render } from "./markdown.js";

const TEMPLATES = fileURLToPath(new URL("../templates/", import.meta.url));
/** Marks a folder mdsite made, so it only ever empties its own output. */
const MARKER = ".mdsite-output";

function walk(root, rel = "") {
  const out = [];
  const entries = readdirSync(join(root, rel), { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(root, p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

/** Empties the output folder, but only one that is empty or that mdsite made. */
function prepareOutput(out) {
  if (existsSync(out)) {
    const entries = readdirSync(out);
    if (entries.length && !entries.includes(MARKER)) throw new BuildError(`${out} is not empty and was not made by mdsite; pick an empty folder`);
    for (const name of entries) rmSync(join(out, name), { recursive: true, force: true });
  }
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, MARKER), "");
}

function write(out, rel, text) {
  mkdirSync(dirname(join(out, rel)), { recursive: true });
  writeFileSync(join(out, rel), text);
}

/** The path with every symbolic link resolved, for the part of it that exists. */
function physical(p) {
  const rest = [];
  for (let cur = p; ; cur = dirname(cur)) {
    try {
      return join(realpathSync(cur), ...rest.reverse());
    } catch {
      if (dirname(cur) === cur) return p;
      rest.push(basename(cur));
    }
  }
}

const fill = (template, vars) => template.replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");

/** Newest first; pages without a date after the dated ones; ties by title. */
function byDateThenTitle(a, b) {
  if (a.date !== b.date) {
    if (a.date === null) return 1;
    if (b.date === null) return -1;
    return a.date < b.date ? 1 : -1;
  }
  return a.title.localeCompare(b.title, "en");
}

/** A page path as a URL path: each segment percent-encoded, so "my post.html" becomes "my%20post.html". */
const urlPath = (path) => path.split("/").map(encodeURIComponent).join("/");

const rfc822 = (date) => new Date(`${date}T00:00:00Z`).toUTCString();
const xml = (s) => escapeHtml(s);

/**
 * Builds the site in `src` into `out`. Returns { pages }. Throws BuildError for a problem in the site, with a
 * message that names the file.
 */
export function build(src, out, { drafts = false, baseUrl = "", siteTitle = "Notes" } = {}) {
  src = resolve(src);
  out = resolve(out);
  if (!existsSync(src)) throw new BuildError(`source folder ${src} not found`);
  // Compare real locations, so a link can't hide one folder inside the other.
  const [realSrc, realOut] = [physical(src), physical(out)];
  if (realOut === realSrc || realOut.startsWith(realSrc + sep)) throw new BuildError("the output folder cannot be inside the source folder");
  if (realSrc.startsWith(realOut + sep)) throw new BuildError("the source folder cannot be inside the output folder, which each build empties");
  const page = readFileSync(join(TEMPLATES, "page.html"), "utf8");
  prepareOutput(out);
  const pages = [];
  let intro = "";
  for (const rel of walk(src)) {
    if (!rel.endsWith(".md")) {
      mkdirSync(dirname(join(out, rel)), { recursive: true });
      copyFileSync(join(src, rel), join(out, rel));
      continue;
    }
    const { meta, body } = splitFrontMatter(readFileSync(join(src, rel), "utf8"), rel);
    if (meta.draft && !drafts) continue;
    const { html, headings } = render(body);
    if (rel === "index.md") {
      intro = html;
      continue;
    }
    const title = meta.title || headings.find((h) => h.level === 1)?.text || basename(rel, ".md");
    const path = rel.replace(/\.md$/, ".html");
    const root = "../".repeat(path.split("/").length - 1);
    write(out, path, fill(page, { title: escapeHtml(title), site: escapeHtml(siteTitle), root, content: html }));
    pages.push({ title, date: meta.date ?? null, path });
  }
  pages.sort(byDateThenTitle);
  const list = pages.map((p) => `<li><a href="${escapeHtml(urlPath(p.path))}">${escapeHtml(p.title)}</a>${p.date ? ` <time datetime="${p.date}">${p.date}</time>` : ""}</li>`);
  write(out, "index.html", fill(page, { title: escapeHtml(siteTitle), site: escapeHtml(siteTitle), root: "", content: `${intro}\n<ul class="pages">\n${list.join("\n")}\n</ul>` }));
  const base = baseUrl.replace(/\/?$/, "/");
  const items = pages
    .filter((p) => p.date)
    .map((p) => `  <item>\n    <title>${xml(p.title)}</title>\n    <link>${xml(base + urlPath(p.path))}</link>\n    <guid>${xml(base + urlPath(p.path))}</guid>\n    <pubDate>${rfc822(p.date)}</pubDate>\n  </item>`);
  write(out, "feed.xml", `<?xml version="1.0" encoding="utf-8"?>\n<rss version="2.0">\n<channel>\n  <title>${xml(siteTitle)}</title>\n  <link>${xml(base)}</link>\n  <description>${xml(siteTitle)}</description>\n${items.join("\n")}\n</channel>\n</rss>\n`);
  copyFileSync(join(TEMPLATES, "style.css"), join(out, "style.css"));
  return { pages: pages.length };
}
