import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildOnce } from "../build.js";

// Build once before any e2e file runs, so parallel files never rebuild dist/ under each other. The va these
// tests start keeps its per-person key in a state folder of its own, never the real one.
export default function setup(): () => void {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  buildOnce(root);
  // Playwright looks for its browsers in the home folder's cache: keep the real one, so the on-screen
  // tests still find Chromium. It only reads the browser from there.
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= browserCache();
  // va finds that folder in the home folder, as an MCP server started with only HOME does (userStateDir),
  // so tests and every va they start get a stand-in home.
  const home = mkdtempSync(join(tmpdir(), "va-home-"));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  return () => rmSync(home, { recursive: true, force: true });
}

/** Where Playwright keeps its browsers by default. */
function browserCache(): string {
  if (process.platform === "darwin") return join(homedir(), "Library", "Caches", "ms-playwright");
  if (process.platform === "win32") return join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright");
  return join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "ms-playwright");
}
