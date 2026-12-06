/**
 * The end of `s` once a trailing run of characters that `strip` accepts is dropped. A loop from the end:
 * an end-anchored regex such as /[\s.]+$/ takes time that grows with the square of a long run that does
 * not reach the end, and check output or checks.json can hold one.
 */
export function trimEndWhile(s: string, strip: (c: string) => boolean): string {
  let end = s.length;
  while (end > 0 && strip(s[end - 1]!)) end--;
  return s.slice(0, end);
}

/** Text a sentence ends with its own period: a trailing period is dropped, so the sentence has one. */
export const bare = (s: string): string => trimEndWhile(s.trim(), (c) => c === "." || /\s/.test(c));

/** Text placed mid-sentence: no trailing period, and a capital first letter lowered unless it starts an acronym or is "I". */
export function clause(s: string): string {
  const t = bare(s);
  return /^[A-Z](?![A-Z0-9])/.test(t) && !/^I\b/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t;
}

/**
 * Text from the repo or from git for an error message. The message reaches a terminal and the text may
 * come from someone else's commit, so control characters and bidirectional marks are written as escapes.
 */
export function escaped(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f؜‎‏‪-‮⁦-⁩]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
