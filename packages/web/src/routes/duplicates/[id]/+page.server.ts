import { error } from '@sveltejs/kit';
import {
  getDuplicateGroupLight,
  getDedupConfig,
  getNextDuplicateGroupId,
  getPreviousDuplicateGroupId,
  duplicateInboxQuerySchema,
} from '@paperless-dedupe/core';
import { createPaperlessMediaUrl } from '$lib/server/paperless-auth';
import type { PageServerLoad } from './$types';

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
  const queueValue = queue.success ? queue.data : 'pending';
  const correspondentValue = correspondent.success ? correspondent.data : undefined;
  const nextGroupId = getNextDuplicateGroupId(locals.db, {
    queue: queueValue,
    correspondent: correspondentValue,
    afterGroupId: params.id,
  });
  const previousGroupId = getPreviousDuplicateGroupId(locals.db, {
    queue: queueValue,
    correspondent: correspondentValue,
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
    paperlessUrl: locals.config.PAPERLESS_URL,
    weights: {
      jaccard: dedupConfig.confidenceWeightJaccard,
      fuzzy: dedupConfig.confidenceWeightFuzzy,
      penaltyStrength: dedupConfig.discriminativePenaltyStrength,
    },
  };
};
