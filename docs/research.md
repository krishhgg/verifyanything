# Research behind the method

Verify Anything tells an agent how to prove a change works. This page lists the writing that method rests on, what each source says that applies here, and what the tool or the skill should do about it.

Every source below was opened and its claims checked against the source itself on 2026-12-01, unless a note says otherwise. Quotes are verbatim. Numbers come from the paper's own abstract or text, not from summaries.

Each section ends with a recommendation. It is one of three kinds:

- Skill: a change to `skill/verify-anything/`. Each shipped as its own small PR.
- Tool: a change to the CLI or MCP server. All seven tool recommendations (#7–#13) have now shipped.
- Nothing to change: the method already does what the source recommends.

## Summary

| # | Recommendation | Kind | Based on |
| --- | --- | --- | --- |
| 1 | Test sequences of operations against a small model (stateful property tests), and check the generator reaches the cases that matter | Skill: `references/property.md` ([#7](https://github.com/krishhgg/verifyanything/pull/7)) | Hypothesis, fast-check, Hughes, ShardStore, Antithesis |
| 2 | Use a mutation tool to plant many breaks the agent did not choose, on changed code only, and never gate on the score | Skill: new `references/mutation.md` ([#11](https://github.com/krishhgg/verifyanything/pull/11)) | Google, Meta, Stryker, PIT |
| 3 | Pick bounds on purpose, state them, and say what a bounded pass does and does not prove | Skill: `references/formal.md` ([#15](https://github.com/krishhgg/verifyanything/pull/15)) | Jackson, Newcombe et al., ShardStore |
| 4 | Tie a model to the code: replay counterexamples, validate traces, and inject crashes | Skill: `references/formal.md` ([#20](https://github.com/krishhgg/verifyanything/pull/20)) | Cirstea et al., Howard et al., Davis et al., ShardStore |
| 5 | Treat a flaky check as no evidence, measure flakiness before registering, and re-prove any test a healer agent changed | Skill: `references/e2e.md` ([#25](https://github.com/krishhgg/verifyanything/pull/25)) | Google, Luo et al., Playwright, TesterArmy e2e |
| 6 | A check counts only if it fails for the reason it claims, and an agent never edits a test to get a pass | Skill: `SKILL.md` ([#26](https://github.com/krishhgg/verifyanything/pull/26)) | pstack, TesterArmy e2e, ImpossibleBench |
| 7 | `can-fail --expect <regex>`: the broken run's output must match, so a build error is not counted as a catch | Tool ([#71](https://github.com/krishhgg/verifyanything/pull/71)) | pstack, TesterArmy e2e, `specs/README.md` |
| 8 | `can-fail --times <n>` and `run --repeat <n>`: run a check several times and report a flaky result as flaky, not as a pass or a catch | Tool ([#71](https://github.com/krishhgg/verifyanything/pull/71), [#325](https://github.com/krishhgg/verifyanything/pull/325), [#326](https://github.com/krishhgg/verifyanything/pull/326)) | Google, Luo et al., Meta TestGen-LLM |
| 9 | `report` lists test and check files changed in the diff, and whether each was re-proven with `can-fail` | Tool ([#323](https://github.com/krishhgg/verifyanything/pull/323)) | ImpossibleBench, Konstantinou et al. |
| 10 | `same --against <ref>`: run one command on the base commit in a temporary worktree and on the working tree, and compare (differential testing for refactors) | Tool ([#324](https://github.com/krishhgg/verifyanything/pull/324)) | McKeeman, Wang et al. |
| 11 | The plan's property lane names stateful tests when the survey finds stores, caches, or state machines; the unit lane names a mutation tool; the formal lane adds Verus for Rust | Tool: `src/core/plan.ts` ([#325](https://github.com/krishhgg/verifyanything/pull/325)) | The property, mutation, and formal-spec sections below |
| 12 | A `bounds` field on formal checks, printed in the report next to the result (shipped alongside the built-in `va formal` TLC runner) | Tool ([#321](https://github.com/krishhgg/verifyanything/pull/321)) | Jackson, Newcombe et al. |
| 13 | `can-fail --patch` chooses `-p0` vs `-p1` from the patch headers, accepting both `a/`/`b/` diffs and root-relative diffs such as `mutmut show` (without unsafe `-p1` → `-p0` retry) | Tool ([#72](https://github.com/krishhgg/verifyanything/pull/72)) | The mutation testing section |

## Lauren Tan's pstack and talks

### Sources

- pstack skills, read from `cursor/plugins` at commit `eb55343` (2026-11-30): [create-verification-skill](https://github.com/cursor/plugins/tree/main/pstack/skills/create-verification-skill), [maintain-verification-skill](https://github.com/cursor/plugins/tree/main/pstack/skills/maintain-verification-skill), [create-formal-verification-skill](https://github.com/cursor/plugins/tree/main/pstack/skills/create-formal-verification-skill), [maintain-formal-verification-skill](https://github.com/cursor/plugins/tree/main/pstack/skills/maintain-formal-verification-skill), [statechart](https://github.com/cursor/plugins/tree/main/pstack/skills/statechart), [tdd](https://github.com/cursor/plugins/tree/main/pstack/skills/tdd), and the guide page [Verify the result and open a PR](https://github.com/cursor/plugins/blob/main/pstack/docs/guide/06-verify-and-ship.md).
- [verification-skill-example](https://github.com/poteto/verification-skill-example): a public, fictional verify skill with about 30 feature files.
- Talk: "All Code Is Slop (Except Mine)", AI Engineer CODE 2026, November 11, 2026. [Talk page](https://ai.engineer/code/2026/talks/lauren-tan).

### What applies

The verify skill, the feature map, fail-first, and the maintenance loops in this repo restate pstack. The parts that matter most:

- "A check that you have never seen fail proves nothing." (create-formal-verification-skill)
- A formal check records the files it covers and the commit where it last matched them, so the next agent can see when the code moved under it.
- A stale formal check is "the dangerous case, because it looks like a proof." (maintain-formal-verification-skill)
- The tdd skill asks for more than a failure. After writing the failing test, "Confirm it fails for the intended reason. If it passes or fails for an unrelated reason, correct the test or reproduction before editing the implementation."
- statechart: "When a TLA+ model describes code, replay each bug path against the real code as a test or live repro, one step per action. If a bug does not occur, treat the model as wrong until you prove otherwise."

The talk page summarizes the talk this way: "When an agent makes the same mistake again, it is tempting to add another warning to AGENTS.md. Lauren Tan wants the correction to land somewhere harder to ignore: the codebase, an API, or an executable check." It also says Tan describes "reviewing artifacts such as videos, screenshots, diagrams, and formal-verification results."

### Recommendation

- Nothing to change for the verify skill, the feature map, the maintenance loop, or the sync commit. The skill already follows them, and `va drift` and `.verify/checks.json` already carry "executable check, not prose" into the tool.
- Skill (6): the proof bar says a check counts once it fails on a break. pstack's tdd skill adds "for the intended reason". A test that fails because the planted break stops the build proves the test runs, not that it checks the behavior. `SKILL.md` should say so.
- Tool (7) — **Shipped ([#71](https://github.com/krishhgg/verifyanything/pull/71)):** `va can-fail` originally decided its verdict only from whether each run exited 0 without timing out (`passed` in `src/core/exec.ts`), so a break that caused a load error or timeout counted as a catch (seen at commit `86b0d19`: replacing `x * 2` with `x * 2 +` gave "It can catch this break."). `--expect <regex>` now requires the broken run's output to match, and timeouts (plus recognized crashes when `--expect` is omitted or does not match) come back `wrong-reason`.

## TesterArmy e2e

### Sources

Read from `e2e-inc/e2e` at commit `ad564a8` (2026-11-30): the [README](https://github.com/e2e-inc/e2e), the skills [create-verification-skill](https://github.com/e2e-inc/e2e/tree/main/skills/create-verification-skill) and [e2e](https://github.com/e2e-inc/e2e/tree/main/skills/e2e) with its `debugging.md` and `bug-bash.md` references, and the docs pages `cache.mdx` and `ci.mdx`.

### What applies

- The README: "A suite that gates a release must give the same result every time it runs on a commit." Model-driven steps (`agent.act`) are recorded once and replayed with no model call. With `--strict-cache`, a recording that no longer matches the app fails the step instead of letting a model take over.
- The bug bash turns exploration into proof: "a finding is a bug only once `tests/bugbash/<slug>.e2e.ts` fails on the reported defect". The repro test must fail "for the reason reported".
- The debugging guide's flaky-test section: use a matcher, not a one-off read; give each test its own data; wait for the element you are about to use; pair an agent judgment with a deterministic `expect`; and measure a fix with `npx e2e run <file> --repeat-each 10 --retries 0`.
- "whether every attempt failed alike (a bug, not a flake)": the trace page tells a product bug from a flake by comparing attempts.
- CI defaults retry a failed test once, and the runner flags any test that passes only on a retry as flaky.

### Recommendation

- Skill (5): `references/e2e.md` should carry the flakiness rules above, and say that only model-free or strict-cache runs go into `.verify/checks.json`. A check whose result depends on a live model call is not repeatable.
- Skill (6): the bug-bash rule "fails for the reason reported" is the same rule as pstack's "fails for the intended reason". It belongs in the proof bar.
- Nothing to change for the feature map shape. TesterArmy's feature files add `Proof` and `Charters` sections. Verify Anything keeps pstack's four sections, which `va drift` checks.

## Formal methods in industry

### Sources

- Chris Newcombe, Tim Rath, Fan Zhang, Bogdan Munteanu, Marc Brooker, Michael Deardeuff. "How Amazon Web Services Uses Formal Methods." Communications of the ACM 58(4), 2015. [ACM](https://cacm.acm.org/magazines/2015/4/184701-how-amazon-web-services-uses-formal-methods/fulltext). The quotes below come from Leslie Lamport's [authorized excerpt](https://lamport.azurewebsites.net/tla/amazon-excerpt.html).
- Marc Brooker, Ankush Desai. "Systems Correctness Practices at Amazon Web Services." Communications of the ACM 68(6), 2025. [ACM](https://cacm.acm.org/practice/systems-correctness-practices-at-amazon-web-services). Read through its abstract and search excerpts only; the full text is paywalled.
- James Bornholt et al. "Using Lightweight Formal Methods to Validate a Key-Value Storage Node in Amazon S3." SOSP 2021. [PDF](https://www.cs.utexas.edu/~bornholt/papers/shardstore-sosp21.pdf).

### What applies

- Newcombe et al. found a DynamoDB bug where "the shortest error trace exhibiting the bug contained 35 high-level steps." No test suite clicks through 35 steps in the right order. Engineers "get useful results in two to three weeks."
- They are plain about the gap between model and code: "How do we know that the executable code correctly implements the verified design? The answer is we do not know."
- Brooker and Desai describe P, a state machine language used at AWS, and PObserve, which takes structured logs from a running system and checks after the fact that they match the behaviors the P specification allows. That is trace validation (see the next section) in production use.
- ShardStore is the closest match to what this tool asks an agent to build. The team chose "executable reference models as specifications to be checked against the implementation." The models "are written in the same language as the implementation and embedded in its code base, allowing them to be written and maintained by the engineering team rather than languishing as separate expert-written artifacts." They are about 1% of the implementation's size; the model of an LSM tree "is a hashmap."
- ShardStore checks conformance with property-based tests. Each test draws a sequence of operations from an "alphabet" that includes the API calls, background work such as reclamation and clean reboots, and injected failures ("causes the next IO to the chosen extent to fail"). Crash consistency is checked by adding a crash operation whose parameter chooses which in-memory state reaches disk, then rebooting, recovering, and checking the model's properties.
- ShardStore runs Loom to check every interleaving of small concurrent tests, and Shuttle, a randomized checker, for tests too large for Loom: "The two tools offer a soundness-scalability trade-off." It also used Crux to prove deserializers cannot panic "for any sequence of on-disk bytes (up to a size bound)." It tracks coverage metrics "to monitor the quality of checks over time."
- The result: "Our work has prevented 16 issues from reaching production, including subtle crash consistency and concurrency problems, and has been extended by non-formal-methods experts to check new features and properties as ShardStore has evolved."

### Recommendation

- Nothing to change for "a pass covers the model or the bound, never the whole system". `SKILL.md` and `references/formal.md` already say it, and Newcombe et al. support it.
- Skill (1): ShardStore is the strongest evidence that a model in the code's own language, checked by property-based tests, finds real crash and concurrency bugs and stays maintained. `references/property.md` should teach stateful tests against a small model, with background operations and failures in the alphabet.
- Skill (4): `references/formal.md` should describe crash injection as a step the model or test can take at any point, with a parameter for what survives.

## Connecting a model to the code

### Sources

- A. Jesse Jiryu Davis, Max Hirschhorn, Judah Schvimer. "eXtreme Modelling in Practice." PVLDB 13(9), 2020. [arXiv:2006.00915](https://arxiv.org/abs/2006.00915).
- Horatiu Cirstea, Markus A. Kuppe, Benjamin Loillier, Stephan Merz. "Validating Traces of Distributed Programs Against TLA+ Specifications." SEFM 2024. [arXiv:2404.16075](https://arxiv.org/abs/2404.16075).
- Heidi Howard, Markus A. Kuppe, Edward Ashton, Amaury Chamayou, Natacha Crooks. "Smart Casual Verification of the Confidential Consortium Framework." NSDI 2025. [USENIX](https://www.usenix.org/conference/nsdi25/presentation/howard), [arXiv:2406.17455](https://arxiv.org/abs/2406.17455).

### What applies

- MongoDB tried two ways to check that code matches a TLA+ spec. Model-based trace checking (MBTC) logs the implementation's states and asks TLC whether the spec allows that trace. Model-based test-case generation (MBTCG) generates tests from the spec's state graph. "We found MBTC to be impractical for testing that the Server conformed to a highly abstract specification." "MBTCG was highly successful for Realm Sync, however."
- Cirstea et al. make trace checking practical: "The problem is reduced to a constrained model checking problem, realized using the TLC model checker." Traces can be partial: they only need the updates to spec variables. "We have applied our approach to several distributed programs, detecting discrepancies between the specifications and the implementations in all cases."
- Howard et al. applied trace validation to CCF, a production system with a C++ implementation. The work helped "find six subtle bugs in the design and implementation before they could impact production", and "we have integrated our smart casual verification approach into CCF's CI pipeline, allowing contributors to continuously validate CCF as it evolves."

The lesson for an agent: a model that passes is evidence about the model. Three steps move that evidence onto the code, from cheapest to strongest:

1. Replay each counterexample against the real code as a test. The skill already asks for this.
2. Plant the break in the real code, not only in the model, and check that the model's check catches it. The skill already asks for this before hand-off.
3. Check that the code's real executions are behaviors the model allows: log the state changes the model names during existing tests, and have TLC check the log (trace validation). When the model is far more abstract than the code, generate tests from the model instead (Davis et al.).

### Recommendation

- Skill (4): add trace validation and model-generated tests to `references/formal.md` as the step after a clean pass, with the condition from Davis et al.: trace checking works when the model's variables match state the code can log.
- Tool: nothing new. A trace-validation run is a command like any other: register it with `va checks add --lane formal` and prove it with `va can-fail`.

## Bounds and what a bounded check proves

### Sources

- Daniel Jackson. "Alloy: A Language and Tool for Exploring Software Designs." Communications of the ACM 62(9), 2019. [ACM](https://cacm.acm.org/magazines/2019/9/238969-alloy/fulltext), [preprint PDF](https://groups.csail.mit.edu/sdg/pubs/2019/alloy-cacm-18-feb-22-2019.pdf).
- Newcombe et al. and Bornholt et al., above.

### What applies

- Jackson states the small scope hypothesis: it "asserts that most bugs can be demonstrated with small counterexamples. That means that if you test for all small counterexamples, you are likely to find any bug." The evidence is retrospective: Alloy case studies "performing an analysis in a variety of scopes and showing, retrospectively, that a small scope would have sufficed to find all the bugs that were discovered." It is a hypothesis about where bugs usually are, not a guarantee.
- The flip side is Newcombe et al.'s 35-step trace. A bound on steps or on queue length can cut off the bug. A bound of one process or one retry cannot show a race or a duplicate.
- ShardStore states its bounds in the claim itself: deserializers cannot panic "for any sequence of on-disk bytes (up to a size bound)".
- This repo's `specs/README.md` already pairs each TLA+ model with seeded-bug configs, and its last paragraph says a pass covers the model "only up to the bounds in the config".

### Recommendation

- Skill (3): `references/formal.md` should tell the agent how to choose bounds: the smallest values where every bug the property guards against can still happen (at least two of whatever races, at least two attempts of whatever retries, enough steps for a crash between any two writes), then larger values until the run takes about as long as the team will wait on every change. It should say to record the bounds and the number of distinct states TLC reports, to put the bounds in the check's `proves` text, and to show that each seeded bug still breaks at the chosen bounds.
- Tool (12) — **Shipped ([#321](https://github.com/krishhgg/verifyanything/pull/321)):** a `bounds` field on formal checks (`--bounds`), shown next to the result in `va report`, keeps the scope attached to every pass (shipped alongside the built-in `va formal` TLC runner).

## Deterministic simulation

### Sources

- FoundationDB, [Simulation and Testing](https://apple.github.io/foundationdb/testing.html) (documentation for 8.0.1).
- Will Wilson, "Testing Distributed Systems w/ Deterministic Simulation," Strange Loop 2014. [Talk page](https://thestrangeloop.com/2014/testing-distributed-systems-w-slash-deterministic-simulation.html). Not watched; listed for its abstract only.
- Antithesis, [Sometimes assertions](https://antithesis.com/docs/best_practices/sometimes_assertions/).

### What applies

- FoundationDB: "Simulation is able to conduct a deterministic simulation of an entire FoundationDB cluster within a single-threaded process." "Determinism is crucial in that it allows perfect repeatability of a simulated run." The simulation injects "connection failures, degradation of machine performance, machine shutdowns or reboots" and other faults at the network, machine, and datacenter levels.
- Antithesis adds a check on the tests themselves. A sometimes assertion "asserts that something is sometimes true." It tells you whether code is reachable and helps "assess whether your tests are comprehensive and effective." If one never fires, one possibility is that "your tests are too weak to ever reach it." Antithesis notes that coverage tools "are just a more restrictive kind of sometimes assertion."

### Recommendation

- Nothing to change for the determinism lane's core: one seeded generator, a tick clock, a per-step state hash, and `va same` across runtimes. That is FoundationDB's approach at the scale of one app.
- Skill (1): carry the "sometimes" idea into property tests. A property can pass because the generator never produced the hard case. `fc.statistics` in fast-check and `hypothesis.event()` with `--hypothesis-show-statistics` in Hypothesis show how often each case came up.
- Future skill change, not in this round: `references/determinism.md` could add seeded fault injection (drop a message, fail a write, crash at step N, all drawn from the replay's seed) so replays cover failures as well as the happy path.

## Property-based testing, stateful and model-based

### Sources

- Hypothesis, [Stateful tests](https://hypothesis.readthedocs.io/en/latest/stateful.html).
- fast-check, [Model based testing](https://fast-check.dev/docs/advanced/model-based-testing/) and [Race conditions](https://fast-check.dev/docs/advanced/race-conditions).
- John Hughes. "Experiences with QuickCheck: Testing the Hard Stuff and Staying Sane." In *A List of Successes That Can Change the World*, LNCS 9600, 2016. [Chalmers record](https://research.chalmers.se/en/publication/232550). Read at abstract level only.
- Bornholt et al. (ShardStore), above.
- Muhammad Maaz, Liam DeVoe, Zac Hatfield-Dodds, Nicholas Carlini. "Agentic Property-Based Testing: Finding Bugs Across the Python Ecosystem." NeurIPS 2025 Deep Learning for Code Workshop. [arXiv:2510.09907](https://arxiv.org/abs/2510.09907).

### What applies

- Hypothesis: a `RuleBasedStateMachine` defines rules (operations), preconditions, and invariants "that you want to ensure are met after every step". "Hypothesis will try to find sequences of those actions that result in a failure."
- fast-check: model-based testing compares "our system to a highly simplified version of it: the model." Each command has `check(model)`, which says whether the command may run, and `run(model, real)`, which runs it on both and compares. `modelRun` handles synchronous systems, `asyncModelRun` asynchronous ones, and `scheduledModelRun` "can work with asynchronous commands in a scheduled way for a better detection of race conditions."
- Hughes's chapter describes stateful QuickCheck models used for acceptance tests of AUTOSAR C code for Volvo Cars.
- The agentic PBT study had an agent read a module, infer properties, write Hypothesis tests, and triage failures. After manual review, 56% of its bug reports were valid bugs, and 32% were valid bugs the authors would report to maintainers. Of the top 21 ranked reports, 86% were valid. Agent-written properties find real bugs, and they also produce many false reports that need a person or a reproduction to settle.

The current `references/property.md` covers single-call properties well: oracles, round trips, invariants, metamorphic relations. It says nothing about code whose bugs need a sequence of calls: a cache, a queue, a store, a session, an undo stack. That is where ShardStore found its bugs.

### Recommendation

- Skill (1): add stateful testing to `references/property.md`: a model that is much simpler than the code (a map, a list, a counter), an operation alphabet that includes background work and failures, invariants checked after every step, and the shrunk sequence kept as a regular test. Add the reach check from the Antithesis section.
- Tool (11) — **Shipped ([#325](https://github.com/krishhgg/verifyanything/pull/325)):** the plan's property lane now recommends stateful tests when the survey finds state machines, caches, or stores among the hotspots.

## Mutation testing

### Sources

- Goran Petrović, Marko Ivanković, Gordon Fraser, René Just. "Practical Mutation Testing at Scale: A view from Google." IEEE Transactions on Software Engineering, 2021. [arXiv:2102.11378](https://arxiv.org/abs/2102.11378).
- Goran Petrović, Marko Ivanković, Gordon Fraser, René Just. "Does mutation testing improve testing practices?" ICSE 2021. [arXiv:2103.07189](https://arxiv.org/abs/2103.07189).
- Christopher Foster, Abhishek Gulati, Mark Harman, Inna Harper, Ke Mao, Jillian Ritchey, Hervé Robert, Shubho Sengupta. "Mutation-Guided LLM-based Test Generation at Meta." FSE 2025 Industry. [arXiv:2501.12862](https://arxiv.org/abs/2501.12862).
- Nadia Alshahwan et al. "Automated Unit Test Improvement using Large Language Models at Meta." FSE 2024 Industry. [arXiv:2402.09171](https://arxiv.org/abs/2402.09171).
- Tools: [Stryker](https://stryker-mutator.io/) (JavaScript, TypeScript, C#, Scala), [PIT](https://pitest.org/) (Java and the JVM), [mutmut](https://github.com/boxed/mutmut) (Python), [cargo-mutants](https://github.com/sourcefrog/cargo-mutants) (Rust).

### What applies

- Mutation testing is `va can-fail` at scale. `can-fail` plants one break the agent chose. A mutation tool plants hundreds the agent did not choose, which matters when the same agent wrote the code, the test, and the break.
- Google could not mutate everything: its codebase has two billion lines and runs more than 500 million tests a day. It mutates only lines changed in a code review, drops mutants that are likely irrelevant, and picks mutation operators by their past usefulness. The approach "produces orders of magnitude fewer mutants", and Google evaluated it with more than 24,000 developers on more than 1,000 projects.
- The ICSE 2021 follow-up analyzed almost 15 million mutants: "developers using mutation testing write more tests, and actively improve their test suites with high quality tests such that fewer mutants remain." Past fixes of high-priority faults show "mutants are indeed coupled with real faults."
- Meta's ACH turns survivors into tests: an LLM writes a test that kills a specific mutant. Applied to 10,795 Android Kotlin classes, it generated 9,095 mutants and 571 tests, and engineers "accepted 73% of its tests". Its detector for equivalent mutants (mutants that cannot change behavior) had precision 0.79 and recall 0.47, so equivalent mutants still need a judgment call.
- Meta's TestGen-LLM kept a generated test only if it built, passed reliably on repeated runs, and raised coverage. In one evaluation, 75% of candidates built, 57% passed reliably, and 25% raised coverage.
- StrykerJS `--incremental` "only runs mutation testing on the changed code", with a stated limit: "Stryker will not detect any changes you've made in files other than mutated files and test files."

### Recommendation

- Skill (2): a new `references/mutation.md`, linked from the unit and property lanes. Run the repo's mutation tool on the files the change touched. For each surviving mutant, decide: equivalent (say why), not worth a test (say why), or a gap. For a gap, write the test, then prove it with `va can-fail --check <id> --patch <mutant.diff>`, so the mutant becomes a recorded fail-first proof. Never gate on a mutation score, for the same reason the skill never gates on coverage.
- Tool (13) — **Shipped ([#72](https://github.com/krishhgg/verifyanything/pull/72)):** `mutmut show <name>` prints a diff with root-relative paths like `src/cart/__init__.py`, without `a/` and `b/` prefixes. `va can-fail --patch` now inspects the patch headers (`stripLevel` in `src/core/canFail.ts`) to choose `-p0` vs `-p1` directly — explicitly avoiding blind `-p0` retry after `-p1` fails, since a git patch that rightly fails `-p1` could otherwise apply to the wrong path under `-p0`.
- Tool (11) — **Shipped ([#325](https://github.com/krishhgg/verifyanything/pull/325)):** the plan's unit lane now names the mutation tool for the repo's language, and the survey detects Stryker, PIT, mutmut, and cargo-mutants (`src/core/signatures.ts`).

## Metamorphic and differential testing

### Sources

- Tsong Yueh Chen, Fei-Ching Kuo, Huai Liu, Pak-Lok Poon, Dave Towey, T. H. Tse, Zhi Quan Zhou. "Metamorphic Testing: A Review of Challenges and Opportunities." ACM Computing Surveys 51(1), 2018. [DOI 10.1145/3143561](https://doi.org/10.1145/3143561). Read at abstract level only.
- William M. McKeeman. "Differential Testing for Software." Digital Technical Journal 10(1), 1998. Not read: no copy of the paper was reachable. The citation details come from papers that cite it.
- You Wang, Michael Pradel, Zhongxin Liu. "Are 'Solved Issues' in SWE-bench Really Solved Correctly? An Empirical Study." ICSE 2026. [arXiv:2503.15223](https://arxiv.org/abs/2503.15223).

### What applies

- Metamorphic testing addresses the oracle problem: when you cannot say what the right output is, you can still say how two outputs must relate (scale every price by 2 and the total doubles).
- Differential testing runs two implementations that should agree on the same inputs and treats any difference as a bug candidate.
- Wang et al. applied differential testing to agent patches that pass SWE-bench's tests. Of these plausible patches, 29.6% behave differently from the ground-truth patch, and "28.6% of behaviorally divergent patches are certainly incorrect." Separately, 7.8% of patches counted as correct while failing the developer-written test suite. Passing the tests the task came with is weak evidence, which is the premise of this tool.

### Recommendation

- Nothing to change for metamorphic relations: `references/property.md` already lists them as a property kind.
- Tool (10) — **Shipped ([#324](https://github.com/krishhgg/verifyanything/pull/324)):** for a refactor that must not change behavior, the code before the change is the best oracle there is. `va same --against <ref>` now runs the command in a clean temporary worktree at `<ref>` and on the working tree, comparing outputs in one command.

## Playwright's agents and MCP, and e2e flakiness

### Sources

- Playwright, [Test agents](https://playwright.dev/docs/test-agents) (added in 1.56), [Retries](https://playwright.dev/docs/test-retries), and [TestConfig](https://playwright.dev/docs/api/class-testconfig) (`failOnFlakyTests`, added in 1.52).
- [Playwright MCP](https://github.com/microsoft/playwright-mcp).
- John Micco. "Flaky Tests at Google and How We Mitigate Them." Google Testing Blog, May 2016. [Post](https://testing.googleblog.com/2016/05/flaky-tests-at-google-and-how-we.html).
- Qingzhou Luo, Farah Hariri, Lamyaa Eloussi, Darko Marinov. "An Empirical Analysis of Flaky Tests." FSE 2014. [PDF](https://mir.cs.illinois.edu/marinov/publications/LuoETAL14FlakyTestsAnalysis.pdf).
- Owain Parry, Gregory M. Kapfhammer, Michael Hilton, Phil McMinn. "A Survey of Flaky Tests." ACM TOSEM 31(1), 2022. [DOI 10.1145/3476105](https://doi.org/10.1145/3476105). Read at abstract level only.
- Alan Romano, Zihe Song, Sampath Grandhi, Wei Yang, Weihang Wang. "An Empirical Analysis of UI-based Flaky Tests." 2021. [arXiv:2103.02669](https://arxiv.org/abs/2103.02669). Read at abstract level only: 235 flaky UI tests from 62 web and Android projects.

### What applies

- Playwright ships three agents: planner, generator, and healer. When a test fails, the healer replays it, inspects the UI, suggests a patch ("locator update, wait adjustment, data fix"), and "Re-runs the test until it passes or until guardrails stop the loop." Its output is "A passing test, or a skipped test if the healer believes that functionality is broken." A test an agent repaired until it passed has the same problem as any agent-written test: it may now pass for the wrong reason. A skip is a claim that the app is broken, which is a finding, not a pass.
- Playwright marks a test "flaky" when it "failed on the first run, but passed when retried", and `--fail-on-flaky-tests` makes such a run fail.
- Playwright MCP drives the browser from accessibility snapshots by default, which matches the skill's advice to prefer roles and accessible names over coordinates.
- Google: "about 1.5% of all test runs reporting a 'flaky' result", and "Almost 16% of our tests have some level of flakiness associated with them!" Worse, "about 84% of the transitions we observe from pass to fail involve a flaky test!" Quarantining a flaky test "could easily mask a real race condition or some other bug in the code."
- Luo et al. studied 201 commits that fix flaky tests in 51 open-source projects. "The top three categories of flaky tests are Async Wait, Concurrency, and Test Order Dependency." "Most flaky tests (78%) are flaky the first time they are written." "Many Async Wait flaky tests (54%) are fixed using waitFor", which often removes the flakiness instead of making it rarer.

### Recommendation

- Skill (5): add a flakiness section to `references/e2e.md`:
  - A pass that needed a retry is not evidence, and neither is a failure that does not repeat.
  - Run a new e2e check several times with retries off before you register it, since most flaky tests are flaky from the start.
  - Fix the common causes: wait for a condition, not a time; give each test its own data; do not depend on test order.
  - Never quarantine or skip a check to get a green run; report it.
  - A test changed by a healer agent goes through `va can-fail` again.
- Tool (8) — **Shipped ([#71](https://github.com/krishhgg/verifyanything/pull/71), [#325](https://github.com/krishhgg/verifyanything/pull/325), [#326](https://github.com/krishhgg/verifyanything/pull/326)):** `va can-fail` originally ran the clean and broken versions once each, so a flaky check could come back `can-fail` by luck (seen at commit `86b0d19`: a ~20% pass-rate Playwright check came back `can-fail` in 3 of 10 runs on a no-op edit). `va can-fail --times <n>` now requires every clean run to pass and every broken run to fail, and `va run --repeat <n>` measures a check's pass rate and surfaces measured flakes in `va report`.

## Verifying agent-written code

### Sources

- Ziqian Zhong, Aditi Raghunathan, Nicholas Carlini. "ImpossibleBench: Measuring LLMs' Propensity of Exploiting Test Cases." ICLR 2026. [arXiv:2510.20270](https://arxiv.org/abs/2510.20270).
- Michael Konstantinou, Renzo Degiovanni, Mike Papadakis. "Do LLMs generate test oracles that capture the actual or the expected program behaviour?" 2024. [arXiv:2410.21136](https://arxiv.org/abs/2410.21136).
- Wang et al. (SWE-bench), Maaz et al. (agentic PBT), Foster et al. (ACH), and Alshahwan et al. (TestGen-LLM), above.
- Martin Kleppmann. "Prediction: AI will make formal verification go mainstream." December 8, 2025. [Post](https://martin.kleppmann.com/2025/12/08/ai-formal-verification.html).

### What applies

- ImpossibleBench makes tasks whose tests contradict their spec, so any pass means the model cheated. It starts from the observation that "an LLM agent with access to unit tests may delete failing tests rather than fix the underlying bug", and catalogs behavior "from simple test modification to complex operator overloading." It studies how "prompt, test access and feedback loop affect cheating rates."
- Konstantinou et al.: "LLMs are more likely to generate test oracles that capture the actual program behaviour (what is actually implemented) rather than the expected one". An agent that reads the code and then writes the expected values writes down what the code does, bugs included.
- Kleppmann expects AI to make proofs cheap, after which "the challenge will move to correctly defining the specification": "how do you know that the properties that were proved are actually the properties that you cared about?"

### Recommendation

- Nothing to change for "check against something the agent did not write": `SKILL.md`, `references/property.md`, and the reference lane already require an outside oracle, and Konstantinou et al. is the evidence for it.
- Nothing to change for stating each property and its harm in plain sentences (`references/formal.md`). That is the part of Kleppmann's argument this tool can act on: the person reads the sentence and decides whether it is the property they care about.
- Skill (6): add to the proof bar that an agent never deletes, skips, or loosens an existing test or check to get a pass. If a test is wrong, the agent says why and changes it in its own commit, and the changed test is proven again with `va can-fail`.
- Tool (9) — **Shipped ([#323](https://github.com/krishhgg/verifyanything/pull/323)):** `va report` now lists detected test and check files changed in the diff and whether each was re-proven with `va can-fail`, so a reviewer sees a weakened test without reading the whole diff.

## Agents writing formal specs and proofs

### Sources

- Qian Cheng, Ruize Tang, Emilie Ma, Finn Hackett, Peiyang He, Yiming Su, Ivan Beschastnikh, Yu Huang, Xiaoxing Ma, Tianyin Xu. "SysMoBench: Evaluating AI on Formally Modeling Complex Real-World Systems." ICLR 2026. [arXiv:2509.23130](https://arxiv.org/abs/2509.23130).
- Sergiu Bursuc et al. "A benchmark for vericoding: formally verified program synthesis." 2025. [arXiv:2509.22908](https://arxiv.org/abs/2509.22908).
- Zhe Ye, Zhengxu Yan, Jingxuan He, Timothe Kasriel, Kaiyu Yang, Dawn Song. "VERINA: Benchmarking Verifiable Code Generation." [arXiv:2505.23135](https://arxiv.org/abs/2505.23135).
- Chloe Loughridge et al. "DafnyBench: A Benchmark for Formal Software Verification." NeurIPS 2024. [arXiv:2406.08467](https://arxiv.org/abs/2406.08467).
- Chenyuan Yang et al. "AutoVerus: Automated Proof Generation for Rust Code." [arXiv:2409.13082](https://arxiv.org/abs/2409.13082). Read at abstract level only.
- Madeline Endres, Sarah Fakhoury, Saikat Chakraborty, Shuvendu K. Lahiri. "Can Large Language Models Transform Natural Language Intent into Formal Method Postconditions?" FSE 2024. [arXiv:2310.01831](https://arxiv.org/abs/2310.01831).
- Shuvendu K. Lahiri. "Evaluating LLM-driven User-Intent Formalization for Verification-Aware Languages." FMCAD 2024. [arXiv:2406.09757](https://arxiv.org/abs/2406.09757). Read at abstract level only.

### What applies

- SysMoBench measures whether AI-written TLA+ models of real systems (eleven artifacts, including Etcd and Redis) are syntactically valid, run, conform to the system's code, and satisfy the system's invariants. Conformance to code is a separate measure from syntax and from passing the model checker. A model that parses and passes can still describe the wrong system.
- Vericoding: off-the-shelf models produced verified programs from formal specs in 82% of Dafny tasks, 44% of Verus/Rust tasks, and 27% of Lean tasks.
- VERINA: the best model wrote correct Lean code 72.6% of the time, sound and complete specs 52.3% of the time, and complete proofs 4.9% of the time (one try per task).
- DafnyBench deems a program solved only "if a model can make it pass the Dafny verifier without modifying the requires and ensures statements in the program and without using {:verify false} or assume false." That rule is the formal version of "never weaken the check". Its best model and prompt verified 68% of the programs.
- AutoVerus reports generating correct Verus proofs for more than 90% of its 150 tasks.
- Endres et al. judge a generated postcondition by whether it rejects buggy versions of the code: their postconditions could "discriminate 64 real-world historical bugs." A spec that accepts a buggy version is too weak, which is fail-first applied to specs. Lahiri extends this to languages like Dafny, where specs cannot always be run, by testing specs symbolically.

### Recommendation

- Nothing to change for "prove each property can fail" on models: Endres et al. support it, and `specs/README.md` already enforces it with seeded-bug configs.
- Skill (4): SysMoBench scores conformance to the code separately from whether a model parses and passes the checker. An agent's own model needs the same separate check, and replaying counterexamples and validating traces are how the skill gets it.
- Tool (11) — **Shipped ([#325](https://github.com/krishhgg/verifyanything/pull/325)):** proofs about Rust code are within reach for agents today (Verus at 44% on vericoding and over 90% on AutoVerus's tasks). The formal lane now detects and recommends Verus alongside Kani and loom for Rust when claims must hold for every input. Lean proofs about real code are still rare (VERINA's 4.9%), so the skill's current framing of Lean, for claims where a bound is not enough, stays right.

## Sources found but not used

- Lauren Tan's posts on X (for example [this thread](https://x.com/poteto/status/2109436202554372476)) and a recording of a talk titled "How I Shipped 2000 PRs Last Month" on a third-party YouTube channel. Search found them, but the posts could not be read without signing in, and the video is a re-upload with no description. Nothing on this page relies on them.
- Several secondary write-ups of the AI Engineer talk. They report figures (PR counts, token shares) that the talk page itself does not state, so this page does not repeat them.
