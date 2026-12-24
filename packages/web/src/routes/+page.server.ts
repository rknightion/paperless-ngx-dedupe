import {
  getAiStats,
  getAutomationSettings,
  getDashboard,
  getDuplicateStats,
  getFirstRunChecklist,
  getFirstRunChecklistDismissed,
  listJobs,
  type PaperlessReadiness,
} from '@paperless-dedupe/core';
import type { PageServerLoad } from './$types';

export const load: PageServerLoad = ({ locals }) => {
  const dashboard = getDashboard(locals.db);
  const jobs = listJobs(locals.db, { limit: 5 });
  const duplicateStats = getDuplicateStats(locals.db);
  const aiStats = locals.config.AI_ENABLED ? getAiStats(locals.db) : null;
  const paperless: PaperlessReadiness = {
    status: 'checking',
    apiVersion: null,
    category: null,
    message: null,
  };
  const checklistDismissed = getFirstRunChecklistDismissed(locals.db);

  // Keep initial SSR non-blocking; the client resolves live Paperless readiness
  // asynchronously via /api/v1/dashboard/readiness. Avoid flashing a dismissed
  // regression banner until the live probe confirms Paperless is unavailable.
  const firstRunChecklist = getFirstRunChecklist(locals.db, {
    paperlessConnected: checklistDismissed,
    synced: dashboard.readiness.lastSyncAt !== null,
    analysed: dashboard.readiness.lastAnalysisAt !== null,
  });

  return {
    dashboard,
    firstRunChecklist,
    readiness: { ...dashboard.readiness, paperless },
    jobs,
    duplicateStats,
    aiStats,
    automation: getAutomationSettings(locals.sqlite),
  };
};
