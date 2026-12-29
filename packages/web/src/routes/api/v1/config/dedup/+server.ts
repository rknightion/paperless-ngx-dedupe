import { apiSuccess, apiError, ErrorCode } from '$lib/server/api';
import { parseUniqueJson } from '$lib/server/unique-json';
import {
  getDedupConfig,
  setDedupConfig,
  recalculateConfidenceScores,
  checkAnalysisStaleness,
  dedupConfigBaseSchema,
  type DedupConfig,
} from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ locals }) => {
  const config = getDedupConfig(locals.db);
  return apiSuccess(config);
};

export const PUT: RequestHandler = async ({ request, locals }) => {
  const contentType = request.headers.get('content-type');
  if (!contentType?.includes('application/json')) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_dedup_config',
      retryable: false,
    });
  }

  let body: unknown;
  try {
    body = parseUniqueJson(await request.text());
  } catch {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_dedup_config',
      retryable: false,
    });
  }

  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_dedup_config',
      retryable: false,
    });
  }
  const bodyObject: Record<string, unknown> = { ...body };

  // Backward compatibility: convert the old SDK weight to a penalty.
  const hasLegacyWeight = 'confidenceWeightDiscriminative' in bodyObject;
  if (hasLegacyWeight) {
    if (!('discriminativePenaltyStrength' in bodyObject)) {
      const legacyWeight = bodyObject.confidenceWeightDiscriminative;
      const d =
        typeof legacyWeight === 'number' || typeof legacyWeight === 'string'
          ? Number(legacyWeight) || 0
          : 0;
      bodyObject.discriminativePenaltyStrength = Math.min(100, Math.round((d / 15) * 70));
    }
    delete bodyObject.confidenceWeightDiscriminative;
  }

  // Validate partial config
  const partialSchema = dedupConfigBaseSchema.partial();
  const parseResult = partialSchema.safeParse(bodyObject);

  if (!parseResult.success) {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_dedup_config',
      retryable: false,
      validationIssues: parseResult.error.issues,
    });
  }

  const sent: Partial<DedupConfig> = Object.fromEntries(
    Object.entries(parseResult.data).filter(([key]) => key in bodyObject),
  );

  const weightKeys = [
    'confidenceWeightJaccard',
    'confidenceWeightFuzzy',
    'discriminativePenaltyStrength',
  ] as const;

  let previous;
  let config;
  try {
    previous = getDedupConfig(locals.db);
    if (
      hasLegacyWeight &&
      (sent.confidenceWeightJaccard !== undefined || sent.confidenceWeightFuzzy !== undefined)
    ) {
      const jaccard = sent.confidenceWeightJaccard ?? previous.confidenceWeightJaccard;
      const fuzzy = sent.confidenceWeightFuzzy ?? previous.confidenceWeightFuzzy;
      const total = jaccard + fuzzy;
      sent.confidenceWeightJaccard = total > 0 ? Math.round((jaccard / total) * 100) : 60;
      sent.confidenceWeightFuzzy = 100 - sent.confidenceWeightJaccard;
    }
    config = setDedupConfig(locals.db, sent);
  } catch {
    return apiError(ErrorCode.VALIDATION_FAILED, {
      operation: 'update_dedup_config',
      retryable: false,
    });
  }

  const meta: Record<string, unknown> = {};
  if (weightKeys.some((key) => previous[key] !== config[key])) {
    meta.recalculatedGroups = recalculateConfidenceScores(locals.db, config);
  }

  const staleness = checkAnalysisStaleness(locals.db);
  if (staleness.isStale) {
    meta.analysisStale = true;
  }

  return apiSuccess(config, Object.keys(meta).length > 0 ? meta : undefined);
};
