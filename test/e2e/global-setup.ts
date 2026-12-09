import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOnce } from "../build.js";

// Build once before any e2e file runs, so parallel files never rebuild dist/ under each other. The va these
// tests start keeps its per-person key in a state folder of its own, never the real one.
export default function setup(): () => void {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  buildOnce(root);
  const state = mkdtempSync(join(tmpdir(), "va-state-"));
  process.env.XDG_STATE_HOME = state;
  return () => rmSync(state, { recursive: true, force: true });
}
