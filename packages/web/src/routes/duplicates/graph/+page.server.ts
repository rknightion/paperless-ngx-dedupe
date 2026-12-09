import { getSimilarityGraph, similarityGraphFiltersSchema } from '@paperless-dedupe/core';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = async ({ url, locals }) => {
  const filtersResult = similarityGraphFiltersSchema.safeParse({
    minConfidence: url.searchParams.get('minConfidence') ?? undefined,
    maxConfidence: url.searchParams.get('maxConfidence') ?? undefined,
    status: url.searchParams.get('status') ?? undefined,
    maxGroups: url.searchParams.get('maxGroups') ?? undefined,
  });

  if (!filtersResult.success) {
    throw error(400, 'Invalid similarity graph filters');
  }

  const graph = getSimilarityGraph(locals.db, filtersResult.data);

  return { graph, filters: filtersResult.data };
};
