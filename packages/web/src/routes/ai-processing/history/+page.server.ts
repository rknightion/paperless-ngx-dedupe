import { getAiResults } from '@paperless-dedupe/core';
import { projectAiHistoryResult } from '@paperless-dedupe/core/ai/queries';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ locals, url }) => {
  const status = url.searchParams.get('status') || undefined;
  const search = url.searchParams.get('search') || undefined;
  const sort =
    (url.searchParams.get('sort') as
      'applied_newest' | 'applied_oldest' | 'newest' | 'oldest' | null) || 'applied_newest';
  const limit = Math.min(
    Math.max(parseInt(url.searchParams.get('limit') ?? '20', 10) || 20, 1),
    100,
  );
  const offset = Math.max(parseInt(url.searchParams.get('offset') ?? '0', 10) || 0, 0);

  const historyStatuses = ['applied', 'partial', 'rejected', 'reverted', 'failed', 'skipped'];
  const activeStatus = status && historyStatuses.includes(status) ? status : undefined;

  // The explicit Failed filter still exposes all failures for diagnosis and retry.
  const results = getAiResults(
    locals.db,
    { status: activeStatus, view: activeStatus ? undefined : 'history', search, sort },
    limit,
    offset,
  );

  return {
    results: results.items.map(projectAiHistoryResult),
    total: results.total,
    limit,
    offset,
    status: activeStatus ?? null,
    search: search ?? null,
    sort,
  };
};
