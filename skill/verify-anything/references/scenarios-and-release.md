# Scenarios and release validation

## Named scenarios

Some quality is hard to unit test: how a game feels, whether a page still looks right, whether the CPU opponent is any good. Capture it on a schedule instead.

1. **Name the scenarios.** Ten to forty situations that cover what users see: "ledge recovery at 120%", "empty cart", "dark mode settings page". Store them as data (`scenarios/*.json` or a TypeScript list) with the seed and setup steps for each.
2. **One command captures them all,** headless, using the determinism lane's seeds so captures are stable: `npm run capture -- --out "$(mktemp -d)"`, a folder outside the repo so captures are never committed. Attach the ones the PR needs with `va attach`. Playwright screenshots work for web and canvas apps.
3. **Compare.** For pixel-exact UI, use approved baselines (Playwright `toHaveScreenshot`). For things a pixel diff cannot judge, score captures against reference frames with model judges, ideally two from different labs so one model's blind spots do not decide alone, then fix the worst gaps first and capture again.
4. **Benchmarks with a bar.** For "is it good?" questions, write a check with a threshold, for example "the level 9 CPU beats the level 3 CPU in at least 90% of 50 seeded matches". Register it with `--lane scenario` and prove it can fail by weakening the stronger side.
5. **Schedule it.** A nightly CI job runs the captures and keeps them as artifacts so regressions show up the next morning.

## Release validation

When the repo ships binaries, or when the app changes system settings on other people's machines, a release needs more than green CI.

- **A merge gate.** Branch protection that requires the registered checks on every PR into main.
- **A clean machine.** Run the full suite in a throwaway VM or container image, not only on a developer's laptop. For macOS apps, Tart or UTM VMs; for Linux services, a fresh container.
- **Real-world checks no harness covers.** Do them by hand or with the verify skill on real hardware, and record the result. For a laptop app: close the real lid, drop the real Wi-Fi, force-quit the app mid-session, reboot.
- **A written record** in `docs/release-validation.md` per release: what ran, where, what failed, what was fixed, and what was not tested. Gaps are part of the record.
- **Provenance.** Publish checksums and a GitHub artifact attestation (`actions/attest-build-provenance`) with every download, so users can confirm a file came from your CI.

Register any scripted part (`--lane release`) so `va affected` and `va drift` know about it.
