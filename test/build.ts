import { constants } from "node:os";
import { execProgram } from "../src/core/exec.js";

/**
 * Builds dist/ once, for a global setup. A build the system stops with a signal, as it does under a heavy
 * load when memory runs out, would read as a failing test: a check run by can-fail would then look like it
 * failed for the wrong reason. The error says what happened instead.
 */
export function buildOnce(root: string): void {
  try {
    // npm is npm.cmd on Windows, which execProgram starts through cmd.exe.
    execProgram("npm", ["run", "build"], { cwd: root, stdio: "inherit" });
  } catch (e) {
    throw new Error(buildFailure(e as { status?: number | null; signal?: NodeJS.Signals | null }));
  }
}

/**
 * Why the build failed. npm reports a step the system killed as exit 128 plus the signal's number, such
 * as 137 for SIGKILL, and a killed npm comes back with the signal itself.
 */
export function buildFailure(e: { status?: number | null; signal?: NodeJS.Signals | null }): string {
  const fromStatus = e.status && e.status > 128 ? Object.entries(constants.signals).find(([, n]) => n === e.status! - 128)?.[0] : undefined;
  const signal = e.signal ?? fromStatus;
  if (signal) {
    const how = e.signal ? "" : ` (exit ${e.status})`;
    return `npm run build was stopped by ${signal}${how}, so no test ran. This is not a test failure. The system stops a build like this most often when memory runs out under a heavy load. Rerun once the machine is less busy.`;
  }
  return `npm run build failed (exit ${e.status ?? "unknown"}), so no test ran. Its output is above.`;
}
