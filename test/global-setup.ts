import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOnce } from "./build.js";

// Build dist/ once before any test file runs. Test files that each rebuilt it ran tsc at the same time,
// and one could import a file the other was halfway through writing.
// va keeps a key per person in their state folder (see userStateDir in src/core/evidence.ts). Tests and
// the va they start use a folder of their own, never the real one.
export default function setup(): () => void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  buildOnce(root);
  // va finds that folder in the home folder, as an MCP server started with only HOME does (userStateDir),
  // so tests and every va they start get a stand-in home.
  const home = mkdtempSync(join(tmpdir(), "va-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(home, { recursive: true, force: true });
}
