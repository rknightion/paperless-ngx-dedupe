# Development guide

This guide covers reporting and proposing changes, setting up a local development environment, running
tests and the layout of the project. The rules for a pull request are in [CONTRIBUTING.md](CONTRIBUTING.md).

## Ways to contribute

- **Bug reports**: [open an issue](https://github.com/rknightion/paperless-ngx-dedupe/issues/new) with reproduction steps.
- **Feature requests**: start a [GitHub Discussion](https://github.com/rknightion/paperless-ngx-dedupe/discussions).
- **Documentation**: improve or fix pages under `docs/`. Each page of the docs site has a pencil icon that opens it for editing.
- **Code**: fix bugs or implement features through pull requests.

## Prerequisites

- **Node.js** 24.22.1 or later on the 24 line, or 26.12.1 or later
- **pnpm**, the version pinned by `packageManager` in the root `package.json` (Corepack installs it)
- **Git**

## Setup

```bash
# Clone the repository (outside contributors: clone your fork)
git clone https://github.com/rknightion/paperless-ngx-dedupe.git
cd paperless-ngx-dedupe

# Install dependencies
pnpm install

# Copy environment configuration
cp .env.example .env
# Edit .env — set PAPERLESS_URL and PAPERLESS_API_TOKEN

# Start the development server
pnpm dev
# Opens at http://localhost:5173
```

`pnpm dev` is useful for UI and API development, but background workers (sync, analysis, batch delete)
are not reliable there. Use Docker for full end-to-end behaviour.

> **Compiled background workers:** Background jobs load compiled core JavaScript outside Vite, so they need a current core build. `just docker-dev` and `just dev-jobs` keep core compiled while the development server runs. Plain `just run` (`pnpm dev`) uses any existing build and does not keep it current.

## Project Structure

```text
paperless-ngx-dedupe/
├── packages/
│   ├── core/           # Framework-agnostic business logic
│   │   └── src/
│   │       ├── dedup/      # MinHash, LSH, scoring, analysis
│   │       ├── sync/       # Document sync and normalization
│   │       ├── jobs/       # Worker thread management
│   │       ├── queries/    # Database queries (Drizzle ORM)
│   │       ├── schema/     # Database schema definitions
│   │       ├── paperless/  # Paperless-NGX API client
│   │       ├── ai/         # AI metadata extraction
│   │       ├── export/     # CSV and JSON export
│   │       ├── telemetry/  # OpenTelemetry tracing and metrics
│   │       └── config.ts   # Zod-validated environment config
│   ├── web/            # SvelteKit 3 application
│   │   └── src/
│   │       ├── routes/     # UI pages and API endpoints
│   │       └── lib/        # Shared components and utilities
├── docs/               # Documentation (this site)
├── Dockerfile          # Multi-stage Docker build
├── compose.yml         # Development/production compose
└── pnpm-workspace.yaml # Monorepo workspace config
```

## Packages

```mermaid
graph TD
    subgraph "packages/"
        Core["core<br/><small>Business logic, algorithms, DB</small>"]
        Web["web<br/><small>SvelteKit 3 app (UI + API)</small>"]
    end

    Web -->|"imports"| Core

    Paperless["Paperless-NGX"]
    Browser["Browser"]

    Browser -->|"HTTP"| Web
    Core -->|"REST API"| Paperless

    style Core fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style Web fill:#e8f5e9,stroke:#4caf50,color:#102e2e
```

### packages/core

Framework-agnostic TypeScript library containing all business logic. No web framework dependencies.

**Key modules:**

- `dedup/` -- MinHash signatures, LSH indexing, fuzzy matching, discriminative scoring, union-find clustering
- `sync/` -- Document sync from Paperless-NGX, text normalization, fingerprinting
- `jobs/` -- Worker thread launcher and job queue manager
- `queries/` -- Database queries via Drizzle ORM (documents, duplicates, dashboard, config)
- `schema/` -- Drizzle ORM table definitions and relations
- `paperless/` -- Paperless-NGX REST API client with Zod schema validation
- `ai/`: AI-powered metadata extraction (OpenAI), cost tracking, feedback
- `export/` -- CSV and JSON export utilities
- `telemetry/` -- OpenTelemetry tracing and metrics instrumentation
- `config.ts` -- Zod-validated environment configuration

### packages/web

SvelteKit 3 application (Svelte 5 runes) that serves both the web UI and the REST API. Uses `adapter-node` for Docker deployment.

**Key areas:**

- `routes/api/v1/` -- REST API endpoints matching the [API Reference](docs/api-reference.md)
- `routes/` -- UI pages: dashboard, documents, duplicates (detail, graph, wizard), AI processing (queue, review, history), settings
- `lib/components/` -- Reusable Svelte components (DocumentCompare, TextDiff, etc.)
- `lib/server/` -- Server-side utilities (database connection, API helpers)
- `hooks.server.ts` -- SvelteKit server hooks for request processing

## Worker threads

Background jobs run in Node.js `worker_threads` to avoid blocking the main event loop:

- **Job Manager** (`packages/core/src/jobs/manager.ts`): Creates job records in SQLite, spawns worker threads, monitors completion
- **Worker Launcher** (`packages/core/src/jobs/worker-launcher.ts`): Generic worker spawning and crash handling
- **Worker Paths** (`packages/core/src/jobs/worker-paths.ts`): Resolves worker module paths across dev, built, and Docker environments
- **Workers** (`packages/core/src/jobs/workers/`): Run background tasks off the main event loop; this directory is the source of truth for available workers.

**Constraints:**

- Only **one job per type** can run at a time (enforced by the job queue)
- Workers persist progress to the `job` table
- The API polls that job state and streams it via SSE at `/api/v1/jobs/:jobId/progress`
- Stale jobs (from crashed workers) are recovered on startup

## Database Schema

The schema is defined in `packages/core/src/schema/sqlite/`, with one file per area; that directory is the source of truth. The diagram below shows the core tables.

```mermaid
erDiagram
    document ||--o| documentContent : "has content"
    document ||--o| documentSignature : "has signature"
    document ||--o{ duplicateMember : "belongs to groups"
    document ||--o| aiProcessingResult : "has AI result"
    duplicateGroup ||--|{ duplicateMember : "contains members"

    document {
        text id PK
        int paperlessId UK
        text title
        text fingerprint
        text correspondent
        text documentType
        text tagsJson
        text createdDate
        text addedDate
        text modifiedDate
        text processingStatus
        text syncedAt
    }

    documentContent {
        text id PK
        text documentId FK, UK
        text fullText
        text normalizedText
        int wordCount
        text contentHash
    }

    documentSignature {
        text id PK
        text documentId FK, UK
        blob minhashSignature
        text algorithmVersion
        int numPermutations
        text createdAt
    }

    duplicateGroup {
        text id PK
        real confidenceScore
        real jaccardSimilarity
        real fuzzyTextRatio
        real discriminativeScore
        text algorithmVersion
        text status
        text createdAt
        text updatedAt
    }

    duplicateMember {
        text id PK
        text groupId FK
        text documentId FK
        int isPrimary
    }

    job {
        text id PK
        text type
        text status
        real progress
        real phaseProgress
        text progressMessage
        text startedAt
        text completedAt
        text errorMessage
        text resultJson
        text createdAt
    }

    appConfig {
        text key PK
        text value
        text updatedAt
    }

    syncState {
        text id PK
        text lastSyncAt
        int lastSyncDocumentCount
        text lastAnalysisAt
        int totalDocuments
        int totalDuplicateGroups
        int cumulativeGroupsActioned
        int cumulativeDocumentsDeleted
    }

    aiProcessingResult {
        text id PK
        text documentId FK, UK
        int paperlessId
        text provider
        text model
        text suggestedCorrespondent
        text suggestedDocumentType
        text suggestedTagsJson
        text confidenceJson
        text appliedStatus
        text appliedAt
        text evidence
        text failureType
        int promptTokens
        int completionTokens
        real estimatedCostUsd
        text createdAt
    }

```

## Build Commands

| Command                | Description                                                         |
| ---------------------- | ------------------------------------------------------------------- |
| `pnpm dev`             | Start SvelteKit dev server at http://localhost:5173                 |
| `pnpm build`           | Build all packages in order: core, web                              |
| `pnpm check`           | TypeScript type-check all packages                                  |
| `pnpm test`            | Run Vitest unit tests (core then web)                               |
| `just coverage`        | Run core unit tests with the coverage thresholds enforced by CI     |
| `pnpm test:e2e`        | Run Playwright E2E tests (requires `pnpm build` first)              |
| `pnpm lint`            | ESLint check                                                        |
| `pnpm lint:fix`        | ESLint auto-fix                                                     |
| `pnpm format`          | Prettier check                                                      |
| `pnpm format:fix`      | Prettier auto-fix                                                   |
| `pnpm docker:dev`      | Build and run in Docker via compose.dev.yml                         |
| `pnpm docker:validate` | Build image, check worker files, and run a local worker smoke check |

## Testing

Tests use **Vitest** and are co-located with source files as `*.test.ts` or in `__tests__/` directories.
`just check` covers formatting, lint, typechecking, and core and web unit tests.
`just test` runs core then web; a filter that matches only core files is also supported.

```bash
# Run all tests once
pnpm test

# Watch mode
pnpm --filter @paperless-dedupe/core test:watch

# Run tests for a specific package
pnpm --filter @paperless-dedupe/core test
```

**Test structure:**

- `packages/core/src/dedup/__tests__/` -- MinHash, LSH, shingles, scoring, discriminative
- `packages/core/src/sync/__tests__/` -- Document sync and normalization
- `packages/core/src/queries/__tests__/` -- Database query tests
- `packages/core/src/paperless/__tests__/` -- Paperless API client tests
- `packages/core/src/jobs/__tests__/` -- Job management tests
- `packages/core/src/ai/__tests__/` -- AI extraction and processing tests
- `packages/core/src/export/__tests__/` -- Export and config backup tests
- `packages/web/e2e/` -- Playwright E2E tests (separate from `pnpm test`)

## Code Conventions

- **Formatting**: Prettier -- 100 char width, single quotes, trailing commas, 2-space indent
- **Path aliases**: `@paperless-dedupe/core` resolves to `packages/core/src/index.ts`
- **API routes**: SvelteKit file-based routing at `packages/web/src/routes/api/v1/`
- **Validation**: Zod schemas for environment config and API request bodies
- **Logging**: Pino structured JSON logging
- **Styling**: Tailwind CSS 4 via Vite plugin

## Database

- **Engine**: SQLite via `better-sqlite3`
- **ORM**: Drizzle ORM; `packages/core/src/schema/sqlite/` defines the schema, with one file per area, and is the source of truth for the tables.
- **Migrations**: Auto-detected via SHA-256 hashing of DDL statements. Run on startup when `AUTO_MIGRATE=true` (the default).

## Docker Development

Workers need current compiled core output. Docker development runs a core compiler watcher alongside Vite:

```bash
# Dev server with a core compiler watcher
just docker-dev

# The same workflow on the host
just dev-jobs

# Build and validate image health and worker launch
pnpm docker:validate
```

`just docker-validate` and `pnpm docker:validate` build the image, check all worker scripts, and run a sync job against an unreachable local address, then remove the test container and exit with a pass or fail status. They need Docker, curl and jq, but no `.env` file or Paperless instance.

The `Dockerfile` is the source of truth for the build stages. The runtime stage uses the same digest-pinned Node image as the build stage, with tini init, compiled core code for worker threads, and the OTEL preload script.

The container runs as a non-root user using `PUID`/`PGID` (defaults: `1000:1000`). Data is persisted at `/app/data` (mounted from `./docker-data` by default). The healthcheck hits `/api/v1/health` on port 3000.

## Commit messages

This project uses [Conventional Commits](https://www.conventionalcommits.org/) with
[Release Please](https://github.com/googleapis/release-please) for automated releases:

```text
type(scope): description

[optional body]
```

The types are listed in [CONTRIBUTING.md](CONTRIBUTING.md#the-pull-request).

**Scopes:** `core`, `web`, `db`, `dedup`, `sync`, `jobs`, `api`, `docs`, `ui`, `settings`, `export`, `ai`, `dashboard`, `schema`, `types`

**Examples:**

```text
feat(dedup): add support for custom shingle functions
fix(web): prevent duplicate SSE connections on reconnect
docs: update API reference with batch endpoint examples
```

## Before you open a pull request

Make sure the checks pass (`pnpm lint && pnpm format && pnpm check && pnpm test`), fix style with
`pnpm lint:fix && pnpm format:fix`, and update the documentation if your change affects
user-facing behaviour. TypeScript strict mode is enabled.

## Licence

By contributing, you agree that your contributions will be licensed under the
[GNU General Public License v3](LICENSE).
