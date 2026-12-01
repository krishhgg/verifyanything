export type TlcResult = { kind: "pass" } | { kind: "deadlock" } | { kind: "error" } | { kind: "violation"; name: string };
export function parseExpectation(text: string): TlcResult;
export function outcome(output: string): TlcResult;
export function finalStates(output: string): string | undefined;
