export type SurfaceKind =
  | "web-ui"
  | "game"
  | "api"
  | "mcp"
  | "cli"
  | "desktop"
  | "mobile"
  | "extension"
  | "library";

export type Lane =
  | "rules"
  | "e2e"
  | "unit"
  | "determinism"
  | "property"
  | "reference"
  | "formal"
  | "scenario"
  | "release";

export const LANES: readonly Lane[] = [
  "rules",
  "e2e",
  "unit",
  "determinism",
  "property",
  "reference",
  "formal",
  "scenario",
  "release",
];

/** A pointer to the file (and line) that backs a claim. */
export interface Evidence {
  path: string;
  line?: number;
  note?: string;
}

/** `observed` facts come straight from a file. `inferred` facts are a reading of signals and can be wrong. */
export interface Fact {
  kind: "observed" | "inferred";
  claim: string;
  evidence: Evidence[];
}

export interface Surface {
  kind: SurfaceKind;
  primary: boolean;
  claim: string;
  evidence: Evidence[];
}

export interface Signal {
  signal: string;
  line: number;
  text: string;
}

export interface Hotspot {
  path: string;
  score: number;
  signals: Signal[];
}

export interface RepoCommand {
  name: string;
  command: string;
  /** `launch` is the shipped entry point (a bin, console script, Cargo binary, or Go main package), not a script. */
  purpose: "dev" | "start" | "launch" | "build" | "test" | "e2e" | "lint" | "typecheck" | "other";
  source: string;
}

export interface Survey {
  root: string;
  name: string;
  git: { isRepo: boolean; head?: string; branch?: string; remote?: string; dirtyFiles?: number };
  files: { total: number; truncated: boolean };
  languages: { name: string; files: number }[];
  packageManager?: string;
  manifests: string[];
  frameworks: Fact[];
  surfaces: Surface[];
  commands: RepoCommand[];
  testing: { frameworks: Fact[]; testFiles: number; sampleTestFiles: string[] };
  verification: Fact[];
  agentRules: { path: string; mentionsVerification: boolean }[];
  ci: { path: string; runs: string[] }[];
  hotspots: { formal: Hotspot[]; nondeterminism: Hotspot[]; pure: Hotspot[] };
  unknowns: string[];
}
