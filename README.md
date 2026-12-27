# Paperless NGX Dedupe - Near-duplicate detection for Paperless-NGX

[![Docs](https://img.shields.io/badge/docs-m7kni.io-003f40)](https://m7kni.io/paperless-ngx-dedupe/)
[![Release](https://img.shields.io/github/v/release/rknightion/paperless-ngx-dedupe)](https://github.com/rknightion/paperless-ngx-dedupe/releases/latest)
[![CI](https://github.com/rknightion/paperless-ngx-dedupe/actions/workflows/ci.yml/badge.svg)](https://github.com/rknightion/paperless-ngx-dedupe/actions/workflows/ci.yml)
[![Container](https://img.shields.io/badge/container-ghcr.io-003f40)](https://github.com/rknightion/paperless-ngx-dedupe/pkgs/container/paperless-ngx-dedupe)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/rknightion/paperless-ngx-dedupe/badge)](https://scorecard.dev/viewer/?uri=github.com/rknightion/paperless-ngx-dedupe)
[![Licence](https://img.shields.io/github/license/rknightion/paperless-ngx-dedupe)](LICENSE)

Paperless NGX Dedupe is a self-hosted duplicate finder and optional AI metadata companion for [Paperless-NGX](https://github.com/paperless-ngx/paperless-ngx) (v2 and v3). It syncs your library into a local SQLite database, finds near-duplicate documents with MinHash and Locality-Sensitive Hashing (LSH), and presents side-by-side OCR text diffs in a web UI and REST API.

Paperless-NGX's built-in checksum check catches exact byte-identical files at ingest. This companion targets what exact hashing misses - rescanned documents, slightly different OCR output, and recurring templated statements or invoices where a discriminative penalty separates shared boilerplate from real duplicates. If you only need to reject exact duplicate uploads, Paperless-NGX already covers that.

Nothing is deleted or edited in Paperless-NGX automatically. Every duplicate resolution and AI metadata suggestion is reviewed and confirmed first, and `PAPERLESS_READ_ONLY=true` disables upstream writes while you evaluate.

```mermaid
flowchart LR
    P["Paperless-NGX (v2 and v3)"] -->|"Incremental sync"| S["Shingling and MinHash/LSH"]
    S --> SC["Similarity + boilerplate scoring"]
    SC --> DB[("SQLite")]
    DB --> UI["Review web UI and REST API"]
    DB -.->|"Optional"| AI["LLM metadata (OpenAI / Ollama / Gateway)"]
    AI -.->|"Confidence + evidence"| UI
    UI -->|"Confirmed actions only"| P
    UI -.->|"Traces, metrics, logs"| OTEL["OpenTelemetry / Prometheus"]
```

## Quick start

**1. Fetch the Compose file and environment template** (the image is pulled prebuilt from `ghcr.io/rknightion/paperless-ngx-dedupe:latest`):

```bash
git clone https://github.com/rknightion/paperless-ngx-dedupe.git
cd paperless-ngx-dedupe
cp .env.example .env
```

**2. Configure `.env`** with your Paperless-NGX connection details:

```env
PAPERLESS_URL=http://your-paperless-instance:8000
PAPERLESS_API_TOKEN=your-api-token-here
```

You can authenticate with an API token (recommended) or username and password. See [Configuration](https://m7kni.io/paperless-ngx-dedupe/configuration/) for all options, including `PAPERLESS_READ_ONLY=true` for read-only evaluation.

**3. Start the container:**

```bash
docker compose up -d
```

**4. Open [http://localhost:3000](http://localhost:3000)** and go to **Settings > Test Connection** to verify connectivity.

> **Security and backups:** Access protection is off by default (`APP_AUTH_MODE=none`) and `compose.yml` binds to `127.0.0.1:3000`. Keep it on a trusted network, place it behind an authenticating proxy (`APP_AUTH_MODE=proxy`), or enable Basic authentication (`APP_AUTH_MODE=basic`) - see the [security access model](https://m7kni.io/paperless-ngx-dedupe/security/#access-model). Back up your Paperless-NGX instance before running deletions.

**5. Sync and analyse.** From the dashboard, click **Sync** to pull your documents, then **Analyze** to detect near-duplicates. Both run in background worker threads with live progress.

**6. Review duplicates** at `/duplicates`. Compare documents side by side, choose the copy to keep
and resolve groups individually or in bulk. Dismissing a match leaves the documents in Paperless-NGX.
See [Review duplicates](https://m7kni.io/paperless-ngx-dedupe/getting-started/#5-review-duplicates)
for the difference between removing a document from a group and moving it to the Paperless-NGX recycle bin.

See the [Getting Started Guide](https://m7kni.io/paperless-ngx-dedupe/getting-started/) for a full walkthrough.

## Capabilities

### Near-duplicate detection

- **MinHash and LSH indexing** - finds candidate pairs in O(n log n) time without comparing every document against every other
- **Boilerplate-aware scoring** - combines weighted Jaccard similarity and fuzzy text matching with a discriminative penalty that down-scores pairs sharing only common templates or headers
- **Review-first workflow** - side-by-side OCR text diff, similarity graph, bulk operations wizard, and undo for recycle-bin deletions

### Optional AI metadata extraction

- **Structured classification** - suggests titles, correspondents, document types, tags, and existing Paperless custom fields using OpenAI models, Cloudflare AI Gateway, or OpenAI-compatible local servers such as Ollama
- **Reviewable suggestions** - per-field confidence scores and supporting evidence snippets before anything is applied to Paperless-NGX
- **Reference-aware and safe updates** - optionally feeds existing correspondents, document types, and tags to reduce duplicate taxonomy entries, and uses read-modify-write for custom fields

### Platform and observability

- **Single container deployment** - Docker with embedded SQLite and worker threads streaming progress over Server-Sent Events; no Redis or external database required
- **Paperless-NGX 2 and 3 support** - negotiates API version via `X-Api-Version` automatically
- **Optional scheduling** - schedule sync and analysis under **Settings > Automation** to keep the review queue current
- **Data export and backup** - CSV duplicate reports and JSON configuration backup and restore
- **Built-in observability** - optional OpenTelemetry traces, metrics, and structured logs, plus a Prometheus scrape endpoint and Paperless-NGX system metrics collector

## Documentation

- [Getting Started](https://m7kni.io/paperless-ngx-dedupe/getting-started/) - installation, first-run walkthrough, upgrading
- [When to Use This](https://m7kni.io/paperless-ngx-dedupe/comparison/) - how this compares with Paperless-NGX's built-in duplicate checks
- [Configuration](https://m7kni.io/paperless-ngx-dedupe/configuration/) - environment variables, access protection, algorithm tuning, Docker setup
- [AI Processing](https://m7kni.io/paperless-ngx-dedupe/ai-processing/) - OpenAI, Cloudflare AI Gateway, and local OpenAI-compatible models
- [How It Works](https://m7kni.io/paperless-ngx-dedupe/how-it-works/) - the shingling, MinHash, LSH, scoring, and clustering pipeline
- [API Reference](https://m7kni.io/paperless-ngx-dedupe/api-reference/) - complete REST API with curl examples
- [Observability](https://m7kni.io/paperless-ngx-dedupe/observability/) - OpenTelemetry, Prometheus, and Grafana dashboards
- [Paperless-NGX 3 Compatibility](https://m7kni.io/paperless-ngx-dedupe/paperless-3-compatibility/) - API negotiation, permissions, and custom-field safety
- [Security](https://m7kni.io/paperless-ngx-dedupe/security/) - access model, read-only mode, and credential scope
- [Troubleshooting](https://m7kni.io/paperless-ngx-dedupe/troubleshooting/) - common issues and fixes

## Development

[DEVELOPMENT.md](DEVELOPMENT.md) covers local setup, testing and the project layout. Discover tasks with
`just --list`, or inspect one with `just --show <recipe>`.

```bash
just setup            # Install dependencies
just run              # Start dev server (http://localhost:5173)
just dev-jobs         # Dev server with a core compiler watcher for background jobs
just build            # Production build
just typecheck        # TypeScript type checking
just lint             # Lint
just test             # Run tests
```

> **Note:** Background jobs load compiled core JavaScript outside Vite and need a current core build. `just docker-dev` and `just dev-jobs` keep core compiled while the dev server runs. Plain `just run` uses any existing build and does not keep it current.

## Licence

[GNU General Public License v3](LICENSE)
