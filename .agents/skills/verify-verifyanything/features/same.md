# Repeatable runs

`va same` runs a command several times, or several commands once each, and says whether their output is identical. It points at the first line that differs. People use it to show a replay, a build, or a report is deterministic, including across runtimes.

## Sub-features

- `same-repeat` runs one command `--times N` (default 3) and compares the runs.
- `same-across` compares different commands, one run each, with `--also "<command>"`.
- `same-filter` compares only lines matching `--match <regex>` (its first group if it has one), drops lines matching `--ignore <regex>`, and can hash files with `--file <path>`.
- `same-verdicts` reports `deterministic`, `not deterministic` with the first differing line, or `inconclusive`, and exits 0 only for deterministic.

## How to get to it (user POV)

- `va same -- <command>`, `va same --times 5 -- <command>`.
- `va same -- <command 1> --also "<command 2>"`, the form `va --help` shows, or `va same --also "<command 2>" -- <command 1>`.
- MCP `check_determinism`.

## Driving it with the CLI

Preconditions:

- A fresh root.

- **Deterministic.** `NO_COLOR=1 va same --repo <root>/repo -- node -e "console.log(require('crypto').createHash('sha256').update('seed-2').digest('hex'))"` prints `deterministic 3 runs produced identical output (1 compared lines, digest bb4a0ad1178994f4).` and three run lines with that digest. Exit 0.
- **Not deterministic.** `va same --repo <root>/repo -- node -e "console.log(Math.random())"` prints `not deterministic run 1 and run 2 differ at compared line 1.` followed by both values. Exit 1.
- **Across commands.** `va same --repo <root>/repo --also "node -p 'require(\"./package.json\").name'" -- node -e "console.log('leap')"` prints `deterministic 2 runs produced identical output`. The run lines are labelled `command 1 run 1` and `command 2 run 1`. The form `va --help` shows, `va same --repo <root>/repo -- node -e "console.log('leap')" --also "node -p 'require(\"./package.json\").name'"`, prints the same.
- **Match.** `va same --repo <root>/repo --match "^ℹ pass (\d+)" -- npm test` compares only the pass count and prints `deterministic`. A pattern that matches nothing prints `inconclusive The match pattern found no lines in the first run, so nothing was compared.` and exits 1.
- **MCP.** `mcp-call.mjs call check_determinism '{"commands":["node -e \"console.log(1)\""],"times":2}' --repo <root>/repo` returns `"verdict": "deterministic"`.
- **Proof.** Attach the transcripts with `--feature same`.

## Gotchas

- `--also <command>` and `--also=<command>` pairs at the end of the command after `--` belong to `va`, not to the command. An `--also` with more arguments after it stays in the command.
- When every run exits non-zero and prints nothing on stdout, the reason still says the command printed nothing. Read the run lines: `(failed)` marks runs that exited with an error.
- Output is compared after trailing spaces and blank lines are dropped. Timings and PIDs in output need `--ignore`.
- The MCP `check_determinism` verdict is `nondeterministic`; the CLI prints it as `not deterministic`.
- Each comparison is recorded in the repo's current evidence run, so `va same --repo <root>/repo` writes into `<root>/repo/.verify/runs/`.
