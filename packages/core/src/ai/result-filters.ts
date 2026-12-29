import { and, eq, like, sql, type SQL } from 'drizzle-orm';
import { aiProcessingResult } from '../schema/sqlite/ai-processing.js';
import { document } from '../schema/sqlite/documents.js';

export interface AiResultFilters {
  status?: string;
  search?: string;
  sort?:
    | 'newest'
    | 'oldest'
    | 'confidence_asc'
    | 'confidence_desc'
    | 'applied_newest'
    | 'applied_oldest';
  changedOnly?: boolean;
  failed?: boolean;
  minConfidence?: number;
  maxConfidence?: number;
  provider?: string;
  model?: string;
}

export interface AiConfidenceScores {
  title: number;
  correspondent: number;
  documentType: number;
  tags: number;
  created?: number;
}

/**
 * Shared confidence formula across list, grouped, scoped, and preflight surfaces.
 * Uses the 4-field average for legacy rows without `$.created` (preserving #1298 parity)
 * and the 5-field average when `$.created` is recorded.
 */
export const aiConfidenceScoreSql = sql<number>`CASE
  WHEN json_type(${aiProcessingResult.confidenceJson}, '$.created') IN ('integer', 'real')
  THEN (
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.title'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.correspondent'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.documentType'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.tags'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.created'), 0)
  ) / 5.0
  ELSE (
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.title'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.correspondent'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.documentType'), 0) +
    coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.tags'), 0)
  ) / 4.0
END`;

const { appliedStatus, failureType } = aiProcessingResult;
const reviewConflict = 'review_conflict';

export const aiReviewCondition = sql`(${appliedStatus} = 'pending_review' OR (${appliedStatus} = 'failed' AND ${failureType} = ${reviewConflict}))`;
/** A failed result that belongs to Queue rather than Review, including legacy failures. */
export const aiQueueFailedCondition = sql`(${appliedStatus} = 'failed' AND coalesce(${failureType}, '') <> ${reviewConflict})`;
export const aiQueueFailuresCondition = sql`(${appliedStatus} = 'skipped' OR ${aiQueueFailedCondition})`;
/** Failures selected by bulk extraction retry; results without suggestions can only be dismissed. */
export const aiRetryableFailureCondition = sql`(${aiQueueFailedCondition} AND ${failureType} IS NOT 'no_suggestions')`;
export const aiHistoryOutcomesCondition = sql`${appliedStatus} in ('applied', 'partial', 'reverted', 'rejected')`;
/** The main History tab includes failures and skips as well as completed review outcomes. */
export const aiHistoryDefaultCondition = sql`(${aiHistoryOutcomesCondition} OR ${aiQueueFailuresCondition})`;

export const aiChangedOnlyCondition = sql`(${aiProcessingResult.suggestedTitle} IS NOT ${aiProcessingResult.currentTitle} OR ${aiProcessingResult.suggestedCorrespondent} IS NOT ${aiProcessingResult.currentCorrespondent} OR ${aiProcessingResult.suggestedDocumentType} IS NOT ${aiProcessingResult.currentDocumentType} OR ${aiProcessingResult.suggestedTagsJson} IS NOT ${aiProcessingResult.currentTagsJson} OR (${aiProcessingResult.suggestedCreated} IS NOT NULL AND ${aiProcessingResult.suggestedCreated} IS NOT ${aiProcessingResult.currentCreated}) OR json_array_length(coalesce(nullif(${aiProcessingResult.suggestedCustomFieldsJson}, ''), '[]')) > 0)`;

export function parseAiConfidence(json: string | null): AiConfidenceScores | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<Record<keyof AiConfidenceScores, unknown>>;
    if (!parsed || typeof parsed !== 'object') return null;
    const base: AiConfidenceScores = {
      title: typeof parsed.title === 'number' && Number.isFinite(parsed.title) ? parsed.title : 0,
      correspondent:
        typeof parsed.correspondent === 'number' && Number.isFinite(parsed.correspondent)
          ? parsed.correspondent
          : 0,
      documentType:
        typeof parsed.documentType === 'number' && Number.isFinite(parsed.documentType)
          ? parsed.documentType
          : 0,
      tags: typeof parsed.tags === 'number' && Number.isFinite(parsed.tags) ? parsed.tags : 0,
    };
    if (typeof parsed.created === 'number' && Number.isFinite(parsed.created)) {
      base.created = parsed.created;
    }
    return base;
  } catch {
    return null;
  }
}

export function computeAiAverageConfidence(confidence: AiConfidenceScores | null): number {
  if (!confidence) return 0;
  if (confidence.created !== undefined) {
    return (
      (confidence.title +
        confidence.correspondent +
        confidence.documentType +
        confidence.tags +
        confidence.created) /
      5
    );
  }
  return (
    (confidence.title + confidence.correspondent + confidence.documentType + confidence.tags) / 4
  );
}

/** Whether a stored result may enter the reviewed apply flow. */
export function isReviewableAiResult({
  appliedStatus,
  failureType,
}: {
  appliedStatus: string | null;
  failureType: string | null;
}): boolean {
  return (
    appliedStatus === 'pending_review' ||
    (appliedStatus === 'failed' && failureType === reviewConflict)
  );
}

export function buildAiResultFilterConditions(filters: AiResultFilters): SQL | undefined {
  const conditions: SQL[] = [];

  if (filters.status) {
    conditions.push(eq(aiProcessingResult.appliedStatus, filters.status));
  }
  if (filters.search) {
    conditions.push(like(document.title, `%${filters.search}%`));
  }
  if (filters.failed === true) {
    conditions.push(eq(aiProcessingResult.appliedStatus, 'failed'));
  }
  if (filters.minConfidence !== undefined) {
    conditions.push(sql`${aiConfidenceScoreSql} >= ${filters.minConfidence}`);
  }
  if (filters.maxConfidence !== undefined) {
    conditions.push(sql`${aiConfidenceScoreSql} <= ${filters.maxConfidence}`);
  }
  if (filters.provider) {
    conditions.push(eq(aiProcessingResult.provider, filters.provider));
  }
  if (filters.model) {
    conditions.push(eq(aiProcessingResult.model, filters.model));
  }
  if (filters.changedOnly) {
    conditions.push(aiChangedOnlyCondition);
  }

  return conditions.length > 0 ? and(...conditions) : undefined;
}
