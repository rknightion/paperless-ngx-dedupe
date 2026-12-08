# Bombadil LTL UI Fuzzing Spike

Bounded evaluation of `@antithesishq/bombadil` (`v0.8.1`) for autonomous Linear Temporal Logic (LTL) property-based fuzzing against the `@paperless-dedupe/web` SvelteKit UI.

## What Is Included

- `packages/web/e2e/bombadil/spec.ts`: LTL properties (`noConsoleErrors`, `noUncaughtExceptions`, `noUnhandledPromiseRejections`, `noHttpErrorCodes`, `no5xxResponses`, `noHorizontalOverflow`, `noErrorBoundary`, `hasMainContent`) and `defaultActions`.
- `packages/web/e2e/bombadil/run-spike.ts`: Isolated spike runner that starts `mock-paperless`, a local custom-fields proxy stub, a local OpenAI `/v1/responses` stub, and the built SvelteKit server on ephemeral ports against a temporary SQLite database, then runs `bombadil browser test` headlessly using Playwright's Chromium binary and summarises the JSON trace.

## Running Locally

Build the workspace once, then run the bounded 45s spike:

```bash
just build
pnpm --filter @paperless-dedupe/web test:bombadil
```

Optional flags supported by `run-spike.ts`:

- `--time-limit <duration>` (default `30s`)
- `--width <px>` and `--height <px>` (default `1024` x `768`)
- `--min-steps <n>` (default `100`)
- `--stub-custom-fields` (stubs Paperless `/api/custom_fields/` so Settings AI policy checks do not 502)
- `--exit-on-violation`

## Measured Spike Results

All spike runs used `@antithesishq/bombadil@0.8.1` with Playwright Chromium (`linux-arm64`, headless, `--no-sandbox`):

- **Install / setup time**: `8.6s` via `pnpm` (zero transitive dependencies; reuses Playwright Chromium via `chromium.executablePath()`).
- **Run 1 (`1024x768`, `45s`, stock `mock-paperless`)**: `192` navigation steps (`10` unique routes) in `45.26s`. Caught `HTTP 502` on `GET /api/v1/ai/custom-fields/policy` because `mock-paperless.ts` does not stub `/api/custom_fields/`. That single un-stubbed route produced `167` repeated violation states because `PerformanceResourceTiming` retains entries across SPA navigations.
- **Run 2 (`1024x768`, `60s`, with `--stub-custom-fields`)**: `266` navigation steps (`10` unique routes) in `60.56s`. `maxHorizontalOverflowPx: 0`, `0` console errors, `0` uncaught exceptions, `0` unhandled rejections, `0` server 5xx responses. Caught `2` real product bugs:
  1. Unclamped `Min confidence` / `Max confidence` input in `DuplicateInboxFilters.svelte` sends `?minConfidence=80.81&queue=pending` and renders `+error.svelte` (`Error 400`).
  2. Unguarded `similarityGraphFiltersSchema.parse` in `packages/web/src/routes/duplicates/graph/+page.server.ts` throws an unhandled `ZodError` (`minConfidence <= 1`) when typing `> 100` into `Min Confidence`.
- **Run 3 (`390x844` mobile, `45s`, with `--stub-custom-fields`)**: `220` navigation steps (`9` unique routes) in `45.51s`. `maxHorizontalOverflowPx: 0`, `0` console/5xx errors, and reproduced the same `Max confidence` -> `Error 400` bug (`?maxConfidence=670.7&queue=pending`).

### Bug / Noise Ratio

- **With stock `mock-paperless` (Run 1)**: `0` real product bugs vs `1` mock-gap 502 (`167` raw repeated states) = `0%` signal until `/api/custom_fields/` was stubbed.
- **With `--stub-custom-fields` (Runs 2 and 3, `486` combined steps)**: `2` distinct real bugs caught vs `0` false-positive distinct causes (`100%` distinct-cause precision; raw state counts were `59` and `4` due to `PerformanceNavigationTiming` persisting `400` across client-side SPA navigations).

## Verdict

- **PR CI gate: Drop.** Stochastic action exploration, sensitivity to mock gaps, and stale `PerformanceNavigationTiming` values across SvelteKit client-side navigation make Bombadil unsuitable as a blocking PR check.
- **On-demand / pre-release fuzzing: Keep.** Setup is tiny, runtime is bounded (`45s` for `>200` steps), zero false positives occurred once mocks matched real routes, and Bombadil uncovered two genuine input-validation bugs missed by scripted E2E tests.
