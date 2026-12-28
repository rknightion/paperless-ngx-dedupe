import { error } from '@sveltejs/kit';
import {
  getDuplicateGroupLight,
  getDedupConfig,
  getNextDuplicateGroupId,
  getPreviousDuplicateGroupId,
  duplicateInboxQuerySchema,
  paperlessLinkUrl,
} from '@paperless-dedupe/core';
import { createPaperlessMediaUrl } from '$lib/server/paperless-auth';
import type { PageServerLoad } from './$types';

function parseConfidenceBound(raw: string | null): number | undefined {
  if (raw === null || raw.trim() === '') return undefined;
  const parsed = duplicateInboxQuerySchema.shape.minConfidence.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export const load: PageServerLoad = async ({ params, locals, url }) => {
  const group = getDuplicateGroupLight(locals.db, params.id);
  if (!group) {
    throw error(404, 'Duplicate group not found');
  }

  const returnParams = new URLSearchParams(url.searchParams.get('returnParams') ?? '');
  const queue = duplicateInboxQuerySchema.shape.queue.safeParse(
    returnParams.get('queue') ?? undefined,
  );
  const correspondent = duplicateInboxQuerySchema.shape.correspondent.safeParse(
    returnParams.get('correspondent') ?? undefined,
  );
  const parsedMinConfidence = parseConfidenceBound(returnParams.get('minConfidence'));
  const parsedMaxConfidence = parseConfidenceBound(returnParams.get('maxConfidence'));
  const invertedBounds =
    parsedMinConfidence !== undefined &&
    parsedMaxConfidence !== undefined &&
    parsedMinConfidence > parsedMaxConfidence;
  const minConfidence = invertedBounds ? undefined : parsedMinConfidence;
  const maxConfidence = invertedBounds ? undefined : parsedMaxConfidence;

  const queueValue = queue.success ? queue.data : 'pending';
  const correspondentValue = correspondent.success ? correspondent.data : undefined;
  const nextGroupId = getNextDuplicateGroupId(locals.db, {
    queue: queueValue,
    correspondent: correspondentValue,
    minConfidence,
    maxConfidence,
    afterGroupId: params.id,
  });
  const previousGroupId = getPreviousDuplicateGroupId(locals.db, {
    queue: queueValue,
    correspondent: correspondentValue,
    minConfidence,
    maxConfidence,
    beforeGroupId: params.id,
  });
  const dedupConfig = getDedupConfig(locals.db);
  const mediaByDocumentId = Object.fromEntries(
    group.members.map((member) => [
      member.documentId,
      {
        thumbnailUrl: createPaperlessMediaUrl(member.paperlessId, 'thumb'),
        previewUrl: createPaperlessMediaUrl(member.paperlessId, 'preview'),
      },
    ]),
  );

  return {
    group,
    nextGroupId,
    previousGroupId,
    mediaByDocumentId,
    paperlessUrl: paperlessLinkUrl(locals.config),
    weights: {
      jaccard: dedupConfig.confidenceWeightJaccard,
      fuzzy: dedupConfig.confidenceWeightFuzzy,
      penaltyStrength: dedupConfig.discriminativePenaltyStrength,
    },
  };
};
