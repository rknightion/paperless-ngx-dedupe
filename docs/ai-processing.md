---
title: AI Processing
description: Configure AI-assisted document classification and metadata suggestions with reviewable results and per-field confidence scores.
kind: guide
reader: operator
---

# AI Processing

Paperless NGX Dedupe can use large language models to classify your documents and suggest metadata -- title, correspondent, document type, tags, and existing Paperless custom fields -- with per-field confidence scores. Results are stored for review before anything is changed in Paperless-NGX.

## Setup

AI processing is disabled by default. Configure its environment before starting the app:

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AI_ENABLED` | No | `false` | Master switch for all AI features |
| `AI_OPENAI_API_KEY` | Without a base URL | - | API key for the configured AI server |
| `AI_OPENAI_BASE_URL` | No | - | Absolute http or https base URL for an OpenAI-compatible server or Cloudflare AI Gateway |
| `AI_OPENAI_GATEWAY_TOKEN` | No | - | Cloudflare AI Gateway token; requires an https gateway base URL |
| `AI_OPENAI_API_STYLE` | No | `responses` | Request API: `responses` or `chat` |
| `AI_OPENAI_TIMEOUT_MS` | No | `900000` for batch; `60000` for single-result reprocess | Per-attempt request timeout in milliseconds; overrides both defaults |

The API key is required when `AI_ENABLED=true` unless `AI_OPENAI_BASE_URL` is set.

### Route OpenAI through Cloudflare AI Gateway

Set `AI_OPENAI_BASE_URL` to the gateway's OpenAI route and `AI_OPENAI_GATEWAY_TOKEN` to its token:
`https://gateway.ai.cloudflare.com/v1/<account>/<gateway>/openai`, or `https://<custom-domain>/openai/v1`
for a gateway on a custom domain. Leave `AI_OPENAI_API_KEY` unset to use the provider key stored in
the gateway, or set it to forward your own.

A gateway route behaves like OpenAI's API, including model pricing. Requests ask the gateway
not to log or cache their payloads, because they contain document text, and redirects are refused so
the token cannot reach another host.

### Use a local or self-hosted model

Set `AI_OPENAI_BASE_URL` to the server's API base, such as `http://localhost:11434/v1`,
and set `ai.model` in Settings to the model name that server accepts. For a container,
use a URL reachable from that container. Supply `AI_OPENAI_API_KEY` if the server requires
credentials; otherwise the client sends a placeholder key.

Document text and enabled reference metadata go to this configured server instead of OpenAI.
Support is best effort: the server must support JSON-schema structured outputs. The default
`AI_OPENAI_API_STYLE=responses` uses the Responses API. Set `AI_OPENAI_API_STYLE=chat` for a
server that implements Chat Completions instead; restart after changing either environment variable.
Chat requests use `response_format` with the same classification schema and `max_completion_tokens`
for the output limit; with a base URL it also sends the legacy `max_tokens`, and an effort of `none`
is sent explicitly instead of omitted, so servers such as Ollama turn thinking off. Refusals, truncated output and invalid JSON remain per-document failures;
reported prompt, completion and cached token usage is retained even for rejected output. Extraction quality depends on the model.
Failures remain isolated to each document. Scheduled processing uses cached prices or the custom prices described below.

Leaving both variables unset keeps the default OpenAI endpoint, authentication requirement and request behaviour.

## Configuration

After enabling, configure processing behavior in **Settings > AI Processing** or via `PUT /api/v1/ai/config`. All settings are stored in the database and take effect immediately.

| Setting | Default | Range | Description |
| --- | --- | --- | --- |
| `provider` | `openai` | `openai` | LLM provider to use |
| `model` | `gpt-6-luna` | 1 to 200 characters after trimming | Model identifier |
| `customInputPricePerMTok` | `0` | finite number, 0 or greater | USD per million input tokens when no cached model price exists |
| `customOutputPricePerMTok` | `0` | finite number, 0 or greater | USD per million output tokens when no cached model price exists |
| `promptTemplate` | built-in | string | Prompt template with placeholders |
| `maxContentLength` | `8000` | 500--100,000 | Max characters of document text sent to the model |
| `batchSize` | `100` | 1--500 | Maximum concurrent AI requests |
| `rateDelayMs` | `0` | 0--60,000 | Delay (ms) between launching requests. 0 = auto-pacing |
| `maxOutputTokens` | `1000` | 1--100,000 | Maximum output tokens per request |
| `processedTagName` | `ai-processed` | string | Tag name added when suggestions are applied |
| `addProcessedTag` | `false` | boolean | Whether to add the processed tag on apply |
| `createMissingEntities` | `true` | boolean | Allow reviewed apply to create new correspondents, document types and tags |
| `includeCorrespondents` | `false` | boolean | Send existing correspondents as reference data |
| `includeDocumentTypes` | `false` | boolean | Send existing document types as reference data |
| `includeTags` | `false` | boolean | Send existing tags as reference data |
| `includedTagNames` | `[]` | Up to 1000 names, 1 to 200 characters each | Require at least one of these tags before sending a document for extraction |
| `excludedTagNames` | `[]` | Up to 1000 names, 1 to 200 characters each | Never send documents with any of these tags for extraction |
| `extractTitle` | `true` | boolean | Include title recommendations in results |
| `extractCorrespondent` | `true` | boolean | Include correspondent recommendations in results |
| `extractDocumentType` | `true` | boolean | Include document-type recommendations in results |
| `extractTags` | `true` | boolean | Include tag recommendations in results |
| `extractCreated` | `true` | boolean | Include document creation date (`YYYY-MM-DD`) recommendations in results |
| `extractCustomFields` | `false` | boolean | Recommend values for existing Paperless custom fields |
| `reasoningEffort` | `low` | `none`, `low`, `medium`, `high` | Reasoning effort level |
| `maxRetries` | `10` | 0--20 | Batch runs cap SDK retries at 2 and also re-queue rate-limited and unavailable-provider requests for up to 3 passes. Single-result reprocess caps the configured retry count at 2. |
| `confidenceThresholdGlobal` | `0` | 0--1 | Minimum confidence for all fields (floor) |
| `confidenceThresholdTitle` | `0` | 0--1 | Per-field override for title |
| `confidenceThresholdCorrespondent` | `0` | 0--1 | Per-field override for correspondent |
| `confidenceThresholdDocumentType` | `0` | 0--1 | Per-field override for document type |
| `confidenceThresholdTags` | `0` | 0--1 | Per-field override for tags |
| `confidenceThresholdCreated` | `0` | 0 to 1 | Per-field override for document creation date |
| `protectedTagsEnabled` | `false` | boolean | Preserve configured tags during reviewed apply |
| `protectedTagNames` | `["email"]` | string array | Tags protected from AI-driven changes |
| `tagAliasesEnabled` | `false` | boolean | Normalize suggested tags through the alias map |
| `tagAliasMap` | built-in | YAML string | Canonical tag-to-alias mappings |

AI processing can be scheduled under **Settings > Automation**. Scheduled processing is an
explicit opt-in and is disabled by default. It creates results for review; it never applies AI
suggestions to Paperless automatically.

### Limit which documents go to the AI provider

Under **Settings > AI Processing > Document tag scope**, enter one exact Paperless tag name per
line, including capitalisation. An excluded tag always wins, even on a document with an included
tag. Leave both lists empty to process documents regardless of tags. Save the scope before running
AI. Batch and sync runs, single-result reprocessing and prompt previews use the saved scope and the
last synced tags. Sync tag changes in Paperless-NGX before relying on them to keep a document out of
an AI request. The scope also filters the AI unprocessed count and list, their facets and detailed cost estimates,
and is applied before a batch limit. An empty include list allows documents with or without tags.

### Available Models

Choose a preset in **Settings > AI Processing**, or enter a custom model ID supported by your
endpoint. Use **Test AI Connection** to test the entered ID before saving it. The test makes a
real structured-output request with synthetic input, not your documents, so your provider may
charge for it. The result reports token usage or a failure category and hint. For the timeout,
budget rules and API response, see the [API reference](api-reference.md).

| Model ID | Name |
| --- | --- |
| `gpt-6-luna` | GPT-6 Luna |
| `gpt-6.1-terra` | GPT-6.1 Terra |
| `gpt-6.2-sol` | GPT-6.2 Sol |
| `gpt-6.2-astra` | GPT-6.2 Astra |
| `gpt-6.3-astra` | GPT-6.3 Astra |
| `gpt-5.4` | GPT-5.4 |
| `gpt-5.4-mini` | GPT-5.4 Mini |
| `gpt-5.4-nano` | GPT-5.4 Nano |

## How Processing Works

```mermaid
flowchart LR
    A[Start Batch] --> B[Fetch Reference Data]
    B --> C[For Each Document]
    C --> D[Build Prompt]
    D --> E[Call LLM]
    E --> F[Store Result]
    F --> G{More Docs?}
    G -->|Yes| H[Rate Delay]
    H --> C
    G -->|No| I[Complete]
    style A fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style B fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style C fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style D fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style E fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style F fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style G fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style H fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
    style I fill:#e8eaf6,stroke:#3f51b5,color:#102e2e
```

Processing runs as a background job with real-time progress via SSE:

1. **Fetch reference data** -- If the corresponding toggles are enabled, current correspondents, document types, tags, and custom-field definitions are fetched from Paperless-NGX and included in the prompt.

2. **For each document** -- The document's text is truncated to `maxContentLength` (preserving the beginning and end), combined with the prompt template, and sent to the configured provider.

3. **Store result** -- The model's structured response (suggested title, correspondent, document type, up to 5 tags, custom-field values, and confidence scores) is validated and stored in the database. Select labels are converted to Paperless option IDs, and invalid values are discarded. If processing fails for a document, the error is stored instead.

4. **Rate delay** -- A configurable pause between API calls prevents rate-limit errors.

Documents without text content are skipped automatically. When re-processing, existing results are overwritten.

The AI processing job panel shows progress and offers **Cancel**. If the job is paused from
**Jobs**, the panel keeps its progress after a page reload and offers **Resume** or **Cancel**.
To pause a running job, use **Jobs**. After cancellation, use **Resume** or **Process new** to
continue processing remaining documents. See [Manage jobs](getting-started.md#manage-jobs) for
the effect of cancellation.

Single-result reprocess uses a 60000ms client timeout by default and at most two retries. `AI_OPENAI_TIMEOUT_MS` overrides the timeout for both batch and single-result requests.

## Reviewing Results

Open the **AI Processing** page to review suggestions. Each result shows:

- The document title
- Current vs. suggested title, correspondent, document type, tags, and custom fields
- Per-field confidence scores (color-coded: green >= 80%, yellow >= 50%, red < 50%)
- An evidence snippet from the document

In AI review, press `4` to toggle the title field for an eligible result. Keys `1`, `2` and `3`
toggle correspondent, document type and tags. See [keyboard use](getting-started.md#use-the-interface-with-a-keyboard)
for shortcut help and the per-browser switch.

### Status Lifecycle

Results move through these statuses:

| Status | Meaning |
| --- | --- |
| `pending_review` | Awaiting human review |
| `applied` | All suggested fields applied to Paperless-NGX |
| `partial` | Some fields applied (e.g., only correspondent and tags) |
| `rejected` | Dismissed by user |
| `reverted` | Previously applied result restored to its pre-apply state |
| `failed` | AI extraction failed (see error message for details) |

### Applying Suggestions

Enable **Use existing metadata only when applying suggestions** in AI Processing settings to keep
Paperless taxonomy unchanged. Preflight lists new suggestions that will be skipped, including the
processed tag if it does not exist. This setting does not change the extraction prompt. API callers
can override it with an explicit `createMissingEntities` value when creating a preflight plan.

When you apply a result:

1. Each suggested name is resolved to its Paperless-NGX ID (case-insensitive match)
2. If a correspondent, document type or tag does not exist, it is created in Paperless-NGX when entity creation is enabled; otherwise the suggestion is skipped
3. The document is updated via the Paperless-NGX API when there are changes to apply
4. If selected, the configured processed tag is added when it exists or entity creation is enabled

You can apply all fields at once, or select specific fields for partial application. Applying suggested
tags can remove existing unprotected tags, even when new entities are skipped. Review tag removals in
preflight before applying. Batch apply and batch reject are supported for bulk review.

Custom fields use a live read-modify-write operation because Paperless replaces the complete
`custom_fields` list on update. Unrelated values are preserved. The before and after lists are
captured in the apply audit record and restored by revert. Custom fields are review-only and are
not included in automatic application.

By default, applying a result will not clear existing Paperless-NGX metadata when the AI has no suggestion for a field. Pass `allowClearing: true` in the API to explicitly allow clearing.

### Reverting Applied Results

Applied or partially applied results can be reverted to restore the document's pre-apply state in Paperless-NGX. Revert uses the audit snapshot recorded at apply time to restore the original title, correspondent, document type, tags, and custom fields. Results applied before audit tracking was introduced cannot be reverted.

Revert via the UI, or preview with `POST /api/v1/ai/results/:id/revert/preview` and submit the
returned `data.token` as `planToken` to `POST /api/v1/ai/results/:id/revert`. The response contains a
background job ID. See the [reviewed API flow](api-reference.md#reviewed-apply-and-revert-flow).

### Bulk apply and reject

`AI_BULK_ALL_ENABLED=true` enables the apply-all and reject-all API endpoints, and apply plans for
the `all_pending` and `current_filter` scopes; the default is `false`. Apply-all still requires a
reviewed plan token. Batch operations for explicitly selected results do not require this switch.

## Discovering Custom Fields

The **AI Processing > Custom Fields** page analyses OCR already stored in the local database. It
finds recurring labelled values such as account numbers, payment status, or due dates, infers a
Paperless field type, and ranks candidates by coverage and confidence.

The discovery scan:

- reads local OCR only and makes no LLM calls
- excludes Paperless first-class metadata and fields that already exist
- reports examples or suggested select options
- does not create or change anything in Paperless

Use the recommendations as a reviewed schema-design aid. Create the fields you want in Paperless,
sync the app, then select the fields and enable **Custom Fields** under **Settings > AI Processing**.
Choose **Save AI Configuration** to save the selection and extraction setting. If the save reports
that only one was saved, retry to finish. The model can then recommend per-document values.

### Processing Scopes

When starting a batch, you choose which documents to process:

| Scope | Description |
| --- | --- |
| `new_only` | Only documents without an existing AI result (default) |
| `failed_only` | Re-process only documents whose previous run failed |
| `selected_document_ids` | Process a specific set of document IDs |
| `current_filter` | Process documents matching the current filter criteria |
| `full_reprocess` | Re-process eligible documents, overwriting their existing results |

Applied and partially applied results are skipped until reverted; revert them before requesting fresh suggestions.

### Apply Scopes

When applying results in bulk, you choose which results to target:

| Scope | Description |
| --- | --- |
| `selected_result_ids` | Apply specific result IDs |
| `all_pending` | Apply all results in `pending_review` status |
| `current_filter` | Apply results matching the current filter criteria |

### Preflight Validation

Before applying results in bulk, you can run a preflight check (`POST /api/v1/ai/results/preflight`) to preview the impact. The preflight report shows:

- How many fields would change per category (title, correspondent, document type, tags, custom fields)
- Which new entities would be created or skipped
- How many results have low confidence
- How many results are no-ops (already matching)
- How many results would destructively clear existing values
- A confidence distribution breakdown (high/medium/low)
- Confidence evaluation showing how many results fall below the configured review thresholds

## Confidence Thresholds

Confidence filters, grouping and the preflight distribution use the average of the title,
correspondent, document type and tags scores. Missing scores count as zero. High confidence is
at least 0.8, medium is at least 0.5 and below 0.8, and low is below 0.5.

Confidence thresholds highlight uncertain suggestions during review and preflight. Each
suggestion's per-field confidence score is checked against configurable thresholds:

- **Global threshold** (`confidenceThresholdGlobal`) -- floor applied to all fields
- **Per-field thresholds** (`confidenceThresholdTitle`, `confidenceThresholdCorrespondent`,
  `confidenceThresholdDocumentType`, `confidenceThresholdTags`, `confidenceThresholdCreated`):
  per-field overrides; the effective threshold is the higher of global and per-field.

Bulk apply never preselects document date suggestions; operators must explicitly opt in before
applying dates across multiple documents.

Thresholds do not authorize mutation. Every result remains review-only until an operator previews
and explicitly applies a selected set of fields.

## Cost Tracking

Per-result cost estimates are computed automatically using pricing data fetched from the LiteLLM public pricing index, which is refreshed every 24 hours. For an unpriced model, set `ai.customInputPricePerMTok` and
`ai.customOutputPricePerMTok` through the configuration API (omit the `ai.` prefix
for `PUT /api/v1/ai/config`). These are USD per million tokens and default to 0.
An exact cached model price takes precedence. With `AI_OPENAI_BASE_URL` set,
zero prices are valid for a local model; without it, both prices at zero retain
the unknown-price guard. Scheduled AI still requires a positive monthly budget
and a document cap, even for free requests.

Estimates use standard rates. Per-result estimates use the cache-read rate for reported cached
input tokens when available. Detailed estimates show a range based on whether the system prompt is cached.

For custom servers with an unknown tokenizer, scheduled requests reserve one
token per UTF-8 byte of the complete serialized request plus the framing allowance.
This is a conservative estimate, not a guarantee about every server's tokenizer.
Reported usage above the reservation logs a budget invariant error and retains
at least the reported charge; subsequent reservations include that charge. The default endpoint retains
its supported-tokenizer guard. No provider or model-quality guarantee is added.

The cost statistics API (`GET /api/v1/ai/costs`) provides:

- Total cost across all AI processing
- Cost broken down by provider and model
- Cost over time (daily aggregation)
- Token usage by provider and model

Use `GET /api/v1/ai/costs/estimate` to estimate the cost of a batch before running it. The estimate uses historical average token counts when available, falling back to conservative defaults.

## Feedback

User actions on AI results are recorded as feedback for auditing and analysis:

- **Rejected** -- result dismissed by user, with an optional reason
- **Partial applied** -- some fields applied, some excluded
- **Corrected** -- user edited the AI's suggestion before applying

The feedback summary (`GET /api/v1/ai/feedback/summary`) shows aggregate statistics including the most frequently rejected fields and common correction patterns. This data can help tune your prompt template and confidence thresholds.

## Provider Implementation Details

OpenAI extraction uses the **Responses API** (`responses.parse()`) with Zod-based structured output. This ensures the model returns a valid JSON object matching the extraction schema. The `reasoningEffort` setting controls the effort parameter when supported.

Key details:

- Uses `developer` role for the system prompt
- Structured output via `zodTextFormat`
- Handles refusal detection and incomplete response detection
- Reports cached token counts when available
- Requests to OpenAI directly or through a Cloudflare AI Gateway route send `service_tier: 'default'`
- For requests to OpenAI directly or through a Cloudflare AI Gateway OpenAI route, a reasoning effort of `none` becomes `low` on models that reject it, such as GPT-6.2 Sol, GPT-6.2 Astra and GPT-6.3 Astra

## Prompt Customization

The built-in prompt works well for general document classification. For specialized libraries you can edit the prompt template in Settings.

The template supports these placeholders:

| Placeholder | Replaced With |
| --- | --- |
| `{{existing_correspondents}}` | Comma-separated list of existing correspondent names (when `includeCorrespondents` is enabled) |
| `{{existing_document_types}}` | Comma-separated list of existing document type names (when `includeDocumentTypes` is enabled) |
| `{{existing_tags}}` | Comma-separated list of existing tag names (when `includeTags` is enabled) |

The document title and text content are included automatically in the user prompt (not the system prompt template). They do not need placeholders.

The prompt uses markdown sections for structure.

!!! tip "Enable reference data for better matching"
    Turning on `includeCorrespondents`, `includeDocumentTypes`, and `includeTags` helps the model reuse your existing names rather than inventing new ones. This is especially useful for established libraries.

### Live Prompt Preview

Inside the expanded **Prompt Template** editor in **Settings > AI Processing**, you can pick one
synced document and run **Test Prompt** against your unsaved draft without saving settings or
writing AI results or Paperless-NGX metadata. Each preview run makes a paid AI API call and counts
against the configured monthly AI budget. Previews return normalized suggestions, confidence scores,
and token usage, while keeping raw OCR text, assembled prompts, and raw provider errors out of the
response. If you change the draft or selected document, the preview is marked outdated. Run the
test again to preview the current values. See the [prompt preview API](api-reference.md#post-apiv1aiprompt-preview).

## Tips

!!! info "Best practices"
    - **Start small** -- Process a handful of documents first to verify the prompt produces good results before running a full batch.
    - **Tune `maxContentLength`** -- Lower values reduce cost; higher values give the model more context. 8,000 characters is a good default for most documents.
    - **Use `rateDelayMs`** -- Provider rate limits vary by plan. Increase the delay if you hit 429 errors.
    - **`reasoningEffort`** -- Controls the OpenAI reasoning effort parameter. Higher effort may improve accuracy at the cost of latency and tokens.
    - **Review before applying** -- AI suggestions are not always correct. The confidence scores help prioritize review, but always verify before applying to Paperless-NGX.

## See Also

- [Configuration](configuration.md) -- environment variables and runtime settings
- [API Reference](api-reference.md#ai-processing) -- AI REST API endpoints
- [How It Works](how-it-works.md) -- the deduplication pipeline
