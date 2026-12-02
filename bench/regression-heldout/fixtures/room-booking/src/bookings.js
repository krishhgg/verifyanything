import { randomUUID } from "node:crypto";
import { MAX_MINUTES, ROOMS, STEP_MINUTES } from "./config.js";
import { dayRange, isZone, zonedToUtc } from "./tz.js";

export class BookingError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;

/** Two bookings clash when their times overlap. One may start the minute the other ends. */
export function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

/** Checks a booking request and turns its local times into UTC instants. */
export function parseRequest(input) {
  const { room, title, date, start, end, zone } = input ?? {};
  const r = ROOMS.find((x) => x.id === room);
  if (!r) throw new BookingError(400, `Unknown room "${room}".`);
  if (typeof title !== "string" || !title.trim()) throw new BookingError(400, "A booking needs a title.");
  if (title.length > 80) throw new BookingError(400, "Titles are at most 80 characters.");
  if (!DATE.test(date ?? "") || !TIME.test(start ?? "") || !TIME.test(end ?? "")) throw new BookingError(400, "Give date as YYYY-MM-DD and start and end as HH:MM.");
  if (!isZone(zone)) throw new BookingError(400, `Unknown time zone "${zone}".`);
  const attendees = Number(input.attendees ?? 1);
  if (!Number.isInteger(attendees) || attendees < 1) throw new BookingError(400, "Attendees must be a whole number, at least 1.");
  if (attendees > r.capacity) throw new BookingError(400, `${r.name} seats ${r.capacity}.`);
  for (const t of [start, end]) {
    if (Number(t.slice(3)) % STEP_MINUTES !== 0) throw new BookingError(400, `Times go in steps of ${STEP_MINUTES} minutes.`);
  }
  const s = zonedToUtc(date, start, zone);
  const e = zonedToUtc(date, end, zone);
  if (s === null || e === null) throw new BookingError(400, `That time does not exist in ${zone} on ${date}: the clocks skip it.`);
  if (e <= s) throw new BookingError(400, "The end must be after the start.");
  if (e - s > MAX_MINUTES * 60000) throw new BookingError(400, `Bookings last at most ${MAX_MINUTES / 60} hours.`);
  return { room: r.id, title: title.trim(), attendees, start: new Date(s), end: new Date(e) };
}

export class Bookings {
  constructor(store) {
    this.store = store;
    this.items = [];
  }

  async open() {
    this.items = await this.store.load();
    return this;
  }

  /** Bookings that touch the local day `date` in `zone`, earliest first. */
  list(date, zone) {
    if (!DATE.test(date ?? "")) throw new BookingError(400, "Give date as YYYY-MM-DD.");
    if (!isZone(zone)) throw new BookingError(400, `Unknown time zone "${zone}".`);
    const [from, to] = dayRange(date, zone);
    return this.items.filter((b) => b.start < to && b.end > from).sort((a, b) => a.start - b.start);
  }

  get(id) {
    const b = this.items.find((x) => x.id === id);
    if (!b) throw new BookingError(404, "No such booking.");
    return b;
  }

  async create(input) {
    const b = parseRequest(input);
    const clash = this.items.find((x) => x.room === b.room && overlaps(x, b));
    if (clash) throw new BookingError(409, `${b.room} is already booked then ("${clash.title}").`);
    const booking = { id: randomUUID(), ...b };
    this.items.push(booking);
    try {
      await this.store.save(this.items);
    } catch (err) {
      // Not saved: take it back out, so the server shows only what is on disk. A save queued meanwhile may already
      // hold it, so save again after that one.
      this.items = this.items.filter((x) => x !== booking);
      this.store.save(this.items).catch(() => {});
      throw err;
    }
    return booking;
  }

  async cancel(id) {
    const i = this.items.findIndex((x) => x.id === id);
    if (i === -1) throw new BookingError(404, "No such booking.");
    const [removed] = this.items.splice(i, 1);
    try {
      await this.store.save(this.items);
    } catch (err) {
      this.items.push(removed);
      this.store.save(this.items).catch(() => {});
      throw err;
    }
  }
}
