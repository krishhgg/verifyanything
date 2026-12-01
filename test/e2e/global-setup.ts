import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Build once before any e2e file runs, so parallel files never rebuild dist/ under each other.
export default function setup(): void {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  execFileSync("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
}
