const pad = (n) => String(n).padStart(2, "0");

/** 20260304T090000Z: the iCalendar form of a UTC instant. */
export function icsTime(d) {
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

const text = (s) => s.replace(/\\/g, "\\\\").replace(/;/g, "\;").replace(/,/g, "\\,").replace(/\n/g, "\\n");

/** One booking as an .ics file that calendar apps can import. */
export function toIcs(b, roomName) {
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//room-booking//EN",
    "BEGIN:VEVENT",
    `UID:${b.id}@room-booking`,
    `DTSTAMP:${icsTime(b.start)}`,
    `DTSTART:${icsTime(b.start)}`,
    `DTEND:${icsTime(b.end)}`,
    `SUMMARY:${text(b.title)}`,
    `LOCATION:${text(roomName)}`,
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
