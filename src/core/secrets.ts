// Credentials that show up in command lines, output, notes, and text artifacts. The report and the
// artifacts can be pushed to GitHub and pasted into a PR, so they show *** in their place. The logs under
// output/ keep the full text and stay local.
// Each rule scans a value once from where it starts, and a value runs to its end however long it is, so
// masking stays linear even on a megabyte of hyphenated words and never leaves the tail of a long token.

/** A name that says its value is secret: API_TOKEN, db_password, "passphrase", X-Api-Key, AccountKey. */
// pass, auth, and sig count only as a whole word or segment (DB_PASS, "auth", &sig=), not inside bypass or
// author; pwd only after a prefix (DB_PWD), since PWD alone is the working folder. One prefix scan serves
// every word, which keeps the cost per start position as low as a single keyword list.
const SECRET_NAME = String.raw`[A-Za-z0-9_.-]{0,40}(?:token|secret|passw(?:or)?d|passphrase|api[_-]?key|access[_-]?key|account[_-]?key|private[_-]?key|credentials?|authorization|signature|(?<![A-Za-z0-9])(?:pass|auth|sig)(?![a-z])|(?<=[_.-])pwd(?![a-z]))[A-Za-z0-9_.-]{0,40}`;
/** Words that come before the credential in a header value: Authorization: Token abc, X-Api-Key: Bearer abc. */
const SCHEME = String.raw`(?:Bearer|Basic|Token|Digest|Bot|ApiKey|Api-Key|Key|JWT|OAuth|Signature|HMAC|SSWS|GenieKey|Negotiate|NTLM|AWS4-HMAC-SHA256)`;
/** A masked value keeps its quotes, escaped or not, so the text around it still reads as it did. */
const maskValue = (value: string): string => {
  const quote = /^(?:\\["']|["'])/.exec(value)?.[0];
  return quote ? `${quote}***${quote}` : "***";
};
/** A value: quoted, quoted with escaped quotes as inside a JSON string, or a run up to the next space. */
const VALUE = String.raw`\\"(?:[^"\\]|\\[^"])*\\"|\\'(?:[^'\\]|\\[^'])*\\'|"[^"]*"|'[^']*'`;

const SECRETS: [RegExp, string | ((...m: string[]) => string)][] = [
  // A PEM private key, whole or cut off: everything between the markers.
  [/(-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----)(?:[\s\S]{0,65536}?(-----END \2-----)|[A-Za-z0-9+/=\s\\:,-]{0,65536})/g, (_, begin, _kind, end) => `${begin} *** ${end ?? ""}`.trimEnd()],
  // curl -b/--cookie with name=value pairs.
  [/(\s(?:-b|--cookie)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']*=\S*)/g, (_, flag, value) => `${flag}${maskValue(value!)}`],
  [/\b(Bearer|Basic)([ \t]+)[A-Za-z0-9._~+/=-]{4,}/gi, "$1$2***"],
  // curl -u user:password, --user=user:password.
  // A quoted argument keeps its spaces and the other quote, so the password runs to the closing quote.
  [
    /(\s(?:-u|--user|--proxy-user)(?:\s+|=)?)(?:"([^\s:"]{1,128}):[^"]*"|'([^\s:']{1,128}):[^']*'|([^\s:"']{1,128}):[^\s"']+)/g,
    (_, flag, dq, sq, bare) => (dq !== undefined ? `${flag}"${dq}:***"` : sq !== undefined ? `${flag}'${sq}:***'` : `${flag}${bare}:***`),
  ],
  // mysql -pPASSWORD: the password is joined to the flag.
  [/\b((?:mysql|mysqldump|mysqladmin|mysqlimport|mariadb|mariadb-dump)\b[^\n;|&]{0,300}?\s-p)([^\s"']+)/g, "$1***"],
  [new RegExp(String.raw`(--?(?:token|password|passwd|pass|passphrase|secret|api-?key|access-?key|auth-?token)(?:\s+|=))("[^"]*"|'[^']*'|[^\s"']+)`, "gi"), (_, flag, value) => `${flag}${maskValue(value!)}`],
  // A YAML block value (| or >) under a secret key: every indented line after it goes, replaced by one
  // line of ***, so the file still parses.
  [
    new RegExp(String.raw`^([ \t]*)(${SECRET_NAME})([ \t]*:[ \t]*)([|>][+-]?[1-9]?[ \t]*(?:#[^\r\n]*)?)(\r?\n)((?:[ \t]*\r?\n)*)([ \t]+)\S[^\r\n]*(?:\r?\n(?:\7[^\r\n]*|[ \t]*(?=\r?\n)))*`, "gim"),
    (whole, indent, name, sep, block, eol, _blank, inner) => (inner!.length > indent!.length ? `${indent}${name}${sep}${block}${eol}${inner}***` : whole!),
  ],
  // NAME=value and "name": "value". The value runs to the next space unless quoted; a scheme word before
  // it (X-Api-Key: Token abc) goes with it. It is left alone when a rule above already masked it.
  [
    new RegExp(String.raw`\b(${SECRET_NAME})((?:\\?["'])?\s*[=:]\s*)(?!(?:\\?["'])?(?:${SCHEME}[ \t]+)?\*\*\*|[|>][+-]?[1-9]?[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$))(${VALUE}|(?:${SCHEME}[ \t]+)?(?:[^\s"'\\<]|\\(?!["']))+)`, "gi"),
    (_, name, sep, value) => `${name}${sep}${maskValue(value!)}`,
  ],
  // Token formats with a known prefix.
  [
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|hf_[A-Za-z0-9]{30,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}|sk-[A-Za-z0-9_-]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|xapp-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|ya29\.[0-9A-Za-z_-]{20,}|GOCSPX-[0-9A-Za-z_-]{20,}|SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}|dop_v1_[a-f0-9]{64}|shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}|pypi-[A-Za-z0-9_-]{50,}|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+)/g,
    "***",
  ],
  // A Slack or Discord webhook URL is a credential in its path.
  [/\b(https:\/\/(?:hooks\.slack\.com\/services|(?:discord|discordapp)\.com\/api\/webhooks))\/[A-Za-z0-9/_-]{8,}/g, "$1/***"],
];

const SCHEME_START = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)/gi;
/** Characters that end a URL's host: a path, a query, a fragment, or a closing quote. */
const HOST_END = new Set(["/", "?", "#", '"', "'"]);

/**
 * A run of text with no spaces, with the credentials in each URL's userinfo masked: user:password@ and
 * token@. The password can hold @, /, or a quote, so it runs to the last @ before the host. An ssh login
 * with no password names an account, not a secret. One pass over the run, however many URLs it holds.
 */
function maskUrlRun(run: string): string {
  const n = run.length;
  // For each position, the next @ that ends a userinfo: one with no other @ before the host ends.
  const nextAt = new Int32Array(n + 1).fill(-1);
  const nextColon = new Int32Array(n + 1).fill(-1);
  const nextSlash = new Int32Array(n + 1).fill(-1);
  let afterIsAt = false;
  for (let i = n - 1; i >= 0; i--) {
    const c = run[i]!;
    nextAt[i] = c === "@" && !afterIsAt ? i : nextAt[i + 1]!;
    nextColon[i] = c === ":" ? i : nextColon[i + 1]!;
    nextSlash[i] = c === "/" ? i : nextSlash[i + 1]!;
    if (c === "@") afterIsAt = true;
    else if (HOST_END.has(c)) afterIsAt = false;
  }
  let out = "";
  let done = 0;
  for (const m of run.matchAll(SCHEME_START)) {
    const start = m.index + m[0].length;
    if (start < done) continue;
    const at = nextAt[start]!;
    if (at === -1) break;
    if (at === start) continue;
    const colon = nextColon[start]!;
    const slash = nextSlash[start]!;
    const password = colon !== -1 && colon < at && (slash === -1 || slash > colon);
    const token = (colon === -1 || colon > at) && (slash === -1 || slash > at) && !/^(?:git\+)?ssh:\/\/$/i.test(m[0]);
    if (!password && !token) continue;
    out += run.slice(done, start) + "***";
    done = at;
  }
  return done ? out + run.slice(done) : run;
}

// Headers whose whole value is a credential. The quote before the name, if any, is captured.
const AUTH_HEAD = /(["']?)\b(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*/gi;
const COOKIE_HEAD = /(["']?)\b(?:set-)?cookie["']?[ \t]*[:=][ \t]*/gi;

/**
 * Masks the value after each header `head` finds. The value runs to the end of the line, to the quote that
 * opened the header (curl -H "Cookie: ..."), or to a < that starts markup. A quoted value keeps its quotes,
 * and with keepScheme, the scheme word before it (Token, Digest) stays. One pass over the text.
 */
function maskHeader(text: string, head: RegExp, keepScheme: boolean): string {
  const n = text.length;
  const lineEnd = (c: string): boolean => c === "\n" || c === "\r";
  let out = "";
  let done = 0;
  head.lastIndex = 0;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    const delim = m[1] ?? "";
    let start = m.index + m[0].length;
    let open = "";
    let end = start;
    if (text[start] === '"' || text[start] === "'") {
      open = text[start]!;
      start++;
      end = start;
      while (end < n && text[end] !== open && !lineEnd(text[end]!)) end++;
    } else {
      while (end < n && !lineEnd(text[end]!) && text[end] !== "<" && text[end] !== delim) end++;
    }
    const value = text.slice(start, end);
    const scheme = keepScheme ? (/^[A-Za-z][A-Za-z0-9-]{0,30}[ \t]+/.exec(value)?.[0] ?? "") : "";
    head.lastIndex = Math.max(end, m.index + 1);
    if (!value.slice(scheme.length).trim() || value.slice(scheme.length).startsWith("***")) continue;
    out += text.slice(done, start) + scheme + "***";
    done = end;
  }
  return done ? out + text.slice(done) : text;
}

/** The text with credentials replaced by ***. */
export function maskSecrets(s: string): string {
  let out = s.replace(/[^\s<>]+/g, (run) => (run.includes("://") ? maskUrlRun(run) : run));
  out = maskHeader(maskHeader(out, AUTH_HEAD, true), COOKIE_HEAD, false);
  for (const [re, by] of SECRETS) out = out.replace(re, by as (substring: string, ...args: string[]) => string);
  return out;
}

/** A JSON member or header name whose whole value is a credential. */
const WHOLE_SECRET_NAME = new RegExp(String.raw`^(?:${SECRET_NAME}|(?:set-)?cookies?)$`, "i");

/**
 * JSON text with credentials masked in place: the value of a member whose key names a secret becomes
 * "***", and every other string is decoded, masked as text, and encoded again. Everything else, numbers
 * and spacing included, stays byte for byte. Masking decoded strings reaches values behind escaped
 * quotes, as in an asciinema recording. Pass text that parses as JSON or JSON lines.
 */
/** Header names whose value is a credential, as HTTP archives and traces list headers: {"name": ..., "value": ...}. */
const SECRET_HEADER = String.raw`(?:${SECRET_NAME}|(?:set-)?cookies?)`;
const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
/** A flat JSON object, as HTTP archives and traces list each header: {"name": ..., "value": ..., ...}. */
const FLAT_OBJECT = /\{[^{}]*\}/g;
const SECRET_HEADER_NAME = new RegExp(String.raw`"name"\s*:\s*"${SECRET_HEADER}"`, "i");
const VALUE_MEMBER = new RegExp(String.raw`("value"\s*:\s*)${STRING}`, "g");

export function maskJsonText(text: string): string {
  const literal = (lit: string): string => {
    const decoded = JSON.parse(lit) as string;
    const masked = maskSecrets(decoded);
    return masked === decoded ? lit : JSON.stringify(masked);
  };
  // A header object's value goes when its name is a secret one, whatever members sit between them.
  const pairs = text.replace(FLAT_OBJECT, (obj) => (SECRET_HEADER_NAME.test(obj) ? obj.replace(VALUE_MEMBER, '$1"***"') : obj));
  return pairs.replace(/("(?:[^"\\]|\\.)*")(?:(\s*:\s*)("(?:[^"\\]|\\.)*"|-?\d[\d.eE+-]*))?/g, (_, lit: string, sep?: string, value?: string) => {
    if (sep === undefined || value === undefined) return literal(lit);
    if (WHOLE_SECRET_NAME.test(JSON.parse(lit) as string)) return `${lit}${sep}"***"`;
    return `${lit}${sep}${value.startsWith('"') ? literal(value) : value}`;
  });
}
