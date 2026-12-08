# Bombadil LTL UI Fuzzing Spike

Opt-in harness using `@antithesishq/bombadil` for autonomous Linear Temporal Logic (LTL) property-based fuzzing against the `@paperless-dedupe/web` SvelteKit UI.

## What Is Included

- `packages/web/e2e/bombadil/spec.ts`: LTL properties (`noConsoleErrors`, `noUncaughtExceptions`, `noUnhandledPromiseRejections`, `noHttpErrorCodes`, `no5xxResponses`, `noHorizontalOverflow`, `noErrorBoundary`, `hasMainContent`) and `defaultActions`.
- `packages/web/e2e/bombadil/run-spike.ts`: Isolated runner that starts `mock-paperless`, a local custom-fields proxy stub, a local OpenAI `/v1/responses` stub, and the built SvelteKit server on ephemeral ports with an allowlisted environment and a temporary SQLite database, then runs `bombadil browser test` headlessly using Playwright's Chromium binary and summarises the JSON trace.

## Running Locally

Build the workspace once, then run the bounded 45s fuzz sweep:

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
