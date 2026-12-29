import {
  getAiStats,
  getAiConfig,
  listJobs,
  JobType,
  paperlessLinkUrl,
} from '@paperless-dedupe/core';
import { getAiTabCounts } from '@paperless-dedupe/core/ai/queries';
import type { LayoutServerLoad } from './$types';
import { redirect } from '@sveltejs/kit';

export const load: LayoutServerLoad = async ({ locals }) => {
  if (!locals.config.AI_ENABLED) {
    redirect(302, '/');
  }

  const stats = getAiStats(locals.db);
  const { review, history, failures, retryableFailures } = getAiTabCounts(locals.db);
  const aiConfig = getAiConfig(locals.db);
  const jobs = listJobs(locals.db, { type: JobType.AI_PROCESSING, limit: 1 });

  return {
    stats,
    tabCounts: { queue: stats.unprocessed + failures, review, history },
    canRetryFailed: retryableFailures > 0,
    aiConfig,
    activeJob: jobs.find((j) => j.status === 'running' || j.status === 'pending') ?? null,
    paperlessUrl: paperlessLinkUrl(locals.config),
  };
};
