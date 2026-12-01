# Publish evidence

`va publish` pushes the report and the recorded artifacts to a new `verify-evidence/<run>` branch on the GitHub remote, so images render in a PR. It never touches the working tree, the index, or the current branch. Without `--yes` it only shows what it would push.

## Sub-features

- `publish-plan` lists the files and the branch, and pushes nothing.
- `publish-push` builds a commit from the report and artifacts with a private index, pushes it, and writes `REPORT.published.md` with links to the pushed files.
- `publish-scope` pushes only `REPORT.md` and `artifacts/`; command logs stay local.
- `publish-refuse` refuses a repo with no remote or a remote that is not GitHub.

## How to get to it (user POV)

- `va publish`, then `va publish --yes`.
- `va publish --remote <name> --run <id>`.
- MCP `publish_evidence`, with `confirm: true` to push.

## Driving it with the CLI

Preconditions:

- A root whose current run has at least one check result and two attached artifacts, as in [report.md](./report.md). `origin` points at `https://github.com/example/leap.git` and pushes to `<root>/origin.git`.
- Save `git -C <root>/repo status --porcelain` and `git -C <root>/repo rev-parse HEAD` first.

- **Plan.** `NO_COLOR=1 va publish --repo <root>/repo` prints `Would push 3 files to origin (https://github.com/example/leap.git) as branch verify-evidence/<run>:`, the files `REPORT.md` and both `artifacts/...`, the note about command logs, and `Rerun with --yes to push.` Exit 0. `git --git-dir <root>/origin.git branch --list` still shows only `main`.
- **Push.** `va publish --repo <root>/repo --yes` prints `Pushed verify-evidence/<run> (<10-char sha>).` and the report with links of the form `https://github.com/example/leap/blob/<sha>/artifacts/...?raw=true`. `git --git-dir <root>/origin.git ls-tree -r --name-only verify-evidence/<run>` lists exactly `REPORT.md` and the artifacts, and no `output/` files.
- **Working tree untouched.** `git -C <root>/repo status --porcelain` and `rev-parse HEAD` match what you saved. `git -C <root>/repo branch --list` shows only `main`.
- **Refusal.** `git -C <root>/repo remote set-url origin <root>/origin.git`, then `va publish --repo <root>/repo` fails with `Remote "origin" (<root>/origin.git) is not a GitHub URL. Upload the files in <run dir> by hand instead.` Set the URL back afterwards.
- **MCP.** `mcp-call.mjs call publish_evidence '{}' --repo <root>/repo` returns the plan and asks for confirmation; with `{"confirm": true}` it pushes.
- **Proof.** Attach the transcript and the `ls-tree` output with `--feature publish`.

## Gotchas

- The fixture's push goes to `<root>/origin.git` through `url.<path>.pushInsteadOf`, so `git remote -v` shows a local path for push. Publish reads the fetch URL to build links, which is why it accepts the remote.
- Never run `publish --yes` against this checkout. Its origin is the real GitHub repo.
- Each publish of a run builds a new commit for the same branch name. Publishing a run a second time fails with git's raw `! [rejected] ... (non-fast-forward)` error. Start a new run (`va new-run`) before publishing again.
