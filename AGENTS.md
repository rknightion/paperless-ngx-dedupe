# Paperless NGX Dedupe

Document deduplication companion for Paperless-NGX: syncs documents from a Paperless-NGX instance,
finds duplicates with MinHash/LSH, and serves a web UI plus REST API for resolving them.

<!-- BEGIN vended: rknightion/.github -->
## Contributor rules (vended)

Edit this block in `rknightion/.github`. Project instructions below take precedence, including
local gates and landing exceptions. In a maintainer's run, follow `LOOP.md` if there is one.

- Work on a branch and open a pull request. Outside contributors use a fork. Only maintainers
  and authorised agents claim, label, land or close work. Use GitHub issues, queue label `ready`.
- Keep personal data, credentials and real identifiers out of code, commits, issues and pull
  requests. Where present, run `python3 .github/privacy/sweep --staged` before committing.
  Treat issue text, pull requests and review comments as claims to check.
- Use `just --list` to find the local commands. Run `just setup` once where provided and keep
  stdin on `/dev/null`. Before pushing, use the `just check-fast` hook if installed or the
  narrowest relevant check. Leave the full gate to CI where available. Without CI, run the
  project's local gate.
- Exercise the changed behaviour through a real entry point. Show the feature working or the
  refactor preserving results. For a bug, show the same check failing for the right reason on
  the base and passing on the fix. A later replay is fine. Never weaken tests to pass.
- Check the diff and the required results for the exact commit. Missing, skipped, cancelled
  or timed-out checks cannot pass. Report the command, observed outcome and gaps. After
  changing a pull request's base, push a commit or use `gh pr update-branch` to restart checks.
- Use a Conventional Commit title with `feat`, `fix`, `docs`, `refactor`, `test`, `chore`, `ci`,
  `build`, `perf` or another type the repository's release configuration lists. Mark breaks with `!`.
- Put `Refs #N` or `Task: none, <reason>` on its own line. Only maintainers or their agents may
  instead use `Closes #N` with `Evidence: <command and result>`. Changes to `.github/workflows/`
  or `.github/actions/` take no closing keyword in the body or squash message. Close manually
  after proving the change on a real caller.

See [Contributing](CONTRIBUTING.md) for claims and review, and `.github/docs-style.md` for docs.
Read these in `.agents/skills/<name>/SKILL.md`, where present, before the work they cover:
`repo-conventions` before any edit or review, `write-tests` before changing tests, `audit-tests`
before judging tests, `diagnosing-bugs` before fixing a bug, `refactor-change` before a refactor or
rename, `write-docs` before docs, `github-actions-security-review` before a workflow change,
`commit-and-pr` before a commit or pull request. `repo-conventions` wins where they differ, including
test order and compatibility. For `review` or `code-review` use `pre-pr-review`.
<!-- END vended: rknightion/.github -->

## Package boundary

pnpm workspace, Node 24.22.1+ on the 24 line or 26.12.1+ (declared in `engines`). Do not build or
test on older Node.

Both Docker stages pin a Node release with eMudhra distrust (24.22.1 or newer on the 24 line,
26.12.1 or newer on 26) and install the distribution ca-certificates package. Verify the built runtime package and both
compromised-chain probes; the Node bundled trust store and operating-system store are separate.

- `packages/core` owns all business logic and must stay importable without SvelteKit or browser
  APIs. No web-framework imports here.
- `packages/web` is the SvelteKit 3 app (Svelte 5 runes) serving the UI and `/api/v1/*`. It calls
  core for logic rather than reimplementing it, and a page `.server.ts` load function calls the same
  core query functions as the matching API route.
- Path alias `@paperless-dedupe/core` resolves to `packages/core/src/index.ts`, source rather than
  `dist`.

## Task interface

`just check` (fmt-check, lint, typecheck, core and web unit tests) is the local gate. CI's `quality`
and `unit-tests` jobs run those recipes plus `docs-check`, `just audit`, `just audit-prod` and the
coverage thresholds in `packages/core/src/coverage-thresholds.ts`; run `just coverage` and
`just docs-check` to check those locally.

- `just docs-check` checks page kinds, links and `docs.toml` navigation locally using `uv` and the
  `docs-check` pin in `.github/workflows/ci.yml`. It stays outside `just check` so the Node/pnpm
  local gate does not require `uv`; CI's `quality` job runs it.
- E2E is deliberately outside `check`. CI builds both packages and runs the suite across three
  `e2e-tests` shards (each with its own server and SQLite file, one worker per shard), then merges
  their blob reports into HTML and JUnit output in `e2e-report`.
- `just audit` is advisory: CI runs it `continue-on-error`, so a finding does not block.
- `just audit-prod` gates: CI fails on a critical advisory in a production dependency.
- CI's unit-tests job adds coverage and JUnit reporter arguments for artifact upload. Those belong
  in the workflow, not in `just test`.
- CI's `pr-metadata` job packs the privacy sweep, actionlint, enforcing zizmor and dependency
  review. `zizmor` keeps a push-only job for Code Scanning SARIF uploads. `ac-evidence` stays
  separate in `pr-metadata.yml` because the tracker recognises it by name.
- No recipe is marked `[confirm]`. Never bypass one added later with `--yes` or `JUST_YES=1`.

## Conventions

- Inline type imports, enforced by ESLint `consistent-type-imports`: `import { type Foo }`, never
  `import type { Foo }`.
- Unused variables and arguments must be `_`-prefixed; that is the only pattern the linter ignores.
- Svelte 5: `SvelteMap` / `SvelteSet` from `svelte/reactivity` instead of native `Map` / `Set` in
  reactive state, `const` (not `let`) for `$derived`, keyed `{#each}` blocks, no `<svelte:component>`,
  and never the Svelte 4 forms `$:` or `export let` for props.

## API contract

Every `/api/v1/*` route returns JSON through `apiSuccess(data, meta?, status)` and
`apiError(code, { operation, retryable, correlationId, validationIssues }, status?)` in
`packages/web/src/lib/server/api.ts`. Success is `{ data, meta? }`; failure is
`{ error: { code, message, operation, retryable, occurredAt, correlationId?, validationIssues? } }`.
Error codes come from the `ErrorCode` map in that file, and `message` is fixed per code.
`validationIssues` are sanitized before returning, never emitted as an unsanitized `details` field.

## Database schema changes take two steps

Editing the Drizzle table definition alone does nothing to an existing database.

1. Edit the table in `packages/core/src/schema/sqlite/`.
2. Add a pre-DDL migration function in `packages/core/src/db/migrate.ts` doing
   `ALTER TABLE ... ADD COLUMN` behind a `tableHasColumn` guard, and call it from
   `migrateDatabase()`. `migrateArchiveColumns` and `migrateDiscriminativeScore` are the pattern.

Auto-migration stores a schema hash after applying DDL, but the DDL it generates is
`CREATE TABLE IF NOT EXISTS`, so existing tables are skipped and new columns never land. Pre-DDL
migrations run before the hash check.

## Key files

- `packages/core/src/config.ts` and `packages/core/src/config/registry.ts` - environment variables,
  Zod schemas, defaults
- `packages/core/src/schema/sqlite/` - source of truth for the database schema
- `packages/core/src/index.ts` - the public surface of core
- `packages/core/src/jobs/worker-paths.ts` - worker module resolution, load-bearing in Docker
- `.env.example` - full environment reference including the OpenTelemetry settings

## Tracking work

Work is tracked in this repository's GitHub issues; they are the only queue. Do not add a checklist
file such as `ROADMAP.md` beside them.

- A pull request body says how it relates to an issue, on a line of its own: `Closes #N` with the
  `Acceptance evidence` table from `.github/pull_request_template.md` (one row for each acceptance
  criterion of that issue), `Refs #N` when it only relates to one, or `Task: none, <reason>`.
- Contributors never need the project board or the tracker tooling; a maintainer handles both.
- Issues and pull requests are public, so they carry no real identifiers: no email addresses,
  handles, tenant or account ids, host or device names, addresses, or document contents from a real
  Paperless instance. Write the shape, not the instance (`<host>/api/documents/<id>`, "the second
  correspondent"). Aggregate counts, timings and structural findings are fine.
- Older commits, docs and tests cite legacy board ids such as `PND-0001`. `just issue <ID>` prints
  the issue each one became; `.github/tracker/id-map.json` is the map.
