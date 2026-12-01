import { fileURLToPath } from "node:url";
import { execProgram } from "../src/core/exec.js";

// Build dist/ once before any test file runs. Test files that each rebuilt it ran tsc at the same time,
// and one could import a file the other was halfway through writing.
export default function setup(): void {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // npm is npm.cmd on Windows, which execProgram starts through cmd.exe.
  execProgram("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
}
