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
  // va finds that folder in the home folder, as an MCP server started with only HOME does (userStateDir),
  // so tests and every va they start get a stand-in home.
  const home = mkdtempSync(join(tmpdir(), "va-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(home, { recursive: true, force: true });
}
