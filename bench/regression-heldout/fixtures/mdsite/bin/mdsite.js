#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { BuildError } from "../src/frontmatter.js";
import { build } from "../src/site.js";

const HELP = `usage: mdsite build <source> <output> [--drafts] [--base-url URL] [--title TEXT]

Turns every .md file under <source> into a page under <output>, plus index.html, feed.xml, and style.css.
Other files (images) are copied as they are.
  --drafts         include pages marked draft: true
  --base-url URL   the site's public address, for links in the feed
  --title TEXT     the site's name (default: Notes)

Exit codes: 0 built, 1 a problem in the site (the message names the file), 2 bad arguments.`;

function main(argv) {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return 0;
  }
  if (argv.includes("--version")) {
    console.log(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version);
    return 0;
  }
  const opts = { drafts: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--drafts") opts.drafts = true;
    else if (a === "--base-url") opts.baseUrl = argv[++i];
    else if (a === "--title") opts.siteTitle = argv[++i];
    else if (a.startsWith("-")) {
      console.error(`mdsite: unknown option ${a}\n\n${HELP}`);
      return 2;
    } else rest.push(a);
  }
  if (rest[0] !== "build" || rest.length !== 3 || (opts.baseUrl === undefined && argv.includes("--base-url"))) {
    console.error(HELP);
    return 2;
  }
  try {
    const { pages } = build(rest[1], rest[2], opts);
    console.log(`built ${pages} page${pages === 1 ? "" : "s"} into ${rest[2]}`);
    return 0;
  } catch (err) {
    if (err instanceof BuildError) {
      console.error(`mdsite: ${err.message}`);
      return 1;
    }
    throw err;
  }
}

process.exitCode = main(process.argv.slice(2));
