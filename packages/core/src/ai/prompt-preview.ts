import type Database from 'better-sqlite3';
import { eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { type AppDatabase } from '../db/client.js';
import { createLogger } from '../logger.js';
import { type PaperlessClient } from '../paperless/client.js';
import { type PaperlessCustomFieldValue } from '../paperless/types.js';
import { parseTagsJson } from '../queries/helpers.js';
import { getAutomationSettings } from '../scheduler/settings.js';
import { document, documentContent } from '../schema/sqlite/documents.js';
import { countAiPromptTokens, reconcileAiBudgetReservation, reserveAiBudget } from './budget.js';
import { getAiConfig } from './config.js';
import { AiDocumentOutOfScopeError, aiTagScopeCondition } from './tag-scope.js';
import { estimateResultCost, type ModelPricing } from './costs.js';
import { type AiRequestBudget } from './extract.js';
import {
  estimateUsageCost,
  fetchExtractionReferenceData,
  normalizeExtractionConfidence,
  normalizeExtractionSuggestions,
  runDocumentExtraction,
} from './extraction-pipeline.js';
import { evaluateGates, type GateEvaluation } from './gates.js';
import { normalizePaperlessDate } from './normalize.js';
import { createInteractiveAiProvider } from './providers/factory.js';
import { type OpenAiProviderOptions } from './providers/openai.js';
import { usesOpenAiApi } from './providers/openai-capabilities.js';
import { AiExtractionError, type AiProviderInterface } from './providers/types.js';
import { validateTagAliasYaml } from './tag-alias-validation.js';
import {
  AI_CONNECTION_TEST_SCHEDULE_ID,
  type AiConnectionFailureCategory,
  classifyAiConnectionError,
  describeAiFailure,
  resolveBudgetModelPricing,
  shouldReconcileZeroOnFailure,
} from './test-connection.js';
import { type AiConfig } from './types.js';

const logger = createLogger('ai-prompt-preview');

export const promptPreviewInputSchema = z
  .object({
    documentId: z.string().trim().min(1, 'Document ID is required').max(128),
    promptTemplate: z
      .string()
      .max(50_000)
      .refine((v) => v.trim().length > 0, 'Prompt template is required'),
    model: z.string().trim().min(1, 'Model ID is required').max(200).optional(),
    reasoningEffort: z.enum(['none', 'low', 'medium', 'high']).optional(),
    maxContentLength: z.number().int().min(500).max(100_000).optional(),
    includeCorrespondents: z.boolean().optional(),
    includeDocumentTypes: z.boolean().optional(),
    includeTags: z.boolean().optional(),
    tagAliasesEnabled: z.boolean().optional(),
    tagAliasMap: z.string().max(50_000).optional(),
    extractCreated: z.boolean().optional(),
    extractCustomFields: z.boolean().optional(),
    confidenceThresholdGlobal: z.number().min(0).max(1).optional(),
    confidenceThresholdTitle: z.number().min(0).max(1).optional(),
    confidenceThresholdCorrespondent: z.number().min(0).max(1).optional(),
    confidenceThresholdDocumentType: z.number().min(0).max(1).optional(),
    confidenceThresholdTags: z.number().min(0).max(1).optional(),
    confidenceThresholdCreated: z.number().min(0).max(1).optional(),
  })
  .strict();

export type PromptPreviewInput = z.infer<typeof promptPreviewInputSchema>;

export class PromptPreviewDocumentNotFoundError extends Error {
  constructor(documentId: string) {
    super(`Document not found: ${documentId}`);
    this.name = 'PromptPreviewDocumentNotFoundError';
  }
}

export class PromptPreviewNoContentError extends Error {
  constructor(documentId: string) {
    super(`Document has no OCR text content: ${documentId}`);
    this.name = 'PromptPreviewNoContentError';
  }
}

export class PromptPreviewValidationError extends Error {
  constructor(public readonly issues: ReadonlyArray<{ path: readonly string[]; message: string }>) {
    super('Prompt preview validation failed');
    this.name = 'PromptPreviewValidationError';
  }
}

export interface AiPromptPreviewCustomField {
  fieldId: number;
  fieldName?: string;
  value: PaperlessCustomFieldValue;
  confidence: number;
}

export interface AiPromptPreviewSuccess {
  ok: true;
  document: {
    id: string;
    paperlessId: number;
    title: string;
    correspondent: string | null;
    documentType: string | null;
    tags: string[];
    created: string | null;
  };
  model: string;
  apiStyle: 'responses' | 'chat';
  suggestions: {
    title: string | null;
    correspondent: string | null;
    documentType: string | null;
    tags: string[];
    created: string | null;
    customFields: AiPromptPreviewCustomField[];
  };
  confidence: {
    title: number;
    correspondent: number;
    documentType: number;
    tags: number;
    created?: number;
  };
  gates: GateEvaluation;
  usage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens?: number;
  };
  estimatedCostUsd: number | null;
  durationMs: number;
}

export interface AiPromptPreviewFailure {
  ok: false;
  category: AiConnectionFailureCategory;
  message: string;
  hint: string;
}

export type AiPromptPreviewResult = AiPromptPreviewSuccess | AiPromptPreviewFailure;

export interface PreviewAiPromptOptions extends PromptPreviewInput {
  db: AppDatabase;
  sqlite: Database.Database;
  client: PaperlessClient;
  apiKey?: string;
  baseURL?: string;
  gatewayToken?: string;
  apiStyle?: 'responses' | 'chat';
  timeoutMs?: number;
  providerFactory?: (
    apiKey: string | undefined,
    model: string,
    options: OpenAiProviderOptions,
  ) => Promise<AiProviderInterface>;
}

/**
 * Run one bounded AI extraction preview for an explicitly selected local document using an
 * unsaved prompt template without mutating config, AI results, or Paperless-NGX.
 */
export async function previewAiPrompt(
  options: PreviewAiPromptOptions,
): Promise<AiPromptPreviewResult> {
  const {
    db,
    sqlite,
    client,
    apiKey,
    baseURL,
    gatewayToken,
    apiStyle = 'responses',
    timeoutMs,
    providerFactory,
    ...rawInput
  } = options;

  const parsedInput = promptPreviewInputSchema.safeParse(rawInput);
  if (!parsedInput.success) {
    throw new PromptPreviewValidationError(
      parsedInput.error.issues.map((issue) => ({
        path: issue.path.map(String),
        message: issue.message,
      })),
    );
  }
  const input = parsedInput.data;

  if (typeof input.tagAliasMap === 'string') {
    const aliasValidation = validateTagAliasYaml(input.tagAliasMap);
    if (!aliasValidation.valid) {
      throw new PromptPreviewValidationError([
        {
          path: ['tagAliasMap'],
          message: aliasValidation.error ?? 'Invalid tag alias map',
        },
      ]);
    }
  }

  const savedConfig = getAiConfig(db);
  const effectiveConfig: AiConfig = {
    ...savedConfig,
    promptTemplate: input.promptTemplate,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.reasoningEffort !== undefined ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.maxContentLength !== undefined ? { maxContentLength: input.maxContentLength } : {}),
    ...(input.includeCorrespondents !== undefined
      ? { includeCorrespondents: input.includeCorrespondents }
      : {}),
    ...(input.includeDocumentTypes !== undefined
      ? { includeDocumentTypes: input.includeDocumentTypes }
      : {}),
    ...(input.includeTags !== undefined ? { includeTags: input.includeTags } : {}),
    ...(input.tagAliasesEnabled !== undefined
      ? { tagAliasesEnabled: input.tagAliasesEnabled }
      : {}),
    ...(input.tagAliasMap !== undefined ? { tagAliasMap: input.tagAliasMap } : {}),
    ...(input.extractCreated !== undefined ? { extractCreated: input.extractCreated } : {}),
    ...(input.extractCustomFields !== undefined
      ? { extractCustomFields: input.extractCustomFields }
      : {}),
    ...(input.confidenceThresholdGlobal !== undefined
      ? { confidenceThresholdGlobal: input.confidenceThresholdGlobal }
      : {}),
    ...(input.confidenceThresholdTitle !== undefined
      ? { confidenceThresholdTitle: input.confidenceThresholdTitle }
      : {}),
    ...(input.confidenceThresholdCorrespondent !== undefined
      ? { confidenceThresholdCorrespondent: input.confidenceThresholdCorrespondent }
      : {}),
    ...(input.confidenceThresholdDocumentType !== undefined
      ? { confidenceThresholdDocumentType: input.confidenceThresholdDocumentType }
      : {}),
    ...(input.confidenceThresholdTags !== undefined
      ? { confidenceThresholdTags: input.confidenceThresholdTags }
      : {}),
    ...(input.confidenceThresholdCreated !== undefined
      ? { confidenceThresholdCreated: input.confidenceThresholdCreated }
      : {}),
  };

  const model = effectiveConfig.model.trim();
  if (!model || model.length > 200 || (!apiKey && !baseURL)) {
    return { ok: false, ...describeAiFailure('configuration') };
  }

  const doc = db
    .select({
      id: document.id,
      paperlessId: document.paperlessId,
      title: document.title,
      correspondent: document.correspondent,
      documentType: document.documentType,
      tagsJson: document.tagsJson,
      createdDate: document.createdDate,
      inScope: aiTagScopeCondition(savedConfig) ?? sql`1`,
    })
    .from(document)
    .where(eq(document.id, input.documentId))
    .get();

  if (!doc) {
    throw new PromptPreviewDocumentNotFoundError(input.documentId);
  }
  if (!doc.inScope) throw new AiDocumentOutOfScopeError();

  const contentRow = db
    .select({ fullText: documentContent.fullText })
    .from(documentContent)
    .where(eq(documentContent.documentId, doc.id))
    .get();

  if (!contentRow?.fullText || contentRow.fullText.trim().length === 0) {
    throw new PromptPreviewNoContentError(doc.id);
  }

  const automation = getAutomationSettings(sqlite);
  const monthlyBudgetUsd = automation.ai.monthlyBudgetUsd;
  const enforceBudget = monthlyBudgetUsd > 0 || automation.schedules.ai_processing.enabled;

  let pricing: ModelPricing | null = null;
  if (enforceBudget) {
    if (monthlyBudgetUsd <= 0) {
      return { ok: false, ...describeAiFailure('budget_exceeded') };
    }
    pricing = resolveBudgetModelPricing(db, model, baseURL, gatewayToken);
    if (!pricing) {
      return { ok: false, ...describeAiFailure('configuration') };
    }
  }

  // Reference-data and custom-field policy failures propagate directly to the API boundary;
  // no AI budget has been reserved yet.
  const referenceData = await fetchExtractionReferenceData(db, client, effectiveConfig);

  const previewId = `ai-prompt-preview:${nanoid()}`;
  const requestBudget: AiRequestBudget | undefined =
    enforceBudget && pricing
      ? {
          async reserve(request) {
            const promptTokens = await countAiPromptTokens(request.extractionRequest, model, {
              apiStyle,
              baseURL,
              gatewayToken,
            });
            return reserveAiBudget(sqlite, {
              dispatchIntentId: previewId,
              scheduleId: AI_CONNECTION_TEST_SCHEDULE_ID,
              requestKey: request.requestKey,
              ownerToken: previewId,
              model,
              pricing,
              promptTokens,
              maxOutputTokens:
                request.extractionRequest.maxOutputTokens ?? effectiveConfig.maxOutputTokens,
              monthlyBudgetUsd,
            });
          },
          async settleFailure(reservation, error) {
            if (error instanceof AiExtractionError && error.usage) {
              reconcileAiBudgetReservation(sqlite, reservation.id, error.usage);
              return;
            }
            const category = classifyAiConnectionError(error, {
              apiStyle,
              hasBaseUrl: Boolean(baseURL),
            });
            if (shouldReconcileZeroOnFailure(category, error)) {
              reconcileAiBudgetReservation(sqlite, reservation.id, {
                promptTokens: 0,
                completionTokens: 0,
              });
            }
          },
          async reconcile(reservation, usage) {
            reconcileAiBudgetReservation(sqlite, reservation.id, usage);
          },
        }
      : undefined;

  const startMs = performance.now();
  try {
    const provider = await (providerFactory ?? createInteractiveAiProvider)(apiKey, model, {
      apiStyle,
      baseURL,
      gatewayToken,
      maxRetries: enforceBudget ? 0 : effectiveConfig.maxRetries,
      timeoutMs,
    });

    const extraction = await runDocumentExtraction({
      provider,
      documentTitle: doc.title,
      documentContent: contentRow.fullText,
      referenceData,
      config: effectiveConfig,
      budgetRequestKey: previewId,
      requestBudget,
    });

    const normalized = normalizeExtractionSuggestions(extraction.response, {
      extractCustomFields: effectiveConfig.extractCustomFields,
      customFields: referenceData.customFields,
      extractCreated: effectiveConfig.extractCreated,
    });

    const confidence = normalizeExtractionConfidence(extraction.response.confidence, {
      extractCreated: effectiveConfig.extractCreated,
    });

    const gates = evaluateGates(effectiveConfig, {
      confidence,
      suggestedTitle: normalized.title,
      suggestedCorrespondent: normalized.correspondent,
      suggestedDocumentType: normalized.documentType,
      suggestedTags: normalized.tags,
      suggestedCreated: normalized.created,
    });

    const fallbackPricing =
      !usesOpenAiApi(baseURL, gatewayToken) && !pricing
        ? resolveBudgetModelPricing(db, model, baseURL, gatewayToken)
        : pricing;
    const estimatedCostUsd =
      estimateUsageCost(db, model, extraction.usage) ??
      (fallbackPricing
        ? estimateResultCost(
            fallbackPricing,
            extraction.usage.promptTokens,
            extraction.usage.completionTokens,
            { cachedTokens: extraction.usage.cachedTokens },
          )
        : null);

    const durationMs = Math.round(performance.now() - startMs);

    return {
      ok: true,
      document: {
        id: doc.id,
        paperlessId: doc.paperlessId,
        title: doc.title,
        correspondent: doc.correspondent,
        documentType: doc.documentType,
        tags: parseTagsJson(doc.tagsJson),
        created: normalizePaperlessDate(doc.createdDate),
      },
      model,
      apiStyle,
      suggestions: {
        title: normalized.title,
        correspondent: normalized.correspondent,
        documentType: normalized.documentType,
        tags: normalized.tags,
        created: normalized.created,
        customFields: normalized.customFields.map((field) => ({
          fieldId: field.fieldId,
          ...(field.fieldName !== undefined ? { fieldName: field.fieldName } : {}),
          value: field.value,
          confidence: field.confidence,
        })),
      },
      confidence,
      gates,
      usage: {
        promptTokens: extraction.usage.promptTokens,
        completionTokens: extraction.usage.completionTokens,
        ...(extraction.usage.cachedTokens !== undefined
          ? { cachedTokens: extraction.usage.cachedTokens }
          : {}),
      },
      estimatedCostUsd,
      durationMs,
    };
  } catch (error) {
    const category = classifyAiConnectionError(error, {
      apiStyle,
      hasBaseUrl: Boolean(baseURL),
    });
    logger.warn({ documentId: doc.id, category }, 'AI prompt preview failed');
    return { ok: false, ...describeAiFailure(category) };
  }
}
