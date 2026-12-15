# Keep verification in line with the code

A feature map rots the moment the app changes, and a formal model can keep passing while it describes code that no longer exists. This pass brings both back in line. It follows pstack's `/maintain-verification-skill` and `/maintain-formal-verification-skill`.

## Edit scope

Edit only verification: the gate script (`verify.sh`), verify skills and their feature maps, models, harnesses, property files, and `.verify/checks.json`. Never edit product code during a maintenance pass unless the person asks. A behavior the map describes that the app no longer does is either drift (fix the map) or a regression (report it, do not paper over it in docs).

## Pass

1. **Find what is stale.** Run `va drift` (`verification_drift`; use `va drift --strict` in CI to exit 1 unless every check is in sync and proven on current covered code). For each check it reports one of:
   - `in-sync`: no covered file changed since the sync commit.
   - `needs-review`: covered files changed in commits since the sync commit. It lists the files and commits.
   - `uncommitted`: covered files changed, but only in the working tree, so there are no commits to read yet. Review the diff instead (`git diff -- <files>`). Once the change is committed, rerun the check and run `va checks sync <id>` (`sync_check`).
   - `unknown`: no sync commit, no covers, or no cover that matches a file. Read the check, fix its covers if the code moved, and set a sync commit once you have confirmed it describes the code.

   A squash merge or rebase leaves the sync commit out of HEAD's history. Drift then compares the covered files with their content at the sync: the same content reads `in-sync`, changed content `needs-review`, and a check synced before drift kept that content reads `unknown`. Rerun such a check, and once it describes the code, run `va checks sync <id>` (`sync_check`) at the current commit.

   A check registered with a sync commit before its own files were committed reads `needs-review` once they are, and lists its own files. Confirm the commit only adds the check, rerun it, and sync it.

   Drift also names covers that match no file, checks never seen failing, checks whose only fail-first proof ran on older code (`failFirstOn: "older-code"`, shown as "seen failing on older code"; prove them again with `va can-fail` / `check_can_fail`), checks whose command, expect, or reproduces in checks.json changed since their proof (`failFirst: "redefined"`; read the change, then prove them again), and structural problems in verify skills (missing sections, feature files not in the index, links to missing files).
2. **Run each check as it is,** before changing anything, and record the result. A pass here does not mean the code is correct; it means the old description still holds. A failure can be drift or a bug. Do not decide which yet.
3. **Read every change to covered code** since the sync commit, including commit messages. Look for moved code too: a covered function renamed, split, or moved is still covered. Look for new code that touches the guarded state. Classify each change:
   - **No effect** on what the verification describes. Check this against the model or harness, not the commit message.
   - **The verification no longer describes the code.** An atomic step became two, a branch was added, a check moved, a new path reaches the guarded state, a value's range changed. The model or harness must change.
   - **The promise changed on purpose,** and the change says so (doc comment, tests, changelog, commit message). The property must change. Write down the old wording, the new wording, and the evidence, and update the promise's row in `.verify/PROMISES.md`.
   - **The promise may be broken.** The code changed and nothing says the promise did. Treat a failure that follows as a bug candidate.
4. **Update from the code, not from the result.** Write the update before you rerun, and do not shape it by what makes the check pass. Keep bounds unless the change makes them wrong; if you must reduce one, say so.
5. **Rerun and judge.**
   - **Pass:** prove it can still fail with `va can-fail` (`check_can_fail`), breaking the new code the way the property guards against.
   - **Fail:** replay the counterexample against the real code step by step. If a step cannot happen in the code, the verification is wrong; fix it and say what was wrong. If every step can happen, it is a bug: name the commit that introduced it, tell the counterexample in the code's words, and state the harm in one sentence.
6. **Live pass for verify skills.** Drive every mapped feature at least once. Run Doctor before the first drive and after any failed drive. Evidence must survive every cleanup. A feature that cannot be reached is `verified-unreachable` only with the concrete prerequisite and the route attempted. Fix doc drift and harness gaps under the edit scope; record product regressions for the person.
7. **Sync.** Run `va checks sync <id>` (`sync_check`) only for checks you reran and confirmed at the current commit. Leave the sync commit alone for a blocked check, and say so.

## Report

Per check: the outcome (`in sync`, `updated`, `bug`, or `blocked`), the commits you read, what changed in the verification and why, the rerun result, the break that proved the updated check can still fail, each bug in plain words, and what the verification still does not cover. Say outright which failures were drift and which were bugs. A check that passed before the update and fails after was passing on a stale description; say that too.

Put verification updates in their own change, separate from any product fix. Keep run notes in a scratch location; do not commit them.
