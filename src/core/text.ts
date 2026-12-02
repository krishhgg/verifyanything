/** Text a sentence ends with its own period: a trailing period is dropped, so the sentence has one. */
export const bare = (s: string): string => s.trim().replace(/[\s.]+$/, "");

/** Text placed mid-sentence: no trailing period, and a capital first letter lowered unless it starts an acronym or is "I". */
export function clause(s: string): string {
  const t = bare(s);
  return /^[A-Z](?![A-Z0-9])/.test(t) && !/^I\b/.test(t) ? t[0]!.toLowerCase() + t.slice(1) : t;
}
