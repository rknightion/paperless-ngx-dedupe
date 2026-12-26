import { eq, sql } from 'drizzle-orm';
import { aiProcessingResult } from '../schema/sqlite/ai-processing.js';
import { document, documentContent } from '../schema/sqlite/documents.js';
import { type PaperlessClient } from '../paperless/client.js';
import { type AppDatabase } from '../db/client.js';
import { type AiProviderInterface } from './providers/types.js';
import { type AiConfig } from './types.js';
import { createLogger } from '../logger.js';
import { replaceAiResultWithRevision } from './history.js';
import {
  estimateUsageCost,
  extractFailureDetails,
  fetchExtractionReferenceData,
  normalizeExtractionConfidence,
  normalizeExtractionSuggestions,
  runDocumentExtraction,
} from './extraction-pipeline.js';
import { normalizePaperlessDate } from './normalize.js';
import { AiDocumentOutOfScopeError, aiTagScopeCondition } from './tag-scope.js';

const logger = createLogger('ai-reprocess');

/** Applied results must be reverted before their suggestions can be replaced. */
export class AiResultNotReprocessableError extends Error {
  constructor() {
    super('Revert this result before reprocessing it');
    this.name = 'AiResultNotReprocessableError';
  }
}

export interface ReprocessSingleResultOptions {
  provider: AiProviderInterface;
  client: PaperlessClient;
  config: AiConfig;
}

/**
 * Re-run AI extraction for a single failed result.
 * Sends the document back to OpenAI, updates the result row in place,
 * and resets it to `pending_review` status.
 */
export async function reprocessSingleResult(
  db: AppDatabase,
  resultId: string,
  options: ReprocessSingleResultOptions,
): Promise<{ resultId: string }> {
  const { provider, client, config } = options;

  // 1. Look up existing result
  const row = db
    .select({
      id: aiProcessingResult.id,
      documentId: aiProcessingResult.documentId,
      paperlessId: aiProcessingResult.paperlessId,
      appliedStatus: aiProcessingResult.appliedStatus,
    })
    .from(aiProcessingResult)
    .where(eq(aiProcessingResult.id, resultId))
    .get();

  if (!row) throw new Error(`AI result not found: ${resultId}`);

  if (row.appliedStatus === 'applied' || row.appliedStatus === 'partial') {
    throw new AiResultNotReprocessableError();
  }

  // 2. Load document metadata
  const doc = db
    .select({
      id: document.id,
      title: document.title,
      correspondent: document.correspondent,
      documentType: document.documentType,
      tagsJson: document.tagsJson,
      createdDate: document.createdDate,
      customFieldsJson: document.customFieldsJson,
      inScope: aiTagScopeCondition(config) ?? sql`1`,
    })
    .from(document)
    .where(eq(document.id, row.documentId))
    .get();

  if (!doc) throw new Error(`Document not found: ${row.documentId}`);
  if (!doc.inScope) throw new AiDocumentOutOfScopeError();

  // 3. Load document content
  const content = db
    .select({ fullText: documentContent.fullText })
    .from(documentContent)
    .where(eq(documentContent.documentId, row.documentId))
    .get();

  if (!content?.fullText) {
    throw new Error(`No content available for document: ${row.documentId}`);
  }

  // 4. Fetch reference data from Paperless per config toggles
  const referenceData = await fetchExtractionReferenceData(db, client, config);

  // 5. Run extraction
  const startMs = performance.now();
  let extraction;
  try {
    extraction = await runDocumentExtraction({
      provider,
      documentTitle: doc.title,
      documentContent: content.fullText,
      referenceData,
      config,
    });
  } catch (error) {
    const failure = extractFailureDetails(db, config.model, error);

    replaceAiResultWithRevision(db, row.documentId, {
      provider: provider.provider,
      model: config.model,
      appliedStatus: 'failed',
      appliedAt: null,
      failureType: failure.failureType,
      errorMessage: failure.errorMessage,
      ...(failure.usage
        ? {
            promptTokens: failure.usage.promptTokens,
            completionTokens: failure.usage.completionTokens,
            estimatedCostUsd: failure.estimatedCostUsd,
          }
        : {}),
      createdAt: new Date().toISOString(),
    });
    logger.error({ resultId, error: failure.errorMessage }, 'Reprocess extraction failed');
    throw error;
  }

  const docDurationMs = Math.round(performance.now() - startMs);

  // 6. Normalize suggestions
  const normalized = normalizeExtractionSuggestions(extraction.response, {
    extractCustomFields: config.extractCustomFields,
    customFields: referenceData.customFields,
    extractCreated: config.extractCreated,
  });
  const normalizedConfidence = normalizeExtractionConfidence(extraction.response.confidence, {
    extractCreated: config.extractCreated,
  });

  // 7. Compute cost
  const estimatedCostUsd = estimateUsageCost(db, config.model, extraction.usage);

  // 8. Update existing result row
  const now = new Date().toISOString();
  replaceAiResultWithRevision(db, row.documentId, {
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
  });

  logger.info(
    { resultId, paperlessId: row.paperlessId, durationMs: docDurationMs },
    'Reprocessed AI result successfully',
  );

  return { resultId };
}
