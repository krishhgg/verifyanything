"use strict";

const escapeHtml = (s) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** The HTML page for a folder: folders first, then files, each group sorted by name ignoring case. */
function renderListing(urlPath, entries) {
  const sorted = [...entries].sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    const x = a.name.toLowerCase();
    const y = b.name.toLowerCase();
    return x < y ? -1 : x > y ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
  const items = sorted.map((e) => {
    const label = e.dir ? `${e.name}/` : e.name;
    const href = encodeURIComponent(e.name) + (e.dir ? "/" : "");
    const size = e.dir ? "" : ` <span class="size">${e.size} bytes</span>`;
    return `<li><a href="${href}">${escapeHtml(label)}</a>${size}</li>`;
  });
  if (urlPath !== "/") items.unshift(`<li><a href="../">../</a></li>`);
  const title = `Index of ${escapeHtml(urlPath)}`;
  return `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;margin:2rem}li{margin:.25rem 0}.size{color:#666;font-size:.85em}</style></head>
<body><h1>${title}</h1>
<ul>
${items.join("\n")}
</ul>
</body>
</html>
`;
}

module.exports = { renderListing };
