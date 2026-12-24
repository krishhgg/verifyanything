# Evidence report

Every run, fail-first proof, comparison, artifact, and note goes into the current evidence run under `.verify/runs/<run>/`. `va report` turns the run into PR-ready Markdown: a results table, what was seen failing, what repeats, the evidence files, findings, and what was not verified.

## Sub-features

- `attach` copies a screenshot, video, or transcript into the run with a label, an optional feature id, and one sentence on what it proves.
- `note` records a not-verified gap (the default), a finding, or a plain note.
- `report` writes `REPORT.md` in the run and prints it; `--not-verified` and `--finding` add notes first.
- `report-close` starts a fresh run after writing, with `--close` or `va new-run`.
- `report-mcp` does the same through `record_artifact`, `record_note`, `evidence_report`, and `new_evidence_run`.

## How to get to it (user POV)

- `va attach <file> --label <text> [--feature id] [--proves text]`.
- `va note <text> [--kind not-verified|finding|note]`.
- `va report [--not-verified text]... [--finding text]... [--close]`, `va new-run`.
- MCP `record_artifact`, `record_note`, `evidence_report`, `new_evidence_run`.

## Driving it with the CLI

Preconditions:

- A root where the `unit` check has run once and had one `can fail` and one `never-fails` result, as in [checks.md](./checks.md) and [can-fail.md](./can-fail.md).

- **Attach.** `echo "transcript" > <root>/drive.txt && va attach <root>/drive.txt --repo <root>/repo --label "npm test transcript" --feature checks --proves "the unit check passes on the fixture"` prints `Kept npm test transcript as artifacts/01-npm-test-transcript.txt.` The file exists under `<root>/repo/.verify/runs/<run>/artifacts/`, and the source is unchanged.
- **Notes.** `va note --repo <root>/repo "Windows was not tested"` prints `Noted under "Not verified" in the report. For a plain note, pass --kind note.`; with `--kind finding` it prints `Noted under "Findings" in the report.`
- **Report.** `NO_COLOR=1 va report --repo <root>/repo --not-verified "years before 1582"` prints Markdown that starts with `## Verification` and `Commit \`<10-char sha>\` on \`main\`. Run \`<run id>\`.` It has a table row `| unit: \`npm test\` | pass ... |`, a `### Seen failing first` list with `` `unit` passes on this code and fails when the century rule is removed (`src/calendar.js`). `` and a bold `` **`unit` did not fail** `` line for the README typo, `### Evidence` with a link to `artifacts/01-npm-test-transcript.txt`, `### Findings`, and `### Not verified` with both gaps. It ends with `Written to <root>/repo/.verify/runs/<run>/REPORT.md`.
- **Empty gaps.** In a fresh run with no notes, the report's `### Not verified` says `Nothing recorded. Before merging, list what this run did not cover.`
- **Close.** `va report --repo <root>/repo --close` writes the report, and `cat <root>/repo/.verify/runs/CURRENT` then names a new run. `va new-run --repo <root>/repo` prints `Started run <id>.`
- **MCP.** `mcp-call.mjs call evidence_report '{"notVerified":["dates before 1582"]}' --repo <root>/repo` returns `Report written to <path> (<n> entries).` followed by the Markdown.
- **Proof.** Attach the printed report with `--feature report`.

## Gotchas

- Run one check twice on the same files and settings, once failing and once passing. The earlier failure must stay visible. A literal coverage mapping alone cannot establish that a test ran. Keep the report's limits on file execution in the handoff.

- The header names the commit checked out when the report is written. Results recorded on another commit in the same run are named on the next line, such as ``Recorded on another commit: `unit` on `52a0111ceb`.`` Rerun those checks, or start a new run with `va new-run` after committing.
- Images render inline in the report as `![label](artifacts/...)`. On GitHub they show only after `publish`.
- `report` writes `REPORT.md` every time it runs, and `--not-verified` notes are added to the run each time, so running it twice with the same flag lists the gap twice.
