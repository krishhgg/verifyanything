import { test } from "node:test";
import assert from "node:assert/strict";
import { render } from "../src/markdown.js";

test("headings get ids and paragraphs get wrapped", () => {
  const { html } = render("# Hello world\n\nSome *text* and `code`.\n");
  assert.equal(html, '<h1 id="hello-world">Hello world</h1>\n<p>Some <em>text</em> and <code>code</code>.</p>');
});

test("links to other pages point at their .html", () => {
  assert.equal(render("[Guide](guide.md)").html, '<p><a href="guide.html">Guide</a></p>');
});

test("lists and fenced code", () => {
  assert.equal(render("- a\n- b\n").html, "<ul><li>a</li><li>b</li></ul>");
  assert.equal(render("```js\nlet x = 1;\n```\n").html, '<pre><code class="language-js">let x = 1;</code></pre>');
});
