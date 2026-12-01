// Minimal glob matcher for repo-relative POSIX paths.
// Supports `**`, `*`, `?`, `{a,b}` and character classes like `[abc]`.

const cache = new Map<string, RegExp>();

export function globToRegExp(glob: string): RegExp {
  const cached = cache.get(glob);
  if (cached) return cached;
  let re = "";
  let i = 0;
  let braceDepth = 0;
  while (i < glob.length) {
    const c = glob[i]!;
    if (c === "*") {
      if (glob[i + 1] === "*") {
        // `**/` matches zero or more directories; a trailing `**` matches everything.
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (c === "?") {
      re += "[^/]";
      i += 1;
    } else if (c === "{") {
      braceDepth += 1;
      re += "(?:";
      i += 1;
    } else if (c === "}" && braceDepth > 0) {
      braceDepth -= 1;
      re += ")";
      i += 1;
    } else if (c === "," && braceDepth > 0) {
      re += "|";
      i += 1;
    } else if (c === "[") {
      const end = glob.indexOf("]", i + 1);
      if (end === -1) {
        re += "\\[";
        i += 1;
      } else {
        re += glob.slice(i, end + 1);
        i = end + 1;
      }
    } else {
      re += c.replace(/[.+^$()|\\]/g, "\\$&");
      i += 1;
    }
  }
  const compiled = new RegExp(`^${re}$`);
  cache.set(glob, compiled);
  return compiled;
}

/** A pattern without a slash matches the basename anywhere, like .gitignore. A pattern ending in `/` matches everything under it. */
export function matchesGlob(path: string, pattern: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  let p = pattern.replace(/^\.\//, "");
  if (p.endsWith("/")) p += "**";
  if (!p.includes("/")) {
    const base = normalized.slice(normalized.lastIndexOf("/") + 1);
    return globToRegExp(p).test(base) || globToRegExp(p).test(normalized);
  }
  return globToRegExp(p).test(normalized);
}

export function matchesAny(path: string, patterns: readonly string[]): boolean {
  return patterns.some((p) => matchesGlob(path, p));
}
