# mdsite

Turn a folder of Markdown files into a small website: one page per file, an index of every page, and an RSS feed. For notes, docs, and blogs you host as plain files.

```bash
npm install -g .            # then, from your site's folder:
mdsite build content _site
mdsite build content _site --base-url https://example.com/ --title "Field notes"
npm test
```

No dependencies. Node 20 or later. Run it from any folder: paths are read relative to where you run it, and mdsite finds its own templates wherever it is installed.

## What you get

- **A page per Markdown file.** `content/posts/hello.md` becomes `_site/posts/hello.html`. Other files, such as images, are copied as they are. Files and folders whose names start with `.` are skipped.
- **`index.html`**: every page, newest first by `date`, then the pages without a date, by title. If `content/index.md` exists, its text goes above the list.
- **`feed.xml`**: an RSS 2.0 feed of the dated pages, newest first, with dates in the RFC 822 form feed readers need (`Wed, 04 Mar 2026 00:00:00 GMT`).
- **`style.css`**: readable on a phone. Long lines in code blocks scroll inside the block; the page itself never scrolls sideways.
- **Same input, same output.** Two builds of the same files are identical byte for byte, so a deploy only uploads what changed.
- **A clean output folder.** Each build empties the output folder first, so a page you deleted disappears from the site. mdsite only empties a folder it made (it leaves a `.mdsite-output` marker) or an empty one; it refuses any other folder, and an output folder that holds the source.

## Front matter

An optional header at the top of a page:

```
---
title: Hello
date: 2026-03-04
draft: true
---
```

`title` defaults to the page's first `#` heading, then to the file name. `date` must be a real date written `YYYY-MM-DD`. Drafts are left out unless you pass `--drafts`. A page with a broken header stops the build with exit code 1 and a message naming the file, so a typo never silently drops a page from the site.

## Markdown

`#` to `######` headings, paragraphs, `-` and `1.` lists, `>` quotes, fenced code blocks with a language, `---` rules, `[links](url)`, `![images](src)`, `**strong**`, `*emphasis*` and `_emphasis_`, and `` `code` ``.

- **Safe text.** Everything you write is shown as text, never run as HTML: `<script>` in a page shows up as the characters `<script>`. Code blocks show their contents exactly.
- **Safe links.** `javascript:`, `vbscript:`, and `data:` links, in any mix of upper and lower case, become `#`.
- **Links between pages.** A link to `guide.md` or `guide.md#install` points at `guide.html` or `guide.html#install`.
- **Heading anchors.** Every heading gets an id from its text (`## Install` gets `id="install"`). Repeated headings get `-1`, `-2`, and so on, so each link lands on its own heading.
- **Table of contents.** A line with only `[[toc]]` becomes a list of links to the page's `##` and `###` headings.
- **Underscores inside words stay.** `snake_case_name` is shown as written; only `_this_` at word edges is emphasis.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Built |
| 1 | A problem in the site, such as broken front matter or an output folder mdsite won't empty |
| 2 | Bad arguments |
