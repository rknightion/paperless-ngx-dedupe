import { type AppDatabase } from '../db/client.js';
import { type PaperlessClient } from '../paperless/client.js';
import { type PaperlessCustomField } from '../paperless/types.js';
import { estimateResultCost, getModelPricing } from './costs.js';
import { type ResolvedCustomField, resolveCustomFieldPolicy } from './custom-field-policy.js';
import { normalizeCustomFieldRecommendations } from './custom-fields.js';
import { type AiRequestBudget, type ProcessDocumentOptions, processDocument } from './extract.js';
import {
  normalizeSuggestedDate,
  normalizeSuggestedLabel,
  normalizeSuggestedTags,
} from './normalize.js';
import { type AiConfidenceScores } from './result-filters.js';
import {
  AiExtractionError,
  type AiCustomFieldRecommendation,
  type AiExtractionResponse,
  type AiExtractionResult,
  type AiFailureType,
  type AiProviderInterface,
  type AiProviderUsage,
} from './providers/types.js';
import { type AiConfig } from './types.js';

export interface ExtractionReferenceData {
  correspondentNames: string[];
  documentTypeNames: string[];
  tagNames: string[];
  customFields: ResolvedCustomField[];
}

export interface DocumentExtractionInput {
  provider: AiProviderInterface;
  documentTitle: string;
  documentContent: string;
  referenceData: ExtractionReferenceData;
  config: AiConfig;
  budgetRequestKey?: string;
  requestBudget?: AiRequestBudget;
}

export interface NormalizedExtractionSuggestions {
  title: string | null;
  correspondent: string | null;
  documentType: string | null;
  tags: string[];
  created: string | null;
  customFields: AiCustomFieldRecommendation[];
}

export interface ExtractionFailureDetails {
  errorMessage: string;
  failureType: AiFailureType | null;
  usage: AiProviderUsage | undefined;
  estimatedCostUsd: number | null;
}

/**
 * Fetch Paperless reference lists and custom-field policy gated by AI extraction toggles.
 */
export async function fetchExtractionReferenceData(
  db: AppDatabase,
  client: PaperlessClient,
  config: Pick<
    AiConfig,
    'includeCorrespondents' | 'includeDocumentTypes' | 'includeTags' | 'extractCustomFields'
  >,
): Promise<ExtractionReferenceData> {
  const [correspondentNames, documentTypeNames, tagNames, customFields] = await Promise.all([
    config.includeCorrespondents
      ? client.getCorrespondents().then((list) => list.map((c) => c.name))
      : Promise.resolve([] as string[]),
    config.includeDocumentTypes
      ? client.getDocumentTypes().then((list) => list.map((dt) => dt.name))
      : Promise.resolve([] as string[]),
    config.includeTags
      ? client.getTags().then((list) => list.map((t) => t.name))
      : Promise.resolve([] as string[]),
    config.extractCustomFields
      ? client.getCustomFields().then((liveFields) => resolveCustomFieldPolicy(db, liveFields))
      : Promise.resolve([] as ResolvedCustomField[]),
  ]);

  return {
    correspondentNames,
    documentTypeNames,
    tagNames,
    customFields,
  };
}

/**
 * Assemble `ProcessDocumentOptions` from shared extraction reference data and `AiConfig`.
 */
export function buildProcessDocumentOptions(
  input: DocumentExtractionInput,
): ProcessDocumentOptions {
  const {
    provider,
    documentTitle,
    documentContent,
    referenceData,
    config,
    budgetRequestKey,
    requestBudget,
  } = input;

  return {
    provider,
    documentTitle,
    documentContent,
    existingCorrespondents: referenceData.correspondentNames,
    existingDocumentTypes: referenceData.documentTypeNames,
    existingTags: referenceData.tagNames,
    promptTemplate: config.promptTemplate,
    maxContentLength: config.maxContentLength,
    includeCorrespondents: config.includeCorrespondents,
    includeDocumentTypes: config.includeDocumentTypes,
    includeTags: config.includeTags,
    tagAliasesEnabled: config.tagAliasesEnabled,
    tagAliasMap: config.tagAliasMap,
    customFields: referenceData.customFields,
    extractCustomFields: config.extractCustomFields,
    reasoningEffort: config.reasoningEffort,
    maxOutputTokens: config.maxOutputTokens,
    budgetRequestKey,
    requestBudget,
  };
}

/**
 * Execute single-document AI extraction using shared config and reference-data wiring.
 */
export async function runDocumentExtraction(
  input: DocumentExtractionInput,
): Promise<AiExtractionResult> {
  return processDocument(buildProcessDocumentOptions(input));
}

/**
 * Normalize raw AI extraction suggestions in a single consistent order across callers.
 */
export function normalizeExtractionSuggestions(
  response: AiExtractionResponse,
  options: {
    extractCustomFields: boolean;
    customFields: PaperlessCustomField[];
    extractCreated?: boolean;
  },
): NormalizedExtractionSuggestions {
  return {
    title: normalizeSuggestedLabel(response.title),
    correspondent: normalizeSuggestedLabel(response.correspondent),
    documentType: normalizeSuggestedLabel(response.documentType),
    tags: normalizeSuggestedTags(response.tags),
    created: options.extractCreated === false ? null : normalizeSuggestedDate(response.created),
    customFields: options.extractCustomFields
      ? normalizeCustomFieldRecommendations(response.customFields ?? [], options.customFields)
      : [],
  };
}

/**
 * Normalize confidence scores for persistence and display.
 * Omits `created` when date extraction is disabled or when the model response
 * did not report a `created` confidence score, preventing 4-field average dilution.
 */
export function normalizeExtractionConfidence(
  confidence: AiExtractionResponse['confidence'],
  options: { extractCreated?: boolean } = {},
): AiConfidenceScores {
  const normalized: AiConfidenceScores = {
    title: confidence.title,
    correspondent: confidence.correspondent,
    documentType: confidence.documentType,
    tags: confidence.tags,
  };
  if (
    options.extractCreated !== false &&
    typeof confidence.created === 'number' &&
    Number.isFinite(confidence.created)
  ) {
    normalized.created = confidence.created;
  }
  return normalized;
}

/**
 * Compute USD cost for reported provider usage against cached or custom model pricing.
 */
export function estimateUsageCost(
  db: AppDatabase,
  model: string,
  usage: AiProviderUsage | undefined,
): number | null {
  if (!usage) return null;
  const pricing = getModelPricing(db, model);
  if (!pricing) return null;
  return estimateResultCost(pricing, usage.promptTokens, usage.completionTokens, {
    cachedTokens: usage.cachedTokens,
  });
}

/**
 * Extract normalized failure metadata, formatted message, and billed usage cost from an error.
 */
export function extractFailureDetails(
  db: AppDatabase,
  model: string,
  error: unknown,
): ExtractionFailureDetails {
  const isAiError = error instanceof AiExtractionError;
  const errorMessage = isAiError
    ? `[${error.failureType}] ${error.message}`
    : error instanceof Error
      ? error.message
      : String(error);
  const failureType = isAiError ? error.failureType : null;
  const usage = isAiError ? error.usage : undefined;

  return {
    errorMessage,
    failureType,
    usage,
    estimatedCostUsd: estimateUsageCost(db, model, usage),
  };
}
