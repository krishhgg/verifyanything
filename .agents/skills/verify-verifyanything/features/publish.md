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

- A root whose current run has at least one check result and two attached artifacts, as in [report.md](./report.md). `origin` is `git@github.com:example/leap.git`, and the fixture's stand-in `ssh` (`core.sshCommand`) sends every fetch and push to `<root>/origin.git`.
- Save `git -C <root>/repo status --porcelain` and `git -C <root>/repo rev-parse HEAD` first.

- **Plan.** `NO_COLOR=1 va publish --repo <root>/repo` prints `Would push 3 files to origin (git@github.com:example/leap.git) as branch verify-evidence/<run>:`, then `REPORT.md` and each `artifacts/...` file with `from <source>, <size>` (and `outside the repo` for a file attached from outside it), the note about command logs, and `Rerun with --yes --plan <fingerprint> to push exactly this.` Exit 1, as for any plan that waits for `--yes`. `git --git-dir <root>/origin.git branch --list` still shows only `main`.
- **Push.** `va publish --repo <root>/repo --yes --plan <fingerprint>` prints `Pushed verify-evidence/<run> (<10-char sha>).` and the report with links of the form `https://github.com/example/leap/blob/<sha>/artifacts/...?raw=true`. `git --git-dir <root>/origin.git ls-tree -r --name-only verify-evidence/<run>` lists exactly `REPORT.md` and the artifacts, and no `output/` files. The same command again prints `Nothing new since the earlier push. verify-evidence/<run> is still at <sha>.`
- **Stale plan.** Attach a third file, then rerun the push with the old fingerprint. It prints `error The evidence changed since the plan <old> was shown, so nothing was pushed. Show the person the new plan (<new>) and publish with it once they agree.` and exits 1.
- **Push again.** `va publish --repo <root>/repo` shows the new plan, `on top of the earlier push (<first sha>)`. With its fingerprint, `--yes --plan <new>` prints `Pushed verify-evidence/<run> (<new sha>), on top of the earlier push (<first sha>).` and exits 0. `git --git-dir <root>/origin.git log --oneline verify-evidence/<run>` shows two commits.
- **Working tree untouched.** `git -C <root>/repo status --porcelain` and `rev-parse HEAD` match what you saved. `git -C <root>/repo branch --list` shows only `main`.
- **Refusal.** `git -C <root>/repo remote set-url origin <root>/origin.git`, then `va publish --repo <root>/repo` fails with `error Remote "origin" points at <root>/origin.git, not github.com, and publishing supports github.com only. Upload the files in <run dir> by hand, or pass a github.com remote.` and exits 1. Set the URL back to `git@github.com:example/leap.git` afterwards. With no `origin` at all it prints `error No git remote named "origin".`
- **MCP.** `mcp-call.mjs call publish_evidence '{}' --repo <root>/repo` returns `plan` (with `fingerprint`) and `next`, and pushes nothing. `{"confirm": true}` alone exits 1 with `Pass the fingerprint of the plan the person approved. ...`. `{"confirm": true, "fingerprint": "<plan.fingerprint>"}` pushes.
- **Proof.** Attach the transcript and the `ls-tree` output with `--feature publish`.

## Gotchas

- Publish checks the URL a push really goes to, after `insteadOf` and `pushurl`, so a GitHub-looking fetch URL that pushes somewhere else is refused. That is why the fixture fakes `ssh` instead of rewriting the URL.
- `va publish --yes` without `--plan` still pushes what is there at that moment. Pass `--plan` so the push is exactly the plan the person saw. The MCP tool always needs the fingerprint.
- Never run `publish --yes` against this checkout. Its origin is the real GitHub repo.
- Publishing a run again adds a commit on top of the earlier push and pushes it as a fast-forward, so the links in the first `REPORT.published.md` keep working.
