import { mkdir, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/** One JSON file per game. Writes go to a temporary file that is renamed into place. */
export class Store {
  constructor(dir) {
    this.dir = dir;
    this.n = 0;
  }

  async load(id) {
    try {
      return JSON.parse(await readFile(join(this.dir, `${id}.json`), "utf8"));
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  async save(game) {
    await mkdir(this.dir, { recursive: true });
    const file = join(this.dir, `${game.id}.json`);
    const tmp = `${file}.${process.pid}.${++this.n}.tmp`;
    await writeFile(tmp, JSON.stringify(game));
    await rename(tmp, file);
  }

  async ids() {
    try {
      return (await readdir(this.dir)).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    } catch (err) {
      if (err.code === "ENOENT") return [];
      throw err;
    }
  }
}
