import { fileURLToPath } from "node:url";
import { buildOnce } from "../build.js";

// Build once before any e2e file runs, so parallel files never rebuild dist/ under each other.
export default function setup(): void {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  buildOnce(root);
}
