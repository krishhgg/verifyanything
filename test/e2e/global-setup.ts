import { execProgram } from "../../src/core/exec.js";
import { fileURLToPath } from "node:url";

// Build once before any e2e file runs, so parallel files never rebuild dist/ under each other.
export default function setup(): void {
  const root = fileURLToPath(new URL("../..", import.meta.url));
  // npm is npm.cmd on Windows, which execProgram starts through cmd.exe.
  execProgram("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
}
