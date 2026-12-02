import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Bookings on disk as JSON. Every save writes a temporary file and renames it over the old one, so a crash
 * mid-write never leaves a half file. Saves run one at a time, in the order they were asked for.
 */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.file = join(dir, "bookings.json");
    this.queue = Promise.resolve();
    this.n = 0;
  }

  async load() {
    let raw;
    try {
      raw = JSON.parse(await readFile(this.file, "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
    // JSON keeps dates as strings: turn them back into Date objects.
    return raw.map((b) => ({ ...b, start: new Date(b.start), end: new Date(b.end) }));
  }

  save(bookings) {
    const text = JSON.stringify(bookings, null, 2) + "\n";
    const run = async () => {
      await mkdir(this.dir, { recursive: true });
      const tmp = `${this.file}.${process.pid}.${++this.n}.tmp`;
      await writeFile(tmp, text);
      await rename(tmp, this.file);
    };
    this.queue = this.queue.then(run, run);
    return this.queue;
  }
}
