# Mutation testing

`va can-fail` (`check_can_fail`) proves a check catches one break you chose. When you also wrote the code and the test, you tend to choose a break you already know the test catches. A mutation tool plants many small breaks you did not choose: it flips `>=` to `>`, drops a branch, returns a constant. It runs the tests against each one and lists the mutants no test caught. Each survivor is a change in behavior the tests would let through.

Use it in the unit and property lanes, on the code a change touches.

## Run it on changed code only

Mutating a whole repo is slow and buries you in survivors. Google runs mutation testing on a two-billion-line codebase by mutating only the lines a change touches. Do the same. If the repo already configures a mutation tool (the survey lists Stryker when it finds one), use that config.

| Language | Tool | Mutate only what changed |
| --- | --- | --- |
| JavaScript, TypeScript | StrykerJS | `./node_modules/.bin/stryker run --testRunner command --mutate src/cart.ts` runs `npm test` against each mutant of that file (`--mutate src/cart.ts:10-24` limits to lines; add `--incremental` for fast reruns). Add `@stryker-mutator/core` as a dev dependency only in a repo whose tests you would run — never run `npx stryker` inside an untrusted repo, because npx reads the repo's `.npmrc`. |
| Java, Kotlin | PIT | Set `targetClasses` in the `pitest-maven` plugin config to the changed classes, then `mvn test-compile org.pitest:pitest-maven:mutationCoverage`. The report lands in `target/pit-reports/`. PIT has no built-in mode for changed lines. |
| Python | mutmut | Set `source_paths = ["src/cart/"]` under `[tool.mutmut]` in `pyproject.toml`, then `mutmut run`. `mutmut results` lists survivors and `mutmut show <name>` prints one. |
| Rust | cargo-mutants | `git diff main > change.diff`, then `cargo mutants --in-diff change.diff` tests only mutants in the changed lines. `cargo mutants -f src/cart.rs` limits it to one file. |

## Sort every survivor

Read each surviving mutant next to the code and put it in one group. Write down the reason. A survivor you skip without a reason is a gap you hid.

- **Equivalent.** The mutant cannot change what any caller sees, such as `i < items.length` becoming `i !== items.length` in a loop that counts up from 0 by one. Decide by reading the code, not by trusting a label: in Meta's study, about one in five mutants its detector called equivalent were not.
- **Not worth a test.** The difference shows only in a log line, a debug message, or a branch no caller can reach. Say why.
- **A gap.** A caller or a user could see the difference. Write the test.

## Turn a gap into a proven test

1. Write the test from the spec, the docs, or the comment that states the rule, not from the mutant. The mutant shows where to look. It is not the expected value. For a surviving `subtotal >= 100` to `subtotal > 100`, the rule "orders of 100 or more ship free" gives a test that an order of exactly 100 pays no shipping.
2. Prove the test with the mutant as the break. Copy the original text and the mutated text from the tool's report into `--find` and `--replace`:

   ```bash
   va can-fail --check unit --edit src/cart.ts --find "subtotal >= 100" --replace "subtotal > 100" \
     --expect "order of 100 pays no shipping" \
     --describe "free shipping starts above 100 instead of at 100"
   ```

   Before the new test this comes back `never-fails`. After it, `can-fail`, and the registry records the mutant as the check's fail-first proof. `--edit` works on files with uncommitted changes and restores them byte for byte. A diff the tool prints works too: save it to a file and pass `--patch <file>`. can-fail applies a diff with `a/` and `b/` prefixes, and one without them, such as `mutmut show` prints.
3. Rerun the mutation tool on the file. The mutant now shows as killed.

## Do not gate on the score

Never fail a PR, or call a change done, because of a mutation score. The score rises when tests kill easy mutants and says nothing about which survivors matter, the same way coverage counts lines that ran. The bar is that every survivor in the changed code was sorted, and every gap has a test that was seen failing on its mutant.

## Property tests too

Mutation testing measures property tests as well as example tests. A property that kills few mutants has a weak rule, or a generator that never reaches the inputs that matter. See [property.md](property.md).

## Report

In the evidence, list the files mutated, how many mutants were killed and how many survived, and each survivor with its group and reason. Record every gap you did not close with `va note --kind not-verified "<the mutant and why it has no test>"` (`record_note`).
