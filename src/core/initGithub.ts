import { createRequire } from "node:module";
import type { InitImage, InitOptions } from "./init.js";

export const workflowPath = ".github/workflows/verify-anything.yml";
const statusName = "Verify Anything gate";
const defaultNode = "24.19.0";

type Read = (path: string) => InitImage | undefined;
interface Environment {
  steps: string;
  prepare: string;
  inputs: string[];
  notes: string[];
}

// Only a numeric version goes into the YAML. Never turn a version file or
// local preparation instructions into a shell command.
function runtime(name: "node" | "python", override: string | undefined, pins: string[], read: Read) {
  const notes: string[] = [];
  const versions = pins.map((p) => read(p)?.text.trim().replace(/^v/, "") ?? "");
  const numericPins = versions.filter((v) => /^\d+(?:\.\d+){0,2}$/.test(v));
  const numeric = numericPins.sort((a, b) => b.split(".").length - a.split(".").length)[0];
  if (numeric && numericPins.some((v) => {
    const series = v.split(".").slice(0, 2).join(".");
    return numeric !== series && !numeric.startsWith(series + ".");
  })) {
    throw new Error(`The versions in ${pins.join(" and ")} conflict. Make the runtime files agree before setting up GitHub checks.`);
  }
  const hint = numeric
    ? `Use --${name}-version with an exact version matching ${[...numeric.split("."), "x", "y"].slice(0, 3).join(".")}.`
    : `Use --${name}-version with an exact version such as ${name === "node" ? defaultNode : "3.13.15"}.`;
  const version = override ?? versions.find((v) => /^\d+\.\d+\.\d+$/.test(v)) ??
    (versions.length === 0 && name === "node" ? defaultNode : "");
  if (!override && !versions.length && name === "node") {
    notes.push(`Using the default Node version ${defaultNode}. Set --node-version if the project needs a different release.`);
  }
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error(pins.length ? `Check ${pins.join(" and ")}. ${hint}` : hint);
  for (const [i, prefix] of versions.entries()) {
    if (!/^\d+(?:\.\d+){0,2}$/.test(prefix)) {
      if (override === undefined) throw new Error(`Check ${pins[i]}. ${hint}`);
      notes.push(`Could not compare ${pins[i]} with ${version}. Check the chosen runtime before committing.`);
    } else if (version !== prefix && !version.startsWith(prefix + ".")) {
      if (override === undefined || prefix.split(".").length !== 3 || !version.startsWith(prefix.slice(0, prefix.lastIndexOf(".") + 1))) {
        throw new Error(`The GitHub runtime conflicts with ${pins[i]}. ${hint}`);
      }
      notes.push(`Overriding the patch version in ${pins[i]} with ${version}. Confirm that the checks pass on both versions.`);
    }
  }
  return { version, notes };
}

function pythonEnvironment(opts: InitOptions, files: Set<string>, read: Read): Environment {
  const pins = files.has(".python-version") ? [".python-version"] : [];
  const { version, notes } = runtime("python", opts.pythonVersion, pins, read);
  const path = opts.requirements ?? "requirements.txt";
  if (!path.split("/").every((s) => /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(s))) {
    throw new Error("Use a relative --requirements path such as ci/requirements.txt.");
  }
  const contents = read(path)?.text ?? "";
  // pip uses Python's splitlines(). A hidden separator inside a comment
  // could otherwise turn part of the comment into an unchecked entry.
  const lines = contents.split(/\r?\n/);
  const declaresEncoding = lines.slice(0, 2).some((s) => /^\s*#.*coding[:=]/i.test(s));
  const requirements = lines.map((s) => s.trim()).filter((s) => s && !s.startsWith("#"));
  if (declaresEncoding || /\r(?!\n)|[\v\f\x1c-\x1e\x85\u2028\u2029]/.test(contents) || !requirements.length ||
      !requirements.every((s) => /^[a-zA-Z0-9][\w.-]*==[a-zA-Z0-9][a-zA-Z0-9.+_-]*$/.test(s))) {
    throw new Error(`Use --requirements with a file listing every dependency as package==version. Check ${path} or keep your current CI setup.`);
  }
  return {
    notes,
    inputs: [...pins, path],
    prepare: "Use Python " + version + " in a virtual environment. Run `python -m pip install --no-deps -r " + path + "` and `python -m pip check`.",
    steps: `      - uses: actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0 # v7.1.0
        with:
          python-version: '${version}'
      - name: Install project dependencies
        run: |
          python -m venv "$RUNNER_TEMP/verify-env"
          source "$RUNNER_TEMP/verify-env/bin/activate"
          python -m pip install --no-cache-dir --disable-pip-version-check --no-deps -r ${path}
          python -m pip check
          echo "$VIRTUAL_ENV/bin" >> "$GITHUB_PATH"`,
  };
}

function nodeEnvironment(opts: InitOptions, files: Set<string>, read: Read, lock?: string): Environment {
  if (!lock) {
    throw new Error("GitHub setup needs a locked npm project or --python-version with pinned requirements. For another stack, run ./verify.sh in your existing CI job.");
  }
  const pins = [".nvmrc", ".node-version"].filter((p) => files.has(p));
  const { version, notes } = runtime("node", opts.nodeVersion, pins, read);
  return {
    notes,
    inputs: ["package.json", lock, ...pins],
    prepare: "Use Node.js " + version + " and run `npm ci` after checkout or a lockfile change.",
    steps: `      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: '${version}'
          package-manager-cache: false
      - run: npm ci --no-audit --no-fund`,
  };
}

// Load the parser only for GitHub setup. Read job names, never step names or
// workflow comments, and keep parser diagnostics out of public previews.
function competingStatus(path: string, text: string): boolean {
  const { parse } = createRequire(import.meta.url)("yaml") as typeof import("yaml");
  try {
    const doc: unknown = parse(text, { mapAsMap: true, logLevel: "silent", maxAliasCount: 100 });
    const jobs = doc instanceof Map ? doc.get("jobs") : undefined;
    if (!(jobs instanceof Map)) return false;
    for (const job of jobs.values()) {
      if (job instanceof Map && job.get("name") === statusName) return true;
    }
    return false;
  } catch {
    throw new Error(`Cannot check job names in ${path}. Review its YAML before using --github.`);
  }
}

/** Install only the repository's dependencies. The final job never checks out
 * the change and accepts one explicit success from the project job. */
export function planGithub(opts: InitOptions, files: Set<string>, read: Read, lock?: string) {
  const env = opts.pythonVersion !== undefined
    ? pythonEnvironment(opts, files, read)
    : nodeEnvironment(opts, files, read, lock);
  const text = `name: Verify Anything

on:
  pull_request:
  merge_group:

permissions:
  contents: read

concurrency:
  group: verify-anything-\${{ github.event.pull_request.number || github.ref }}
  cancel-in-progress: true

jobs:
  verify:
    name: Run project verification
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
${env.steps}
      - run: ./verify.sh

  decision:
    name: ${statusName}
    if: \${{ always() }}
    needs: [verify]
    runs-on: ubuntu-24.04
    timeout-minutes: 2
    steps:
      - name: Require a successful project run
        env:
          RESULT: \${{ needs.verify.result }}
        run: test "$RESULT" = success
`;
  const existing = read(workflowPath);
  if (existing && existing.text.replace(/\r\n/g, "\n") !== text) {
    throw new Error(`Keep the existing ${workflowPath}. Review it by hand or omit --github.`);
  }
  const other = [...files].filter((p) => p !== workflowPath && /^\.github\/workflows\/[^/]+\.ya?ml$/.test(p));
  for (const path of other) {
    if (competingStatus(path, read(path)?.text ?? "")) {
      throw new Error(`Check ${path} for a conflicting "${statusName}" job. Keep one unique check name.`);
    }
  }
  if (other.length) {
    env.notes.push(`Review ${other.slice(0, 5).join(", ")}${other.length > 5 ? " and " + (other.length - 5) + " more" : ""}. If a job already sets up the project, add ./verify.sh there to avoid duplicate runs.`);
  }
  return { text, existing, inputs: env.inputs, prepare: env.prepare,
    notes: [...env.notes, `Review ${workflowPath} and test "${statusName}" on a pull request. Setup does not read or change branch rules. Keep existing requirements.`] };
}
