// Credentials that show up in command lines, output, notes, and text artifacts. The report and the
// artifacts can be pushed to GitHub and pasted into a PR, so they show *** in their place. The logs under
// output/ keep the full text and stay local.
//
// Every rule finds spans: the characters of a credential's value. Names, quotes, brackets, scheme words,
// and the rest of the line stay as they were, so a masked line reads as it did and JSON still parses.
// Masking covers common formats, not every one, so the publish plan names each artifact it pushes
// unchanged and the person decides. Each rule scans forward from where its last match ended, so masking
// stays linear even on a megabyte of text built to make a rule rescan.

/** Characters [start, end) of a text that hold a credential, replaced by `by` (default ***). */
export interface Span {
  start: number;
  end: number;
  by?: string;
}

// ---------------------------------------------------------------------------------------------------
// Names

/** Words that make a name secret wherever they sit in it: db_password, X-Api-Key, clientSecret, and session ids such as JSESSIONID. */
const STRONG = new Set(["token", "secret", "password", "passwd", "passphrase", "credential", "credentials", "authorization", "signature", "cookie", "cookies", "bearer", "apikey", "accesskey", "privatekey", "secretkey", "sessionid", "jsessionid", "phpsessid", "sessid"]);
/** The same words run into another word, as in GITHUBTOKEN, dbpassword, or xapikey. */
const GLUED = ["password", "passwd", "passphrase", "token", "secret", "apikey", "accesskey", "privatekey", "secretkey", "credentials", "credential"];
/**
 * Short words that are secret only as the last part of a longer name (DB_PASS, X-Auth, &sig=, connect.sid)
 * or where the text leaves no doubt: a quoted name, an = sign, or a quoted value. Alone they are also Go's
 * "--- PASS:", an npm script "auth:e2e", or the shell's PWD.
 */
const WEAK = new Set(["pass", "pwd", "auth", "sig", "sid"]);
/** A last word that makes the name about a credential, not the credential: token_type, password_hint. */
const NOT_SECRET_LAST = new Set(
  (
    "count counts limit limits type types length len size budget ttl expiry expires expiration expire expired lifetime endpoint endpoints " +
    "url urls uri uris path paths file files dir name names env id ids index idx offset position pos prefix suffix version format header " +
    "field fields param params policy rotation age enabled required set present provided used mode kind hint label description desc " +
    "placeholder regex pattern min max store manager provider source ref arn location method methods scheme algorithm algorithms alg " +
    "supported values valid validity strength changed stdin prompt command cmd helper chars characters lowercase uppercase digits symbols " +
    "complexity history attempts retries timeout interval at date time timestamp created updated rotated status state error errors " +
    "message msg flow grant secure httponly samesite domain issuer audience scope scopes claims schema template var variable bucket " +
    "region server host hostname port protocol user username login email"
  ).split(" "),
);
/** A first word that makes the name a switch or a question about a credential: use_token, has_password. */
const BOOLEAN_FIRST = new Set("no has is use uses show hide require requires allow allows enable disable skip should can with without need needs ask include exclude".split(" "));
/** Words after the secret word that still name its value: client-key-data, api_key_value. */
const VALUE_TAIL = new Set("data value b64 base64 pem hex raw string str text material bytes content".split(" "));
/** Keys that are not credentials: primary_key, public_key, cache_key. A key with any other word before it is: MASTER_KEY, APP_KEY. */
const KEY_NOT_SECRET = new Set(
  (
    "public pub primary foreign sort partition hash range cache idempotency dedup dedupe deduplication routing lookup unique composite row " +
    "object group map i18n translation message msg shard sharding cluster distribution index sequence natural surrogate candidate alternate " +
    "parameter param query dictionary " +
    "order react list dict s3 file path config setting settings env feature flag event metric label tag column field attribute attr property " +
    "prop json yaml redis entity record item resource kms hot short shortcut keyboard music sort"
  ).split(" "),
);
/** All-caps words that end in PASS or PWD but are not a password: BYPASS, and the shell's OLDPWD. */
const NOT_PASS = new Set(["BYPASS", "COMPASS", "SURPASS", "TRESPASS", "OVERPASS", "UNDERPASS", "IMPASS", "OLDPWD"]);

const wordCache = new Map<string, { lower: string[]; raw: string[] }>();

/** A name's words, lowercased: X-Api-Key, xApiKey, and X_API_KEY all give x, api, key. */
function words(name: string): { lower: string[]; raw: string[] } {
  const known = wordCache.get(name);
  if (known) return known;
  const raw = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean);
  const result = { raw, lower: raw.map((w) => w.toLowerCase()) };
  if (wordCache.size > 20_000) wordCache.clear();
  wordCache.set(name, result);
  return result;
}

/** How a name reads: 0, not a credential's; 1, a credential's; 2, credentials' in the plural (secrets, api_keys), which a number under it counts. */
type NameKind = 0 | 1 | 2;

const nameCache = new Map<string, NameKind>();

/**
 * How a name reads (see NameKind). `loose` lets a short word such as pass or auth count on its own: the
 * text leaves no doubt it is a name, as a quoted name, an = sign, or a JSON key does.
 */
function nameKind(name: string, loose = false): NameKind {
  const key = `${loose ? 1 : 0}${name}`;
  const known = nameCache.get(key);
  if (known !== undefined) return known;
  const result = judgeName(name, loose);
  if (nameCache.size > 20_000) nameCache.clear();
  nameCache.set(key, result);
  return result;
}

/** Whether a name says its value is a credential, or its values are. See nameKind for `loose`. */
export function secretName(name: string, loose = false): boolean {
  return nameKind(name, loose) !== 0;
}

/** Whether a word names a credential: as itself, or with a qualifier before it for key. */
function credentialWord(w: string, i: number, lower: string[], tail: boolean): boolean {
  if (STRONG.has(w)) return true;
  if (w === "key" && i > 0 && tail && !KEY_NOT_SECRET.has(lower[i - 1]!)) return true;
  return GLUED.some((g) => w.length > g.length && w.endsWith(g));
}

function judgeName(name: string, loose: boolean): NameKind {
  const all = words(name);
  // A number on its own at the end names one of several: API_KEY_1, DB_PASS_2.
  let n = all.lower.length;
  while (n > 1 && /^\d+$/.test(all.lower[n - 1]!)) n--;
  const lower = all.lower.slice(0, n);
  const raw = all.raw.slice(0, n);
  if (!n || n > 12) return 0;
  if (n > 1 && BOOLEAN_FIRST.has(lower[0]!)) return 0;
  // A session id: session_id, sessionId, ASP.NET_SessionId.
  for (let i = 0; i + 1 < n; i++) if (lower[i] === "session" && lower[i + 1] === "id" && lower.slice(i + 2).every((t) => VALUE_TAIL.has(t))) return 1;
  if (n > 1 && NOT_SECRET_LAST.has(lower[n - 1]!)) return 0;
  let plural = false;
  for (let i = 0; i < n; i++) {
    // A number on the end names one of several: PASSWORD1, apiKey2.
    const w = lower[i]!.replace(/(?<=[a-z])\d+$/, "");
    const tail = lower.slice(i + 1).every((t) => VALUE_TAIL.has(t));
    if (credentialWord(w, i, lower, tail)) return 1;
    // An npm script (test:auth) or a path (/api/auth) is not a credential's name.
    if (WEAK.has(w) && tail && (n > 1 || loose) && name !== "PWD" && !/[:/]/.test(name)) return 1;
    const r = raw[i]!.replace(/(?<=[A-Z])\d+$/, "");
    if (/^[A-Z0-9]{5,}$/.test(r) && (r.endsWith("PASS") || r.endsWith("PWD")) && !NOT_PASS.has(r) && tail) return 1;
    // secrets, TOKENS, passwords, apiKeys.
    if (w.length > 3 && w.endsWith("s") && !w.endsWith("ss") && credentialWord(w.slice(0, -1), i, lower, tail)) plural = true;
  }
  return plural ? 2 : 0;
}

/** A list item under a plural name that is itself a credential's name, as a compose file lists them: secrets: [db_password]. */
function namesASecret(v: string): boolean {
  return /^[a-z][a-z0-9]*(?:[_.-][a-z0-9]+)+$/.test(v) && secretName(v, true);
}

// ---------------------------------------------------------------------------------------------------
// Values

/** Words before the credential in a header or value: Authorization: Token abc, X-Api-Key: Bearer abc. */
const SCHEMES = new Set(["bearer", "basic", "token", "digest", "bot", "apikey", "api-key", "key", "jwt", "oauth", "signature", "hmac", "ssws", "geniekey", "negotiate", "ntlm", "aws4-hmac-sha256"]);
/**
 * A value that names where a credential comes from, or stands in for one, not the credential: $TOKEN,
 * ${{ secrets.X }}, %PASS%, <token>, ***, Rails' [FILTERED], Terraform's (sensitive value).
 */
const REFERENCE = /^(?:\$[A-Za-z_][A-Za-z0-9_]*|\$\{[^{}]*\}|\$\([^()]*\)|\$?\{\{[^{}]*\}\}|%[A-Za-z_]+%|<[^<>]*>?|\*+|\[(?:FILTERED|REDACTED|MASKED|HIDDEN)\]|REDACTED|FILTERED|\((?:sensitive(?: value)?|known after apply)\)?)$/;
/** Literals that hold no credential, in JSON, YAML, and code. */
const LITERAL = /^(?:true|false|null|nil|none|undefined|yes|no|on|off)$/i;

const isSpace = (c: string | undefined): boolean => c === " " || c === "\t";
const isEol = (c: string | undefined): boolean => c === undefined || c === "\n" || c === "\r";

/**
 * The end of an unquoted value: the next space, quote, or <, as in a shell command. In a query string or
 * a connection string (`list`), & and ; end it too. A backslash before a quote ends it, as inside a JSON
 * string. Punctuation at the very end (a comma, a period, a closing bracket) reads as the end of the
 * sentence or the structure around the value, so it stays.
 */
function bareEnd(text: string, p: number, list = false): number {
  let e = p;
  const n = text.length;
  while (e < n) {
    const c = text.charCodeAt(e);
    if (c === 92) {
      // A backslash: before a quote or a space it ends the value; before anything else it is part of it.
      const next = text.charCodeAt(e + 1);
      if (next !== next || next === 34 || next === 39 || next <= 32) break;
      e += 2;
      continue;
    }
    // Space and control characters, " ' ` <, and & ; in a list.
    if (c <= 32 || c === 34 || c === 39 || c === 96 || c === 60 || (list && (c === 38 || c === 59))) break;
    e++;
  }
  e = Math.min(e, n);
  // , . ) ] } :
  for (let c = text.charCodeAt(e - 1); e > p && (c === 44 || c === 46 || c === 41 || c === 93 || c === 125 || c === 58); c = text.charCodeAt(e - 1)) e--;
  return e;
}

/**
 * A quoted value starting at p: "...", '...', or \"...\" inside a JSON string. Returns the inner
 * characters and where the value ends. A value not closed on its line runs to the end of the line. With
 * `across`, a "..." or '...' value, as a shell argument can, may run on to a closing quote on a later line
 * within 4 KB; a search that finds none is not repeated over the text it covered, so it stays linear.
 */
function quotedAt(text: string, p: number, across?: { scannedTo: number }): { start: number; end: number; after: number } | undefined {
  const n = text.length;
  if (text[p] === "\\" && (text[p + 1] === '"' || text[p + 1] === "'")) {
    const close = `\\${text[p + 1]}`;
    const start = p + 2;
    let e = start;
    while (e < n && !isEol(text[e]) && !text.startsWith(close, e)) e++;
    return { start, end: e, after: text.startsWith(close, e) ? e + 2 : e };
  }
  const q = text[p];
  if (q !== '"' && q !== "'" && q !== "`") return undefined;
  const start = p + 1;
  let e = start;
  while (e < n && text[e] !== q && !isEol(text[e])) e += text[e] === "\\" && text[e + 1] !== "\n" ? 2 : 1;
  e = Math.min(e, n);
  if (across && q !== "`" && e < n && text[e] !== q && p >= across.scannedTo) {
    const limit = Math.min(n, p + 4096);
    let f = e;
    while (f < limit && text[f] !== q) f += text[f] === "\\" ? 2 : 1;
    if (f < limit) return { start, end: f, after: f + 1 };
    across.scannedTo = limit;
  }
  return { start, end: e, after: text[e] === q ? e + 1 : e };
}

/**
 * Adds a span for [start, end) unless it is empty, a reference, or already masked. An unquoted true,
 * false, or null is a literal, not a credential; a quoted one is a string like any other.
 */
function addValue(spans: Span[], text: string, start: number, end: number, quoted = false): void {
  const v = text.slice(start, end);
  if (!v.trim() || REFERENCE.test(v.trim()) || (!quoted && LITERAL.test(v.trim()))) return;
  spans.push({ start, end });
}

/** Where a structure that opens at p ([ or {) closes, or -1. Quotes are skipped. Stops at `limit`, or with `oneLine` at the line's end. */
function closeOf(text: string, p: number, limit: number, oneLine = false): number {
  const stack: string[] = [];
  const n = Math.min(text.length, limit);
  for (let i = p; i < n; i++) {
    const c = text[i]!;
    if (oneLine && (c === "\n" || c === "\r")) return -1;
    if (c === "[" || c === "{") stack.push(c === "[" ? "]" : "}");
    else if (c === "]" || c === "}") {
      if (stack.pop() !== c) return -1;
      if (!stack.length) return i;
    } else if (c === '"' || c === "'") {
      const q = quotedAt(text, i)!;
      if (q.after === q.end) return -1;
      i = q.after - 1;
    }
  }
  return -1;
}

/**
 * Masks every value inside a list or object that sits under a secret name: each quoted string and each
 * unquoted word that is not a key. Keys, brackets, commas, and true/false/null stay, so the structure
 * still parses.
 */
function structureValues(text: string, from: number, to: number, spans: Span[], names = false): void {
  let i = from;
  // With `names`, only the list's own items may name a secret: not a value inside a nested list or object,
  // and not a value after a key. depth counts the brackets open inside the list.
  let depth = 0;
  let afterKey = false;
  while (i < to) {
    const c = text[i]!;
    if (c === '"' || c === "'") {
      const q = quotedAt(text, i)!;
      const after = Math.min(q.after, to);
      // A quoted string followed by a colon is a key, with or without a space after it, as compact JSON writes it.
      if (!/^[ \t]*(?::(?![:/])|=>|=)/.test(text.slice(after, after + 4))) addValue(spans, text, q.start, Math.min(q.end, to), true);
      else afterKey = true;
      i = Math.max(after, i + 1);
      continue;
    }
    // The colon after a key is structure, never the start of a value.
    if (/[\s,[\]{}()=>:]/.test(c)) {
      if (c === "[" || c === "{" || c === "(") depth++;
      else if ((c === "]" || c === "}" || c === ")") && depth > 0) depth--;
      if (c === "," || c === "]" || c === "}") afterKey = false;
      i++;
      continue;
    }
    let e = i;
    while (e < to && !/[\s,[\]{}()"']/.test(text[e]!)) e++;
    let word = e;
    // A word followed by ": " or "=" is a key.
    if (text[e - 1] === ":" && /[\s"'[{]/.test(text[e] ?? " ")) word = -1;
    else if (/^[ \t]*(?:=>|=|:[ \t])/.test(text.slice(e, e + 3))) word = -1;
    // A number becomes "***", so JSON with a number under a secret key still parses.
    if (word !== -1 && /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text.slice(i, e))) spans.push({ start: i, end: e, by: '"***"' });
    else if (word !== -1 && !(names && depth === 0 && !afterKey && namesASecret(text.slice(i, e)))) addValue(spans, text, i, e);
    if (word === -1) afterKey = true;
    i = e;
  }
}

// ---------------------------------------------------------------------------------------------------
// Rules on text

/**
 * A name and the separator after it: NAME=value, "name": value, name: value, :name => value, $name = value,
 * Ruby's @name = value and @@name = value, and a subscript such as os.environ["NAME"] = value.
 * A quoted name may hold spaces or dashes. The value is read by code, not by this pattern.
 */
const NAME_SEP = /(?<![A-Za-z0-9_.$@/-])(?:(\\?["'`])([^"'`\\\n]{1,80})\1\]?|(:|\$|@@?)?([A-Za-z0-9_][A-Za-z0-9_.-]{0,79}))[ \t]*(=>|:=|=(?![=~])|:(?![:/]))[ \t]*/g;

/**
 * Whether a name at p starts a line or follows structure ({ [ ( , ; | # > or a YAML dash) rather than a
 * word, as in "invalid token: expired". Only the spaces before p are read.
 */
function structuralAt(text: string, p: number): boolean {
  let b = p - 1;
  while (b >= 0 && isSpace(text[b])) b--;
  return b < 0 || text[b] === "\n" || text[b] === "\r" || "{[(,;|#>-".includes(text[b]!);
}

/** The column of position p on its line. */
function columnOf(text: string, p: number): number {
  let s = p;
  while (s > 0 && text[s - 1] !== "\n") s--;
  return p - s;
}

/** Words before a lone name that do not make a credential's name with it: "the key: F5". */
const NOT_A_NAME = new Set("a an the this that these those your my our their its his her which what each every any no one new old same other primary public".split(" "));

/** Whether an unquoted word after "name:" in a sentence looks like a credential rather than a word: hunter2, not "expired". */
const looksLikeCredential = (v: string): boolean => /\d/.test(v) || /[^A-Za-z]/.test(v) || v.length >= 20;

/** The end of the line holding position p. */
function lineEnd(text: string, p: number): number {
  let e = p;
  while (e < text.length && text[e] !== "\n") e++;
  return e > p && text[e - 1] === "\r" ? e - 1 : e;
}

/**
 * The lines indented deeper than `indent` that follow the line ending at `eol`, as [start, end) of the
 * block, skipping blank lines in between. Undefined when the next non-blank line is not deeper.
 */
function deeperBlock(text: string, eol: number, indent: number): { start: number; end: number; inner: string } | undefined {
  let p = eol;
  if (text[p] === "\r") p++;
  if (text[p] !== "\n") return undefined;
  p++;
  const blockStart = p;
  let first = -1;
  let inner = "";
  let end = p;
  while (p < text.length) {
    let q = p;
    while (isSpace(text[q])) q++;
    const e = lineEnd(text, p);
    if (q >= e) {
      // A blank line: part of the block only if a deeper line follows.
      p = e + (text[e] === "\r" ? 2 : 1);
      continue;
    }
    if (q - p <= indent) break;
    if (first === -1) {
      first = q;
      inner = text.slice(p, q);
    }
    end = e;
    p = e + (text[e] === "\r" ? 2 : 1);
  }
  if (first === -1) return undefined;
  return { start: blockStart, end, inner };
}

/** What may follow "name:" on its line before a YAML block: a | or > indicator, or a comment. */
const BLOCK_REST = /(?:[|>][+-]?[1-9]?[+-]?)?[ \t]*(?:#[^\n]*)?(?=\r?\n|$)/y;

/** What may follow a quoted value for its closing quote to end it: the line's end, a separator, a closing bracket or tag, or a comment. */
const AFTER_QUOTED = /[ \t]*(?:[\r\n,;)\]}>#]|\/[/*>]|$)/y;

/** The end of the line holding p, before the spaces that end it. */
function restEnd(text: string, p: number): number {
  let e = lineEnd(text, p);
  while (e > p && isSpace(text[e - 1])) e--;
  return e;
}

/**
 * Where a value ends that sits inside a string opened by quote q, as -H "X-Api-Key: abc" or a JSON string
 * holding DB_PASSWORD=x npm test: the quote that closes the string, or the end of the line.
 */
function stringCloseAt(text: string, p: number, q: string, escaped: boolean): number {
  // The scan stops at the quote or the line end, whichever comes first, so many short strings on one line stay linear.
  let i = p;
  for (; i < text.length && !isEol(text[i]); i++) {
    if (escaped) {
      if (text[i] === "\\" && text[i + 1] === q) return i;
    } else if (text[i] === "\\") {
      if (isEol(text[i + 1])) break;
      i++;
    } else if (text[i] === q) {
      // A doubled quote is a quote inside the string, as CSV, SQL, and YAML write one: "password=Some(""x"")".
      if (text[i + 1] === q) i++;
      else return i;
    }
  }
  return i;
}

/** Whether a character after a closing quote ends the word: space, the line end, or a closing mark. */
const closesWord = (c: string | undefined): boolean => isEol(c) || isSpace(c) || ",;)]}>".includes(c!);

/** Whether a reference or a literal at [p, e) is the whole value: only space, a comment, or a closing mark follows it on the line. */
function wholeValue(text: string, e: number): boolean {
  AFTER_QUOTED.lastIndex = e;
  return AFTER_QUOTED.test(text);
}

/** A quote, a backtick, or a bracket that opens a call or a literal: what a value in code has and a sentence does not. An apostrophe inside a word (don't) is prose. */
const CODE_AFTER = /["`([{]|(?<![A-Za-z])'|'(?![A-Za-z])/;

/** A reference that names no credential, read before the rest of the line: ${{ secrets.X }}, ${X:-}, (sensitive value), <your token>. */
const LEADING_REFERENCE = /^(?:\$?\{\{[^{}\n]*\}\}|\$\{[^{}\n]*\}|\([^()\n]*\)|<[^<>\n]*>)/;

/** A Kubernetes Secret, in YAML or JSON: every value under its data and stringData is a credential, whatever its key. */
const K8S_SECRET = /(?:^|[\s{,])["']?kind["']?[ \t]*:[ \t]*["']?Secret["']?(?=[\s,}]|$)/m;

/**
 * NAME=value, name: value, and their quoted, structured, and YAML block forms. A value ends where its
 * syntax ends it for certain: a closing quote followed by a separator, a closing bracket, a query string's
 * & or ;, or the quote that closes a string holding the name. Any other value (a bare word, a type and
 * then = value, a wrapper, a call, a concatenation) runs to the end of the line: masking never parses a
 * type or a wrapper, so it cannot stop short of the credential.
 */
function nameSpans(text: string, spans: Span[], secretDoc = K8S_SECRET.test(text)): void {
  const re = NAME_SEP;
  re.lastIndex = 0;
  // A list or object closes on its line, or, when its bracket ends the line (pretty-printed JSON or YAML),
  // within 64 KB. A scan across lines that found no close is not repeated over the text it covered, so
  // many unclosed brackets stay linear.
  let scannedTo = -1;
  const quotes = { scannedTo: -1 };
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const quoted = m[1] !== undefined;
    const name = (m[2] ?? m[4])!;
    const sep = m[5]!;
    let p = m.index + m[0].length;
    // Pretty-printed JSON can put the value on the next line: "password":\n "x".
    if (quoted && isEol(text[p])) {
      let q = p;
      while (q < text.length && q - p < 256 && /\s/.test(text[q]!)) q++;
      if (text[q] === '"' || text[q] === "[" || text[q] === "{") p = q;
    }
    const c = text[p];
    const valueQuoted = c === '"' || c === "'" || c === "`" || (c === "\\" && (text[p + 1] === '"' || text[p + 1] === "'"));
    const loose = quoted || sep !== ":" || valueQuoted;
    let structural = structuralAt(text, m.index);
    let nameStart = m.index;
    // "API key: x" and "Secret key: x": a word before a lone name can make it a credential's name.
    let phrase = false;
    let kind = nameKind(name, loose) || (secretDoc && (name === "data" || name === "stringData") ? 1 : 0);
    if (!kind) {
      // Only in prose form, with a space after the colon: auth:e2e is an npm script.
      const before = quoted || m[3] || !/:[ \t]+$/.test(m[0]) ? undefined : /(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9]{0,30})[ \t]$/.exec(text.slice(Math.max(0, m.index - 33), m.index));
      if (!before || NOT_A_NAME.has(before[1]!.toLowerCase())) continue;
      kind = nameKind(`${before[1]} ${name}`, loose);
      if (!kind) continue;
      phrase = true;
      nameStart = m.index - before[1]!.length - 1;
      structural = structuralAt(text, nameStart);
    }
    if (valueQuoted) {
      const q = quotedAt(text, p, quotes)!;
      AFTER_QUOTED.lastIndex = q.after;
      if (q.after > q.end && AFTER_QUOTED.test(text)) {
        addValue(spans, text, q.start, q.end, true);
        re.lastIndex = Math.max(q.after, p);
        continue;
      }
      // More follows the literal on its line ("a" + "b", "x".to_string(), "a" if x else "b"), or it never
      // closes: the rest of the line goes.
      const end = restEnd(text, Math.max(q.after, p));
      spans.push({ start: p, end });
      re.lastIndex = Math.max(end, p + 1);
      continue;
    }
    if (c === "[" || (c === "{" && text[p + 1] !== "{")) {
      let w = p + 1;
      while (isSpace(text[w])) w++;
      const multiline = isEol(text[w]);
      let close = -1;
      if (!multiline) close = closeOf(text, p, text.length, true);
      else if (p >= scannedTo) {
        const limit = Math.min(text.length, p + 65_536);
        close = closeOf(text, p, limit);
        if (close === -1) scannedTo = limit;
      }
      if (close === -1) {
        const e = lineEnd(text, p);
        structureValues(text, p + 1, e, spans);
        re.lastIndex = Math.max(e, p);
      } else if (!/^(?:[\s,;)\]}]|$)/.test(text.slice(close + 1, close + 2))) {
        // More follows the brackets ([]byte("x"), [x].join("")): the rest of the line goes.
        const end = restEnd(text, close + 1);
        spans.push({ start: p, end });
        re.lastIndex = Math.max(end, p + 1);
      } else {
        structureValues(text, p + 1, close, spans, kind === 2 && c === "[");
        re.lastIndex = close + 1;
      }
      continue;
    }
    if (sep === ":" && structural) {
      // A YAML block (| or >) or a nested block under the name: every deeper line goes.
      BLOCK_REST.lastIndex = p;
      const rest = BLOCK_REST.exec(text);
      if (rest) {
        const block = deeperBlock(text, p + rest[0].length, columnOf(text, m.index));
        if (block) {
          if (/^[|>]/.test(rest[0])) spans.push({ start: block.start, end: block.end, by: `${block.inner}***` });
          else nestedValues(text, block.start, block.end, spans, kind === 2);
          re.lastIndex = block.end;
        }
        continue;
      }
    }
    if (isEol(c)) continue;
    // A reference (${{ secrets.X }}, (sensitive value), <your token>) runs to its close and names no credential.
    const template = LEADING_REFERENCE.exec(text.slice(p, p + 200));
    if (template && REFERENCE.test(template[0]) && wholeValue(text, p + template[0].length)) {
      re.lastIndex = p + template[0].length;
      continue;
    }
    // In a query string or a connection string, & and ; end the value for certain.
    const list = nameStart > 0 && "?&;".includes(text[nameStart - 1]!);
    const first = bareEnd(text, p, list);
    const word = text.slice(p, first);
    const nameWords = words(name).lower;
    if (name === "PWD" || (nameWords.at(-1) === "pwd" && /^(?:[/~]|[A-Za-z]:[\\/])/.test(word))) continue;
    // A scheme word stays, and the word after it is the value: X-Api-Key: Token abc, token: Bot abc.
    let start = p;
    if (SCHEMES.has(word.toLowerCase()) && isSpace(text[first])) {
      let q = first;
      while (isSpace(text[q])) q++;
      if (!isEol(text[q])) start = q;
    }
    const value = start === p ? word : text.slice(start, bareEnd(text, start, list));
    // name: Type = value, as TypeScript, Python, Kotlin, Swift, and Rust declare one: an = later on the line.
    // Only a short window is read, so a long line of names with no value stays linear.
    const declared = sep === ":" && /^[^=\r\n]*[^=!<>:\r\n]=(?![=>~])/.test(text.slice(p, p + 200));
    // "invalid token: expired" is a sentence. A lone word after name: counts only where it looks like a credential,
    // and only where nothing on the rest of the line looks like code: b'x', new String("x"), Some(x) hold a value.
    if (sep === ":" && !quoted && !structural && (nameWords.length === 1 || phrase) && !declared && !looksLikeCredential(value) && !CODE_AFTER.test(text.slice(p, p + 200).split(/[\r\n]/, 1)[0]!)) continue;
    // A reference or a literal that is the whole value ($TOKEN, true, none) names no credential, nor does a count
    // under a plural name (tokens: 3). One that only starts the value (no escape(x), $PREFIX-x) does not exempt
    // the rest. In a query string the value ends at &.
    if (!declared && value && (REFERENCE.test(value) || LITERAL.test(value) || (kind === 2 && /^\d+$/.test(value))) && (list || wholeValue(text, start + value.length))) {
      re.lastIndex = Math.max(start + value.length, p + 1);
      continue;
    }
    let end: number;
    if (list) end = bareEnd(text, start, true);
    else {
      // A name inside a quoted string (-H "X-Api-Key: abc", "DB_PASSWORD=x npm test"): the quote that
      // closes the string ends the value. Anywhere else the rest of the line goes.
      const open = text[nameStart - 1];
      const inString = !quoted && (open === '"' || open === "'");
      const escaped = text[nameStart - 2] === "\\";
      end = inString ? stringCloseAt(text, start, open!, escaped) : restEnd(text, start);
      // A fragment attached after the closing quote is the same shell word: 'DB_PASSWORD=b'abc assigns babc.
      if (inString && !escaped && text[end] === open && !closesWord(text[end + 1])) end = restEnd(text, start);
    }
    addValue(spans, text, start, end);
    re.lastIndex = Math.max(end, p + 1);
  }
}

/**
 * The values in a nested YAML block under a secret name: list items and the values of key: value lines.
 * With `names`, the block is under a plural name, and a list item that is itself a credential's name
 * (- db_password, as a compose file lists the secrets a service uses) stays.
 */
function nestedValues(text: string, from: number, to: number, spans: Span[], names = false): void {
  let p = from;
  // The indent of the block's first line, and whether that line is a list item: only a list's own items,
  // at that indent, may name a secret. A value under a key or in a deeper list is masked.
  let top = -1;
  let list = false;
  while (p < to) {
    const e = Math.min(lineEnd(text, p), to);
    let s = p;
    while (isSpace(text[s])) s++;
    const indent = s - p;
    const item = text[s] === "-" && isSpace(text[s + 1]);
    if (top === -1 && s < e && text[s] !== "#") {
      top = indent;
      list = item;
    }
    let dashes = 0;
    while (text[s] === "-" && isSpace(text[s + 1])) {
      dashes++;
      s++;
      while (isSpace(text[s])) s++;
    }
    const key = /^(?:"[^"\n]*"|'[^'\n]*'|[^\s"'#:][^:#\n]*?)[ \t]*:(?=[ \t]|$)/.exec(text.slice(s, e));
    if (key) {
      s += key[0].length;
      while (isSpace(text[s])) s++;
    }
    // A block scalar (| or >): its lines are text, whatever they look like (#x, a: b), and all of it goes.
    BLOCK_REST.lastIndex = s;
    const scalar = s < e && /[|>]/.test(text[s]!) && BLOCK_REST.exec(text) ? deeperBlock(text, e, indent) : undefined;
    if (scalar) {
      spans.push({ start: scalar.start, end: Math.min(scalar.end, to), by: `${scalar.inner}***` });
      p = scalar.end + (text[scalar.end] === "\r" ? 2 : 1);
      continue;
    }
    if (s < e && !/[|>#]/.test(text[s]!)) {
      const q = quotedAt(text, s);
      if (q) addValue(spans, text, q.start, Math.min(q.end, e), true);
      else {
        const hash = text.slice(s, e).search(/[ \t]#/);
        let end = hash === -1 ? e : s + hash;
        while (end > s && isSpace(text[end - 1])) end--;
        const direct = list && indent === top && dashes === 1 && !key;
        if (!(names && direct && namesASecret(text.slice(s, end)))) addValue(spans, text, s, end);
      }
    }
    p = e + (text[e] === "\r" ? 2 : 1);
  }
}

/**
 * A name and its value written as two YAML keys of one item, as Kubernetes lists environment variables:
 * `- name: DB_PASSWORD` with `value: x` beside it, in either order.
 */
const YAML_PAIR_NAME = /^([ \t]*)(-[ \t]+)?(["']?)(?:name|key|Name|Key)\3[ \t]*:[ \t]*(["']?)([^\s"'#]{1,100})\4[ \t]*(?:#.*)?$/gm;

function yamlPairSpans(text: string, spans: Span[]): void {
  YAML_PAIR_NAME.lastIndex = 0;
  for (let m = YAML_PAIR_NAME.exec(text); m; m = YAML_PAIR_NAME.exec(text)) {
    if (!secretName(m[5]!, true)) continue;
    const col = m[1]!.length + (m[2]?.length ?? 0);
    const dashCol = m[2] ? m[1]!.length : -1;
    const lineStartAt = m.index;
    const sibling = (lineStart: number): boolean => {
      const e = lineEnd(text, lineStart);
      const line = text.slice(lineStart, e);
      const v = /^([ \t]*)(-[ \t]+)?(["']?)(?:value|Value)\3[ \t]*:[ \t]*/.exec(line);
      if (!v || v[1]!.length + (v[2]?.length ?? 0) !== col) return false;
      const s = lineStart + v[0].length;
      const q = quotedAt(text, s);
      if (q) addValue(spans, text, q.start, q.end, true);
      else if (/^[|>]/.test(text.slice(s, e))) {
        const block = deeperBlock(text, e, col);
        if (block) spans.push({ start: block.start, end: block.end, by: `${block.inner}***` });
      } else {
        const hash = text.slice(s, e).search(/[ \t]#/);
        addValue(spans, text, s, hash === -1 ? e : s + hash);
      }
      return true;
    };
    // Forward to the end of the item.
    let p = lineEnd(text, lineStartAt);
    for (let k = 0; k < 40 && p < text.length; k++) {
      p += text[p] === "\r" ? 2 : 1;
      if (p >= text.length) break;
      const e = lineEnd(text, p);
      const line = text.slice(p, e);
      if (!line.trim()) {
        p = e;
        continue;
      }
      const indent = /^[ \t]*/.exec(line)![0].length;
      if (indent < col || (indent === dashCol && line.slice(indent).startsWith("-"))) break;
      if (indent === col && sibling(p)) break;
      p = e;
    }
    // Back to the start of the item, when the value comes first.
    if (!m[2]) {
      let s = lineStartAt;
      for (let k = 0; k < 40 && s > 0; k++) {
        let b = s - 1;
        if (b > 0 && text[b - 1] === "\r") b--;
        let ls = b;
        while (ls > 0 && text[ls - 1] !== "\n") ls--;
        const line = text.slice(ls, lineEnd(text, ls));
        s = ls;
        if (!line.trim()) continue;
        const indent = /^[ \t]*/.exec(line)![0].length;
        const dash = /^[ \t]*-[ \t]+/.exec(line)?.[0].length;
        if (dash === col) {
          sibling(ls);
          break;
        }
        if (indent < col) break;
        if (indent === col && sibling(ls)) break;
      }
    }
  }
}

/** A flat JSON or Ruby object: {"name": ..., "value": ...}, as HTTP archives, traces, Postman, and AWS list pairs. */
const FLAT_OBJECT = /\{[^{}]{0,4096}\}/g;
const PAIR_NAME = /(["'])(?:name|key|header|field|param|parameter|parameterkey|variable|var|Name|Key|Header|Field|ParameterKey|Variable)\1\s*(?::|=>|=)\s*(["'])([^"'\n]{1,100})\2/;
const PAIR_VALUE = /(["'])(?:value|Value|ParameterValue|parametervalue|val|secret|content|data)\1\s*(?::|=>|=)\s*/g;

function pairObjectSpans(text: string, spans: Span[]): void {
  FLAT_OBJECT.lastIndex = 0;
  for (let m = FLAT_OBJECT.exec(text); m; m = FLAT_OBJECT.exec(text)) {
    const obj = m[0];
    const named = PAIR_NAME.exec(obj);
    if (!named || !secretName(named[3]!, true)) continue;
    PAIR_VALUE.lastIndex = 0;
    for (let v = PAIR_VALUE.exec(obj); v; v = PAIR_VALUE.exec(obj)) {
      const p = m.index + v.index + v[0].length;
      const q = quotedAt(text, p);
      if (q) addValue(spans, text, q.start, q.end, true);
      else {
        const num = /^-?\d[\d.eE+-]*/.exec(text.slice(p, p + 64));
        if (num) spans.push({ start: p, end: p + num[0].length, by: v[1] === '"' ? '"***"' : "***" });
      }
    }
  }
}

/** A call whose first argument names a credential and whose second is its value: define('DB_PASSWORD', 'x'), setProperty("db.password", "x"). */
const CALL_PAIR = /\(\s*(["'])([A-Za-z_][\w.:-]{0,79})\1\s*,\s*/g;

function callPairSpans(text: string, spans: Span[]): void {
  CALL_PAIR.lastIndex = 0;
  for (let m = CALL_PAIR.exec(text); m; m = CALL_PAIR.exec(text)) {
    if (!secretName(m[2]!, true)) continue;
    const q = quotedAt(text, m.index + m[0].length);
    if (q) addValue(spans, text, q.start, q.end, true);
  }
}

/** An XML element whose name is a credential's: <password>x</password>, as Maven's settings.xml writes one. */
const XML_ELEMENT = /<(?:[A-Za-z_][\w.-]{0,40}:)?([A-Za-z_][\w.-]{0,60})(?:[ \t][^<>\n]{0,1024})?>([^<\n]{1,4096})<\/(?:[A-Za-z_][\w.-]{0,40}:)?\1>/g;
/** An XML tag that pairs a name with a value: <add key="ClearTextPassword" value="x"/>, <property name="password" value="x"/>. */
const XML_TAG = /<[A-Za-z_][^<>\n]{0,2048}>/g;
const XML_NAME = /\s(?:key|name)\s*=\s*(["'])([^"'\n]{1,100})\1/i;
const XML_VALUE = /\svalue\s*=\s*(["'])([^"'\n]*)\1/i;

function xmlSpans(text: string, spans: Span[]): void {
  if (!text.includes("<")) return;
  XML_ELEMENT.lastIndex = 0;
  for (let m = XML_ELEMENT.exec(text); m; m = XML_ELEMENT.exec(text)) {
    if (!secretName(m[1]!, true)) continue;
    // The opening tag holds no >, so the first one ends it.
    let s = m.index + m[0].indexOf(">") + 1;
    let e = s + m[2]!.length;
    while (s < e && /\s/.test(text[s]!)) s++;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    addValue(spans, text, s, e);
  }
  XML_TAG.lastIndex = 0;
  for (let m = XML_TAG.exec(text); m; m = XML_TAG.exec(text)) {
    const named = XML_NAME.exec(m[0]);
    if (!named || !secretName(named[2]!, true)) continue;
    const value = XML_VALUE.exec(m[0]);
    if (!value) continue;
    const at = m.index + value.index + value[0].length - value[2]!.length - 1;
    addValue(spans, text, at, at + value[2]!.length, true);
  }
}

// Headers whose whole value is a credential. The quote before the name, if any, is captured.
const AUTH_HEAD = /(["']?)\b(?:proxy-)?authorization["']?[ \t]*(?:=>|[:=])[ \t]*/gi;
const COOKIE_HEAD = /(["']?)\b(?:set-)?cookie["']?[ \t]*(?:=>|[:=])[ \t]*/gi;

/**
 * The value after each header `head` finds. It runs to the end of the line, to the quote that opened the
 * header (curl -H "Cookie: ..."), or to a < that starts markup. A quoted value keeps its quotes, and with
 * keepScheme, the scheme word before it (Token, Digest) stays. A list or object is left to the name rule.
 */
function headerSpans(text: string, head: RegExp, keepScheme: boolean, spans: Span[]): void {
  const n = text.length;
  head.lastIndex = 0;
  for (let m = head.exec(text); m; m = head.exec(text)) {
    const delim = m[1] ?? "";
    let start = m.index + m[0].length;
    let end = start;
    if (text[start] === "[" || text[start] === "{") continue;
    const q = quotedAt(text, start);
    if (q) {
      start = q.start;
      end = q.end;
    } else {
      while (end < n && !isEol(text[end]) && text[end] !== "<" && text[end] !== delim) end++;
    }
    const value = text.slice(start, end);
    const scheme = keepScheme ? (/^[A-Za-z][A-Za-z0-9-]{0,30}[ \t]+/.exec(value)?.[0] ?? "") : "";
    head.lastIndex = Math.max(end, m.index + 1);
    addValue(spans, text, start + scheme.length, end, Boolean(q));
  }
}

const SCHEME_START = /\b([a-z][a-z0-9+.-]{0,30}:\/\/)/gi;
/** Characters that end a URL's host: a path, a query, a fragment, or a closing quote. */
const HOST_END = new Set(["/", "?", "#", '"', "'"]);

/**
 * The credentials in each URL's userinfo in a run of text with no spaces: user:password@ and token@.
 * The password can hold @, /, or a quote, so it runs to the last @ before the host. host:port/path/@x is
 * a path, not a password. An ssh login with no password names an account, not a secret.
 */
function urlRunSpans(run: string, offset: number, spans: Span[]): void {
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
  let done = 0;
  for (const m of run.matchAll(SCHEME_START)) {
    const start = m.index + m[0].length;
    if (start < done) continue;
    const at = nextAt[start]!;
    if (at === -1) break;
    if (at === start || run[start] === "[") continue;
    const colon = nextColon[start]!;
    const slash = nextSlash[start]!;
    // localhost:5173/@vite/client: a host and a port, then a path that holds an @. app:1234/x@db is a password.
    const port =
      colon !== -1 && slash !== -1 && colon < slash && slash < at && /^\d{1,5}$/.test(run.slice(colon + 1, slash)) && /^(?:localhost|[\w-]+(?:\.[\w-]+)+)$/i.test(run.slice(start, colon));
    const password = !port && colon !== -1 && colon < at && (slash === -1 || slash > colon);
    const token = (colon === -1 || colon > at) && (slash === -1 || slash > at) && !/^(?:git\+)?ssh:\/\/$/i.test(m[0]);
    if (!password && !token) continue;
    // $USER:hunter2@ names its user by reference, but the password is literal.
    if (!REFERENCE.test(run.slice(password ? colon + 1 : start, at))) spans.push({ start: offset + start, end: offset + at });
    done = at;
  }
}

/** An argument value: quoted, or a run up to the next space. A flag (-x) is not a value. */
const ARG = String.raw`("[^"\n]*"|'[^'\n]*'|[^\s"'-][^\s"']*)`;
/** The rest of one command: up to a pipe, ;, &, or the end of the line. A quoted argument (a URL with &) is part of it. */
const SAME_COMMAND = String.raw`(?:[^\n;|&'"]|'[^'\n]*'|"[^"\n]*"){0,300}?`;

/** Rules whose first group, or last group, is the credential. */
const VALUE_RULES: { re: RegExp; group: number; word?: boolean }[] = [
  // curl -b and --cookie with name=value pairs.
  { re: new RegExp(String.raw`(?:\bcurl\b${SAME_COMMAND}\s-b|\s--cookie)(?:\s+|=)("[^"]*"|'[^']*'|[^\s"']*=\S*)`, "g"), group: 1 },
  // mysql -pPASSWORD and 7z -pPASSWORD: the password is joined to the flag.
  { re: new RegExp(String.raw`\b(?:mysql|mysqldump|mysqladmin|mysqlimport|mysqlshow|mysqlcheck|mysqlpump|mariadb|mariadb-dump|mariadb-admin|7z|7za|7zr)\b${SAME_COMMAND}\s-p([^\s"'-][^\s"']*)`, "g"), group: 1 },
  // Tools whose short flag takes a password.
  { re: new RegExp(String.raw`\b(?:mongosh|mongo|mongodump|mongorestore|mongoexport|mongoimport|mongostat|mongotop|mongofiles)\b${SAME_COMMAND}\s-p(?:[ \t]+|=)${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\b(?:redis-cli|valkey-cli|keydb-cli)\b${SAME_COMMAND}\s-a[ \t]+${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\b(?:docker|podman|nerdctl|buildah|skopeo|oras|crane|helm|regctl|az|cf)\b${SAME_COMMAND}\blogin\b${SAME_COMMAND}\s-p[ \t]+${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\bsshpass\b${SAME_COMMAND}\s-p[ \t]*${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\b(?:sqlcmd|bcp|osql|isql)\b${SAME_COMMAND}\s-P[ \t]*${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\bldap(?:search|add|modify|delete|whoami|passwd|compare|modrdn|exop)\b${SAME_COMMAND}\s-w[ \t]+${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\b(?:mosquitto_pub|mosquitto_sub|mosquitto_rr|zip|unzip|zipcloak)\b${SAME_COMMAND}\s-P[ \t]+${ARG}`, "g"), group: 1 },
  { re: new RegExp(String.raw`\bopenssl\b${SAME_COMMAND}\s-k[ \t]+${ARG}`, "g"), group: 1 },
  { re: /\s-pass(?:in|out)?[ \t]+pass:("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, group: 1 },
  { re: new RegExp(String.raw`\bsmbclient\b${SAME_COMMAND}\s(?:-U|--user)(?:[ \t]+|=)[^\s%]+%([^\s"']+)`, "g"), group: 1 },
  // kubectl create secret --from-literal=KEY=value: the value is a secret whatever the key is called.
  { re: /--from-literal(?:=|[ \t]+)[^\s=]+=("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g, group: 1 },
  { re: new RegExp(String.raw`\b(?:gh|glab)[ \t]+secret[ \t]+set\b${SAME_COMMAND}\s(?:-b|--body)(?:=|[ \t]+)${ARG}`, "g"), group: 1 },
  // .netrc: machine host login user password value, on one line or one token per line, as heroku login writes it.
  { re: /\b(?:machine\s+\S+|default)(?:\s+(?:login|account|port)\s+\S+)*\s+password\s+(\S+)/g, group: 1 },
  // A cookie jar's line, as curl and wget write it: domain, subdomains, path, secure, expiry, name, value.
  { re: /(?<!\S)(?:#HttpOnly_)?[^\s]+\t(?:TRUE|FALSE)\t[^\t\r\n]*\t(?:TRUE|FALSE)\t-?\d+\t[^\t\r\n]*\t([^\t\r\n]+)/g, group: 1 },
  // Token formats with a known prefix.
  {
    re: new RegExp(
      [
        String.raw`gh[pousr]_[A-Za-z0-9]{20,}`,
        String.raw`github_pat_[A-Za-z0-9_]{20,}`,
        String.raw`gl(?:pat|ptt|dt|rt|cbt|soat|ffct|imt|agent|oas|ft)-[A-Za-z0-9_-]{20,}`,
        String.raw`npm_[A-Za-z0-9]{36}`,
        String.raw`hf_[A-Za-z0-9]{30,}`,
        String.raw`(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,}`,
        String.raw`whsec_[A-Za-z0-9+/=]{20,}`,
        String.raw`sk-[A-Za-z0-9_-]{20,}`,
        String.raw`xox[abposre]-[A-Za-z0-9-]{10,}`,
        String.raw`xoxe\.xox[bp]-[A-Za-z0-9-]{10,}`,
        String.raw`xapp-[A-Za-z0-9-]{10,}`,
        String.raw`(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}`,
        String.raw`AIza[0-9A-Za-z_-]{35}`,
        String.raw`ya29\.[0-9A-Za-z_-]{20,}`,
        String.raw`GOCSPX-[0-9A-Za-z_-]{20,}`,
        String.raw`SG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}`,
        String.raw`do[por]_v1_[a-f0-9]{64}`,
        String.raw`shp(?:at|ss|ca|pa)_[a-fA-F0-9]{32}`,
        String.raw`pypi-[A-Za-z0-9_-]{50,}`,
        String.raw`hv[sbr]\.[A-Za-z0-9_-]{20,}`,
        String.raw`AGE-SECRET-KEY-1[0-9A-Z]{50,}`,
        String.raw`dapi[a-f0-9]{32}(?:-\d+)?`,
        String.raw`lin_(?:api|oauth)_[A-Za-z0-9]{32,}`,
        String.raw`PMAK-[a-f0-9]{24}-[a-f0-9]{34}`,
        String.raw`gsk_[A-Za-z0-9]{20,}`,
        String.raw`xai-[A-Za-z0-9]{40,}`,
        String.raw`r8_[A-Za-z0-9]{30,}`,
        String.raw`pplx-[A-Za-z0-9]{40,}`,
        String.raw`dckr_pat_[A-Za-z0-9_-]{20,}`,
        String.raw`tskey-[a-z]+-[A-Za-z0-9-]{10,}`,
        String.raw`sntr[ysu]_[A-Za-z0-9+/=_-]{20,}`,
        String.raw`glc_[A-Za-z0-9+/=_-]{20,}`,
        String.raw`ATATT3[A-Za-z0-9_=-]{20,}`,
        String.raw`NRAK-[A-Z0-9]{27}`,
        String.raw`CFPAT-[A-Za-z0-9_-]{20,}`,
        String.raw`nfp_[A-Za-z0-9]{36,}`,
        String.raw`figd_[A-Za-z0-9_-]{30,}`,
        String.raw`rnd_[A-Za-z0-9]{20,}`,
        String.raw`sq0(?:atp|csp)-[0-9A-Za-z_-]{20,}`,
        String.raw`key-[0-9a-f]{32}`,
        String.raw`xkeysib-[a-f0-9]{64}-[A-Za-z0-9]{16}`,
        String.raw`ntn_[A-Za-z0-9]{40,}`,
        String.raw`eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+`,
      ]
        .map((p) => `\\b${p}`)
        .join("|")
        .replace(/^/, "(")
        .replace(/$/, ")"),
      "g",
    ),
    group: 1,
    // The mask runs on through every character a token can hold, in base64 and URL encodings too, so a
    // character the pattern does not expect never leaves the rest of the token in the text.
    word: true,
  },
  // A Slack, Discord, or Teams webhook URL is a credential in its path.
  { re: /\bhttps:\/\/(?:hooks\.slack\.com\/services|(?:discord|discordapp)\.com\/api\/webhooks|[a-z0-9.-]*webhook\.office\.com\/webhookb2)\/([A-Za-z0-9/@_-]{8,})/g, group: 1 },
];

/** The characters a token can hold, in base64, base64url, and URL encodings. A period that ends it ends a sentence. */
const TOKEN_RUN = /[A-Za-z0-9_+/=~%-]*(?:\.[A-Za-z0-9_+/=~%-]+)*/y;

/** A credential after a scheme word outside a header: "Bearer abc123", not "basic login flow". */
const LONE_SCHEME = /\b(?:Bearer|Basic)[ \t]+([A-Za-z0-9._~+/=-]{4,})/gi;
/** Programs whose -u takes a user and a group, not a password. */
const CONTAINER = /\b(?:docker|podman|nerdctl|buildah|ctr|crictl|singularity|apptainer)\b/;

/** The command line before position p: back to a pipe, ;, &, or the start of the line, at most 300 characters. */
function commandBefore(text: string, p: number): string {
  let s = p;
  while (s > 0 && p - s < 300 && !"\n;|&".includes(text[s - 1]!)) s--;
  return text.slice(s, p);
}

/** curl -u user:password, --user=user:password. A quoted argument keeps its spaces. */
const CURL_USER = /\s(?:-u|--user|--proxy-user)(?:\s+|=)?(?:"([^\s:"]{1,128}):([^"]*)"|'([^\s:']{1,128}):([^']*)'|([^\s:"']{1,128}):([^\s"']+))/g;
/** A flag and its value: --db-password x, -storepass x, --token=x. Its name says whether the value is secret. */
const FLAG = /(?<![^\s"'=(])--?([A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+){0,8})(=|[ \t]+)/g;
/** `config set NAME VALUE` as aws, npm, and yarn write it. */
const CONFIG_SET = /\bconfig(?:ure)?[ \t]+(?:--?[\w-]+[ \t]+)*set[ \t]+([^\s=]+)[ \t]+("[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;
/** A PEM private key, whole or cut off: everything between the markers. */
const PEM = /-----BEGIN ([A-Z0-9 ]{0,40}PRIVATE KEY(?: BLOCK)?)-----(?:[\s\S]{0,65536}?(-----END \1-----)|[A-Za-z0-9+/=\s\\:,-]{0,65536})/g;
/** A PEM block in base64, as kubeconfig's client-key-data holds one: LS0tLS1CRUdJTi is "-----BEGIN". */
const PEM_BASE64 = /\bLS0tLS1CRUdJTi[A-Za-z0-9+/]{16,}={0,2}/g;

function ruleSpans(text: string, spans: Span[]): void {
  const pushGroup = (m: RegExpExecArray, g: number): void => {
    const v = m[g];
    if (v === undefined) return;
    const at = m.index + m[0].lastIndexOf(v);
    const q = /^["']/.test(v) ? 1 : 0;
    addValue(spans, text, at + q, at + v.length - (q && v.length > 1 && v.endsWith(v[0]!) ? 1 : 0), Boolean(q));
  };
  for (const { re, group, word } of VALUE_RULES) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text)) {
      if (!word) pushGroup(m, group);
      else {
        const at = m.index + m[0].lastIndexOf(m[group]!);
        TOKEN_RUN.lastIndex = at;
        TOKEN_RUN.test(text);
        const end = Math.max(at + m[group]!.length, TOKEN_RUN.lastIndex);
        spans.push({ start: at, end });
        re.lastIndex = Math.max(re.lastIndex, end);
      }
    }
  }
  LONE_SCHEME.lastIndex = 0;
  for (let m = LONE_SCHEME.exec(text); m; m = LONE_SCHEME.exec(text)) {
    // A Basic credential is user:password in base64; "Basic Authentication" decodes to bytes with no colon.
    const basic = m[0].slice(0, 5).toLowerCase() === "basic" && /^[\x21-\x7e]+:[\x20-\x7e]*$/.test(Buffer.from(m[1]!, "base64").toString("latin1"));
    if (basic || /\d/.test(m[1]!) || m[1]!.length >= 20) pushGroup(m, 1);
  }
  CURL_USER.lastIndex = 0;
  for (let m = CURL_USER.exec(text); m; m = CURL_USER.exec(text)) {
    const user = m[1] ?? m[3] ?? m[5]!;
    const pass = m[2] ?? m[4] ?? m[6]!;
    // On a command line, $... is a shell expansion, not the password: -u "$(id -u):$(id -g)".
    if (pass.startsWith("$")) continue;
    // docker run -u 1000:1000 names a user and a group. Anywhere else, -u takes a password.
    if (/^\d+$/.test(user) && /^\d+$/.test(pass) && CONTAINER.test(commandBefore(text, m.index))) continue;
    const at = m.index + m[0].length - pass.length - (m[5] === undefined ? 1 : 0);
    addValue(spans, text, at, at + pass.length);
  }
  FLAG.lastIndex = 0;
  const quotes = { scannedTo: -1 };
  for (let m = FLAG.exec(text); m; m = FLAG.exec(text)) {
    const flag = m[1]!;
    const glued = /^[a-z]+pass(?:word)?$/i.test(flag) && flag.length > 4 && !NOT_PASS.has(flag.toUpperCase());
    if (!glued && !secretName(flag, true)) continue;
    const p = m.index + m[0].length;
    const q = quotedAt(text, p, quotes);
    if (q) {
      addValue(spans, text, q.start, q.end, true);
      FLAG.lastIndex = q.after;
    } else if ((m[2] === "=" || text[p] !== "-") && !isEol(text[p])) {
      // One shell word: --token=b'x' passes b and x as one argument. Only a quote after a string prefix of one
      // or two letters opens a part of the word; any other quote ends the value, as the closing quote of a
      // JSON string that holds the command does.
      let e = p;
      while (e < text.length && !/[\s"']/.test(text[e]!)) e++;
      if (e > p && e - p <= 2 && /^[A-Za-z]+$/.test(text.slice(p, e)) && (text[e] === '"' || text[e] === "'")) {
        e = quotedAt(text, e)!.after;
        while (e < text.length && !/[\s"']/.test(text[e]!)) e++;
      }
      if (words(flag).lower.at(-1) === "pwd" && /^[/~]/.test(text.slice(p, e))) continue;
      addValue(spans, text, p, e);
      FLAG.lastIndex = e;
    }
  }
  CONFIG_SET.lastIndex = 0;
  for (let m = CONFIG_SET.exec(text); m; m = CONFIG_SET.exec(text)) if (secretName(m[1]!, true)) pushGroup(m, 2);
  PEM.lastIndex = 0;
  for (let m = PEM.exec(text); m; m = PEM.exec(text)) {
    let s = m.index + m[0].indexOf("-----", 5) + 5;
    let e = m.index + m[0].length - (m[2]?.length ?? 0);
    // The key's lines go; the line breaks around them, real or escaped, stay.
    while (s < e && /\s/.test(text[s]!)) s++;
    while (s < e && text.startsWith("\\n", s)) s += 2;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    while (e > s + 1 && text.startsWith("\\n", e - 2)) e -= 2;
    while (e > s && /\s/.test(text[e - 1]!)) e--;
    if (e > s) spans.push({ start: s, end: e });
  }
  PEM_BASE64.lastIndex = 0;
  for (let m = PEM_BASE64.exec(text); m; m = PEM_BASE64.exec(text)) {
    const head = Buffer.from(m[0].slice(0, 80), "base64").toString("latin1");
    if (/PRIVATE KEY/.test(head)) spans.push({ start: m.index, end: m.index + m[0].length });
  }
}

/** Sorted, with overlapping spans joined. A span inside another takes the outer one's replacement. */
function merge(spans: Span[]): Span[] {
  const sorted = spans.filter((s) => s.end > s.start).sort((a, b) => a.start - b.start || b.end - a.end);
  const out: Span[] = [];
  for (const s of sorted) {
    const last = out.at(-1);
    if (last && s.start < last.end) {
      if (s.end > last.end) {
        last.end = s.end;
        delete last.by;
      }
      continue;
    }
    if (last && s.start === last.end && !last.by && !s.by) {
      last.end = s.end;
      continue;
    }
    out.push({ ...s });
  }
  return out;
}

/** The text with each span replaced. */
export function applySpans(text: string, spans: Span[]): string {
  let out = "";
  let at = 0;
  for (const s of spans) {
    out += text.slice(at, s.start) + (s.by ?? "***");
    at = s.end;
  }
  return out + text.slice(at);
}

/** The credentials in a text, as sorted spans that do not overlap. */
export function findSecrets(text: string): Span[] {
  const spans: Span[] = [];
  if (text.includes("://")) for (const m of text.matchAll(/[^\s<>]+/g)) if (m[0].includes("://")) urlRunSpans(m[0], m.index, spans);
  headerSpans(text, AUTH_HEAD, true, spans);
  headerSpans(text, COOKIE_HEAD, false, spans);
  ruleSpans(text, spans);
  nameSpans(text, spans);
  yamlPairSpans(text, spans);
  pairObjectSpans(text, spans);
  callPairSpans(text, spans);
  xmlSpans(text, spans);
  return merge(spans);
}

/** The text with credentials replaced by ***. */
export function maskSecrets(s: string): string {
  const spans = findSecrets(s);
  return spans.length ? applySpans(s, spans) : s;
}

// ---------------------------------------------------------------------------------------------------
// JSON

interface Token {
  start: number;
  end: number;
  kind: "open" | "close" | "str" | "num" | "lit";
  /** A string's decoded text. */
  text?: string;
  key?: boolean;
  /** The whole value is a credential: it sits under a secret key, or is the value of a secret name/value pair. */
  whole?: boolean;
}

/** Keys that hold a pair's name, and keys that hold its value: {"name": "Cookie", "value": "..."}. */
const NAMEISH = /^(?:name|key|header|field|param|parameter|parameterkey|variable|var)$/i;
const VALUEISH = /^(?:value|parametervalue|val|secret|content|data)$/i;

/**
 * The tokens of one JSON value in text[from, to), with each value under a secret key marked whole.
 * Undefined when the text is not exactly one JSON value.
 */
function jsonTokens(text: string, from: number, to: number): Token[] | undefined {
  const toks: Token[] = [];
  const secretDoc = K8S_SECRET.test(text.slice(from, to));
  interface Frame {
    obj: boolean;
    secret: boolean;
    open: number;
    key?: string;
    expect: "key" | "colon" | "value" | "comma";
    /** How many members the object has had. */
    n: number;
    members: { key: string; first: number; last: number; str?: string }[];
  }
  const stack: Frame[] = [];
  let i = from;
  let done = false;
  const ws = (): void => {
    while (i < to && (text[i] === " " || text[i] === "\t" || text[i] === "\n" || text[i] === "\r")) i++;
  };
  const valueSecret = (number = false): boolean => {
    const f = stack.at(-1);
    if (!f) return false;
    if (f.secret) return true;
    if (!f.obj || f.key === undefined) return false;
    const kind = nameKind(f.key, true) || (secretDoc && (f.key === "data" || f.key === "stringData") ? 1 : 0);
    // A number right under a plural name counts them: "total_tokens": 62.
    return kind === 1 || (kind === 2 && !number);
  };
  const valueDone = (first: number): void => {
    const f = stack.at(-1);
    if (!f) {
      done = true;
      return;
    }
    if (f.obj) {
      const t = toks[first]!;
      f.n++;
      // Only a pair's name and value members matter once the object closes.
      if (NAMEISH.test(f.key!) || VALUEISH.test(f.key!)) f.members.push({ key: f.key!, first, last: toks.length - 1, ...(t.kind === "str" && first === toks.length - 1 ? { str: t.text! } : {}) });
    }
    f.expect = "comma";
  };
  for (;;) {
    ws();
    if (i >= to) break;
    if (done) return undefined;
    const c = text[i]!;
    const f = stack.at(-1);
    if (f && f.expect === "comma") {
      if (c === ",") {
        f.expect = f.obj ? "key" : "value";
        i++;
        continue;
      }
      if (c !== (f.obj ? "}" : "]")) return undefined;
    }
    if (f && f.expect === "colon") {
      if (c !== ":") return undefined;
      f.expect = "value";
      i++;
      continue;
    }
    if (c === "}" || c === "]") {
      if (!f || c !== (f.obj ? "}" : "]") || (f.expect === "key" && f.n) || (f.expect === "value" && !f.obj && toks.length - 1 !== f.open)) return undefined;
      if (f.obj && f.expect !== "comma" && f.n) return undefined;
      toks.push({ start: i, end: i + 1, kind: "close" });
      stack.pop();
      i++;
      if (f.obj) {
        // A name/value pair whose name is a secret one: its value goes whole.
        const named = f.members.find((m) => NAMEISH.test(m.key) && m.str !== undefined && secretName(m.str, true));
        if (named) for (const m of f.members) if (VALUEISH.test(m.key)) for (let k = m.first; k <= m.last; k++) if (!toks[k]!.key) toks[k]!.whole = true;
      }
      valueDone(f.open);
      continue;
    }
    if (f && f.obj && f.expect === "key") {
      if (c !== '"') return undefined;
      const e = stringEnd(text, i, to);
      if (e === -1) return undefined;
      const key = decodeString(text, i, e);
      if (key === undefined) return undefined;
      toks.push({ start: i, end: e, kind: "str", key: true, text: key });
      f.key = key;
      f.expect = "colon";
      i = e;
      continue;
    }
    // A value.
    const first = toks.length;
    const secret = valueSecret();
    if (c === "{" || c === "[") {
      toks.push({ start: i, end: i + 1, kind: "open" });
      stack.push({ obj: c === "{", secret, open: first, expect: c === "{" ? "key" : "value", n: 0, members: [] });
      i++;
      continue;
    }
    if (c === '"') {
      const e = stringEnd(text, i, to);
      if (e === -1) return undefined;
      const decoded = decodeString(text, i, e);
      if (decoded === undefined) return undefined;
      const tok: Token = { start: i, end: e, kind: "str", text: decoded };
      if (secret) tok.whole = true;
      toks.push(tok);
      i = e;
      valueDone(first);
      continue;
    }
    NUMBER.lastIndex = i;
    const num = NUMBER.exec(text);
    if (num && i + num[0].length <= to) {
      toks.push({ start: i, end: i + num[0].length, kind: "num", ...(valueSecret(true) ? { whole: true } : {}) });
      i += num[0].length;
      valueDone(first);
      continue;
    }
    const lit = text.startsWith("true", i) ? 4 : text.startsWith("null", i) ? 4 : text.startsWith("false", i) ? 5 : 0;
    if (lit && i + lit <= to) {
      toks.push({ start: i, end: i + lit, kind: "lit" });
      i += lit;
      valueDone(first);
      continue;
    }
    return undefined;
  }
  return done && !stack.length ? toks : undefined;
}

const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;

/** The decoded text of the JSON string literal text[i, e), or undefined when it is not valid JSON. */
function decodeString(text: string, i: number, e: number): string | undefined {
  const inner = text.slice(i + 1, e - 1);
  // Most strings have no escape: their text is the characters between the quotes, if none is a control character.
  if (!inner.includes("\\")) return /[\u0000-\u001f]/.test(inner) ? undefined : inner;
  try {
    return JSON.parse(text.slice(i, e)) as string;
  } catch {
    return undefined;
  }
}

/** Where the JSON string starting at i ends (after its closing quote), or -1. */
function stringEnd(text: string, i: number, to: number): number {
  let e = i + 1;
  while (e < to) {
    const c = text[e]!;
    if (c === '"') return e + 1;
    if (c === "\\") e += 2;
    else if (c === "\n" || c === "\r") return -1;
    else e++;
  }
  return -1;
}

/** How many credentials a masking pass replaced. A string masked inside JSON counts each value in it. */
interface Tally {
  n: number;
}

/** Masked strings by their text, and how many values each had masked: logs and recordings repeat the same values many times. */
const stringCache = new Map<string, { out?: string; n: number }>();

/** A decoded string masked as text, or undefined when it holds no credential. */
function maskedString(decoded: string, tally: Tally): string | undefined {
  const hit = stringCache.get(decoded);
  if (hit) {
    tally.n += hit.n;
    return hit.out;
  }
  const inner = findSecrets(decoded);
  const out = inner.length ? applySpans(decoded, inner) : undefined;
  tally.n += inner.length;
  if (decoded.length < 4096) {
    if (stringCache.size > 20_000) stringCache.clear();
    stringCache.set(decoded, { out, n: inner.length });
  }
  return out;
}

/** Spans for one JSON value's tokens: whole values become ***, and every other string is masked as text. */
function tokenSpans(text: string, toks: Token[], spans: Span[], tally: Tally): void {
  for (const t of toks) {
    if (t.kind === "num" && t.whole) {
      spans.push({ start: t.start, end: t.end, by: '"***"' });
      tally.n++;
    }
    if (t.kind !== "str") continue;
    if (t.whole) {
      const before = spans.length;
      addValue(spans, text, t.start + 1, t.end - 1, true);
      tally.n += spans.length - before;
      continue;
    }
    const masked = maskedString(t.text!, tally);
    if (masked !== undefined) spans.push({ start: t.start, end: t.end, by: JSON.stringify(masked) });
  }
}

/** Spans for text that is one JSON value, or undefined when it is not. */
function jsonSpans(text: string, tally: Tally): Span[] | undefined {
  const toks = jsonTokens(text, 0, text.length);
  if (!toks) return undefined;
  const spans: Span[] = [];
  tokenSpans(text, toks, spans, tally);
  return merge(spans);
}

/** Line ranges of a text, without their line breaks. */
function lines(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let s = 0;
  for (let i = 0; i <= text.length; i++) {
    if (i === text.length || text[i] === "\n") {
      out.push({ start: s, end: i > s && text[i - 1] === "\r" ? i - 1 : i });
      s = i + 1;
    }
  }
  return out;
}

/** Spans for JSON lines: each line that parses is masked as JSON, any other as text. */
function jsonLineSpans(text: string, tally: Tally): Span[] {
  const spans: Span[] = [];
  for (const l of lines(text)) {
    if (!text.slice(l.start, l.end).trim()) continue;
    const toks = jsonTokens(text, l.start, l.end);
    if (toks) {
      tokenSpans(text, toks, spans, tally);
      continue;
    }
    const found = findSecrets(text.slice(l.start, l.end));
    tally.n += found.length;
    for (const f of found) spans.push({ ...f, start: f.start + l.start, end: f.end + l.start });
  }
  return merge(spans);
}

/**
 * An asciinema recording: a header line, then one event per line, [time, "o", "data"]. asciinema writes
 * one event per read from the terminal, so a typed password arrives a key at a time and a long token can
 * break anywhere. The output stream and the input stream are each masked whole, then each event keeps
 * its share of the masked text, so a replay shows *** where the credential was.
 */
function castSpans(text: string, tally: Tally): Span[] | undefined {
  const spans: Span[] = [];
  const streams = new Map<string, { tok: Token; data: string }[]>();
  let header = false;
  for (const l of lines(text)) {
    if (!text.slice(l.start, l.end).trim()) continue;
    const toks = jsonTokens(text, l.start, l.end);
    if (!toks) return undefined;
    const event = toks.length === 5 && toks[0]!.kind === "open" && toks[1]!.kind === "num" && toks[2]!.kind === "str" && toks[3]!.kind === "str";
    const code = event ? toks[2]!.text! : "";
    if (!header || (code !== "o" && code !== "i")) {
      header = true;
      tokenSpans(text, toks, spans, tally);
      continue;
    }
    const tok = toks[3]!;
    const list = streams.get(code) ?? [];
    list.push({ tok, data: tok.text! });
    streams.set(code, list);
  }
  for (const events of streams.values()) {
    const joined = events.map((e) => e.data).join("");
    const found = findSecrets(joined);
    tally.n += found.length;
    let offset = 0;
    let k = 0;
    for (const e of events) {
      const a = offset;
      const b = offset + e.data.length;
      offset = b;
      while (k < found.length && found[k]!.end <= a) k++;
      let out = "";
      let at = a;
      for (let j = k; j < found.length && found[j]!.start < b; j++) {
        const f = found[j]!;
        out += joined.slice(at, Math.max(f.start, a)) + (f.start >= a ? (f.by ?? "***") : "");
        at = Math.min(f.end, b);
      }
      if (at === a && out === "") continue;
      spans.push({ start: e.tok.start, end: e.tok.end, by: JSON.stringify(out + joined.slice(at, b)) });
    }
  }
  return merge(spans);
}

/**
 * JSON text with credentials masked in place: a value under a secret key becomes "***" (each string in a
 * list or object under it too), and every other string is decoded, masked as text, and encoded again.
 * Everything else, numbers and spacing included, stays byte for byte. Lines that are not JSON are masked
 * as text.
 */
export function maskJsonText(text: string): string {
  const tally = { n: 0 };
  const spans = jsonSpans(text, tally) ?? jsonLineSpans(text, tally);
  return spans.length ? applySpans(text, spans) : text;
}

/**
 * A text artifact with credentials masked, read as its extension says, and how many values were
 * replaced. JSON and JSON lines are masked value by value and an asciinema recording stream by stream;
 * when they do not parse, and for any other text, the whole text is masked as text.
 */
export function maskText(text: string, ext: string): { text: string; count: number } {
  const tally = { n: 0 };
  let spans: Span[] | undefined;
  if (ext === ".cast") spans = castSpans(text, tally);
  else if (ext === ".json") spans = jsonSpans(text, tally);
  else if (ext === ".jsonl" || ext === ".ndjson") spans = jsonLineSpans(text, tally);
  if (!spans) {
    spans = findSecrets(text);
    tally.n = spans.length;
  }
  return { text: spans.length ? applySpans(text, spans) : text, count: spans.length ? tally.n : 0 };
}
