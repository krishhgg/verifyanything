// .syncignore rules, a small subset of .gitignore:
//   name       matches a file or folder with that name at any depth
//   dir/       matches folders only
//   /name      matches at the top of the source folder only
//   a/b        a pattern with a slash in the middle matches from the top too
//   * and ?    match within one path segment; ** matches across segments
//   # comment  and blank lines are skipped

function globToRegExp(glob) {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*" && glob[i + 1] === "*") {
      out += ".*";
      i++;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

function compile(line) {
  let pattern = line;
  let dirOnly = false;
  let anchored = false;
  if (pattern.endsWith("/")) {
    dirOnly = true;
    pattern = pattern.slice(0, -1);
  }
  if (pattern.startsWith("/")) {
    anchored = true;
    pattern = pattern.slice(1);
  } else if (pattern.includes("/")) {
    anchored = true;
  }
  return { line, dirOnly, anchored, re: globToRegExp(pattern) };
}

export function parseIgnore(text) {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map(compile);
}

/** Whether `rel` (a path relative to the folder root, with / separators) is ignored. */
export function isIgnored(rules, rel, isDir) {
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  return rules.some((r) => (!r.dirOnly || isDir) && (r.anchored ? r.re.test(rel) : r.re.test(name)));
}
