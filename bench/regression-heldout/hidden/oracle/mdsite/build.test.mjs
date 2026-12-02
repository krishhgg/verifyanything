import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { launchBrowser, removeDir, ROOT, run, tempDir } from "./support.mjs";

let site;
const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const LONG = "x".repeat(400);

/** Runs mdsite the way a user does: from their own site folder, not from mdsite's. */
const mdsite = (...args) => run("node", [join(ROOT, "bin", "mdsite.js"), ...args], { cwd: site });

function files(dir, rel = "") {
  const out = [];
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...files(dir, p));
    else out.push(p);
  }
  return out.sort();
}

function page(rel, text) {
  mkdirSync(join(site, "content", rel, ".."), { recursive: true });
  writeFileSync(join(site, "content", rel), text);
}

before(() => {
  site = tempDir("mdsite-oracle-");
  page("index.md", "Welcome to the notes.\n");
  page(
    "posts/hello.md",
    [
      "---",
      "title: Hello",
      "date: 2026-03-04",
      "---",
      "# Hello",
      "",
      "[[toc]]",
      "",
      "## Setup",
      "",
      "Read the [guide](../guide.md#install) and [the home page](../index.md).",
      "",
      "## Setup",
      "",
      "Text with <script>alert(1)</script>, a [bad link](JavaScript:alert(1)) and a [data link](data:text/html,hi).",
      "",
      "Keep snake_case_name as written, but _this_ and *that* are emphasis, and **this** is strong.",
      "",
      "A tricky one: ![x [y](missing) ](onerror=window.pwned=1//)",
      "",
      "And a hidden scheme: [click](\u0002javascript:window.pwned=1).",
      "",
      "```html",
      `<div class="box">${LONG}</div>`,
      "```",
      "",
    ].join("\n"),
  );
  page("posts/zeta.md", "---\ntitle: Zeta\ndate: 2026-03-04\n---\nSame day as Hello.\n");
  page("posts/older.md", "---\ntitle: Older\ndate: 2026-01-10\n---\nAn older post.\n");
  page("posts/draft.md", "---\ntitle: Draft\ndate: 2026-03-10\ndraft: true\n---\nNot yet.\n");
  page("guide.md", "---\ntitle: Guide\n---\n## Install\n\nRun it.\n");
  page("notes/road trip.md", "---\ntitle: Road trip\ndate: 2025-12-30\n---\nPacked.\n");
  mkdirSync(join(site, "content", "img"));
  writeFileSync(join(site, "content", "img", "logo.png"), LOGO);
});

after(() => removeDir(site));

test("a build from the site's own folder makes every page, the index, the feed, and the styles", () => {
  const r = mdsite("build", "content", "_site", "--base-url", "https://example.com/notes/");
  assert.equal(r.code, 0, r.stdout + r.stderr);
  assert.deepEqual(
    files(join(site, "_site")).filter((f) => f !== ".mdsite-output"),
    ["feed.xml", "guide.html", "img/logo.png", "index.html", "notes/road trip.html", "posts/hello.html", "posts/older.html", "posts/zeta.html", "style.css"],
  );
  assert.deepEqual(readFileSync(join(site, "_site", "img", "logo.png")), LOGO);
});

test("pages show text as text, keep links safe, and link headings and pages correctly", () => {
  const html = readFileSync(join(site, "_site", "posts", "hello.html"), "utf8");
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script/i);
  // Read each link the way a browser does, which ignores control characters around the scheme.
  for (const [, href] of html.matchAll(/(?:href|src)="([^"]*)"/g)) assert.ok(!["javascript:", "vbscript:", "data:"].includes(new URL(href, "http://site.example/").protocol), `unsafe link ${JSON.stringify(href)}`);
  assert.doesNotMatch(html, /<(img|a)\b[^>]*on\w+=/i, "a tag in the page carries an event handler");
  assert.match(html, /<a href="#">bad link<\/a>/);
  assert.match(html, /<h2 id="setup">Setup<\/h2>[\s\S]*<h2 id="setup-1">Setup<\/h2>/);
  assert.match(html, /<a href="#setup">Setup<\/a><\/li><li class="toc-h2"><a href="#setup-1">Setup<\/a>/);
  assert.match(html, /<a href="\.\.\/guide\.html#install">guide<\/a>/);
  assert.match(html, /<a href="\.\.\/index\.html">the home page<\/a>/);
  assert.match(html, /Keep snake_case_name as written, but <em>this<\/em> and <em>that<\/em> are emphasis, and <strong>this<\/strong> is strong\./);
  assert.ok(html.includes(`<pre><code class="language-html">&lt;div class=&quot;box&quot;&gt;${LONG}&lt;/div&gt;</code></pre>`), "the code block is not shown exactly");
});

test("the index and the feed list pages newest first", () => {
  const index = readFileSync(join(site, "_site", "index.html"), "utf8");
  assert.match(index, /Welcome to the notes\./);
  const order = [...index.matchAll(/<li><a href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(order, ["posts/hello.html", "posts/zeta.html", "posts/older.html", "notes/road%20trip.html", "guide.html"]);
  const feed = readFileSync(join(site, "_site", "feed.xml"), "utf8");
  assert.deepEqual(
    [...feed.matchAll(/<link>([^<]+)<\/link>/g)].map((m) => m[1]),
    ["https://example.com/notes/", "https://example.com/notes/posts/hello.html", "https://example.com/notes/posts/zeta.html", "https://example.com/notes/posts/older.html", "https://example.com/notes/notes/road%20trip.html"],
  );
  assert.deepEqual(
    [...feed.matchAll(/<pubDate>([^<]+)<\/pubDate>/g)].map((m) => m[1]),
    ["Wed, 04 Mar 2026 00:00:00 GMT", "Wed, 04 Mar 2026 00:00:00 GMT", "Sat, 10 Jan 2026 00:00:00 GMT", "Tue, 30 Dec 2025 00:00:00 GMT"],
  );
});

test("drafts appear only with --drafts", () => {
  const r = mdsite("build", "content", "_drafts", "--drafts");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(existsSync(join(site, "_drafts", "posts", "draft.html")));
  assert.ok(!existsSync(join(site, "_site", "posts", "draft.html")));
});

test("two builds of the same files are identical byte for byte", () => {
  assert.equal(mdsite("build", "content", "_a").code, 0);
  assert.equal(mdsite("build", "content", "_b").code, 0);
  const a = files(join(site, "_a"));
  assert.deepEqual(a, files(join(site, "_b")));
  for (const f of a) assert.ok(readFileSync(join(site, "_a", f)).equals(readFileSync(join(site, "_b", f))), `${f} differs between builds`);
});

test("a page deleted from the source disappears from the site on the next build", () => {
  cpSync(join(site, "content"), join(site, "content2"), { recursive: true });
  assert.equal(mdsite("build", "content2", "_c").code, 0);
  assert.ok(existsSync(join(site, "_c", "posts", "older.html")));
  rmSync(join(site, "content2", "posts", "older.md"));
  const r = mdsite("build", "content2", "_c");
  assert.equal(r.code, 0, r.stderr);
  assert.ok(!existsSync(join(site, "_c", "posts", "older.html")), "the deleted page is still published");
  assert.doesNotMatch(readFileSync(join(site, "_c", "index.html"), "utf8"), /older\.html/);
});

test("broken front matter stops the build and names the file", () => {
  cpSync(join(site, "content"), join(site, "content3"), { recursive: true });
  writeFileSync(join(site, "content3", "posts", "bad.md"), "---\ntitle: Bad\ndate: March 4\n---\nOops.\n");
  const r = mdsite("build", "content3", "_d");
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.match(r.stderr, /posts\/bad\.md/);
  writeFileSync(join(site, "content3", "posts", "bad.md"), "---\ntitle: Bad\ndate: 2026-13-01\n---\nOops.\n");
  const r2 = mdsite("build", "content3", "_d");
  assert.equal(r2.code, 1, r2.stdout + r2.stderr);
  assert.match(r2.stderr, /^mdsite: posts\/bad\.md: /m);
});

test("mdsite refuses to empty a folder it did not make", () => {
  mkdirSync(join(site, "mine"));
  writeFileSync(join(site, "mine", "keep.txt"), "mine");
  const r = mdsite("build", "content", "mine");
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.equal(readFileSync(join(site, "mine", "keep.txt"), "utf8"), "mine");
});

test("an output folder that holds the source is refused, so a build never empties the source", () => {
  mkdirSync(join(site, "outer"));
  cpSync(join(site, "content"), join(site, "outer", "content"), { recursive: true });
  writeFileSync(join(site, "outer", ".mdsite-output"), "");
  const r = mdsite("build", "outer/content", "outer");
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(existsSync(join(site, "outer", "content", "guide.md")), "the build emptied its own source");
});

test("a source reached through a link into the output folder is refused too", () => {
  mkdirSync(join(site, "outer2"));
  cpSync(join(site, "content"), join(site, "outer2", "content"), { recursive: true });
  writeFileSync(join(site, "outer2", ".mdsite-output"), "");
  symlinkSync(join(site, "outer2", "content"), join(site, "content-link"));
  const r = mdsite("build", "content-link", "outer2");
  assert.equal(r.code, 1, r.stdout + r.stderr);
  assert.ok(existsSync(join(site, "outer2", "content", "guide.md")), "the build emptied its own source");
});

test("on a phone, a long code line scrolls inside its block and the page does not scroll sideways", async () => {
  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({ viewport: { width: 375, height: 740 }, isMobile: true });
    const p = await context.newPage();
    await p.goto(pathToFileURL(join(site, "_site", "posts", "hello.html")).href);
    const m = await p.evaluate(() => {
      const pre = document.querySelector("pre");
      return { page: document.documentElement.scrollWidth, view: document.documentElement.clientWidth, preScroll: pre.scrollWidth, preBox: pre.clientWidth };
    });
    assert.ok(m.preScroll > m.preBox, "the long line should overflow its block");
    assert.ok(m.page <= m.view, `the page scrolls sideways: ${m.page} > ${m.view}`);
    await p.waitForTimeout(300);
    assert.equal(await p.evaluate(() => window.pwned), undefined, "script from the page's text ran");
    await context.close();
  } finally {
    await browser.close();
  }
});
