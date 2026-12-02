"use strict";
const fs = require("node:fs");
const path = require("node:path");

const LOCALES_DIR = path.join(__dirname, "..", "locales");
const SUPPORTED = ["en", "de", "fr", "pl"];

/** The supported language for a tag: exact match, then the tag's language, then English. */
function pickLocale(locale) {
  const wanted = String(locale || "en").toLowerCase();
  if (SUPPORTED.includes(wanted)) return wanted;
  const base = wanted.split(/[-_]/)[0];
  if (SUPPORTED.includes(base)) return base;
  return "en";
}

const strings = new Map();
function stringsFor(locale) {
  if (!strings.has(locale)) {
    strings.set(locale, JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, `${locale}.json`), "utf8")));
  }
  return strings.get(locale);
}

const pluralRules = new Map();
function pluralCategory(locale, n) {
  if (!pluralRules.has(locale)) pluralRules.set(locale, new Intl.PluralRules(locale));
  return pluralRules.get(locale).select(n);
}

function fill(forms, locale, n) {
  const form = forms[pluralCategory(locale, n)] ?? forms.other;
  return form.replace("{n}", String(n));
}

const ISO = /^(\d{4})-(\d{2})-(\d{2})(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/;

function toDate(value, name) {
  const bad = () => new TypeError(`when-words: ${name} is not a valid date: ${String(value)}`);
  if (!(value instanceof Date) && typeof value !== "number" && typeof value !== "string") throw bad();
  const d = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(d.getTime())) throw bad();
  // new Date() rolls days that do not exist (February 30) into the next month; refuse them instead.
  const day = typeof value === "string" ? ISO.exec(value) : null;
  if (typeof value === "string" && !day) throw bad();
  if (day) {
    const [, y, m, dd] = day.map(Number);
    if (m < 1 || m > 12 || dd < 1 || dd > new Date(Date.UTC(y, m, 0)).getUTCDate()) throw bad();
  }
  return d;
}

// One formatter per time zone: creating Intl formatters is slow.
const dayFormatters = new Map();
function calendarDay(date, timeZone) {
  if (timeZone !== undefined && (typeof timeZone !== "string" || timeZone === "")) {
    throw new RangeError(`when-words: unknown time zone ${JSON.stringify(timeZone)}`);
  }
  const key = timeZone ?? "";
  if (!dayFormatters.has(key)) {
    dayFormatters.set(key, new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "numeric", day: "numeric" }));
  }
  const parts = {};
  for (const p of dayFormatters.get(key).formatToParts(date)) parts[p.type] = Number(p.value);
  return { year: parts.year, month: parts.month, index: Date.UTC(parts.year, parts.month - 1, parts.day) / 86_400_000 };
}

function relative(date, options = {}) {
  const { now = new Date(), locale = "en", timeZone } = options;
  const d = toDate(date, "date");
  const n = toDate(now, "now");
  const loc = pickLocale(locale);
  const s = stringsFor(loc);
  calendarDay(n, timeZone); // an unknown time zone throws a RangeError here, however close the dates are
  const diff = d.getTime() - n.getTime();
  const dir = diff < 0 ? "past" : "future";
  const seconds = Math.abs(diff) / 1000;
  if (seconds < 45) return s.now;
  const minutes = seconds / 60;
  if (minutes < 45) return fill(s[dir].minute, loc, Math.max(1, Math.round(minutes)));
  const hours = minutes / 60;
  const a = calendarDay(d, timeZone);
  const b = calendarDay(n, timeZone);
  const days = Math.abs(a.index - b.index);
  if (hours < 22 || days === 0) return fill(s[dir].hour, loc, Math.max(1, Math.round(hours)));
  if (days === 1) return dir === "past" ? s.yesterday : s.tomorrow;
  if (days < 7) return fill(s[dir].day, loc, days);
  if (days < 28) return fill(s[dir].week, loc, Math.floor(days / 7));
  const months = Math.max(1, Math.abs(a.year * 12 + a.month - (b.year * 12 + b.month)));
  if (months < 12) return fill(s[dir].month, loc, months);
  return fill(s[dir].year, loc, Math.floor(months / 12));
}

const UNITS = ["day", "hour", "minute", "second"];
const SIZES_MS = [86_400_000, 3_600_000, 60_000, 1000];

function duration(ms, options = {}) {
  const { locale = "en", style = "short", largest = 2 } = options;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
    throw new TypeError(`when-words: duration needs a number of milliseconds of 0 or more, got ${String(ms)}`);
  }
  if (!Number.isInteger(largest) || largest < 1) throw new TypeError(`when-words: largest must be a whole number of 1 or more`);
  const loc = pickLocale(locale);
  const s = stringsFor(loc).duration;
  const forms = s[style === "long" ? "long" : "short"];
  const total = Math.round(ms);
  const fits = SIZES_MS.findIndex((size) => total >= size);
  const first = fits === -1 ? UNITS.length - 1 : fits;
  const last = Math.min(first + largest - 1, UNITS.length - 1);
  // Round once, at the smallest unit shown, then split: 1 h 59 min 40 s shown to minutes is 2 h.
  let rest = Math.round(total / SIZES_MS[last]) * SIZES_MS[last];
  const parts = [];
  for (let i = 0; i <= last; i++) {
    const k = Math.floor(rest / SIZES_MS[i]);
    rest -= k * SIZES_MS[i];
    if (k > 0) parts.push(fill(forms[UNITS[i]], loc, k));
  }
  if (parts.length === 0) parts.push(fill(forms.second, loc, 0));
  return parts.join(style === "long" ? s.longSeparator : " ");
}

module.exports = { relative, duration };
// `import whenWords from "when-words"` and `require("when-words").default` give the same object.
module.exports.default = module.exports;
