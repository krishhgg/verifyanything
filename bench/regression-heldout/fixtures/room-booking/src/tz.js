// Time zone math with the built-in Intl API. Bookings are stored as UTC instants; people type and read local
// wall-clock times in a named IANA zone such as "Europe/Berlin".

const formatters = new Map();

function formatter(zone) {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    formatters.set(zone, f);
  }
  return f;
}

export function isZone(zone) {
  if (typeof zone !== "string" || !zone) return false;
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock parts in `zone` at the instant `ms`. */
function partsAt(ms, zone) {
  const p = {};
  for (const x of formatter(zone).formatToParts(new Date(ms))) if (x.type !== "literal") p[x.type] = Number(x.value);
  return p;
}

/** Minutes the zone is ahead of UTC at the instant `ms` (Berlin in summer: 120). */
export function offsetMinutes(ms, zone) {
  const p = partsAt(ms, zone);
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60000);
}

const pad = (n) => String(n).padStart(2, "0");

/** The local date ("2026-03-04") and time ("09:30") in `zone` at the instant `ms`. */
export function utcToZoned(ms, zone) {
  const p = partsAt(ms, zone);
  return { date: `${p.year}-${pad(p.month)}-${pad(p.day)}`, time: `${pad(p.hour)}:${pad(p.minute)}` };
}

/**
 * The UTC instant of a local date and time in `zone`, using the zone's offset on that date, so a 09:00 booking
 * stays at 09:00 local after a daylight saving change. Returns null for a local time the zone skips (the hour
 * clocks jump over in spring).
 */
export function zonedToUtc(date, time, zone) {
  const [y, mo, d] = date.split("-").map(Number);
  const [h, mi] = time.split(":").map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi);
  let utc = wall - offsetMinutes(wall, zone) * 60000;
  utc = wall - offsetMinutes(utc, zone) * 60000;
  const back = utcToZoned(utc, zone);
  if (back.date !== date || back.time !== time) return null;
  return utc;
}

/** The next calendar date after "YYYY-MM-DD". */
export function nextDate(date) {
  const [y, mo, d] = date.split("-").map(Number);
  const next = new Date(Date.UTC(y, mo - 1, d + 1));
  return `${next.getUTCFullYear()}-${pad(next.getUTCMonth() + 1)}-${pad(next.getUTCDate())}`;
}

/** [start, end) in UTC milliseconds of the local day `date` in `zone`. */
export function dayRange(date, zone) {
  // A few zones skip midnight itself when daylight saving starts; their day then starts at 01:00.
  const start = (d) => zonedToUtc(d, "00:00", zone) ?? zonedToUtc(d, "01:00", zone);
  return [start(date), start(nextDate(date))];
}
