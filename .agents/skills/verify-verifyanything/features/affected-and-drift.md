# Affected checks and drift

`va affected` lists the registered checks whose covered files changed against a base branch, and `--run` runs them. `va drift` lists checks whose covered files changed since their sync commit, so a stale pass does not count as proof, and it checks every project verify skill for missing sections and broken feature-map links.

## Sub-features

- `affected-list` compares the working tree and commits with the base (`origin/HEAD`, `origin/main`, `origin/master`, `main`, `master`, or `--base`) and names the files that hit each check.
- `affected-run` runs the affected checks and exits 1 if any fails.
- `drift-status` reports each check as `in sync`, `uncommitted`, `needs review` (with the files and commit subjects), or `unknown`.
- `drift-strict` exits 1 unless every check is in sync and was seen failing on the code it covers now, and every verify skill is well formed.
- `drift-feature-maps` reports verify skills under `.agents/skills`, `.claude/skills`, `.cursor/skills`, and `.codex/skills` with missing frontmatter, sections, `features/README.md` entries, or feature-file H2s.

## How to get to it (user POV)

- `va affected`, `va affected --base <ref>`, `va affected --run`, `va affected --base <ref> --strict --run`.
- `va drift`, `va drift --strict`.
- MCP `run_affected_checks` and `verification_drift`.

## Driving it with the CLI

Preconditions:

- A fresh root with the `unit` check registered with `--sync` as in [checks.md](./checks.md), and `.verify/checks.json` committed: `git -C <root>/repo add .verify/checks.json && git -C <root>/repo -c user.name=F -c user.email=f@example.com commit -qm "Register unit check"`.

- **Nothing affected.** `NO_COLOR=1 va affected --repo <root>/repo` prints `Base: origin/main.`, the changed-file count, `No registered check covers the changed files.`, and `Not affected: unit`.
- **Affected.** `sed -i 's/year % 4 === 0;/(year % 4 === 0);/' <root>/repo/src/calendar.js`. `va affected --repo <root>/repo` prints `unit because src/calendar.js`. `va affected --repo <root>/repo --run` also prints `pass unit` and exits 0.
- **Uncommitted drift.** With that edit uncommitted, `va drift --repo <root>/repo` prints `uncommitted  unit [unit]` and `src/calendar.js`.
- **Needs review.** Commit the edit with message `Add parentheses`. `va drift --repo <root>/repo` prints `needs review unit [unit]`, `src/calendar.js`, and `<8-char sha> Add parentheses`. `va drift --repo <root>/repo --strict` exits 1.
- **Back in sync.** `va checks sync unit --repo <root>/repo`, then `va drift --repo <root>/repo` prints `in sync` and `unit [unit]` on one line. With `failFirst` recorded on this code (run [can-fail.md](./can-fail.md) after the edit), `--strict` exits 0. A proof from before the edit makes drift print `seen failing on older code`, and `--strict` exits 1.
- **Feature maps.** `mkdir -p <root>/repo/.agents/skills/verify-leap/features && printf -- '---\nname: verify-leap\n---\n# Launch\n' > <root>/repo/.agents/skills/verify-leap/SKILL.md`. `va drift --repo <root>/repo` lists, under `Verify skill problems`, `SKILL.md has no Doctor section` and the same for Drive, Evidence, and Cleanup, then `features/README.md index is missing`.
- **This repo.** `va drift` from the checkout root lists no problems for `.agents/skills/verify-verifyanything`.
- **Proof.** Attach the transcripts with `--feature affected-and-drift`.

## Gotchas

- Compare a mapped change and an unmapped change together. The ordinary preview should list the gap. The strict run must refuse it. Check `strict: true` through MCP too. With a registry new on this branch, run the full project command until the registry reaches the base.
- A check with no file patterns always runs and supplies no explicit file coverage. A zero selection with a nonempty registry is advisory by default. A missing or empty registry cannot satisfy a run.

- With no base branch to compare with, or on the base branch itself with no remote, `affected` selects every check and says why. `--base HEAD` selects by uncommitted changes only.
- The gap list excludes internal state and the registry. Edits to `.verify/PROMISES.md` still need coverage.
- Drift reads feature-map links with a title, in angle brackets, or as reference definitions (`[search]: search.md`). It follows a symlinked skill folder and reports one whose target is gone. A `verify-<area>-formal` folder, or one a non-e2e check names in `--skill`, is a formal skill: drift checks only its SKILL.md frontmatter.
- A check with no `covers` is always affected and always `unknown` for drift.
- `va checks sync` also records `syncContent`, a hash of the covered files. After a squash merge drops the sync commit from HEAD's history, drift compares that hash with HEAD: equal is `in sync`, different is `needs review`. A sync recorded before the hash existed is `unknown` until it is synced again.
- Drift ignores changes under `.verify/`, since every sync rewrites `checks.json`. A check whose covers match no file in the repo is `unknown`, and a single cover that matches nothing is named in the reason.
- `drift` names commits that touched covered files, newest first, up to 20. It does not judge them; the reader decides whether each change leaves the check describing the code.
