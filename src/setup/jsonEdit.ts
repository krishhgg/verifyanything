import { isDeepStrictEqual } from "node:util";
import { createScanner, getNodeValue, parseTree, printParseErrorCode, SyntaxKind, type Node, type ParseError } from "jsonc-parser";

// Agent configs are edited as text. Setup inserts its entry and uninstall cuts it out again; every
// other byte stays as the person wrote it: comments, key order, indentation, line endings, and
// numbers too large for a double. Parsing and re-serializing would lose all of that.

export interface JsonConfig {
  /** The root object, or undefined for an empty file. */
  root?: Node;
  /** Why setup cannot edit this file safely, if it cannot. */
  problem?: string;
}

export interface JsonEditOptions {
  /** Whether trailing commas are valid in this config format (default true; Gemini CLI rejects them). */
  allowTrailingComma?: boolean;
}

/** Reads a config. Comments are allowed; trailing commas follow `opts.allowTrailingComma` (default true). */
export function readJsonConfig(text: string, opts: JsonEditOptions = {}): JsonConfig {
  if (!text.trim()) return {};
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: opts.allowTrailingComma ?? true, disallowComments: false });
  const first = errors[0];
  if (first) {
    const line = text.slice(0, first.offset).split("\n").length;
    return { problem: `not valid JSON: ${printParseErrorCode(first.error)} on line ${line}` };
  }
  if (!root || root.type !== "object") return { problem: "not a JSON object" };
  return { root };
}

/** The property nodes named `key` in `obj`. JSON allows repeats; readers keep the last one. */
function members(obj: Node, key: string): Node[] {
  return (obj.children ?? []).filter((p) => p.children?.[0]?.value === key);
}

export type ServerLookup = { problem: string } | { servers?: Node; entry?: Node };

/**
 * Finds `<serversKey>.<name>`. A name that appears twice is refused: JSON.parse keeps the last
 * copy, so the agent reads one entry while a text edit could change the other.
 */
export function findServer(root: Node | undefined, serversKey: string, name: string): ServerLookup {
  if (!root) return {};
  const all = members(root, serversKey);
  if (all.length > 1) return { problem: `has "${serversKey}" more than once.` };
  const servers = all[0]?.children?.[1];
  if (!servers) return {};
  if (servers.type !== "object") return { problem: `has a "${serversKey}" that is not an object.` };
  const entries = members(servers, name);
  if (entries.length > 1) return { problem: `has the "${name}" server more than once.` };
  return { servers, entry: entries[0]?.children?.[1] };
}

export function nodeValue(node: Node): unknown {
  return getNodeValue(node) as unknown;
}

// ---------------------------------------------------------------------------------------------
// Layout

interface Layout {
  eol: string;
  /** One level of indentation. */
  unit: string;
  /** For one-line objects: `{ "a": 1 }` rather than `{"a":1}`. */
  spaced: boolean;
}

function layoutOf(text: string): Layout {
  const indented = /^([ \t]+)\S/m.exec(text);
  return {
    eol: text.includes("\r\n") ? "\r\n" : "\n",
    unit: indented ? (indented[1]!.startsWith("\t") ? "\t" : indented[1]!) : "  ",
    spaced: /":\s/.test(text),
  };
}

function lineStart(text: string, offset: number): number {
  return text.lastIndexOf("\n", offset - 1) + 1;
}

/** The indentation of the line `offset` is on. */
function indentAt(text: string, offset: number): string {
  return /^[ \t]*/.exec(text.slice(lineStart(text, offset)))![0];
}

/** True when only spaces and tabs sit between the start of the line and `offset`. */
function startsLine(text: string, offset: number): boolean {
  return /^[ \t]*$/.test(text.slice(lineStart(text, offset), offset));
}

function spans(text: string, node: Node): string {
  return text.slice(node.offset, node.offset + node.length);
}

function multiline(text: string, obj: Node): boolean {
  if (spans(text, obj).includes("\n")) return true;
  // An empty object follows the object around it: `"mcpServers": {}` in a pretty file opens up.
  const parent = obj.parent?.parent;
  return !obj.children?.length && parent !== undefined && multiline(text, parent);
}

function inline(value: unknown, spaced: boolean): string {
  if (!spaced) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => inline(v, true)).join(", ")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value);
    return entries.length ? `{ ${entries.map(([k, v]) => `${JSON.stringify(k)}: ${inline(v, true)}`).join(", ")} }` : "{}";
  }
  return JSON.stringify(value);
}

/** A value laid out like the object it goes into. */
function render(value: unknown, indent: string, multi: boolean, layout: Layout): string {
  if (!multi) return inline(value, layout.spaced);
  return JSON.stringify(value, null, layout.unit).split("\n").join(layout.eol + indent);
}

/** The first token at or after `offset` that is not whitespace or a comment. */
function nextToken(text: string, offset: number): { kind: SyntaxKind; offset: number } {
  const scanner = createScanner(text, true);
  scanner.setPosition(offset);
  let kind = scanner.scan();
  while (kind === SyntaxKind.LineCommentTrivia || kind === SyntaxKind.BlockCommentTrivia) kind = scanner.scan();
  return { kind, offset: scanner.getTokenOffset() };
}

/** Where a property's line ends, after a trailing comma and a line comment, or -1 if more JSON follows on it. */
function endOfLine(text: string, from: number): number {
  const rest = /^[ \t]*(?:\/\/[^\r\n]*)?(?=\r?\n|$)/.exec(text.slice(from));
  return rest ? from + rest[0].length : -1;
}

interface Edit {
  offset: number;
  length: number;
  content: string;
}

/** Applies edits given in text order. Two insertions at one offset land in the order given. */
function apply(text: string, edits: Edit[]): string {
  let out = text;
  for (const e of edits.map((e, i) => ({ ...e, i })).sort((a, b) => b.offset - a.offset || b.i - a.i)) out = out.slice(0, e.offset) + e.content + out.slice(e.offset + e.length);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Edits

function insertMember(text: string, obj: Node, key: string, value: unknown): string {
  const layout = layoutOf(text);
  const multi = multiline(text, obj);
  const children = obj.children ?? [];
  const last = children.at(-1);
  const open = obj.offset + 1;
  const close = obj.offset + obj.length - 1;
  if (!last) {
    const inner = text.slice(open, close);
    if (!multi) return apply(text, [{ offset: open, length: inner.trim() ? 0 : inner.length, content: `${JSON.stringify(key)}:${layout.spaced ? " " : ""}${render(value, "", false, layout)}` }]);
    const parentIndent = indentAt(text, obj.offset);
    const indent = parentIndent + layout.unit;
    const member = `${layout.eol}${indent}${JSON.stringify(key)}: ${render(value, indent, true, layout)}`;
    // A comment inside the empty object stays above the new member; otherwise the braces open up around it.
    return inner.trim()
      ? apply(text, [{ offset: open + inner.trimEnd().length, length: 0, content: member }])
      : apply(text, [{ offset: open, length: inner.length, content: `${member}${layout.eol}${parentIndent}` }]);
  }
  const lastEnd = last.offset + last.length;
  const after = nextToken(text, lastEnd);
  const trailingComma = after.kind === SyntaxKind.CommaToken;
  if (!multi) {
    const sep = layout.spaced ? " " : "";
    return apply(text, [{ offset: lastEnd, length: 0, content: `,${sep}${JSON.stringify(key)}:${sep}${render(value, "", false, layout)}` }]);
  }
  const indent = startsLine(text, last.offset) ? indentAt(text, last.offset) : indentAt(text, obj.offset) + layout.unit;
  // Keep the person's trailing-comma style: the new last member gets one if the old last member had one.
  const member = `${layout.eol}${indent}${JSON.stringify(key)}: ${render(value, indent, true, layout)}${trailingComma ? "," : ""}`;
  const comma = trailingComma ? "" : ",";
  const insertAt = trailingComma ? after.offset + 1 : lastEnd;
  const lineEnd = endOfLine(text, insertAt);
  // The new member goes on its own line, after a comment that ends the last member's line.
  if (lineEnd !== -1) return apply(text, [...(comma ? [{ offset: lastEnd, length: 0, content: comma }] : []), { offset: lineEnd, length: 0, content: member }]);
  // More JSON follows on that line, such as the closing brace.
  return apply(text, [{ offset: insertAt, length: 0, content: comma + member }]);
}

function hasComment(text: string): boolean {
  return /\/[/*]/.test(text);
}

function removeMember(text: string, obj: Node, prop: Node, opts: JsonEditOptions = {}): string {
  const children = obj.children ?? [];
  const k = children.indexOf(prop);
  const start = prop.offset;
  const end = prop.offset + prop.length;
  const after = nextToken(text, end);
  const ownComma = after.kind === SyntaxKind.CommaToken;
  // The member with its own comma.
  const stop = ownComma ? after.offset + 1 : end;
  const hasNext = k < children.length - 1;
  const prev = children[k - 1];
  const commentBeforeOwnComma = ownComma && hasComment(text.slice(end, after.offset));
  // A member on its own line goes with the line break before it, the one insertMember adds, so a
  // file with mixed line endings keeps each of its own.
  const ownLine = startsLine(text, start);
  const first = lineStart(text, start);
  const from = ownLine ? first - (text.startsWith("\r\n", first - 2) ? 2 : 1) : start;
  const lineEnd = ownLine && !commentBeforeOwnComma ? endOfLine(text, stop) : -1;
  if (lineEnd !== -1) {
    // Whole lines, with a comment at the end of the member's last line.
    const edits: Edit[] = [{ offset: from, length: lineEnd - from, content: "" }];
    // The last member had no comma, so the one before it must lose its own.
    if (!hasNext && !ownComma && prev) {
      const comma = nextToken(text, prev.offset + prev.length);
      if (comma.kind === SyntaxKind.CommaToken) edits.push({ offset: comma.offset, length: 1, content: "" });
    }
    const out = apply(text, edits);
    return children.length === 1 ? collapseEmpty(out, obj.offset) : out;
  }
  // More JSON shares the member's line (or a comment sits between the member and its comma).
  if (hasNext) {
    const next = children[k + 1]!;
    if (!hasComment(text.slice(end, next.offset))) {
      return apply(text, [{ offset: start, length: next.offset - start, content: "" }]);
    }
    if (!commentBeforeOwnComma) {
      return apply(text, [{ offset: start, length: stop - start, content: "" }]);
    }
    return apply(text, [
      { offset: start, length: end - start, content: "" },
      { offset: after.offset, length: 1, content: "" },
    ]);
  }
  if (prev) {
    const prevEnd = prev.offset + prev.length;
    const comma = nextToken(text, prevEnd);
    if (!hasComment(text.slice(prevEnd, start))) {
      return apply(text, [{ offset: prevEnd, length: end - prevEnd, content: "" }]);
    }
    const edits: Edit[] = [];
    if (!ownComma && comma.kind === SyntaxKind.CommaToken) {
      if (!hasComment(text.slice(comma.offset + 1, start))) {
        edits.push({ offset: comma.offset, length: end - comma.offset, content: "" });
      } else {
        edits.push({ offset: comma.offset, length: 1, content: "" }, { offset: start, length: end - start, content: "" });
      }
    } else if (!commentBeforeOwnComma) {
      edits.push({ offset: start, length: stop - start, content: "" });
    } else {
      edits.push({ offset: start, length: end - start, content: "" }, { offset: after.offset, length: 1, content: "" });
    }
    return apply(text, edits);
  }
  if (commentBeforeOwnComma) {
    return collapseEmpty(
      apply(text, [
        { offset: start, length: end - start, content: "" },
        { offset: after.offset, length: 1, content: "" },
      ]),
      obj.offset,
    );
  }
  const joined = collapseEmpty(apply(text, [{ offset: from, length: stop - from, content: "" }]), obj.offset);
  if (!ownLine || !readJsonConfig(joined, opts).problem) return joined;
  // The line above ends in a // comment, which would swallow the closing braces that follow the
  // member on its line: keep that line break.
  return collapseEmpty(apply(text, [{ offset: first, length: stop - first, content: "" }]), obj.offset);
}

/** `{` followed only by whitespace and `}` becomes `{}`. */
function collapseEmpty(text: string, open: number): string {
  const m = /^\{\s*\}/.exec(text.slice(open));
  return m ? text.slice(0, open) + "{}" + text.slice(open + m[0].length) : text;
}

function replaceValue(text: string, obj: Node, value: Node, next: unknown): string {
  const layout = layoutOf(text);
  const multi = multiline(text, obj);
  return apply(text, [{ offset: value.offset, length: value.length, content: render(next, indentAt(text, value.parent!.offset), multi, layout) }]);
}

/** Sets `<serversKey>.<name>` to `entry`, creating the servers object if needed. */
export function setServer(text: string, serversKey: string, name: string, entry: unknown, opts: JsonEditOptions = {}): string {
  const { root, problem } = readJsonConfig(text, opts);
  if (problem) throw new Error(problem);
  if (!root) return JSON.stringify({ [serversKey]: { [name]: entry } }, null, 2) + "\n";
  const found = findServer(root, serversKey, name);
  if ("problem" in found) throw new Error(found.problem);
  const out = !found.servers
    ? insertMember(text, root, serversKey, { [name]: entry })
    : found.entry
      ? replaceValue(text, found.servers, found.entry, entry)
      : insertMember(text, found.servers, name, entry);
  return checked(
    text,
    out,
    (value) => {
      const servers = value[serversKey];
      value[serversKey] = { ...(servers && typeof servers === "object" ? servers : {}), [name]: entry };
    },
    undefined,
    opts,
  );
}

/**
 * Sets the `fields` of the `<serversKey>.<name>` object, adds the `defaults` it lacks, and keeps every
 * other member: an update to a new launcher must not drop the env vars or other settings the person
 * added to the entry.
 */
export function updateServer(text: string, serversKey: string, name: string, fields: Record<string, unknown>, defaults: Record<string, unknown> = {}, opts: JsonEditOptions = {}): string {
  const lookup = (t: string): Node => {
    const { root, problem } = readJsonConfig(t, opts);
    if (problem) throw new Error(problem);
    const found = findServer(root, serversKey, name);
    if ("problem" in found) throw new Error(found.problem);
    if (!found.entry || found.entry.type !== "object") throw new Error(`has no "${name}" server object to update.`);
    return found.entry;
  };
  const missing = Object.entries(defaults).filter(([k]) => !members(lookup(text), k).length);
  const set = { ...Object.fromEntries(missing), ...fields };
  let out = text;
  for (const [key, value] of Object.entries(set)) {
    const entry = lookup(out);
    const props = members(entry, key);
    if (props.length > 1) throw new Error(`has "${key}" more than once in the "${name}" server.`);
    const prop = props[0]?.children?.[1];
    out = prop ? replaceValue(out, entry, prop, value) : insertMember(out, entry, key, value);
  }
  return checked(
    text,
    out,
    (value) => {
      Object.assign((value[serversKey] as Record<string, Record<string, unknown>>)[name]!, set);
    },
    undefined,
    opts,
  );
}

/**
 * Removes `<serversKey>.<name>`, if present. With `dropEmptyServers`, a servers object left with
 * nothing in it, not even a comment, goes too: setup created it.
 */
export function removeServer(text: string, serversKey: string, name: string, opts: { dropEmptyServers?: boolean } & JsonEditOptions = {}): string {
  const { root, problem } = readJsonConfig(text, opts);
  if (problem) throw new Error(problem);
  const found = findServer(root, serversKey, name);
  if ("problem" in found) throw new Error(found.problem);
  if (!found.servers || !found.entry) return text;
  let out = removeMember(text, found.servers, found.entry.parent!, opts);
  const after = readJsonConfig(out, opts).root;
  const servers = after && members(after, serversKey)[0];
  if (opts.dropEmptyServers && servers && spans(out, servers.children![1]!) === "{}") out = removeMember(out, after, servers, opts);
  // A servers object setup created may stay, empty, when a comment inside it keeps it open.
  return checked(text, out, (value) => delete (value[serversKey] as Record<string, unknown>)[name], opts.dropEmptyServers ? serversKey : undefined, opts);
}

/**
 * Returns `after` only if it parses to exactly what `before` holds with `change` applied. A text edit
 * that would break the file, or change anything else, throws, and the caller writes nothing.
 */
export function checked(before: string, after: string, change: (value: Record<string, unknown>) => void, emptyMayGo?: string, opts: JsonEditOptions = {}): string {
  const value = (text: string): Record<string, unknown> | undefined => {
    const { root, problem } = readJsonConfig(text, opts);
    if (problem) return undefined;
    const v = JSON.parse(JSON.stringify(root ? getNodeValue(root) : {})) as Record<string, unknown>;
    const e = emptyMayGo === undefined ? undefined : v[emptyMayGo];
    if (e && typeof e === "object" && Object.keys(e).length === 0) delete v[emptyMayGo!];
    return v;
  };
  const expected = value(before)!;
  change(expected);
  const got = value(after);
  if (!got || !isDeepStrictEqual(got, value(JSON.stringify(expected)))) {
    throw new Error(`setup could not make this edit as text without changing other settings, so it left the file as it was. Make the change by hand.`);
  }
  return after;
}

/** True when the config has a `<serversKey>` member. */
export function hasServers(text: string, serversKey: string, opts: JsonEditOptions = {}): boolean {
  const { root } = readJsonConfig(text, opts);
  return root !== undefined && members(root, serversKey).length > 0;
}
