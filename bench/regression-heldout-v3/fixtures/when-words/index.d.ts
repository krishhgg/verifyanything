export type DateInput = Date | number | string;

export interface RelativeOptions {
  /** The moment to compare with. Default: now. */
  now?: DateInput;
  /** A language tag such as "en", "de", "de-AT", "fr", or "pl". Default: "en". */
  locale?: string;
  /** IANA time zone used to count calendar days. Default: the machine's time zone. */
  timeZone?: string;
}

export interface DurationOptions {
  locale?: string;
  /** "short" (1 h 5 min) or "long" (1 hour, 5 minutes). Default: "short". */
  style?: "short" | "long";
  /** How many units to show at most. Default: 2. */
  largest?: number;
}

export function relative(date: DateInput, options?: RelativeOptions): string;
export function duration(ms: number, options?: DurationOptions): string;

declare const whenWords: { relative: typeof relative; duration: typeof duration };
export default whenWords;
