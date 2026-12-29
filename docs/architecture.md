---
title: Architecture
description: How Paperless NGX Dedupe moves data through sync, analysis, review and background jobs, and the technical choices behind it
kind: explanation
reader: operator
---

# Architecture

Paperless NGX Dedupe is one web application with its own SQLite database. This page covers the technical choices behind it, how data moves through sync, analysis and review, and how background jobs behave. For the code layout and database schema, see the [development guide](https://github.com/rknightion/paperless-ngx-dedupe/blob/main/DEVELOPMENT.md).

## Key Technical Choices

| Area | Choice | Rationale |
|------|--------|-----------|
| **Database** | SQLite + Drizzle ORM | Single-file database, no external dependency, excellent for single-container deployment |
| **Background Jobs** | `worker_threads` + SQLite job queue | No Redis needed. One job per type at a time prevents resource contention |
| **Real-time Progress** | Server-Sent Events (SSE) | Simpler than WebSockets for unidirectional progress streams |
| **Dedup Algorithms** | Pure TypeScript MinHash/LSH | No native dependencies beyond `better-sqlite3`. Defaults: 256 permutations, 42 bands |
| **AI Providers** | OpenAI | Optional metadata extraction and classification |
| **Validation** | Zod | TypeScript-first schemas for env config and API requests |
| **Logging** | Pino | Fast structured JSON logging |
| **Telemetry** | OpenTelemetry | Distributed tracing and metrics (optional) |
| **Styling** | Tailwind CSS 4 | Utility-first CSS via Vite plugin |

## Data Flow

### Sync Pipeline

```mermaid
sequenceDiagram
    participant UI as Web UI
    participant API as API Layer
    participant JM as Job Manager
    participant W as Worker Thread
    participant P as Paperless-NGX
    participant DB as SQLite

    UI->>API: POST /api/v1/sync
    API->>JM: Create sync job
    JM->>W: Spawn worker thread
    W->>P: Fetch documents (paginated)
    P-->>W: Document metadata + content
    W->>W: Normalize text, compute fingerprints
    W->>DB: Upsert documents + content
    W-->>JM: Progress events (SSE)
    JM-->>UI: Real-time progress
    W-->>JM: Job complete
```

### Analysis Pipeline

Documents below `minWords` follow the [exact short-text matching path](how-it-works.md#step-2-shingling)
instead of the MinHash and LSH stages shown here.

```mermaid
sequenceDiagram
    participant UI as Web UI
    participant API as API Layer
    participant W as Worker Thread
    participant DB as SQLite

    UI->>API: POST /api/v1/analysis
    API->>W: Spawn analysis worker

    Note over W: Stage 1: Generate shingles
    W->>DB: Read document content
    W->>W: Create word n-gram sets

    Note over W: Stage 2: MinHash signatures
    W->>W: Compute 256 hash permutations per doc
    W->>DB: Store signatures

    Note over W: Stage 3: LSH candidate detection
    W->>W: Band hashing (42 bands)
    W->>W: Bucket collision → candidate pairs

    Note over W: Stage 4: Similarity scoring
    W->>W: Jaccard + Fuzzy text matching
    W->>W: Discriminative penalty applied
    W->>W: 2-weight + penalty confidence score

    Note over W: Stage 5: Union-find clustering
    W->>W: Group connected pairs

    Note over W: Stage 6: Persist results
    W->>DB: Create/update duplicate groups
    W-->>UI: Job complete
```

### Review Flow

```mermaid
flowchart LR
    List["Duplicate List<br/><small>sorted by confidence</small>"] --> Detail["Detail View<br/><small>side-by-side diff</small>"]
    Detail --> Primary["Set Primary<br/><small>document to keep</small>"]
    Detail --> FalsePositive["Set Status<br/><small>false_positive</small>"]
    Detail --> Ignored["Set Status<br/><small>ignored</small>"]
    Primary --> Batch["Batch Delete<br/><small>remove non-primary</small>"]
    Batch --> Paperless["Paperless-NGX<br/><small>documents deleted</small>"]

    style Batch fill:#ffcdd2,stroke:#f44336,color:#102e2e
    style Paperless fill:#ffcdd2,stroke:#f44336,color:#102e2e
```

## Background jobs

Sync, analysis and other long tasks run off the main event loop:

- Only **one job per type** can run at a time.
- Job progress is saved in the database and streamed to the UI over SSE at `/api/v1/jobs/:jobId/progress`.
- Stale jobs left by a crashed worker are recovered on startup.

## API Layer

The REST API uses SvelteKit server routes; see the [API Reference](api-reference.md) for every endpoint and its response conventions.
