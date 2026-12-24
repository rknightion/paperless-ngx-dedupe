import { and, eq, like, sql, type SQL } from 'drizzle-orm';
import { aiProcessingResult } from '../schema/sqlite/ai-processing.js';
import { document } from '../schema/sqlite/documents.js';
import { type AiResultFilters } from './queries.js';

export interface AiConfidenceScores {
  title: number;
  correspondent: number;
  documentType: number;
  tags: number;
}

/**
 * Shared 4-field confidence formula (missing or null fields count as 0).
 * Matches the AI review inbox ranking across list, grouped, scoped, and preflight surfaces.
 */
export const aiConfidenceScoreSql = sql<number>`(
  coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.title'), 0) +
  coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.correspondent'), 0) +
  coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.documentType'), 0) +
  coalesce(json_extract(${aiProcessingResult.confidenceJson}, '$.tags'), 0)
) / 4.0`;

export const aiChangedOnlyCondition = sql`(${aiProcessingResult.suggestedTitle} IS NOT ${aiProcessingResult.currentTitle} OR ${aiProcessingResult.suggestedCorrespondent} IS NOT ${aiProcessingResult.currentCorrespondent} OR ${aiProcessingResult.suggestedDocumentType} IS NOT ${aiProcessingResult.currentDocumentType} OR ${aiProcessingResult.suggestedTagsJson} IS NOT ${aiProcessingResult.currentTagsJson} OR json_array_length(coalesce(nullif(${aiProcessingResult.suggestedCustomFieldsJson}, ''), '[]')) > 0)`;

export function parseAiConfidence(json: string | null): AiConfidenceScores | null {
  if (!json) return null;
  try {
    const parsed = JSON.parse(json) as Partial<Record<keyof AiConfidenceScores, unknown>>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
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
  } catch {
    return null;
  }
}

export function computeAiAverageConfidence(confidence: AiConfidenceScores | null): number {
  if (!confidence) return 0;
  return (
    (confidence.title + confidence.correspondent + confidence.documentType + confidence.tags) / 4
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
