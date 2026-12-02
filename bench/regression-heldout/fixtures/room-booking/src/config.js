import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const ROOMS = [
  { id: "atlas", name: "Atlas", capacity: 4 },
  { id: "borealis", name: "Borealis", capacity: 8 },
  { id: "cirrus", name: "Cirrus", capacity: 12 },
];

/** Bookings start and end on a quarter hour and last at most this long. */
export const STEP_MINUTES = 15;
export const MAX_MINUTES = 4 * 60;

export const PORT = Number(process.env.PORT ?? 4310);
export const DATA_DIR = process.env.DATA_DIR ?? join(here, "..", "data");
