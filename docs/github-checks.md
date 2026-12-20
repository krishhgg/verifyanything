# Run project verification on GitHub

Start with a local `./verify.sh` that checks a behavior a user cares about. Try a plausible mistake, confirm the command fails for that reason, restore the code and run it again. A green job only tells you what that command checked.

## Choose where to run it

If a job already installs the right tools and starts your services, keep that job. Add the project command after its setup steps. Avoid running the same suite twice.

```yaml
- name: Verify project behavior
  run: ./verify.sh
```

For a project without a suitable job, preview a separate workflow. Run the same command without `--dry-run` to approve it. Commit the files, including the lockfile and executable `verify.sh`.

```sh
va init --dry-run --github
```

- **npm** uses the project's `package-lock.json` or `npm-shrinkwrap.json` and runs `npm ci`. Setup reads an exact Node version from `.nvmrc` or `.node-version`. If neither exists, the template proposes Node 24.19.0. Check that version against your project. To select a version for a major-only pin like `22`, pass a compatible exact version such as `--node-version 22.22.0`.
- **Python** needs `--python-version` and a requirements file. The default is `requirements.txt`. List each dependency, including indirect dependencies, on its own line as `name==version`. The workflow creates a virtual environment, installs just those entries with `--no-deps` and runs `pip check`. For platform markers, hashes, custom indexes or multiple runtimes, keep the project's existing installation job.

Choose a runtime available on Ubuntu 24.04. An explicit version can pick another patch release in the same major and minor series. For a runtime alias or a file listing several versions, setup asks you to check compatibility. Check the test count too. Older Python versions can report success when `unittest discover` finds no tests.

```sh
va init --dry-run --github --python-version 3.13.15 \
  --requirements ci/locked.txt -- python -m unittest discover
```

Review `.github/workflows/verify-anything.yml`. The template pins actions by commit and runs on Ubuntu. It grants read access to repository contents, leaves checkout credentials out of the working copy and runs project code without project secrets. Keep untrusted code away from privileged runners. See [GitHub's workflow security guidance](https://docs.github.com/en/actions/reference/security/secure-use).

`--prepare` is text for a teammate. The workflow never executes it. Check the generated file against your local setup, especially if you need a database, a custom build or a test service. Setup preserves other workflows and refuses to overwrite a different file at the same path. If you maintain the workflow by hand later, omit `--github` when running local setup.

## Decide whether to require the result

1. Open a trial pull request. Confirm **Run project verification** runs the expected tests on the revision GitHub checks. Look at the log for a real assertion. A command that exits zero without running tests can still pass.
2. Check **Verify Anything gate**. The final job runs even if the project job fails. It accepts only a successful run. A skipped, missing, cancelled or failed result cannot satisfy its shell check. Keep existing required checks, including checks from other workflows. Each workflow can depend only on its own jobs.
3. In a sandbox repository, try a clean change and one that breaks the behavior. Try two more changes that keep the check name but weaken the final job or remove the decisive assertion. Require independent review of the workflow, script, tests and policy files, or use a trusted evaluator outside the proposed change. If either weakened change can pass without review, keep this check advisory.
4. A maintainer can add **Verify Anything gate** as a required status check for the target branch. Choose the expected GitHub Actions source where available. Inspect the effective rules, bypass permissions and other jobs with the same name. Test the clean and failing changes again and check that the failing change actually cannot merge. If you use a merge queue, check a queued change too.

`va init` writes local files. It cannot confirm that a job ran or that GitHub blocked a merge. If you cannot read the effective rules, treat enforcement as unknown. GitHub documents [branch protection availability](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), [ruleset options](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets) and [skipped jobs and merge queues](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks).

Before removing or renaming a required check, update the branch rule so it no longer waits for that name. `va init --undo` only changes local files.
