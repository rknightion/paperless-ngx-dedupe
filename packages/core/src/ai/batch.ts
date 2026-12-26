import { type SQL, and, eq, inArray, sql } from 'drizzle-orm';
import { document, documentContent } from '../schema/sqlite/documents.js';
import { aiProcessingResult } from '../schema/sqlite/ai-processing.js';
import { type PaperlessClient } from '../paperless/client.js';
import { type AppDatabase } from '../db/client.js';
import {
  type AiProviderInterface,
  type AiFailureType,
  AiExtractionError,
} from './providers/types.js';
import { createLogger } from '../logger.js';
import { withSpan } from '../telemetry/spans.js';
import { withPyroscopeLabels } from '../telemetry/pyroscope.js';
import {
  aiDocumentsTotal,
  aiTokensTotal,
  aiRunsTotal,
  aiBatchDuration,
  aiDocumentDuration,
} from '../telemetry/metrics.js';
import { type AiBatchResult, type AiConfig } from './types.js';
import { TpmThrottle } from './tpm-throttle.js';
import { replaceAiResultWithRevision } from './history.js';
import { type AiRequestBudget } from './extract.js';
import { type NewAiProcessingResult } from '../schema/types.js';
import { AiBudgetPolicyError } from './budget.js';
import {
  estimateUsageCost,
  extractFailureDetails,
  fetchExtractionReferenceData,
  normalizeExtractionConfidence,
  normalizeExtractionSuggestions,
  runDocumentExtraction,
} from './extraction-pipeline.js';
import { normalizePaperlessDate } from './normalize.js';
import { aiTagScopeCondition } from './tag-scope.js';

const logger = createLogger('ai-batch');

/** RPM limits per provider (requests per minute) */
const PROVIDER_RPM: Record<string, number> = {
  openai: 5_000,
};

/** Target utilization of rate limits */
const TARGET_UTILIZATION = 0.85;

type CompleteAiResultWrite = NewAiProcessingResult & {
  documentId: string;
  paperlessId: number;
  provider: string;
  model: string;
  appliedStatus: string;
  createdAt: string;
};

function writeAiResultWithHistory(db: AppDatabase, values: CompleteAiResultWrite): void {
  const existing = db
    .select({ id: aiProcessingResult.id })
    .from(aiProcessingResult)
    .where(eq(aiProcessingResult.documentId, values.documentId))
    .get();
  if (existing) {
    replaceAiResultWithRevision(db, values.documentId, values);
  } else {
    db.insert(aiProcessingResult).values(values).run();
  }
}

export interface BatchProcessOptions {
  provider: AiProviderInterface;
  client: PaperlessClient;
  config: AiConfig;
  reprocess?: boolean;
  documentIds?: string[];
  syncGenerationId?: string;
  maxDocuments?: number;
  requestBudget?: AiRequestBudget;
  onProgress?: (progress: number, message: string) => Promise<void>;
}

interface BatchDocumentRow {
  id: string;
  paperlessId: number;
  title: string;
  correspondent: string | null;
  documentType: string | null;
  tagsJson: string | null;
  createdDate: string | null;
  customFieldsJson: string | null;
  hasContent: number;
}

function selectBatchDocuments(
  db: AppDatabase,
  options: Pick<
    BatchProcessOptions,
    'config' | 'syncGenerationId' | 'documentIds' | 'reprocess' | 'maxDocuments'
  >,
): BatchDocumentRow[] {
  const { syncGenerationId, documentIds, reprocess = false, maxDocuments } = options;

  if (!syncGenerationId && documentIds !== undefined && documentIds.length === 0) {
    return [];
  }

  let whereClause: SQL | undefined;
  let limit = maxDocuments ?? -1;

  if (syncGenerationId) {
    whereClause = and(
      eq(document.lastChangedBySyncGenerationId, syncGenerationId),
      sql`NOT EXISTS (
        SELECT 1
        FROM ${aiProcessingResult} AS existing_ai_result
        WHERE existing_ai_result.document_id = ${document.id}
          AND existing_ai_result.sync_generation_id = ${syncGenerationId}
      )`,
    );
    limit = maxDocuments ?? 25;
  } else if (documentIds !== undefined) {
    whereClause = sql`${document.id} IN (
      SELECT value FROM json_each(${JSON.stringify(documentIds)})
    )`;
  } else if (!reprocess) {
    whereClause = sql`NOT EXISTS (
      SELECT 1
      FROM ${aiProcessingResult} AS existing_ai_result
      WHERE existing_ai_result.document_id = ${document.id}
    )`;
  }

  const baseQuery = db
    .select({
      id: document.id,
      paperlessId: document.paperlessId,
      title: document.title,
      correspondent: document.correspondent,
      documentType: document.documentType,
      tagsJson: document.tagsJson,
      createdDate: document.createdDate,
      customFieldsJson: document.customFieldsJson,
      hasContent: sql<number>`COALESCE(length(${documentContent.fullText}), 0) > 0`,
    })
    .from(document)
    .leftJoin(documentContent, eq(document.id, documentContent.documentId));

  return baseQuery
    .where(and(whereClause, aiTagScopeCondition(options.config)))
    .orderBy(document.id)
    .limit(limit)
    .all();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Compute the inter-request launch interval in ms from provider rate limits.
 * When rateDelayMs is explicitly set (> 0), uses that as an override.
 * Otherwise auto-calculates from provider RPM limits at 85% utilization.
 */
export function computeRequestInterval(provider: string, rateDelayMs: number): number {
  if (rateDelayMs > 0) return rateDelayMs;
  const rpm = PROVIDER_RPM[provider] ?? PROVIDER_RPM.openai;
  const targetRpm = Math.floor(rpm * TARGET_UTILIZATION);
  return Math.ceil(60_000 / targetRpm);
}

export async function processBatch(
  db: AppDatabase,
  options: BatchProcessOptions,
): Promise<AiBatchResult> {
  return withPyroscopeLabels({ operation: 'ai_batch' }, async () => {
    const {
      provider,
      client,
      config,
      reprocess = false,
      documentIds,
      syncGenerationId,
      maxDocuments,
      requestBudget,
      onProgress,
    } = options;

    const maxConcurrency = config.batchSize;
    const intervalMs = computeRequestInterval(provider.provider, config.rateDelayMs);
    const targetRpm = Math.floor(
      (PROVIDER_RPM[provider.provider] ?? PROVIDER_RPM.openai) * TARGET_UTILIZATION,
    );

    return withSpan(
      'dedupe.ai.batch',
      {
        'gen_ai.system': provider.provider,
        'gen_ai.request.model': config.model,
        'app.ai.reprocess': reprocess,
        'gen_ai.request.batch_size': maxConcurrency,
        'gen_ai.request.target_rpm': targetRpm,
      },
      async (span) => {
        const startMs = performance.now();

        // Fetch reference data from Paperless-NGX only when the corresponding toggle is enabled
        const referenceData = await fetchExtractionReferenceData(db, client, config);

        // Select batch documents via shared projection and branch-specific filter/limit
        let docs = selectBatchDocuments(db, {
          config,
          syncGenerationId,
          documentIds,
          reprocess,
          maxDocuments,
        });

        const totalDocs = docs.length;
        span.setAttribute('app.ai.total_documents', totalDocs);

        const result: AiBatchResult = {
          totalDocuments: totalDocs,
          processed: 0,
          succeeded: 0,
          failed: 0,
          skipped: 0,
          totalPromptTokens: 0,
          totalCompletionTokens: 0,
          durationMs: 0,
          rateLimitRetries: 0,
          rateLimitPauses: 0,
        };

        if (totalDocs === 0) {
          result.durationMs = Math.round(performance.now() - startMs);
          aiRunsTotal().add(1, { outcome: 'success' });
          aiBatchDuration().record(result.durationMs / 1000);
          return result;
        }

        logger.info(
          {
            totalDocuments: totalDocs,
            provider: provider.provider,
            model: config.model,
            maxConcurrency,
            intervalMs,
            targetRpm,
          },
          'Starting AI batch processing',
        );

        await onProgress?.(0, `Starting AI processing of ${totalDocs} documents...`);

        const appliedDocumentIds = new Set<string>();
        for (let offset = 0; offset < docs.length; offset += 400) {
          const selectedIds = docs.slice(offset, offset + 400).map((doc) => doc.id);
          const applied = db
            .select({ documentId: aiProcessingResult.documentId })
            .from(aiProcessingResult)
            .where(
              and(
                inArray(aiProcessingResult.documentId, selectedIds),
                inArray(aiProcessingResult.appliedStatus, ['applied', 'partial']),
              ),
            )
            .all();
          for (const row of applied) appliedDocumentIds.add(row.documentId);
        }
        if (appliedDocumentIds.size > 0) {
          docs = docs.filter((doc) => !appliedDocumentIds.has(doc.id));
          result.skipped += appliedDocumentIds.size;
          result.processed += appliedDocumentIds.size;
          logger.info(
            { count: appliedDocumentIds.size },
            'Skipped applied AI results until reverted',
          );
          await onProgress?.(
            result.processed / totalDocs,
            `Skipped ${appliedDocumentIds.size} applied results`,
          );
        }

        const skipNoContent = (doc: (typeof docs)[number]): void => {
          result.skipped++;
          result.processed++;

          // Write a skipped record so the doc leaves the unprocessed queue
          writeAiResultWithHistory(db, {
            documentId: doc.id,
            paperlessId: doc.paperlessId,
            provider: provider.provider,
            model: config.model,
            suggestedTitle: null,
            suggestedCorrespondent: null,
            suggestedDocumentType: null,
            suggestedTagsJson: null,
            suggestedCreated: null,
            suggestedCustomFieldsJson: null,
            confidenceJson: null,
            currentTitle: doc.title,
            currentCorrespondent: doc.correspondent,
            currentDocumentType: doc.documentType,
            currentTagsJson: doc.tagsJson,
            currentCreated: normalizePaperlessDate(doc.createdDate),
            currentCustomFieldsJson: doc.customFieldsJson,
            appliedStatus: 'skipped',
            appliedAt: null,
            appliedFieldsJson: null,
            evidence: null,
            failureType: 'no_content',
            rawResponseJson: null,
            promptTokens: null,
            completionTokens: null,
            errorMessage: 'Document has no OCR text content available for AI processing',
            processingTimeMs: null,
            estimatedCostUsd: null,
            syncGenerationId,
            createdAt: new Date().toISOString(),
          });

          aiDocumentsTotal().add(1, { outcome: 'skipped', 'gen_ai.system': provider.provider });
          logger.warn(
            { documentId: doc.id, title: doc.title },
            'Skipping document with no content',
          );
        };

        // Pre-partition: handle skipped docs (no content) upfront
        const processableDocs: typeof docs = [];
        for (const doc of docs) {
          if (!doc.hasContent) {
            skipNoContent(doc);
          } else {
            processableDocs.push(doc);
          }
        }

        const noContentCount = result.skipped - appliedDocumentIds.size;
        if (noContentCount > 0) {
          await onProgress?.(
            result.processed / totalDocs,
            `Skipped ${noContentCount} documents with no content`,
          );
        }

        if (processableDocs.length === 0) {
          result.durationMs = Math.round(performance.now() - startMs);
          aiRunsTotal().add(1, { outcome: 'success' });
          aiBatchDuration().record(result.durationMs / 1000);
          return result;
        }

        // Circuit breaker state (safe to mutate — JS is single-threaded)
        const CIRCUIT_BREAKER_THRESHOLD = 3;
        let consecutiveSameError = 0;
        let lastErrorMsg = '';
        let circuitBroken = false;
        let circuitBreakerError: Error | undefined;
        let fatalError: unknown;
        const throttle = new TpmThrottle();
        const retryQueue: typeof processableDocs = [];
        const lastRetryFailure = new Map<string, AiFailureType>();
        const MAX_RETRY_PASSES = 3;
        let requestSequence = 0;

        // Process a single document: API call, DB upsert, telemetry
        async function processOne(doc: (typeof processableDocs)[0]): Promise<void> {
          const docStartMs = performance.now();
          const row = db
            .select({ fullText: documentContent.fullText })
            .from(documentContent)
            .where(eq(documentContent.documentId, doc.id))
            .get();
          if (!row?.fullText) {
            skipNoContent(doc);
            await onProgress?.(
              result.processed / totalDocs,
              `Skipped document with no content (${result.processed} of ${totalDocs} processed)`,
            );
            return;
          }
          try {
            const extraction = await runDocumentExtraction({
              provider,
              documentTitle: doc.title,
              documentContent: row.fullText,
              referenceData,
              config,
              budgetRequestKey: `${doc.id}:${++requestSequence}`,
              requestBudget,
            });

            const now = new Date().toISOString();
            const docDurationMs = Math.round(performance.now() - docStartMs);

            // Normalize suggestions and compute cost via shared pipeline
            const normalized = normalizeExtractionSuggestions(extraction.response, {
              extractCustomFields: config.extractCustomFields,
              customFields: referenceData.customFields,
              extractCreated: config.extractCreated,
            });
            const normalizedConfidence = normalizeExtractionConfidence(
              extraction.response.confidence,
              { extractCreated: config.extractCreated },
            );
            const estimatedCostUsd = estimateUsageCost(db, config.model, extraction.usage);

            writeAiResultWithHistory(db, {
              documentId: doc.id,
              paperlessId: doc.paperlessId,
              provider: provider.provider,
              model: config.model,
              suggestedTitle: normalized.title,
              suggestedCorrespondent: normalized.correspondent,
              suggestedDocumentType: normalized.documentType,
              suggestedTagsJson: JSON.stringify(normalized.tags),
              suggestedCreated: normalized.created,
              suggestedCustomFieldsJson: JSON.stringify(normalized.customFields),
              confidenceJson: JSON.stringify(normalizedConfidence),
              currentTitle: doc.title,
              currentCorrespondent: doc.correspondent,
              currentDocumentType: doc.documentType,
              currentTagsJson: doc.tagsJson,
              currentCreated: normalizePaperlessDate(doc.createdDate),
              currentCustomFieldsJson: doc.customFieldsJson,
              appliedStatus: 'pending_review',
              appliedAt: null,
              appliedFieldsJson: null,
              evidence: extraction.response.evidence || null,
              failureType: null,
              rawResponseJson: JSON.stringify(extraction.response),
              promptTokens: extraction.usage.promptTokens,
              completionTokens: extraction.usage.completionTokens,
              estimatedCostUsd,
              errorMessage: null,
              processingTimeMs: docDurationMs,
              createdAt: now,
              syncGenerationId,
              preApplyTitle: null,
              preApplyCorrespondentId: null,
              preApplyCorrespondentName: null,
              preApplyDocumentTypeId: null,
              preApplyDocumentTypeName: null,
              preApplyTagIdsJson: null,
              preApplyTagNamesJson: null,
              preApplyCreated: null,
              preApplyCustomFieldsJson: null,
              appliedTitle: null,
              appliedCorrespondentId: null,
              appliedDocumentTypeId: null,
              appliedTagIdsJson: null,
              appliedCreated: null,
              appliedCustomFieldsJson: null,
              revertedAt: null,
              feedbackJson: null,
            });

            result.succeeded++;
            // Update throttle from rate limit headers
            if (extraction.rateLimit) {
              throttle.update(extraction.rateLimit);
            }
            result.totalPromptTokens += extraction.usage.promptTokens;
            result.totalCompletionTokens += extraction.usage.completionTokens;

            // Record per-document metrics
            aiDocumentsTotal().add(1, { outcome: 'succeeded', 'gen_ai.system': provider.provider });
            aiDocumentDuration().record(docDurationMs / 1000, {
              'gen_ai.system': provider.provider,
            });
            aiTokensTotal().add(extraction.usage.promptTokens, {
              'gen_ai.token.type': 'input',
              'gen_ai.system': provider.provider,
            });
            aiTokensTotal().add(extraction.usage.completionTokens, {
              'gen_ai.token.type': 'output',
              'gen_ai.system': provider.provider,
            });
            if (extraction.usage.cachedTokens) {
              aiTokensTotal().add(extraction.usage.cachedTokens, {
                'gen_ai.token.type': 'cached',
                'gen_ai.system': provider.provider,
              });
            }

            // Reset circuit breaker on success
            consecutiveSameError = 0;
            lastErrorMsg = '';
          } catch (error) {
            if (error instanceof AiBudgetPolicyError) {
              circuitBroken = true;
              circuitBreakerError = error;
              throw error;
            }
            const isAiError = error instanceof AiExtractionError;

            // Transient request errors: queue for retry instead of recording as failure
            const isRateLimit = isAiError && error.failureType === 'rate_limit';
            const isUnavailable = isAiError && error.failureType === 'provider_unavailable';
            if (isRateLimit || isUnavailable) {
              retryQueue.push(doc);
              lastRetryFailure.set(doc.id, error.failureType);
              result.rateLimitRetries++;
              const retryAfterMs = isUnavailable ? 5000 : (error.retryAfterMs ?? 5000);
              throttle.recordRateLimit(retryAfterMs);
              result.rateLimitPauses++;
              logger.warn(
                { documentId: doc.id, retryAfterMs },
                isUnavailable
                  ? 'Provider unavailable, queued for retry'
                  : 'Document rate-limited — queued for retry',
              );
              // Call onProgress so the cancellation check in the worker can fire
              const status = throttle.getStatus();
              await onProgress?.(
                result.processed / totalDocs,
                isUnavailable
                  ? 'Provider unavailable, retrying'
                  : `Paused for rate limit — resuming in ${Math.ceil(status.pauseRemainingMs / 1000)}s (${result.processed} of ${totalDocs} processed)`,
              );
              return;
            }

            const failure = extractFailureDetails(db, config.model, error);

            logger.error(
              {
                documentId: doc.id,
                error: failure.errorMessage,
                ...(isAiError && error.requestId ? { requestId: error.requestId } : {}),
              },
              'Failed to process document',
            );

            const now = new Date().toISOString();
            // Store error result
            writeAiResultWithHistory(db, {
              documentId: doc.id,
              paperlessId: doc.paperlessId,
              provider: provider.provider,
              model: config.model,
              suggestedTitle: null,
              suggestedCorrespondent: null,
              suggestedDocumentType: null,
              suggestedTagsJson: null,
              suggestedCreated: null,
              suggestedCustomFieldsJson: null,
              confidenceJson: null,
              currentTitle: doc.title,
              currentCorrespondent: doc.correspondent,
              currentDocumentType: doc.documentType,
              currentTagsJson: doc.tagsJson,
              currentCreated: normalizePaperlessDate(doc.createdDate),
              currentCustomFieldsJson: doc.customFieldsJson,
              appliedStatus: 'failed',
              appliedAt: null,
              appliedFieldsJson: null,
              evidence: null,
              failureType: failure.failureType,
              rawResponseJson: null,
              promptTokens: failure.usage?.promptTokens ?? null,
              completionTokens: failure.usage?.completionTokens ?? null,
              errorMessage: failure.errorMessage,
              processingTimeMs: null,
              estimatedCostUsd: failure.estimatedCostUsd,
              syncGenerationId,
              createdAt: now,
            });

            result.failed++;
            result.totalPromptTokens += failure.usage?.promptTokens ?? 0;
            result.totalCompletionTokens += failure.usage?.completionTokens ?? 0;
            aiDocumentsTotal().add(1, { outcome: 'failed', 'gen_ai.system': provider.provider });

            // Circuit breaker: track consecutive same errors (skip rate limits)
            if (failure.errorMessage === lastErrorMsg) {
              consecutiveSameError++;
            } else {
              consecutiveSameError = 1;
              lastErrorMsg = failure.errorMessage;
            }

            if (consecutiveSameError >= CIRCUIT_BREAKER_THRESHOLD) {
              circuitBroken = true;
              circuitBreakerError = new Error(
                `Processing stopped: ${CIRCUIT_BREAKER_THRESHOLD} consecutive documents failed with the same error: ${failure.errorMessage}`,
                { cause: error },
              );

              logger.error(
                { consecutiveFailures: CIRCUIT_BREAKER_THRESHOLD, error: failure.errorMessage },
                'Circuit breaker triggered — stopping batch',
              );
            }
          }

          result.processed++;
          const status = throttle.getStatus();
          let progressMsg = `Processed ${result.processed} of ${totalDocs} documents (${result.succeeded} succeeded, ${result.failed} failed)`;
          if (status.paused) {
            progressMsg = `Paused for rate limit — resuming in ${Math.ceil(status.pauseRemainingMs / 1000)}s (${result.processed} of ${totalDocs} processed)`;
          } else if (status.pressure >= 0.5) {
            progressMsg += ` [throttled: ${Math.round(status.pressure * 100)}% TPM used]`;
          }
          await onProgress?.(result.processed / totalDocs, progressMsg);
        }

        // Rate-limited concurrent pool
        const pending = new Set<Promise<void>>();

        for (let i = 0; i < processableDocs.length; i++) {
          if (circuitBroken || fatalError !== undefined) break;

          // Wait for a concurrency slot
          if (pending.size >= maxConcurrency) {
            await Promise.race(pending);
          }

          // Check again after awaiting — circuit breaker may have tripped
          if (circuitBroken || fatalError !== undefined) break;

          const doc = processableDocs[i];
          const promise = processOne(doc);
          pending.add(promise);
          void promise.then(
            () => pending.delete(promise),
            (error: unknown) => {
              pending.delete(promise);
              if (!(error instanceof AiBudgetPolicyError)) fatalError ??= error;
            },
          );

          // Rate-limit: pause before launching the next request (throttle-aware)
          if (i < processableDocs.length - 1) {
            const delay = Math.max(throttle.getDelay(), intervalMs);
            if (delay > 0) await sleep(delay);
          }
        }

        // Drain remaining in-flight requests
        await Promise.allSettled(pending);
        if (fatalError !== undefined) throw fatalError;

        // Retry transient request failures (up to MAX_RETRY_PASSES)
        for (
          let pass = 0;
          pass < MAX_RETRY_PASSES && retryQueue.length > 0 && fatalError === undefined;
          pass++
        ) {
          const retryDocs = retryQueue.splice(0);

          logger.info(
            { retryPass: pass + 1, count: retryDocs.length },
            'Retrying documents after transient failures',
          );
          await onProgress?.(
            result.processed / totalDocs,
            `Retry pass ${pass + 1}: re-processing ${retryDocs.length} documents after transient failures`,
          );

          // Wait for any active throttle pause to expire
          const pauseDelay = throttle.getDelay();
          if (pauseDelay > 0) await sleep(pauseDelay);

          for (let i = 0; i < retryDocs.length; i++) {
            if (circuitBroken || fatalError !== undefined) break;

            if (pending.size >= maxConcurrency) {
              await Promise.race(pending);
            }
            if (circuitBroken || fatalError !== undefined) break;

            const delay = Math.max(throttle.getDelay(), intervalMs);
            if (delay > 0) await sleep(delay);
            if (circuitBroken || fatalError !== undefined) break;

            const doc = retryDocs[i];
            const promise = processOne(doc);
            pending.add(promise);
            void promise.then(
              () => pending.delete(promise),
              (error: unknown) => {
                pending.delete(promise);
                if (!(error instanceof AiBudgetPolicyError)) fatalError ??= error;
              },
            );
          }

          await Promise.allSettled(pending);
        }

        if (fatalError !== undefined) throw fatalError;

        // Record permanent failures for docs that exhausted all retry passes
        for (const doc of retryQueue) {
          if (lastRetryFailure.get(doc.id) === 'provider_unavailable') {
            logger.warn(
              { documentId: doc.id },
              'Provider unavailable after all retry passes; leaving document unprocessed',
            );
            result.failed++;
            result.processed++;
            aiDocumentsTotal().add(1, { outcome: 'failed', 'gen_ai.system': provider.provider });
            continue;
          }
          const now = new Date().toISOString();
          writeAiResultWithHistory(db, {
            documentId: doc.id,
            paperlessId: doc.paperlessId,
            provider: provider.provider,
            model: config.model,
            suggestedTitle: null,
            suggestedCorrespondent: null,
            suggestedDocumentType: null,
            suggestedTagsJson: null,
            suggestedCreated: null,
            suggestedCustomFieldsJson: null,
            confidenceJson: null,
            currentTitle: doc.title,
            currentCorrespondent: doc.correspondent,
            currentDocumentType: doc.documentType,
            currentTagsJson: doc.tagsJson,
            currentCreated: normalizePaperlessDate(doc.createdDate),
            currentCustomFieldsJson: doc.customFieldsJson,
            appliedStatus: 'failed',
            appliedAt: null,
            appliedFieldsJson: null,
            evidence: null,
            failureType: 'rate_limit',
            rawResponseJson: null,
            promptTokens: null,
            completionTokens: null,
            errorMessage: 'Rate limit exceeded after all retry passes',
            processingTimeMs: null,
            estimatedCostUsd: null,
            syncGenerationId,
            createdAt: now,
          });

          result.failed++;
          result.processed++;
          aiDocumentsTotal().add(1, { outcome: 'failed', 'gen_ai.system': provider.provider });
        }

        result.durationMs = Math.round(performance.now() - startMs);

        // Record batch-level metrics
        const batchOutcome = result.failed > 0 && result.succeeded === 0 ? 'failure' : 'success';
        aiRunsTotal().add(1, { outcome: batchOutcome });
        aiBatchDuration().record(result.durationMs / 1000);

        span.setAttributes({
          'app.batch.succeeded': result.succeeded,
          'app.batch.failed': result.failed,
          'app.batch.skipped': result.skipped,
          'app.batch.circuit_breaker': circuitBroken,
        });

        logger.info(
          {
            totalDocuments: totalDocs,
            succeeded: result.succeeded,
            failed: result.failed,
            skipped: result.skipped,
            durationMs: result.durationMs,
            totalTokens: result.totalPromptTokens + result.totalCompletionTokens,
          },
          'AI batch processing complete',
        );

        if (circuitBreakerError) {
          throw circuitBreakerError;
        }

        return result;
      },
    );
  });
}
