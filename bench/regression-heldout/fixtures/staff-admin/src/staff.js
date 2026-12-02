import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { seed } from "./seed.js";

export const ROLES = ["viewer", "editor", "admin"];
export const PAGE_SIZE = 10;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const SORTS = ["name", "email", "role", "startDate", "hours"];

export class HttpError extends Error {
  constructor(status, body) {
    super(typeof body === "string" ? body : "invalid");
    this.status = status;
    this.body = typeof body === "string" ? { error: body } : body;
  }
}

/** Lower case, accents removed: "Zoë" and "zoe" match. */
export const fold = (s) => s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

function realDate(d) {
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().slice(0, 10) === d;
}

export class Staff {
  constructor(file) {
    this.file = file;
    this.people = [];
    this.queue = Promise.resolve();
  }

  async open() {
    try {
      this.people = JSON.parse(await readFile(this.file, "utf8"));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
      this.people = seed();
      await this.save();
    }
    return this;
  }

  /** Writes the whole list to a temporary file and renames it into place, one save at a time. */
  save() {
    const text = JSON.stringify(this.people, null, 2) + "\n";
    const run = async () => {
      await mkdir(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, this.file);
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }

  get(id) {
    const p = this.people.find((x) => x.id === id);
    if (!p) throw new HttpError(404, "No such person.");
    return p;
  }

  /** Field errors for a person as the form sends it. `id` is the person being edited, if any. */
  validate(input, id = null) {
    const errors = {};
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) errors.name = "Enter a name.";
    else if (name.length > 80) errors.name = "Names are at most 80 characters.";
    const email = typeof input.email === "string" ? input.email.trim() : "";
    if (!email) errors.email = "Enter an email address.";
    else if (!EMAIL.test(email)) errors.email = "Enter an email address like name@example.com.";
    else {
      const taken = this.people.find((p) => p.id !== id && p.email.toLowerCase() === email.toLowerCase());
      if (taken) errors.email = `That email is already used by ${taken.name}.`;
    }
    if (!ROLES.includes(input.role)) errors.role = "Choose a role.";
    if (!realDate(input.startDate ?? "")) errors.startDate = "Enter a real date.";
    else if (input.startDate < "2000-01-01") errors.startDate = "The start date can't be before 2000.";
    if (!Number.isInteger(input.hours) || input.hours < 1 || input.hours > 60) errors.hours = "Hours per week must be a whole number from 1 to 60.";
    const managerId = input.managerId || null;
    if (managerId !== null) {
      if (managerId === id) errors.managerId = "Someone can't be their own manager.";
      else if (!this.people.some((p) => p.id === managerId)) errors.managerId = "Choose a manager from the list.";
    }
    if (typeof input.active !== "boolean") errors.active = "Active must be on or off.";
    const notes = typeof input.notes === "string" ? input.notes : "";
    if (notes.length > 500) errors.notes = "Notes are at most 500 characters.";
    if (Object.keys(errors).length) throw new HttpError(422, { errors });
    return { name, email, role: input.role, startDate: input.startDate, hours: input.hours, managerId, active: input.active, notes };
  }

  async create(input) {
    const person = { id: randomUUID(), ...this.validate(input) };
    this.people.push(person);
    await this.save();
    return person;
  }

  async update(id, input) {
    const p = this.get(id);
    Object.assign(p, this.validate(input, id));
    await this.save();
    return p;
  }

  /** One page of people matching `q`, sorted by `sort`, ties by name. */
  list({ q = "", sort = "name", dir = "asc", page = 1 } = {}) {
    if (!SORTS.includes(sort)) sort = "name";
    const needle = fold(q.trim());
    const matches = this.people.filter((p) => !needle || fold(p.name).includes(needle) || fold(p.email).includes(needle));
    const sign = dir === "desc" ? -1 : 1;
    const byName = (a, b) => a.name.localeCompare(b.name, "en");
    matches.sort((a, b) => {
      const x = a[sort];
      const y = b[sort];
      const c = typeof x === "number" ? x - y : String(x).localeCompare(String(y), "en");
      return sign * c || byName(a, b);
    });
    const pages = Math.max(1, Math.ceil(matches.length / PAGE_SIZE));
    const n = Math.min(Math.max(1, Math.trunc(Number(page)) || 1), pages);
    const start = (n - 1) * PAGE_SIZE;
    return { items: matches.slice(start, start + PAGE_SIZE), total: matches.length, page: n, pages, pageSize: PAGE_SIZE };
  }
}
