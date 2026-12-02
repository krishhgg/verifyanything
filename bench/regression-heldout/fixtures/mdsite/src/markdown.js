// A small Markdown renderer: headings, paragraphs, lists, quotes, fenced code, links, images, emphasis, inline
// code, rules, and a [[toc]] marker. Everything else is text, and text is always escaped.

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ESC[c]);

/** Links and images: no script URLs, and links to other pages' .md files point at their .html. */
export function safeUrl(url) {
  // Browsers drop control characters and spaces around a URL's scheme before reading it, so check it the same way.
  const scheme = url.replace(/[\u0000-\u0020\u007f]/g, "");
  if (/^(javascript|vbscript|data):/i.test(scheme)) return "#";
  if (!/^[a-z][a-z0-9+.-]*:/i.test(url) && !url.startsWith("#")) return url.replace(/\.md(#|$)/, ".html$1");
  return url;
}

function emphasis(s) {
  s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/\*([^*\s][^*]*)\*/g, "<em>$1</em>");
  // Underscores only make emphasis at word edges, so snake_case_names stay as written.
  s = s.replace(/(^|[^\w])_([^_\s][^_]*)_(?=[^\w]|$)/g, "$1<em>$2</em>");
  return s;
}

function spans(text) {
  let s = escapeHtml(text);
  // Images and links in one pass, set aside, so no later rule ever runs over the HTML they produce.
  const made = [];
  s = s.replace(/(!?)\[([^[\]]*)\]\(([^)\s]+)\)/g, (_, bang, label, url) => {
    made.push(bang ? `<img src="${safeUrl(url)}" alt="${label}">` : `<a href="${safeUrl(url)}">${emphasis(label)}</a>`);
    return `\u0001${made.length - 1}\u0001`;
  });
  return emphasis(s).replace(/\u0001(\d+)\u0001/g, (_, i) => made[Number(i)]);
}

/** Inline Markdown: code spans are taken out first and never formatted further. */
export function inline(text) {
  let out = "";
  let last = 0;
  const re = /`([^`]+)`/g;
  for (let m; (m = re.exec(text)); last = re.lastIndex) out += spans(text.slice(last, m.index)) + `<code>${escapeHtml(m[1])}</code>`;
  return out + spans(text.slice(last));
}

export function slugify(text) {
  const slug = text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, "")
    .trim()
    .replace(/\s+/g, "-");
  return slug || "section";
}

function uniqueId(base, ids) {
  let id = base;
  let n = 0;
  while (ids.has(id)) id = `${base}-${++n}`;
  ids.add(id);
  return id;
}

const TOC = "\u0000toc\u0000";

/** Renders a Markdown document. Returns { html, headings: [{ level, text, id }] }. */
export function render(markdown) {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out = [];
  const headings = [];
  const ids = new Set();
  let para = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    para = [];
  };
  const take = (re) => {
    const items = [];
    while (i < lines.length && re.test(lines[i])) items.push(lines[i++].replace(re, ""));
    return items;
  };
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    let m;
    if ((m = /^```\s*([\w+-]*)\s*$/.exec(line))) {
      flush();
      const body = [];
      for (i++; i < lines.length && !/^```\s*$/.test(lines[i]); i++) body.push(lines[i]);
      i++;
      const cls = m[1] ? ` class="language-${m[1]}"` : "";
      out.push(`<pre><code${cls}>${escapeHtml(body.join("\n"))}</code></pre>`);
    } else if ((m = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line))) {
      flush();
      const level = m[1].length;
      const id = uniqueId(slugify(m[2]), ids);
      headings.push({ level, text: m[2], id });
      out.push(`<h${level} id="${id}">${inline(m[2])}</h${level}>`);
      i++;
    } else if (/^\s*$/.test(line)) {
      flush();
      i++;
    } else if (/^(-{3,}|\*{3,})\s*$/.test(line)) {
      flush();
      out.push("<hr>");
      i++;
    } else if (/^\[\[toc\]\]\s*$/i.test(line)) {
      flush();
      out.push(TOC);
      i++;
    } else if (/^>\s?/.test(line)) {
      flush();
      out.push(`<blockquote>${take(/^>\s?/).map((l) => `<p>${inline(l)}</p>`).join("")}</blockquote>`);
    } else if (/^[-*]\s+/.test(line)) {
      flush();
      out.push(`<ul>${take(/^[-*]\s+/).map((t) => `<li>${inline(t)}</li>`).join("")}</ul>`);
    } else if (/^\d+\.\s+/.test(line)) {
      flush();
      out.push(`<ol>${take(/^\d+\.\s+/).map((t) => `<li>${inline(t)}</li>`).join("")}</ol>`);
    } else {
      para.push(line.trim());
      i++;
    }
  }
  flush();
  const toc = headings.filter((h) => h.level === 2 || h.level === 3);
  const nav = `<nav class="toc"><ul>${toc.map((h) => `<li class="toc-h${h.level}"><a href="#${h.id}">${inline(h.text)}</a></li>`).join("")}</ul></nav>`;
  return { html: out.join("\n").split(TOC).join(nav), headings };
}
