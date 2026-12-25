---
name: repo-conventions
description: This repository's rules for the general skills vended beside it (write-tests, audit-tests, refactor-change, write-docs, audit-performance, audit-decisions, find-state-machines). Read it whenever you use one of those skills, and before selecting proof, renaming anything users depend on, writing docs, or recording a decision or performance report. Where it and another skill differ, this skill wins.
license: MIT
---

# Repository conventions for the vended skills

Source: original to rknightion/.github.

Changes from the source: none. The four questions under "New modules and refactors" are adapted
from `codebase-design` in [mattpocock/skills](https://github.com/mattpocock/skills) (MIT).

The general skills next to this one come from upstream unchanged. They were written for other
projects, so some advice does not fit here: these projects are released, have users, run on
`just`, and land through pull requests that carry an evidence line. This skill holds the
differences. Rules in the repository's `AGENTS.md` still come first.

## write-tests

- When a change needs no new test: documentation, comments, declarative config, CI YAML and
  dependency bumps are validated instead (parse, lint, render, build the docs, `--dry-run`); wiring
  with no branching is covered by the outer test that uses it; never retrofit tests onto code the
  change did not touch, mention the gap instead.
- Never import or read production config or tuning tables to compute test bounds or expectations,
  even in an extra default-wiring check (reading the table dynamically still couples the test to
  production config): inject test-owned fixture tables through the parameter seam, and if default
  wiring must be proved, use a far-from-bound input or monkeypatch a small test-owned table.
- Fixtures are synthetic: no real host, address, account, device or person.
- Tests write only to a temp directory or a scratch `HOME`, never touch real config, accounts,
  devices or credentials, and stop every process, container and port they start, on failure too.
- A fork pull request's CI has no secrets. A test that needs one skips with a stated reason and is
  never the only proof of the behaviour.
- Prefer a small black-box test through the actual entry point. Extend an existing fixture or
  table with the case that would catch the fault. Use unit tests for difficult internal logic.
  Check the outcome against the requirement, independently of the implementation.
- Iterate on the fastest check that catches the problem. Leave a slow suite to the final required
  gate. Keep it if it supplies unique coverage. Run a local gate when the repository requires it
  or there is no hosted CI. Inspect the exact commit's result before claiming success.
- Change a test when the intended behaviour changed, or when its source shows the test is wrong.
  The source is a vendor document, a standard, an issue or a maintainer decision: name it. An old
  test shows what the code did, not what it should do. Never change a test just to get a pass.
- Summarise the command, observed behaviour and any gap in the pull request. Link the CI run.
  Keep scratch output outside the repository and clean up your temporary files after use.

### Which evidence to collect

These rules take precedence over the ordering and full-suite instructions in `write-tests`.

- **Bug or regression.** Show the same check failing on the base for the expected reason and
  passing on the fix. A test written later can run against an isolated base checkout or a
  focused CI job. Verify the base revision and keep the new test in both runs. Never revert
  another person's edits or stash a shared working tree to do this.
- **Deliberate change.** Compare old and new results against the intended contract, or show that
  the check rejects a known wrong result. Keep any stricter project or protected-path rules.
- **New feature.** Exercise a representative user flow and a relevant edge case. No failing
  first commit is required for a new target.
- **Refactor.** Compare observable results for the same inputs through the public entry point.

## audit-tests

Contributors propose a test removal in the pull request with the reasoning; a maintainer decides.
Never weaken, skip or delete a test to get a pass.

## refactor-change

- Published names are contracts with users nobody can list: package APIs, CLI flags, config keys,
  environment variables, Home Assistant entity and unique ids, metric and label names, chart values.
  Renaming one needs a migration (accept the old name, warn, document the change) and a note in the
  pull request, whatever a skill says about hypothetical callers.
- Never hand-refactor generated, vendored or release-owned files. Change the source and regenerate
  with the recipe `AGENTS.md` names. Release tooling owns the changelog and version files.
- Use the `refactor:` commit type for a behaviour-preserving change.

## New modules and refactors

Ask four questions about a new module or a refactor.

1. If you deleted this module, would its work disappear, or come back in every caller? If it
   disappears, delete the module.
2. Is what a caller must know much smaller than what the module does?
3. Is there a second real implementation yet? If not, do not add an interface.
4. Do the tests go through the same interface the callers use?

Before writing a helper, search for one that already does the job. Reuse or extend it when it fits.
Write a new one when sharing would tie together things that change for different reasons, and say
so in one line.

## write-docs

- User-facing reference (metrics, config keys, flags, chart values) stays, generated from the source
  where the repository has a generator.
- Exported symbols carry doc comments that say what the caller needs and why, not how.
- Never add a `ROADMAP.md`. Link to code by repository path, not by line number.
- Docs are read by people: no em dash, en dash or double hyphen in them.

## audit-performance

- Trace the hot paths first: poll and scrape loops, Home Assistant coordinators and anything on the
  event loop, retries, and fan-out per device or per item.
- Honour `Retry-After`. Backoff is capped and jittered. State the worst-case request count per
  rate-limit window.
- Metric labels never carry identifiers, payload content, error text or credentials.
- Keep code evidence separate from live evidence, and never read a live system or account you were
  not given. A changed poll interval, default or metric name is a user-facing change: say so in the
  pull request.

## audit-decisions and audit-performance

- The audit ledger or performance report goes in the pull request description, never in a file.
  `audit-decisions` tells an audit to write `decisions.md` beside the plan or under `specs/`: do not.
- A product with many standing decisions may keep one `docs/decisions.md`, edited in place, with
  each decision, its reason and date, and `AGENTS.md` points to it. It is not an audit ledger.
  Still no numbered decision records, ledger files or roadmap files.
- Needs-owner also covers a change to a published contract and anything outward-facing or
  irreversible.
- The pull request is public: no personal data, credentials or real identifiers in the ledger.

## find-state-machines

Propose a larger restructure in the pull request rather than asking someone; small fixes inside the
change's scope go in directly.
