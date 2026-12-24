import { apiSuccess } from '$lib/server/api';
import { withThumbnailUrl } from '$lib/server/paperless-auth';
import { getAiResults, listAiReviewInbox } from '@paperless-dedupe/core';
import type { RequestHandler } from './$types';

export const GET: RequestHandler = async ({ url, locals }) => {
  const includeMedia = url.searchParams.get('includeMedia') === 'true';
  if (url.searchParams.get('mode') === 'inbox') {
    const requestedQueue = url.searchParams.get('queue');
    const queue =
      requestedQueue === 'failures' || requestedQueue === 'history' ? requestedQueue : 'review';
    const limit = Math.min(
      Math.max(parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 1),
      100,
    );
    const requestedFailureCategory = url.searchParams.get('failureCategory');
    const failureCategory =
      requestedFailureCategory === 'temporary' ||
      requestedFailureCategory === 'no_content' ||
      requestedFailureCategory === 'extraction' ||
      requestedFailureCategory === 'configuration'
        ? requestedFailureCategory
        : undefined;
    const page = listAiReviewInbox(locals.db, {
      queue,
      limit,
      cursor: url.searchParams.get('cursor') || undefined,
      search: url.searchParams.get('search')?.trim() || undefined,
      provider: url.searchParams.get('provider') || undefined,
      model: url.searchParams.get('model') || undefined,
      changedOnly: url.searchParams.get('changedOnly') === 'true' || undefined,
      ...(url.searchParams.get('documentId')?.trim()
        ? { documentId: url.searchParams.get('documentId')!.trim() }
        : {}),
      ...(failureCategory ? { failureCategory } : {}),
    });
    return apiSuccess(includeMedia ? page.items.map(withThumbnailUrl) : page.items, {
      total: page.total,
      limit,
      nextCursor: page.nextCursor,
      previousCursor: page.previousCursor,
      failureGroups: page.failureGroups,
    });
  }

  const status = url.searchParams.get('status') || undefined;
  const search = url.searchParams.get('search') || undefined;
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 1),
    100,
  );
  const offset = Math.max(parseInt(url.searchParams.get('offset') ?? '0', 10) || 0, 0);
  const failed = url.searchParams.get('failed') === 'true' ? true : undefined;
  const minConfidenceParam = url.searchParams.get('minConfidence');
  const maxConfidenceParam = url.searchParams.get('maxConfidence');
  const minConfidence = minConfidenceParam ? parseFloat(minConfidenceParam) : undefined;
  const maxConfidence = maxConfidenceParam ? parseFloat(maxConfidenceParam) : undefined;
  const provider = url.searchParams.get('provider') || undefined;
  const model = url.searchParams.get('model') || undefined;
  const changedOnly = url.searchParams.get('changedOnly') === 'true' ? true : undefined;

  const { items, total } = getAiResults(
    locals.db,
    {
      status,
      search,
      failed,
      minConfidence,
      maxConfidence,
      provider,
      model,
      ...(changedOnly ? { changedOnly: true } : {}),
    },
    limit,
    offset,
  );

  return apiSuccess(includeMedia ? items.map(withThumbnailUrl) : items, { total, limit, offset });
};
